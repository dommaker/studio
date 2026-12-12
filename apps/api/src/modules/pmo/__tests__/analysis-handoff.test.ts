/**
 * AnalysisHandoff 单测（PMO 分析接力：分析结论 → 拆任务 → 派工）
 *
 * 覆盖：
 *  - analysis → in_review：频道发人工确认提示（不派自动评审）
 *  - analysis → done（人工确认）：按 metadata.analysisTasks 建未指派 task 子 WU
 *    （parentId/频道/pmo 元数据继承），频道发任务清单
 *  - 幂等：analysisTasksSpawnedAt 哨兵，重复 done 事件不重复派生
 *  - 无 TASK 拆分行：不派生，频道提示可手动转任务
 *  - 非 analysis 类型 / 其他状态：忽略
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { FileStore, eventBus } from '@dommaker/studio-shared';
import { logger } from '@dommaker/studio-shared/node';
import { workUnitSnapshotReader } from '../../workunit/index.js';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import type { WorkUnitMetadata } from '../../workunit/workunit.types.js';
import type { WorkUnitData } from '../../workunit/workunit-crud.js';
import { AnalysisHandoff } from '../analysis-handoff.js';
import { registerMonitorAlertSink } from '../monitor-alert-sink.js';
import { projectRepository } from '../project-repository.js';
import type { DeliveryLeg } from '../model.js';
import { registerAgentReadPorts } from '../../agents/agent-read-ports.js';
import { getChannelConfigStore, getChannelMessageStore, initStore } from '../../../core/store.js';

const { mockDispatch, mockGetChannel, mockGetProfile } = vi.hoisted(() => ({
  mockDispatch: vi.fn(),
  mockGetChannel: vi.fn(),
  mockGetProfile: vi.fn(),
}));
vi.mock('../../../core/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../core/store.js')>();
  return {
    ...actual,
    getChannelConfigStore: () => {
      const store = actual.getChannelConfigStore();
      return {
        create: store.create.bind(store),
        get: mockGetChannel,
        list: store.list.bind(store),
      };
    },
  };
});
// #186（#167 决议 2）：无频道确认提示投 Web「需要处理」收件箱 —— 告警出口 mock
// M4 T11 起出口改经 caller-owned MonitorAlertSink 装配注入（原 ops/monitor-alerts 动态 import 退役）

let tmpDir: string;
let fileStore: FileStore;
let wuService: WorkUnitService;
let handoff: AnalysisHandoff;

function metaOf(raw: string | null): WorkUnitMetadata {
  return raw ? JSON.parse(raw) as WorkUnitMetadata : {};
}

async function channelMessages() {
  return getChannelMessageStore().queryMessages('ch-test', {});
}

async function createAnalysisWu(metadata: WorkUnitMetadata): Promise<WorkUnitData> {
  return wuService.create({
    type: 'analysis',
    scope: '分析需求 PMO-1: 测试需求',
    channelId: 'ch-test',
    status: 'active',
    metadata,
    authorization: {
      requestedBy: { id: 'system', type: 'System' },
      source: { kind: 'system' },
      repositories: [
        { repo: '/repo/root', leg: null },
        { repo: '/repo/root/demo', leg: null },
        { repo: '/repo/studio', leg: null },
      ],
    },
  });
}

/** 轮询等待异步事件处理落定（同 decision-resolution/progress-rollup 等姊妹测试；
 *  固定 sleep 在 forks 并行负载下不可靠——handler 是 6 步串行文件 I/O，实测超 50ms） */
async function waitFor(cond: () => Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return false;
}

/** 手工发 status_changed（快照状态与 payload 一致） */
function emitStatus(wu: WorkUnitData, status: string) {
  eventBus.publish('workunit.status_changed', { workunit: { ...wu, status } });
}

beforeEach(async () => {
  mockDispatch.mockClear();
  mockGetChannel.mockResolvedValue(null);
  mockGetProfile.mockResolvedValue(null);
  registerMonitorAlertSink((alerts) => mockDispatch(alerts));
  registerAgentReadPorts({ profile: { get: mockGetProfile, list: vi.fn() } });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-handoff-'));
  fileStore = initStore(tmpDir);
  wuService = new WorkUnitService(fileStore);
  eventBus.unsubscribeAll?.('workunit.status_changed');
  handoff = new AnalysisHandoff(fileStore, wuService);
  handoff.subscribeToEvents();

  await getChannelConfigStore().create({
    id: 'ch-test',
    name: '#test',
    type: 'rnd',
    defaultPath: null,
    discordChannelId: null,
    discordWebhookUrl: null,
    members: '[]',
    createdAt: '2026-07-01T00:00:00Z',
    updatedAt: '2026-07-01T00:00:00Z',
  });
});

afterEach(async () => {
  registerMonitorAlertSink(null);
  eventBus.unsubscribeAll?.('workunit.status_changed');
  // 等在途事件链落定再删目录：否则 fire-and-forget 处理器写回会重建已删目录（/tmp 复活竞态）
  await handoff.waitForSettled();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('AnalysisHandoff（PMO 分析接力）', () => {
  // #284（决策 #250 D6）：in_review 引导由纯文本升级为 analysis_confirm 接力卡
  it('analysis → in_review：频道发 analysis_confirm 接力卡（含派工预告）', async () => {
    const wu = await createAnalysisWu({ analysisTasks: ['任务一', '任务二'] });
    emitStatus(wu, 'in_review');

    const ok = await waitFor(async () => (await channelMessages()).length === 1);
    expect(ok).toBe(true);
    const msgs = await channelMessages();
    expect(msgs[0].workUnitId).toBe(wu.id);
    const meta = JSON.parse(msgs[0].meta || '{}');
    expect(meta.cardType).toBe('analysis_confirm');
    expect(msgs[0].content).toContain('分析结论待确认');
    expect(msgs[0].content).toContain('自动派工');
  });

  it('#767：文档语义审查的 DOC_ISSUE 统一生成 pending 申请，不直接派工', async () => {
    const wu = await createAnalysisWu({
      triggerId: 'doc-semantic-review',
      docIssues: [{
        repository: '/repo/studio', directory: 'docs', problem: '文档命令与代码不一致', mode: 'update',
        documents: [{ path: 'docs/deploy.md', currentClaim: '旧命令', codeActual: '新命令', evidence: ['bin/studio.mjs'] }],
        exclusions: ['不修改部署配置'],
      }],
    });
    emitStatus(wu, 'in_review');

    const ok = await waitFor(async () => {
      const requested = (await (await workUnitSnapshotReader()).list())
        .find(s => metaOf(s.metadata).docUpdateRequest?.sourceWorkUnitId === wu.id);
      return !!requested && (await channelMessages())
        .some(m => m.workUnitId === requested.id && m.content.includes('文档更新申请'));
    });
    expect(ok).toBe(true);
    const child = (await (await workUnitSnapshotReader()).list()).find(s => metaOf(s.metadata).docUpdateRequest?.sourceWorkUnitId === wu.id)!;
    expect(child.status).toBe('pending');
    expect(metaOf(child.metadata).docUpdateRequest?.documents[0].path).toBe('docs/deploy.md');
    await expect(wuService.claim(child.id, 'instance-1')).rejects.toThrow();
    const messages = await channelMessages();
    expect(messages.some(m => m.workUnitId === child.id && m.content.includes('文档更新申请'))).toBe(true);
  });

  it('analysis → in_review（无 TASK）：接力卡同样发卡，文案提示确认后可手动转任务', async () => {
    const wu = await createAnalysisWu({});
    emitStatus(wu, 'in_review');

    const ok = await waitFor(async () => (await channelMessages()).length === 1);
    expect(ok).toBe(true);
    const msgs = await channelMessages();
    const meta = JSON.parse(msgs[0].meta || '{}');
    expect(meta.cardType).toBe('analysis_confirm');
    expect(msgs[0].content).toContain('手动转任务');
  });

  it('#163 巡检单（inspection）不发接力卡：维持纯文本引导（其确认走机会清单采纳/忽略，非确认弹窗）', async () => {
    const wu = await createAnalysisWu({
      inspection: true,
      opportunities: [{ id: 'o1', problem: 'p', suggestion: 's', status: 'pending' }],
    });
    emitStatus(wu, 'in_review');

    const ok = await waitFor(async () => (await channelMessages()).length === 1);
    expect(ok).toBe(true);
    const msgs = await channelMessages();
    expect(msgs[0].content).toContain('巡检完成');
    const meta = JSON.parse(msgs[0].meta || '{}');
    expect(meta.cardType).toBeUndefined();
  });

  it('analysis → done：按 analysisTasks 建未指派 task 子 WU + 频道清单', async () => {
    const wu = await createAnalysisWu({
      analysisTasks: ['实现登录接口', '补登录单测'],
      pmoId: 'proj-1',
      pmoNumber: 'PMO-1',
    });
    emitStatus(wu, 'done');

    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 2);
    expect(ok).toBe(true);
    const snapshots = await (await workUnitSnapshotReader()).list();
    const children = snapshots.filter(s => s.parentId === wu.id);
    expect(children.length).toBe(2);
    expect(children.every(c => c.type === 'task')).toBe(true);
    expect(children.every(c => c.status === 'unassigned')).toBe(true);
    expect(children.every(c => c.channelId === 'ch-test')).toBe(true);
    expect(children.every(c => !('workspaceId' in c))).toBe(true);
    const scopes = children.map(c => c.scope).sort();
    expect(scopes).toEqual(['实现登录接口', '补登录单测'].sort());
    // PMO 溯源元数据继承
    expect(metaOf(children[0].metadata).pmoNumber).toBe('PMO-1');
    expect(metaOf(children[0].metadata).creationMode).toBe('analysis-breakdown');

    // 幂等哨兵落档
    const after = await wuService.getById(wu.id);
    expect(metaOf(after!.metadata).analysisTasksSpawnedAt).toBeTruthy();

    const msgOk = await waitFor(async () =>
      (await channelMessages()).some(m => m.content.includes('拆分 2 个任务')));
    expect(msgOk).toBe(true);
  });

  it('幂等：重复 done 事件不重复派生', async () => {
    const wu = await createAnalysisWu({ analysisTasks: ['任务一'] });
    emitStatus(wu, 'done');
    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 1);
    expect(ok).toBe(true);

    emitStatus(wu, 'done');
    // 负向断言（不重复派生）无轮询条件，给二次事件一个处理窗口（同姊妹测试先例）
    await new Promise(r => setTimeout(r, 150));

    const snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.filter(s => s.parentId === wu.id).length).toBe(1);
  });

  it('B3a 归属链继承：analysis 的 workspaceRoot 传给 task 子 WU（无则不 inherited）', async () => {
    const wu = await createAnalysisWu({
      analysisTasks: ['任务一'],
      workspaceRoot: '/repo/root/demo',
    });
    emitStatus(wu, 'done');

    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 1);
    expect(ok).toBe(true);
    const snapshots = await (await workUnitSnapshotReader()).list();
    const children = snapshots.filter(s => s.parentId === wu.id);
    expect(children.length).toBe(1);
    expect(metaOf(children[0].metadata).workspaceRoot).toBe('/repo/root/demo');

    // 无 workspaceRoot 的 analysis：子 WU 不带该字段（不编造）
    const wu2 = await createAnalysisWu({ analysisTasks: ['任务二'] });
    emitStatus(wu2, 'done');
    const ok2 = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu2.id).length === 1);
    expect(ok2).toBe(true);
    const children2 = (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu2.id);
    expect(children2.length).toBe(1);
    expect(metaOf(children2[0].metadata).workspaceRoot).toBeUndefined();
  });

  it('#177：analysis 确认时指定默认执行角色 → 全部派生 task 子 WU 带 assigneeId（未指定 = 涌现，不带）', async () => {
    const wu = await createAnalysisWu({
      analysisTasks: ['实现登录接口', '补登录单测'],
      defaultTaskAssigneeId: 'profile-7',
    });
    emitStatus(wu, 'done');

    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 2);
    expect(ok).toBe(true);
    const children = (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id);
    expect(children.every(c => c.assigneeId === 'profile-7')).toBe(true);

    // 未指定：子 WU 不带 assigneeId（回池涌现）
    const wu2 = await createAnalysisWu({ analysisTasks: ['另一个任务'] });
    emitStatus(wu2, 'done');
    const ok2 = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu2.id).length === 1);
    expect(ok2).toBe(true);
    const children2 = (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu2.id);
    expect(children2[0].assigneeId).toBeFalsy();
  });

  it('无 TASK 拆分行：不派生，频道提示可手动转任务', async () => {
    const wu = await createAnalysisWu({});
    emitStatus(wu, 'done');

    const msgOk = await waitFor(async () =>
      (await channelMessages()).some(m => m.content.includes('未输出 TASK')));
    expect(msgOk).toBe(true);
    const snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.filter(s => s.parentId === wu.id).length).toBe(0);
  });

  it('非 analysis 类型 / 其他状态：忽略', async () => {
    const task = await wuService.create({ type: 'task', scope: '普通任务', channelId: 'ch-test', status: 'active' });
    emitStatus(task, 'in_review');
    emitStatus(task, 'done');
    // 负向断言（忽略）无轮询条件，给一个处理窗口
    await new Promise(r => setTimeout(r, 150));

    const msgs = await channelMessages();
    expect(msgs.length).toBe(0);
  });
});

// #466：路由表 implement 档 —— TASK 拆派工查表落 assigneeId（确认弹窗人选优先）
describe('#466 TASK 派工 × routing.implement', () => {
  const ROUTER_ID = 'p-router-exec';

  function seedRouter(opts: { status?: string; member?: boolean } = {}) {
    mockGetProfile.mockResolvedValue({
      id: ROUTER_ID, name: 'router-exec', description: null,
      channels: '[]', status: opts.status ?? 'active',
      createdAt: '2026-09-09T00:00:00.000Z', updatedAt: '2026-09-09T00:00:00.000Z',
    });
    mockGetChannel.mockResolvedValue({
      id: 'ch-test',
      members: JSON.stringify(opts.member === false ? [] : [ROUTER_ID]),
      routing: { implement: ROUTER_ID },
    });
  }

  it('未指定默认执行角色 + 频道配置 routing.implement → 派生 task 落路由角色', async () => {
    await seedRouter();
    const wu = await createAnalysisWu({ analysisTasks: ['实现登录接口', '补登录单测'] });
    emitStatus(wu, 'done');

    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 2);
    expect(ok).toBe(true);
    const children = (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id);
    expect(children.every(c => c.assigneeId === ROUTER_ID)).toBe(true);
  });

  it('确认弹窗指定的 defaultTaskAssigneeId 优先于 routing.implement', async () => {
    await seedRouter();
    const wu = await createAnalysisWu({
      analysisTasks: ['任务一'],
      defaultTaskAssigneeId: 'profile-7',
    });
    emitStatus(wu, 'done');

    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 1);
    expect(ok).toBe(true);
    const children = (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id);
    expect(children[0].assigneeId).toBe('profile-7');
  });

  it('路由角色被移出频道 → 回池涌现（不带 assigneeId）+ 频道出声提醒', async () => {
    await seedRouter({ member: false });
    const wu = await createAnalysisWu({ analysisTasks: ['任务一'] });
    emitStatus(wu, 'done');

    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 1);
    expect(ok).toBe(true);
    const children = (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id);
    expect(children[0].assigneeId).toBeFalsy();

    const msgOk = await waitFor(async () =>
      (await channelMessages()).some(m => m.content.includes('router-exec')));
    expect(msgOk).toBe(true);
  });
});

// #471：派生链收敛——plan（一脉会话规划单）走同一确认→拆 TASK 派工管线（字段名/哨兵不变）
describe('#471 plan WU 接力（确认闸 + TASK 派工）', () => {
  async function createPlanWu(metadata: WorkUnitMetadata): Promise<WorkUnitData> {
    return wuService.create({
      type: 'plan',
      scope: '规划需求 PMO-1: 测试需求 +requirement-clarify +to-tickets',
      channelId: 'ch-test',
      status: 'active',
      reqId: 'REQ-0042',
      metadata,
      authorization: {
        requestedBy: { id: 'system', type: 'System' },
        source: { kind: 'system' },
        repositories: [{ repo: '/repo/root', leg: null }, { repo: '/repo/studio', leg: null }],
      },
    });
  }

  it('plan → in_review：频道发 analysis_confirm 接力卡（人读面称「规划」）', async () => {
    const wu = await createPlanWu({ analysisTasks: ['任务一'] });
    emitStatus(wu, 'in_review');

    const ok = await waitFor(async () => (await channelMessages()).length === 1);
    expect(ok).toBe(true);
    const msgs = await channelMessages();
    const meta = JSON.parse(msgs[0].meta || '{}');
    expect(meta.cardType).toBe('analysis_confirm');
    expect(msgs[0].content).toContain('规划结论待确认');
    expect(msgs[0].content).toContain('自动派工');
  });

  it('#701 plan → done：逐 TASK 绑定对应腿的 repo/branch/AC/依赖，不回退第一仓', async () => {
    const project = await projectRepository.create({
      title: '多仓规划', gitRepo: '/repo/root', gitRepos: ['/repo/root', '/repo/studio'],
    });
    await projectRepository.update(project.id, {
      deliveries: [
        { gitRepo: '/repo/root', branch: 'PMO-leg-root', status: 'active' },
        { gitRepo: '/repo/studio', branch: 'PMO-leg-studio', status: 'active' },
      ],
    });
    const wu = await createPlanWu({
      analysisTasks: ['实现存储层', '接热线'],
      analysisTaskDetails: [
        { title: '实现存储层', ac: ['存储单测通过'], leg: '/repo/studio', blockedBy: ['wu-dependency'] },
        { title: '接热线', ac: ['频道可回复'], leg: '/repo/root', blockedBy: [] },
      ],
      pmoId: project.id,
      pmoNumber: project.pmoNumber,
      workspaceRoot: '/repo/root',
    });
    emitStatus(wu, 'done');

    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 2);
    expect(ok).toBe(true);
    const children = (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id);
    expect(children.every(c => c.type === 'task')).toBe(true);
    expect(children.every(c => c.status === 'unassigned')).toBe(true);
    expect(children.every(c => c.reqId === 'REQ-0042')).toBe(true);
    const storageMeta = metaOf(children.find(c => c.scope === '实现存储层')!.metadata);
    const channelMeta = metaOf(children.find(c => c.scope === '接热线')!.metadata);
    expect(storageMeta).toMatchObject({
      ac: ['存储单测通过'], blockedBy: ['wu-dependency'],
      workspaceRoot: '/repo/studio', pmoBranch: 'PMO-leg-studio',
    });
    expect(channelMeta).toMatchObject({
      ac: ['频道可回复'], blockedBy: [],
      workspaceRoot: '/repo/root', pmoBranch: 'PMO-leg-root',
    });
    expect(storageMeta.pmoNumber).toBe(project.pmoNumber);

    const after = await wuService.getById(wu.id);
    expect(metaOf(after!.metadata).analysisTasksSpawnedAt).toBeTruthy();

    const msgOk = await waitFor(async () =>
      (await channelMessages()).some(m => m.content.includes('拆分 2 个任务')));
    expect(msgOk).toBe(true);
  });

  it('#701：同名 TASK 按位置保留各自 LEG/AC/依赖，对账补建不串腿', async () => {
    const project = await projectRepository.create({ title: '同名单任务', gitRepo: '/repo/root' });
    await projectRepository.update(project.id, {
      deliveries: [{ gitRepo: '/repo/root', branch: 'PMO-same-name', status: 'active' }],
    });
    const wu = await createPlanWu({
      analysisTasks: ['重复任务', '重复任务'],
      analysisTaskDetails: [
        { title: '重复任务', ac: ['第一条验收'], leg: '/repo/root', blockedBy: ['wu-1'] },
        { title: '重复任务', ac: ['第二条验收'], leg: '/repo/root', blockedBy: ['wu-2'] },
      ],
      pmoId: project.id,
    });
    emitStatus(wu, 'done');

    const ok = await waitFor(async () =>
      (await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length === 2);
    expect(ok).toBe(true);
    const children = (await (await workUnitSnapshotReader()).list())
      .filter(s => s.parentId === wu.id)
      .sort((a, b) => (metaOf(a.metadata).analysisTaskIndex ?? 0) - (metaOf(b.metadata).analysisTaskIndex ?? 0));
    expect(children.map(child => metaOf(child.metadata).ac)).toEqual([['第一条验收'], ['第二条验收']]);

    // 对账补建也不能把第二个同名 TASK 错认成第一条子 WU。
    await wuService.delete(children[1].id);
    const fresh = (await wuService.getById(wu.id))!;
    const missing = await handoff.listMissingSpawnScopes(fresh);
    expect(missing).toEqual(['重复任务']);
    const respawned = await handoff.respawnScopes(fresh, missing);
    expect(respawned.adoptedIds).toEqual([]);
    expect(respawned.createdIds).toHaveLength(1);
    expect(metaOf((await wuService.getById(respawned.createdIds[0]))!.metadata)).toMatchObject({
      ac: ['第二条验收'], blockedBy: ['wu-2'],
      workspaceRoot: '/repo/root', pmoBranch: 'PMO-same-name',
    });
  });

  it('#701：缺失、未知、重复/歧义 LEG 整批停止并澄清，零子 WU、零派生哨兵', async () => {
    const cases: Array<{ deliveries: DeliveryLeg[]; leg?: string }> = [
      { deliveries: [{ gitRepo: '/repo/root', branch: 'PMO-missing', status: 'active' }] },
      { deliveries: [{ gitRepo: '/repo/root', branch: 'PMO-unknown', status: 'active' }], leg: '/repo/unknown' },
      {
        deliveries: [
          { gitRepo: '/repo/root', branch: 'PMO-duplicate-a', status: 'active' },
          { gitRepo: '/repo/root', branch: 'PMO-duplicate-b', status: 'active' },
        ],
        leg: '/repo/root',
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const project = await projectRepository.create({ title: `非法腿 ${index}`, gitRepo: '/repo/root' });
      await projectRepository.update(project.id, { deliveries: testCase.deliveries });
      const wu = await createPlanWu({
        analysisTasks: ['不得派生'],
        analysisTaskDetails: [{
          title: '不得派生', ac: ['零派生'], blockedBy: [], ...(testCase.leg ? { leg: testCase.leg } : {}),
        }],
        pmoId: project.id,
      });
      emitStatus(wu, 'done');

      const clarified = await waitFor(async () =>
        (await channelMessages()).some(m => m.workUnitId === wu.id && m.content.includes('规划任务未派生')));
      expect(clarified).toBe(true);
      expect((await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id)).toEqual([]);
      const after = await wuService.getById(wu.id);
      expect(metaOf(after!.metadata).analysisTasksSpawnedAt).toBeUndefined();
    }
  });

  it('plan 无 TASK 拆分行：不派生，频道提示可手动转任务', async () => {
    const wu = await createPlanWu({});
    emitStatus(wu, 'done');

    const msgOk = await waitFor(async () =>
      (await channelMessages()).some(m => m.content.includes('未输出 TASK')));
    expect(msgOk).toBe(true);
    const snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.filter(s => s.parentId === wu.id).length).toBe(0);
  });
});

// #186（#167 决议，2026-08-16）：trigger 巡检单免确认直转 done / 带 TASK 走闸 + 提示投 Web 收件箱
describe('#186 trigger 巡检单收口（#167 决议 1/2）', () => {
  /** 建无频道 analysis WU（trigger 巡检单形态），并真实迁移到 in_review（persistSnapshot 自发事件） */
  async function createTriggerWuInReview(metadata: WorkUnitMetadata): Promise<WorkUnitData> {
    const wu = await wuService.create({
      type: 'analysis',
      scope: '定时巡检：知识库质量',
      channelId: null,
      status: 'active',
      metadata,
    });
    await wuService.transitionStatus(wu.id, 'in_review');
    return wu;
  }

  async function freshStatus(id: string): Promise<string | undefined> {
    return (await (await workUnitSnapshotReader()).list()).find(s => s.id === id)?.status;
  }

  it('决议 1：trigger + 无频道 + 无 TASK → 免确认直转 done（不过人闸、不留痕收件箱）', async () => {
    const wu = await createTriggerWuInReview({
      triggerId: 'knowledge-quality',
      triggerSource: 'trigger-registry',
      triggeredAt: new Date().toISOString(),
    });

    // 留痕写入在 reviewPassed 置 done 之后，waitFor 需连带等留痕落定，避免全量并行负载下的断言竞态
    const ok = await waitFor(async () => {
      const after = await wuService.getById(wu.id);
      return (await freshStatus(wu.id)) === 'done'
        && metaOf(after?.metadata ?? null).autoConfirmedBy === 'trigger-inspection-no-gate';
    });
    expect(ok).toBe(true);
    // 留痕：自动确认标记落档
    const after = await wuService.getById(wu.id);
    expect(metaOf(after!.metadata).autoConfirmedBy).toBe('trigger-inspection-no-gate');
    expect(metaOf(after!.metadata).autoConfirmedAt).toBeTruthy();
    // 不投收件箱、不派生子 WU
    expect(mockDispatch).not.toHaveBeenCalled();
    expect((await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length).toBe(0);
  });

  it('决议 1 边界：analysisTasks 为空数组/空白行 = 无 TASK → 同样直转 done', async () => {
    const wu = await createTriggerWuInReview({
      triggerId: 'session-knowledge-extraction',
      triggerSource: 'trigger-registry',
      analysisTasks: ['', '   '],
    });

    const ok = await waitFor(async () => (await freshStatus(wu.id)) === 'done');
    expect(ok).toBe(true);
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('决议 2：trigger + 无频道 + 带 TASK → 保留人闸（停 in_review），提示投 Web 收件箱', async () => {
    const wu = await createTriggerWuInReview({
      triggerId: 'knowledge-quality',
      triggerSource: 'trigger-registry',
      analysisTasks: ['修复失效知识条目'],
    });

    const ok = await waitFor(() => Promise.resolve(mockDispatch.mock.calls.length === 1));
    expect(ok).toBe(true);
    const alerts = mockDispatch.mock.calls[0][0] as Array<{ source: string; level: string; message: string; relatedTaskIds?: string[] }>;
    expect(alerts[0].source).toBe('analysis_confirm');
    expect(alerts[0].level).toBe('warning');
    expect(alerts[0].relatedTaskIds).toContain(wu.id);
    expect(alerts[0].message).toContain('通过');
    // 人闸保留：不自动 done、不派生
    await new Promise(r => setTimeout(r, 150));
    expect(await freshStatus(wu.id)).toBe('in_review');
    expect((await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === wu.id).length).toBe(0);
  });

  it('决议 2 边界：非 trigger 的无频道 analysis → 不直转，提示同样投收件箱（修 channelId=null 吞提示）', async () => {
    const wu = await wuService.create({
      type: 'analysis',
      scope: '手动创建的无频道分析',
      channelId: null,
      status: 'active',
      metadata: {},
    });
    await wuService.transitionStatus(wu.id, 'in_review');

    const ok = await waitFor(() => Promise.resolve(mockDispatch.mock.calls.length === 1));
    expect(ok).toBe(true);
    expect(await freshStatus(wu.id)).toBe('in_review');
  });

  it('M4 T11：告警 sink 未注册 → warn 一次 + 静默丢弃，人闸行为不受影响', async () => {
    registerMonitorAlertSink(null);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const wu = await wuService.create({
      type: 'analysis',
      scope: '未装配告警出口的无频道分析',
      channelId: null,
      status: 'active',
      metadata: {},
    });
    await wuService.transitionStatus(wu.id, 'in_review');
    await new Promise(r => setTimeout(r, 150));

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('MonitorAlertSink 未注册'));
    expect(await freshStatus(wu.id)).toBe('in_review');
    warn.mockRestore();
  });

  it('频道发起的 analysis（有 channelId）维持确认闸不变：频道提示、不直转、不投收件箱', async () => {
    const wu = await createAnalysisWu({
      triggerId: 'knowledge-quality', // 即便带 trigger 溯源，有频道即走频道闸
      triggerSource: 'trigger-registry',
      analysisTasks: ['任务一'],
    });
    emitStatus(wu, 'in_review');

    const ok = await waitFor(async () => (await channelMessages()).length === 1);
    expect(ok).toBe(true);
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(await freshStatus(wu.id)).not.toBe('done');
  });
});
