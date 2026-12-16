/**
 * WorkUnitCrudService（workunit-crud.ts）直接单测 —— 拆分后不经门面，直接打基类。
 *
 * 覆盖：snapshotToData/inputToSnapshot/patchSnapshot 转换边界、create 的
 * workunit.created 事件发布与默认值、createFromMessage、update/delete 路径、
 * claim/unclaim 与租约 timeoutAt（#178：固定 5min，废除按 type 默认）。
 *
 * 约定与 workunit-status-events.test.ts / waiting-input.test.ts 一致：
 * 真实 FileStore（tmpdir）+ 真实 Service 实例，不 mock。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { FileStore, eventBus } from '@dommaker/studio-shared';
import { workUnitSchema } from '@dommaker/studio-contract';
import type { ChannelMessageData } from '../../channels/persistence-types.js';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../persistence-types.js';
import {
  WorkUnitCrudService,
  snapshotToData,
  toWorkUnitWire,
  type WorkUnitData,
} from '../workunit-crud.js';
import { WU_LEASE_TTL_MS } from '../workunit.types.js';
import type { WorkUnitMetadata } from '../workunit.types.js';
import { getAgentStore, getChannelConfigStore, getChannelMessageStore, getWorkUnitStore, initStore } from '../../../core/store.js';

let tmpDir: string;
let fileStore: FileStore;
let service: WorkUnitCrudService;
let statusEvents: WorkUnitData[];
let statusHandler: (payload: { workunit: WorkUnitData }) => void;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workunit-crud-test-'));
  fileStore = initStore(tmpDir);
  service = new WorkUnitCrudService(fileStore);
  statusEvents = [];
  statusHandler = (payload) => { statusEvents.push(payload.workunit); };
  eventBus.subscribe('workunit.status_changed', statusHandler);
});

afterEach(() => {
  eventBus.unsubscribe('workunit.status_changed', statusHandler);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function readRunState(id: string): { revision: number; snapshot: WorkUnitSnapshot; outbox: Array<{ kind: string; processedAt?: string }> } | null {
  const file = path.join(tmpDir, 'workunits', 'runs', id, 'state.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : null;
}

async function findSnapshot(id: string): Promise<WorkUnitSnapshot | undefined> {
  const snapshots = await getWorkUnitStore().getIndex();
  return snapshots.find(s => s.id === id);
}

function makeSnapshot(overrides: Partial<WorkUnitSnapshot> = {}): WorkUnitSnapshot {
  return {
    id: 'wu-snap-1',
    parentId: null,
    type: 'task',
    scope: '快照转换',
    assigneeId: null,
    status: 'unassigned',
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: null,
    projectPath: null,
    reqId: null,
    metadata: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T01:00:00.000Z',
    claimedAt: null,
    completedAt: null,
    ...overrides,
  };
}

describe('#760 legacy workspaceId 删除', () => {
  it('snapshotToData 不把历史快照旧键映射进公开 DTO', () => {
    const snap = makeSnapshot();
    (snap as Record<string, unknown>).workspaceId = 'ws-legacy';

    expect(snapshotToData(snap)).not.toHaveProperty('workspaceId');
  });

  it('create 忽略运行时输入旧键，不写入新快照或公开 DTO', async () => {
    const input = { scope: '旧键建单', workspaceId: 'ws-legacy' };

    const wu = await service.create(input);

    expect(wu).not.toHaveProperty('workspaceId');
    expect(await findSnapshot(wu.id)).not.toHaveProperty('workspaceId');
  });

  it('update 忽略运行时输入旧键，不写回快照或公开 DTO', async () => {
    const wu = await service.create({ scope: '旧键更新' });
    const input = { workspaceId: 'ws-legacy' };

    const updated = await service.update(wu.id, input);

    expect(updated).not.toHaveProperty('workspaceId');
    expect(await findSnapshot(wu.id)).not.toHaveProperty('workspaceId');
  });
});

// ── snapshotToData ──

describe('snapshotToData 转换边界', () => {
  it('完整快照 → 字符串日期转 Date，字段逐一保留', () => {
    const snap = makeSnapshot({
      parentId: 'wu-parent',
      assigneeId: 'inst-1',
      status: 'active',
      failureType: 'timeout',
      retryCount: 2,
      timeoutAt: '2026-08-01T02:00:00.000Z',
      channelId: 'ch-1',
      projectPath: '/tmp/proj',
      reqId: 'REQ-0001',
      metadata: '{"priority":"high"}',
      claimedAt: '2026-08-01T01:30:00.000Z',
      completedAt: '2026-08-01T03:00:00.000Z',
    });

    const data = snapshotToData(snap);

    expect(data.id).toBe('wu-snap-1');
    expect(data.parentId).toBe('wu-parent');
    expect(data.type).toBe('task');
    expect(data.scope).toBe('快照转换');
    expect(data.assigneeId).toBe('inst-1');
    expect(data.status).toBe('active');
    expect(data.failureType).toBe('timeout');
    expect(data.retryCount).toBe(2);
    expect(data.channelId).toBe('ch-1');
    expect(data.projectPath).toBe('/tmp/proj');
    expect(data.reqId).toBe('REQ-0001');
    // metadata 原样透传（不解析）
    expect(data.metadata).toBe('{"priority":"high"}');
    // 日期字段 → Date 实例且值正确
    for (const key of ['timeoutAt', 'createdAt', 'updatedAt', 'claimedAt', 'completedAt'] as const) {
      expect(data[key]).toBeInstanceOf(Date);
    }
    expect(data.timeoutAt!.toISOString()).toBe('2026-08-01T02:00:00.000Z');
    expect(data.createdAt.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(data.updatedAt.toISOString()).toBe('2026-08-01T01:00:00.000Z');
    expect(data.claimedAt!.toISOString()).toBe('2026-08-01T01:30:00.000Z');
    expect(data.completedAt!.toISOString()).toBe('2026-08-01T03:00:00.000Z');
  });

  it('旧 metadata 投影为公开读模型，保留原始字段且不暴露内部执行状态', () => {
    const metadata = {
      title: '公开标题',
      stepCount: 4,
      progressLog: [{ step: 4, summary: '完成投影' }],
      worktreePath: '/workspace/task',
      sessionId: 'internal-session',
      waitingForInput: true,
      waitingQuestion: '选择哪个方案？',
      waitingSince: '2026-08-01T01:00:00.000Z',
      waitingReason: 'plan-ruling',
      waitingReminded: true,
      planRulings: [{ question: '存储选型？', suggestion: '文件存储' }],
      planDirections: {
        question: '采用哪个方向？',
        options: [{ name: '最小改动', summary: '复用现状', tradeoffs: '扩展有限', impact: '局部', recommended: true }],
      },
    };
    const data = snapshotToData(makeSnapshot({ metadata: JSON.stringify(metadata) }));

    expect(data.task).toEqual({ title: '公开标题', pmoId: null, fogId: null });
    expect(data.execution).toMatchObject({
      stepCount: 4,
      progressLog: metadata.progressLog,
      hasWorktree: true,
    });
    expect(data.execution).not.toHaveProperty('worktreePath');
    expect(data.execution).not.toHaveProperty('sessionId');
    expect(data.waiting).toEqual({
      waitingForInput: true,
      waitingQuestion: '选择哪个方案？',
      waitingSince: '2026-08-01T01:00:00.000Z',
      waitingReason: 'plan-ruling',
      planRulings: metadata.planRulings,
      planDirections: metadata.planDirections,
    });
    expect(data.metadata).toBe(JSON.stringify(metadata));
    expect(workUnitSchema.parse(toWorkUnitWire(data))).toMatchObject({
      task: { title: '公开标题' },
      execution: { stepCount: 4, hasWorktree: true },
      waiting: { waitingQuestion: '选择哪个方案？' },
    });
  });

  it('typed 分区优先于旧 metadata，坏 JSON 回退为安全空读模型', () => {
    const data = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({ title: '旧标题', stepCount: 2, waitingForInput: true, waitingQuestion: '旧问题' }),
      execution: { stepCount: 6, worktreePath: '' },
      wait: { waitingForInput: false, waitingQuestion: '新问题' },
    }));

    expect(data.task).toEqual({ title: '旧标题', pmoId: null, fogId: null });
    expect(data.execution).toMatchObject({ stepCount: 6, hasWorktree: false });
    expect(data.waiting).toEqual({ waitingForInput: false, waitingQuestion: '新问题' });

    const malformed = snapshotToData(makeSnapshot({ metadata: '{broken' }));
    expect(malformed.task).toEqual({ title: '快照转换', pmoId: null, fogId: null });
    expect(malformed.waiting).toEqual({ waitingForInput: false });
    expect(malformed.execution).toBeUndefined();
    expect(workUnitSchema.parse(toWorkUnitWire(malformed))).toMatchObject({
      task: { title: '快照转换' },
      waiting: { waitingForInput: false },
    });
  });

  it('空值边界：可空日期 null → null；缺省 reqId（旧快照）→ null', () => {
    const snap = makeSnapshot();
    delete (snap as Record<string, unknown>).reqId;

    const data = snapshotToData(snap);

    expect(data.timeoutAt).toBeNull();
    expect(data.claimedAt).toBeNull();
    expect(data.completedAt).toBeNull();
    expect(data.reqId).toBeNull();
    expect(data.metadata).toBeNull();
  });
});

// ── snapshotToData M2-B1：Web 剩余消费者的公开读模型投影 ──

describe('snapshotToData M2-B1 公开读模型投影', () => {
  it('task.ac/blockedBy/pmoId/fogId 从旧 metadata 投影（坏条目过滤），坏 JSON 回退空值', () => {
    const data = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({
        title: '任务',
        ac: ['单测通过', 42],
        blockedBy: ['wu-0', null],
        pmoId: 'PMO-1',
        fogId: 'fog-1',
      }),
    }));

    expect(data.task).toEqual({
      title: '任务',
      ac: ['单测通过'],
      blockedBy: ['wu-0'],
      pmoId: 'PMO-1',
      fogId: 'fog-1',
    });

    const malformed = snapshotToData(makeSnapshot({ metadata: '{broken' }));
    expect(malformed.task).toEqual({ title: '快照转换', pmoId: null, fogId: null });
  });

  it('approval：attestations/selfReview 投影，typed approval 分区优先于旧 metadata，无证据省略', () => {
    const l1 = { verdict: 'approved', by: 'dev', at: '2026-08-01T00:00:00.000Z', kind: 'verify' };
    const legacy = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({ attestations: { l1 }, selfReview: true }),
    }));
    expect(legacy.approval).toEqual({ attestations: { l1 }, selfReview: true });

    const l2 = { verdict: 'approved', by: 'reviewer', at: '2026-08-01T01:00:00.000Z', kind: 'agent-review', selfReview: true };
    const typed = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({ attestations: { l1: { ...l1, verdict: 'rejected', by: 'old' } }, selfReview: false }),
      approval: { attestations: { l2 } },
    }));
    expect(typed.approval).toEqual({ attestations: { l2 } });

    const malformed = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({ attestations: { l1: { verdict: 'maybe' } }, selfReview: 'yes' }),
    }));
    expect(malformed.approval).toBeUndefined();

    expect(snapshotToData(makeSnapshot({ metadata: JSON.stringify({ title: 'x' }) })).approval).toBeUndefined();
    expect(snapshotToData(makeSnapshot({ metadata: '{broken' })).approval).toBeUndefined();
  });

  it('delivery：mergeIntent/mergeReceipt 投影，typed delivery 分区优先，畸形数据省略', () => {
    const intent = {
      id: 'merge-1', state: 'queued', requestedAt: '2026-08-01T00:00:00.000Z',
      sourceBranch: 'task/wu-1', targetBranch: 'main',
    };
    const receipt = {
      id: 'receipt-1', merged: true, mergedAt: '2026-08-01T01:00:00.000Z',
      mergeCommit: 'abc123', targetBranch: 'main',
      verification: { status: 'passed', ran: ['pnpm test'] },
    };
    const legacy = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({ mergeIntent: intent, mergeReceipt: receipt }),
    }));
    expect(legacy.delivery).toEqual({ mergeStage: 'succeeded', mergeIntent: { ...intent, state: 'succeeded' }, mergeReceipt: receipt });

    const typed = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({ mergeIntent: { ...intent, id: 'old', state: 'failed' } }),
      delivery: { mergeIntent: intent },
    }));
    expect(typed.delivery).toEqual({ mergeStage: 'queued', mergeIntent: intent });

    const malformed = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({ mergeIntent: { state: 'bogus' }, mergeReceipt: { merged: 'yes' } }),
    }));
    expect(malformed.delivery).toBeUndefined();
    expect(snapshotToData(makeSnapshot()).delivery).toBeUndefined();
    expect(workUnitSchema.parse(toWorkUnitWire(legacy))).toMatchObject({
      delivery: { mergeStage: 'succeeded', mergeIntent: { state: 'succeeded' }, mergeReceipt: { merged: true } },
    });
  });

  it('analysis：分析域字段投影，畸形条目过滤，坏 JSON 安全省略', () => {
    const data = snapshotToData(makeSnapshot({
      metadata: JSON.stringify({
        opportunities: [
          { id: 'opp-1', problem: '重复代码', suggestion: '抽取函数', status: 'pending' },
          { problem: '缺 id' },
          'junk',
        ],
        analysisTasks: ['任务A', 42, '任务B'],
        analysisTaskDetails: [
          { title: '任务A', ac: ['ac1', 7], blockedBy: ['wu-0'] },
          { ac: ['缺标题'] },
        ],
        analysisFog: ['问题1', 42],
        analysisDestination: '三仓联动',
        specTasks: [{ title: '物化', ac: [], blockedBy: [], leg: '/repo/api' }],
        decisionSuggestion: '选型用 SQLite',
      }),
    }));

    expect(data.analysis).toEqual({
      opportunities: [{ id: 'opp-1', problem: '重复代码', suggestion: '抽取函数', status: 'pending' }],
      analysisTasks: ['任务A', '任务B'],
      analysisTaskDetails: [{ title: '任务A', ac: ['ac1'], blockedBy: ['wu-0'] }],
      analysisFog: ['问题1'],
      analysisDestination: '三仓联动',
      specTasks: [{ title: '物化', ac: [], blockedBy: [], leg: '/repo/api' }],
      decisionSuggestion: '选型用 SQLite',
    });

    expect(snapshotToData(makeSnapshot({ metadata: '{broken' })).analysis).toBeUndefined();
    expect(snapshotToData(makeSnapshot({ metadata: null })).analysis).toBeUndefined();
  });

  it('execution.staleSleeping：unassigned 且 staleGuardBlockedAt===updatedAt 为 true，复活/非 unassigned 为 false', () => {
    const sleeping = snapshotToData(makeSnapshot({
      status: 'unassigned',
      metadata: JSON.stringify({ staleGuardBlockedAt: '2026-08-01T01:00:00.000Z' }),
    }));
    expect(sleeping.execution).toBeDefined();
    expect(sleeping.execution!.staleSleeping).toBe(true);
    expect(sleeping.execution).not.toHaveProperty('worktreePath');
    expect(sleeping.execution).not.toHaveProperty('staleGuardBlockedAt');

    const revived = snapshotToData(makeSnapshot({
      status: 'unassigned',
      updatedAt: '2026-08-01T02:00:00.000Z',
      metadata: JSON.stringify({ staleGuardBlockedAt: '2026-08-01T01:00:00.000Z' }),
    }));
    expect(revived.execution ?? { staleSleeping: false }).toMatchObject({ staleSleeping: false });
    expect(revived.execution).toBeUndefined();

    const active = snapshotToData(makeSnapshot({
      status: 'active',
      metadata: JSON.stringify({ staleGuardBlockedAt: '2026-08-01T01:00:00.000Z' }),
    }));
    expect(active.execution ?? { staleSleeping: false }).toMatchObject({ staleSleeping: false });
    expect(active.execution).toBeUndefined();
    expect(workUnitSchema.parse(toWorkUnitWire(sleeping))).toMatchObject({
      execution: { staleSleeping: true },
    });
  });
});

// ── create（inputToSnapshot 边界 + 事件发布）──

describe('create', () => {
  it('仅传 scope → 默认值：type=task、status=pending（#126 待确认门）、retryCount=0、可空字段全 null', async () => {
    const wu = await service.create({ scope: '最小输入' });

    expect(wu.id).toBeTruthy();
    expect(wu.type).toBe('task');
    expect(wu.scope).toBe('最小输入');
    // #126：feature/task/spec 未显式 status 默认落 pending（待确认人工门），不再是 unassigned
    expect(wu.status).toBe('pending');
    expect(wu.retryCount).toBe(0);
    expect(wu.assigneeId).toBeNull();
    expect(wu.parentId).toBeNull();
    expect(wu.channelId).toBeNull();
    expect(wu.projectPath).toBeNull();
    expect(wu.reqId).toBeNull();
    expect(wu.failureType).toBeNull();
    expect(wu.timeoutAt).toBeNull();
    expect(wu.claimedAt).toBeNull();
    expect(wu.completedAt).toBeNull();
    expect(wu.metadata).toBeNull();
    expect(wu.createdAt).toBeInstanceOf(Date);
    expect(wu.updatedAt).toBeInstanceOf(Date);
    expect(wu.createdAt.getTime()).toBe(wu.updatedAt.getTime());
  });

  it('全字段输入 → 落盘为 ISO 字符串快照，返回 Date 字段与 JSON metadata', async () => {
    const timeoutAt = new Date('2026-08-10T00:00:00.000Z');
    const completedAt = new Date('2026-08-11T00:00:00.000Z');
    const wu = await service.create({
      type: 'bug',
      scope: '修复崩溃',
      assigneeId: 'inst-1',
      status: 'active',
      channelId: 'ch-1',
      parentId: 'wu-parent',
      projectPath: '/tmp/proj',
      reqId: 'REQ-0042',
      failureType: 'crash',
      retryCount: 3,
      timeoutAt,
      completedAt,
      metadata: { priority: 'critical' },
    });

    expect(wu.type).toBe('bug');
    expect(wu.status).toBe('active');
    expect(wu.assigneeId).toBe('inst-1');
    expect(wu.parentId).toBe('wu-parent');
    expect(wu.reqId).toBe('REQ-0042');
    expect(wu.failureType).toBe('crash');
    expect(wu.retryCount).toBe(3);
    expect(wu.timeoutAt!.toISOString()).toBe(timeoutAt.toISOString());
    expect(wu.completedAt!.toISOString()).toBe(completedAt.toISOString());
    expect(JSON.parse(wu.metadata!)).toEqual({ priority: 'critical' });

    // 落盘快照是 WorkUnitSnapshot（字符串日期）
    const snap = (await findSnapshot(wu.id))!;
    expect(snap.timeoutAt).toBe(timeoutAt.toISOString());
    expect(snap.completedAt).toBe(completedAt.toISOString());
    expect(snap.claimedAt).toBeNull();
    expect(snap.metadata).toBe('{"priority":"critical"}');
  });

  it('追加 created 事件到事件流 + 写 index 快照 + 发布 workunit.created（payload 为 Date 化数据）', async () => {
    const created: WorkUnitData[] = [];
    const handler = (payload: { workunit: WorkUnitData }) => { created.push(payload.workunit); };
    eventBus.subscribe('workunit.created', handler);
    try {
      const wu = await service.create({ scope: '事件验证', type: 'task', channelId: 'ch-1', status: 'unassigned' }); // #126：task 默认落 pending，本用例断言快照 unassigned，显式置 status

      // v12 单文件 state.json（不再写 events.jsonl）；M1 起 ack 把已处理 activity 搬移出 outbox 进 activities.jsonl
      const state = readRunState(wu.id);
      expect(state?.snapshot.scope).toBe('事件验证');
      expect(state?.outbox.some(entry => entry.kind === 'workunit.created' && !entry.processedAt)).toBe(false);
      expect(state?.history?.activities?.count ?? 0).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(path.join(tmpDir, 'workunits', 'events.jsonl'))).toBe(false);

      // index 快照
      const snap = await findSnapshot(wu.id);
      expect(snap).toBeDefined();
      expect(snap!.status).toBe('unassigned');

      // eventBus 发布
      expect(created).toHaveLength(1);
      expect(created[0].id).toBe(wu.id);
      expect(created[0].createdAt).toBeInstanceOf(Date);
    } finally {
      eventBus.unsubscribe('workunit.created', handler);
    }
  });

  it('workunit.created 订阅者抛错不阻断 create（best-effort 发布）', async () => {
    const throwing = () => { throw new Error('subscriber boom'); };
    eventBus.subscribe('workunit.created', throwing);
    try {
      const wu = await service.create({ scope: '订阅者爆炸' });
      expect(wu.id).toBeTruthy();
      expect(await findSnapshot(wu.id)).toBeDefined();
    } finally {
      eventBus.unsubscribe('workunit.created', throwing);
    }
  });

  it('#464：落 pending（待确认人闸）且带频道 → 频道发「待确认」系统消息（milestone：atHuman + 挂 WU）', async () => {
    const now = new Date().toISOString();
    await getChannelConfigStore().create({
      id: 'ch-pending', name: '#pending', type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: now, updatedAt: now,
    });

    const wu = await service.create({ type: 'feature', scope: '待确认出声', channelId: 'ch-pending' });
    expect(wu.status).toBe('pending');

    const msgs = await getChannelMessageStore().queryMessages('ch-pending', { workUnitId: wu.id });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].authorType).toBe('agent');
    expect(msgs[0].content).toContain('待确认');
    expect(JSON.parse(msgs[0].meta ?? '{}').atHuman).toBe(true);
  });

  it('#464：显式 status=unassigned → 不发待确认消息；pending 但无频道 → 不发声不报错', async () => {
    const now = new Date().toISOString();
    await getChannelConfigStore().create({
      id: 'ch-unassigned', name: '#unassigned', type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: now, updatedAt: now,
    });

    const wu = await service.create({ type: 'task', scope: '直接派工', channelId: 'ch-unassigned', status: 'unassigned' });
    expect(await getChannelMessageStore().queryMessages('ch-unassigned', { workUnitId: wu.id })).toHaveLength(0);

    const noChannel = await service.create({ type: 'task', scope: '无频道 pending' });
    expect(noChannel.status).toBe('pending'); // 不抛错即通过（postWuSystemMessage 无频道守卫）
  });

  it('type=feature + 频道无 defaultPipeline → 不展开子 WU', async () => {
    const now = new Date().toISOString();
    await getChannelConfigStore().create({
      id: 'ch-no-pipeline', name: '#no-pipeline', type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: now, updatedAt: now,
    });

    await service.create({ type: 'feature', scope: '特性', channelId: 'ch-no-pipeline' });

    const all = await getWorkUnitStore().getIndex();
    expect(all).toHaveLength(1);
    expect(all[0].type).toBe('feature');
  });
});

// ── createFromMessage ──

describe('#402 创建期父戳继承', () => {
  it('带 parentId 且显式 metadata 无归因戳 → 从父 WU 继承 canonical pmoId', async () => {
    const parent = await service.create({ scope: '父单', metadata: { pmoId: 'proj-1' } });
    const child = await service.create({ scope: '子单', parentId: parent.id, metadata: { title: 'x' } });
    const snap = await findSnapshot(child.id);
    expect(JSON.parse(snap!.metadata!)).toMatchObject({ title: 'x', pmoId: 'proj-1' });
  });

  it('显式 pmoId 优先，不被父戳覆盖', async () => {
    const parent = await service.create({ scope: '父单', metadata: { pmoId: 'proj-1' } });
    const child = await service.create({ scope: '子单', parentId: parent.id, metadata: { pmoId: 'proj-2' } });
    const snap = await findSnapshot(child.id);
    expect(JSON.parse(snap!.metadata!).pmoId).toBe('proj-2');
  });

  it('父无归因戳 → 不加 pmoId；无 parentId → 不加 pmoId', async () => {
    const parent = await service.create({ scope: '父单' });
    const child = await service.create({ scope: '子单', parentId: parent.id });
    expect((await findSnapshot(child.id))!.metadata).toBeNull();
    const loose = await service.create({ scope: '散单', metadata: { title: 'x' } });
    expect(JSON.parse((await findSnapshot(loose.id))!.metadata!)).not.toHaveProperty('pmoId');
  });

  it('createGuarded 同样继承（guard 通过时）', async () => {
    const parent = await service.create({ scope: '父单', metadata: { pmoId: 'proj-1' } });
    const child = await service.createGuarded({ scope: '子单', parentId: parent.id }, () => true);
    const snap = await findSnapshot(child!.id);
    expect(JSON.parse(snap!.metadata!)).toMatchObject({ pmoId: 'proj-1' });
  });

  it('悬挂 parentId（父不存在）→ 正常建单，不继承', async () => {
    const child = await service.create({ scope: '子单', parentId: 'wu-missing' });
    expect(child.id).toBeTruthy();
    expect((await findSnapshot(child.id))!.metadata).toBeNull();
  });
});

describe('createFromMessage', () => {
  async function seedMessage(
    content: string,
    workUnitId: string | null = null,
    createdAt?: string,
  ): Promise<ChannelMessageData> {
    const msg: ChannelMessageData = {
      id: randomUUID(), channelId: 'ch-msg', workUnitId,
      authorType: 'human', agentName: null,
      content, replyToId: null, meta: '{}',
      createdAt: createdAt ?? new Date().toISOString(),
    };
    await getChannelMessageStore().appendMessage('ch-msg', msg);
    return msg;
  }

  it('消息不存在 → 抛 Message not found', async () => {
    await expect(service.createFromMessage('msg-missing')).rejects.toThrow('Message msg-missing not found');
  });

  it('消息已关联 WorkUnit → 抛 already linked', async () => {
    const msg = await seedMessage('已转换', 'wu-existing');
    await expect(service.createFromMessage(msg.id)).rejects.toThrow(
      'Message already linked to WorkUnit wu-existing',
    );
  });

  it('成功：scope=消息内容、metadata 落 sourceMessageId/creationMode、消息回写 workUnitId', async () => {
    const msg = await seedMessage('修一下登录页样式');

    const wu = await service.createFromMessage(msg.id, { type: 'bug', metadata: { priority: 'low' } });

    expect(wu.scope).toBe('修一下登录页样式');
    expect(wu.type).toBe('bug');
    expect(wu.channelId).toBe('ch-msg');
    const meta = JSON.parse(wu.metadata!) as WorkUnitMetadata;
    expect(meta.sourceMessageId).toBe(msg.id);
    expect(meta.creationMode).toBe('from-message');
    expect(meta.priority).toBe('low');

    const found = await getChannelMessageStore().getMessageById(msg.id);
    expect(found!.message.workUnitId).toBe(wu.id);
  });

  it('超长消息内容截断到 500 字符作为 scope', async () => {
    const msg = await seedMessage('x'.repeat(600));

    const wu = await service.createFromMessage(msg.id);

    expect(wu.scope).toHaveLength(500);
    expect(wu.scope).toBe('x'.repeat(500));
  });

  it('关联后新版本消息 createdAt 保持原诞生时刻，不被 bump（#332）', async () => {
    const originalCreatedAt = '2026-08-01T00:00:00.000Z';
    const msg = await seedMessage('历史消息', null, originalCreatedAt);

    await service.createFromMessage(msg.id);

    const found = await getChannelMessageStore().getMessageById(msg.id);
    expect(found!.message.createdAt).toBe(originalCreatedAt);
  });

  it('关联后发布 channel.message_updated（eventBus + SSE 双发，负载挂全量 shaped body，#333）', async () => {
    const msg = await seedMessage('关联我');

    const events: unknown[] = [];
    const sseEnvelopes: { data: Record<string, any> }[] = [];
    const updatedHandler = (p: unknown) => { events.push(p); };
    const sseHandler = (e: { event_type: string; data: Record<string, any> }) => {
      if (e.event_type === 'channel.message_updated') sseEnvelopes.push(e);
    };
    eventBus.subscribe('channel.message_updated', updatedHandler);
    eventBus.subscribe('events', sseHandler);
    try {
      const wu = await service.createFromMessage(msg.id);

      expect(events).toHaveLength(1);
      const p = events[0] as Record<string, any>;
      expect(p.channelId).toBe('ch-msg');
      expect(p.messageId).toBe(msg.id);
      expect(p.message.workUnitId).toBe(wu.id);

      expect(sseEnvelopes).toHaveLength(1);
      expect(sseEnvelopes[0].data.messageId).toBe(msg.id);
      expect(sseEnvelopes[0].data.message.workUnitId).toBe(wu.id);
    } finally {
      eventBus.unsubscribe('channel.message_updated', updatedHandler);
      eventBus.unsubscribe('events', sseHandler);
    }
  });
});

// ── update（patchSnapshot 边界）──

describe('update', () => {
  it('WorkUnit 不存在 → 抛 WorkUnit not found', async () => {
    await expect(service.update('wu-missing', { scope: 'x' })).rejects.toThrow('WorkUnit not found: wu-missing');
  });

  it('部分更新：只改传入字段，其余保持不变，updatedAt 前进', async () => {
    const wu = await service.create({
      scope: '旧 scope', type: 'bug', assigneeId: 'inst-1', channelId: 'ch-1',
      retryCount: 2, metadata: { priority: 'low' },
    });
    await new Promise(r => setTimeout(r, 10));

    const updated = await service.update(wu.id, { scope: '新 scope' });

    expect(updated.scope).toBe('新 scope');
    expect(updated.type).toBe('bug');
    expect(updated.assigneeId).toBe('inst-1');
    expect(updated.channelId).toBe('ch-1');
    expect(updated.retryCount).toBe(2);
    expect(JSON.parse(updated.metadata!)).toEqual({ priority: 'low' });
    expect(updated.updatedAt.getTime()).toBeGreaterThan(wu.createdAt.getTime());

    // v12 state.json 提交推进 revision 与业务快照
    expect(readRunState(wu.id)?.snapshot.scope).toBe('新 scope');
    expect(readRunState(wu.id)!.revision).toBeGreaterThan(1);
  });

  it('显式 null 清空可空字段；undefined 不动既有值', async () => {
    const timeoutAt = new Date('2026-08-10T00:00:00.000Z');
    const wu = await service.create({
      scope: '清空验证', assigneeId: 'inst-1', channelId: 'ch-1', timeoutAt,
    });

    // undefined：不动
    const untouched = await service.update(wu.id, {});
    expect(untouched.assigneeId).toBe('inst-1');
    expect(untouched.channelId).toBe('ch-1');
    expect(untouched.timeoutAt!.toISOString()).toBe(timeoutAt.toISOString());

    // 显式 null：清空
    const cleared = await service.update(wu.id, { assigneeId: null, channelId: null, timeoutAt: null });
    expect(cleared.assigneeId).toBeNull();
    expect(cleared.channelId).toBeNull();
    expect(cleared.timeoutAt).toBeNull();
  });

  it('metadata 整体替换为 JSON 字符串', async () => {
    const wu = await service.create({ scope: 'metadata 替换', metadata: { priority: 'low', files: ['a.ts'] } });

    const updated = await service.update(wu.id, { metadata: { priority: 'high' } });

    expect(JSON.parse(updated.metadata!)).toEqual({ priority: 'high' });
    const snap = (await findSnapshot(wu.id))!;
    expect(snap.metadata).toBe('{"priority":"high"}');
  });

  it('显式 assigneeId: null 连带清 assigneeRoleId 快照；未传 assigneeId 不动', async () => {
    const wu = await service.create({ scope: '快照一致性', status: 'unassigned' }); // #126：task 默认落 pending，显式置 unassigned
    // 绕过 claim 直接落快照字段（patchSnapshot 一致性规则的隔离验证）
    const snap = (await findSnapshot(wu.id))!;
    await getWorkUnitStore().upsertSnapshot({ ...snap, assigneeId: 'inst-1', assigneeRoleId: 'role-coder' });

    // 未传 assigneeId：快照字段保持
    const untouched = await service.update(wu.id, { scope: '改标题' });
    expect(untouched.assigneeRoleId).toBe('role-coder');

    // 显式释放：连带清空，不留悬空旧 roleId
    const cleared = await service.update(wu.id, { assigneeId: null });
    expect(cleared.assigneeId).toBeNull();
    expect(cleared.assigneeRoleId).toBeNull();
  });
});

// ── updateMetadata 增量合并（#554，ADR 2026-09-15 决策 1/6 语义口）──

describe('updateMetadata', () => {
  it('patch 浅并入既有 metadata：既有键保留、同名键被 patch 覆盖，返回更新后 WorkUnitData', async () => {
    const wu = await service.create({
      scope: 'metadata 增量', metadata: { priority: 'low', description: 'stuck' },
    });
    await new Promise(r => setTimeout(r, 10));

    const updated = await service.updateMetadata(wu.id, { priority: 'high', tag: 'x' });

    expect(updated).not.toBeNull();
    expect(JSON.parse(updated!.metadata!)).toEqual({
      priority: 'high',     // 同名键被 patch 覆盖
      description: 'stuck', // 既有键保留（不整写覆盖）
      tag: 'x',             // 新键并入
    });
    // state.json 落盘值一致 + revision 前进 + updatedAt 前进
    const snap = (await findSnapshot(wu.id))!;
    expect(JSON.parse(snap.metadata!)).toEqual({ priority: 'high', description: 'stuck', tag: 'x' });
    expect(readRunState(wu.id)!.revision).toBeGreaterThan(1);
    expect(updated!.updatedAt.getTime()).toBeGreaterThan(wu.createdAt.getTime());
  });

  it.each([
    ['waitingForInput', { waitingForInput: false }],
    ['mergeReceipt', { mergeReceipt: { id: 'm', merged: true } }],
    ['attestations', { attestations: { l1: { verdict: 'approved' } } }],
    ['stepCount', { stepCount: 3 }],
    ['resumeAfterRetry', { resumeAfterRetry: true }],
    ['blockReason', { blockReason: undefined }],
  ])('开放 updateMetadata / update 拒绝领域键 %s（含变量与 undefined 清除）', async (_label, domainPatch) => {
    const wu = await service.create({ scope: '领域键拒绝', status: 'unassigned' });
    const patch = domainPatch as Parameters<typeof service.updateMetadata>[1];
    await expect(service.updateMetadata(wu.id, patch)).rejects.toThrow(/domain state keys/);
    await expect(service.update(wu.id, { metadata: patch })).rejects.toThrow(/domain state keys/);
    const snap = (await findSnapshot(wu.id))!;
    expect(snap.metadata).toBeNull();
    expect(snap.execution).toBeUndefined();
    expect(snap.wait).toBeUndefined();
    expect(snap.approval).toBeUndefined();
    expect(snap.delivery).toBeUndefined();
  });

  it('metadata 为 null / 损坏 JSON 时按 {} 起评并入（FileStore 原语口径透传）', async () => {
    const wu = await service.create({ scope: '空 metadata' });

    const updated = await service.updateMetadata(wu.id, { tag: 'x' });

    expect(JSON.parse(updated!.metadata!)).toEqual({ tag: 'x' });
  });

  it('WorkUnit 不存在 → 返回 null（不抛错、不生成 state.json）', async () => {
    const result = await service.updateMetadata('wu-missing', { tag: 'x' });

    expect(result).toBeNull();
    expect(readRunState('wu-missing')).toBeNull();
  });
});

// ── delete ──

describe('delete', () => {
  it('WorkUnit 不存在 → 抛 WorkUnit not found', async () => {
    await expect(service.delete('wu-missing')).rejects.toThrow('WorkUnit not found: wu-missing');
  });

  it('成功：内存索引与 runs/<runId>/state.json 同步移除', async () => {
    const wu = await service.create({ scope: '待删除' });

    await service.delete(wu.id);

    expect(await findSnapshot(wu.id)).toBeUndefined();
    expect(readRunState(wu.id)).toBeNull();
  });

  it('发布 workunit:removed（负载 id + channelId）并移除 state.json', async () => {
    const removed: Array<{ id: string; channelId: string | null }> = [];
    const removedHandler = (payload: { id: string; channelId: string | null }) => { removed.push(payload); };
    eventBus.subscribe('workunit:removed', removedHandler);
    try {
      const wu = await service.create({ scope: 'TTL 待删', channelId: 'ch-1' });

      await service.delete(wu.id, { reason: 'TTL: WorkUnit older than 90 days' });

      expect(readRunState(wu.id)).toBeNull();
      expect(removed).toEqual([{ id: wu.id, channelId: 'ch-1' }]);
    } finally {
      eventBus.unsubscribe('workunit:removed', removedHandler);
    }
  });

  it('缺省 reason：workunit:removed 仍发（channelId 缺省 null 透传）', async () => {
    const removed: Array<{ id: string; channelId: string | null }> = [];
    const removedHandler = (payload: { id: string; channelId: string | null }) => { removed.push(payload); };
    eventBus.subscribe('workunit:removed', removedHandler);
    try {
      const wu = await service.create({ scope: '无原因删除' });

      await service.delete(wu.id);

      expect(readRunState(wu.id)).toBeNull();
      expect(removed).toEqual([{ id: wu.id, channelId: null }]);
    } finally {
      eventBus.unsubscribe('workunit:removed', removedHandler);
    }
  });
});

// ── claim / unclaim（#178：固定 5min 租约 timeoutAt）──

describe('claim', () => {
  it('WorkUnit 不存在 → 抛 WorkUnit not found', async () => {
    await expect(service.claim('wu-missing', 'inst-1')).rejects.toThrow('WorkUnit not found');
  });

  it('非 unassigned 状态 → 抛 Claim failed', async () => {
    const wu = await service.create({ scope: '已被认领', status: 'active', assigneeId: 'inst-1' });
    await expect(service.claim(wu.id, 'inst-2')).rejects.toThrow('Claim failed');
  });

  it('B6：mention 指名 WU（assigneeId=profile id）→ 无实例身份的他人认领被拒，指名不被改写', async () => {
    const wu = await service.create({ scope: '指名单', status: 'unassigned', assigneeId: 'profile-x' });

    await expect(service.claim(wu.id, 'user-human')).rejects.toThrow('Claim failed: already assigned to profile-x');

    const snap = await findSnapshot(wu.id);
    expect(snap!.status).toBe('unassigned');
    expect(snap!.assigneeId).toBe('profile-x');
  });

  it('B6：被指名 profile 的运行实例认领放行（roleId 匹配），assigneeRoleId 快照落盘', async () => {
    const wu = await service.create({ scope: '指名单', status: 'unassigned', assigneeId: 'profile-x' });
    await getAgentStore().createState('inst-x', {
      id: 'inst-x', roleId: 'profile-x', sessionId: null, status: 'active',
      currentWorkUnitId: null, startedAt: new Date().toISOString(), terminatedAt: null,
      lastHeartbeat: null, metadata: null,
    });

    const claimed = await service.claim(wu.id, 'inst-x');

    expect(claimed.status).toBe('active');
    // M5-1：assigneeId 只写角色别名，实例归属写独立字段
    expect(claimed.assigneeId).toBe('profile-x');
    expect(claimed.assigneeRoleId).toBe('profile-x');
    expect(claimed.assigneeInstanceId).toBe('inst-x');
  });

  it('B6：认领方 id 与指名 id 相同 → 放行（REST 显式 agentId 旧契约）', async () => {
    const wu = await service.create({ scope: '指名单', status: 'unassigned', assigneeId: 'agent-1' });

    const claimed = await service.claim(wu.id, 'agent-1');

    expect(claimed.status).toBe('active');
    expect(claimed.assigneeId).toBe('agent-1');
  });

  it('成功：active + assigneeId + claimedAt，写固定 5min 租约 timeoutAt，发 status_changed', async () => {
    const before = Date.now();
    const wu = await service.create({ scope: '认领任务', type: 'review', channelId: 'ch-1' });

    const claimed = await service.claim(wu.id, 'inst-1');

    expect(claimed.status).toBe('active');
    expect(claimed.assigneeId).toBe('inst-1');
    expect(claimed.claimedAt).toBeInstanceOf(Date);
    // #178（#63 决议 1）：租约 TTL 单一固定值 5min，与 type 无关
    const deltaMs = claimed.timeoutAt!.getTime() - before;
    expect(deltaMs).toBeGreaterThanOrEqual(WU_LEASE_TTL_MS);
    expect(deltaMs).toBeLessThanOrEqual(WU_LEASE_TTL_MS + 60_000);

    const evt = statusEvents.find(e => e.id === wu.id && e.status === 'active');
    expect(evt).toBeDefined();
    expect(evt!.assigneeId).toBe('inst-1');
  });

  it('未知 type → 同样 5min 租约（无按 type 分档）', async () => {
    const before = Date.now();
    const wu = await service.create({ scope: '未知类型', type: 'spike', channelId: 'ch-1' });

    const claimed = await service.claim(wu.id, 'inst-1');

    const deltaMs = claimed.timeoutAt!.getTime() - before;
    expect(deltaMs).toBeGreaterThanOrEqual(WU_LEASE_TTL_MS);
    expect(deltaMs).toBeLessThanOrEqual(WU_LEASE_TTL_MS + 60_000);
  });

  it('metadata.timeoutAt 显式值不再优先（#178：租约 TTL 单一固定值）', async () => {
    const before = Date.now();
    const explicit = '2026-09-01T00:00:00.000Z';
    const wu = await service.create({
      scope: '显式超时', type: 'task', channelId: 'ch-1',
      status: 'unassigned', // #126：task 默认落 pending（不可认领），显式置 unassigned
      metadata: { timeoutAt: explicit },
    });

    const claimed = await service.claim(wu.id, 'inst-1');

    expect(claimed.timeoutAt!.toISOString()).not.toBe(explicit);
    const deltaMs = claimed.timeoutAt!.getTime() - before;
    expect(deltaMs).toBeGreaterThanOrEqual(WU_LEASE_TTL_MS);
    expect(deltaMs).toBeLessThanOrEqual(WU_LEASE_TTL_MS + 60_000);
  });

  it('metadata.timeoutAt 为非法日期字符串 → 不阻断 claim，写 5min 租约', async () => {
    const before = Date.now();
    const wu = await service.create({
      scope: '非法显式超时', type: 'task', channelId: 'ch-1',
      status: 'unassigned', // #126：task 默认落 pending（不可认领），显式置 unassigned
      metadata: { timeoutAt: 'not-a-date' },
    });

    const claimed = await service.claim(wu.id, 'inst-1');

    const deltaMs = claimed.timeoutAt!.getTime() - before;
    expect(deltaMs).toBeGreaterThanOrEqual(WU_LEASE_TTL_MS);
    expect(deltaMs).toBeLessThanOrEqual(WU_LEASE_TTL_MS + 60_000);
  });

  it('metadata 损坏（非法 JSON）→ 不阻断 claim，写 5min 租约', async () => {
    const before = Date.now();
    const wu = await service.create({ scope: '损坏元数据', type: 'task', channelId: 'ch-1', status: 'unassigned' }); // #126：task 默认落 pending（不可认领），显式置 unassigned
    // 绕过 create 的 JSON.stringify，直接把损坏 metadata 写进索引
    const snapshot = await findSnapshot(wu.id);
    await getWorkUnitStore().upsertSnapshot({ ...snapshot!, metadata: '{broken json' });

    const claimed = await service.claim(wu.id, 'inst-1');

    expect(claimed.status).toBe('active');
    const deltaMs = claimed.timeoutAt!.getTime() - before;
    expect(deltaMs).toBeGreaterThanOrEqual(WU_LEASE_TTL_MS);
    expect(deltaMs).toBeLessThanOrEqual(WU_LEASE_TTL_MS + 60_000);
  });

  it('已有 timeoutAt 列值被刷新为新租约（#178：认领即发新租约）', async () => {
    const preset = new Date(Date.now() + 30 * 60_000);
    const wu = await service.create({
      scope: '预设超时', type: 'task', channelId: 'ch-1',
      status: 'unassigned', // #126：task 默认落 pending（不可认领），显式置 unassigned
      timeoutAt: preset,
    });

    const claimed = await service.claim(wu.id, 'inst-1');

    expect(claimed.timeoutAt!.toISOString()).not.toBe(preset.toISOString());
  });

  it('与 active/in_review WU 的 metadata.files 重叠 → 抛 File conflict', async () => {
    await service.create({
      scope: '占用文件', type: 'task', channelId: 'ch-1',
      status: 'active', assigneeId: 'inst-1',
      metadata: { files: ['src/a.ts'] },
    });
    const contender = await service.create({
      scope: '争抢文件', type: 'task', channelId: 'ch-1',
      metadata: { files: ['src/a.ts', 'src/b.ts'] },
    });

    await expect(service.claim(contender.id, 'inst-2')).rejects.toThrow(/File conflict with WorkUnit\(s\):/);
  });

  it('B6：in_review 状态 WU 同样计入文件冲突（单次 getIndex 内存过滤两状态）', async () => {
    await service.create({
      scope: '评审中占用文件', type: 'task', channelId: 'ch-1',
      status: 'in_review', assigneeId: 'inst-1',
      metadata: { files: ['src/review.ts'] },
    });
    const contender = await service.create({
      scope: '争抢评审文件', type: 'task', channelId: 'ch-1',
      metadata: { files: ['src/review.ts'] },
    });

    await expect(service.claim(contender.id, 'inst-2')).rejects.toThrow(/File conflict with WorkUnit\(s\):/);
  });

  it('文件无重叠 → claim 正常成功', async () => {
    await service.create({
      scope: '占用文件', type: 'task', channelId: 'ch-1',
      status: 'active', assigneeId: 'inst-1',
      metadata: { files: ['src/a.ts'] },
    });
    const other = await service.create({
      scope: '无关文件', type: 'task', channelId: 'ch-1',
      status: 'unassigned', // #126：task 默认落 pending（不可认领），显式置 unassigned
      metadata: { files: ['src/c.ts'] },
    });

    const claimed = await service.claim(other.id, 'inst-2');
    expect(claimed.status).toBe('active');
  });

  // assigneeRoleId 认领快照：认领方是运行实例时把其实例 roleId 冗余到 WU，
  // 实例回收后展示层仍能解析角色名（替代离线实例档案点查）
  async function seedInstance(agentId: string, roleId: string): Promise<void> {
    await getAgentStore().createState(agentId, {
      id: agentId, roleId, sessionId: null, status: 'idle',
      currentWorkUnitId: null, startedAt: new Date().toISOString(),
      terminatedAt: null, lastHeartbeat: null, metadata: null,
    });
  }

  it('经运行实例 id 认领 → WU 快照 assigneeRoleId = 实例 roleId', async () => {
    await seedInstance('inst-1', 'role-coder');
    const wu = await service.create({ scope: '实例认领', type: 'task', channelId: 'ch-1', status: 'unassigned' }); // #126：显式置 unassigned

    const claimed = await service.claim(wu.id, 'inst-1');

    expect(claimed.assigneeRoleId).toBe('role-coder');
    const snap = await findSnapshot(wu.id);
    expect(snap!.assigneeRoleId).toBe('role-coder');
  });

  it('认领方无实例档案（人工 REST 认领，agentId=用户 id）→ assigneeRoleId = null', async () => {
    const wu = await service.create({ scope: '人工认领', type: 'task', channelId: 'ch-1', status: 'unassigned' }); // #126：显式置 unassigned

    const claimed = await service.claim(wu.id, 'user-1');

    expect(claimed.assigneeRoleId).toBeNull();
  });
});

describe('unclaim', () => {
  it('WorkUnit 不存在 → 抛 WorkUnit not found', async () => {
    await expect(service.unclaim('wu-missing')).rejects.toThrow('WorkUnit not found: wu-missing');
  });

  it('成功：回到 unassigned、清 assigneeId/claimedAt，发 status_changed', async () => {
    const wu = await service.create({ scope: '释放任务', type: 'task', channelId: 'ch-1', status: 'unassigned' }); // #126：task 默认落 pending（不可认领），显式置 unassigned
    await service.claim(wu.id, 'inst-1');
    statusEvents.length = 0;

    const released = await service.unclaim(wu.id);

    expect(released.status).toBe('unassigned');
    expect(released.assigneeId).toBeNull();
    expect(released.claimedAt).toBeNull();

    const evt = statusEvents.find(e => e.id === wu.id && e.status === 'unassigned');
    expect(evt).toBeDefined();
    expect(evt!.assigneeId).toBeNull();

    // v12 state.json 记录 unassigned 快照并推进 revision
    expect(readRunState(wu.id)?.snapshot.status).toBe('unassigned');
    expect(readRunState(wu.id)!.revision).toBeGreaterThan(2);
  });

  it('unclaim 连带清 assigneeRoleId 认领快照', async () => {
    await getAgentStore().createState('inst-1', {
      id: 'inst-1', roleId: 'role-coder', sessionId: null, status: 'idle',
      currentWorkUnitId: null, startedAt: new Date().toISOString(),
      terminatedAt: null, lastHeartbeat: null, metadata: null,
    });
    const wu = await service.create({ scope: '快照释放', type: 'task', channelId: 'ch-1', status: 'unassigned' }); // #126：task 默认落 pending（不可认领），显式置 unassigned
    await service.claim(wu.id, 'inst-1');
    expect((await findSnapshot(wu.id))!.assigneeRoleId).toBe('role-coder');

    const released = await service.unclaim(wu.id);

    expect(released.assigneeRoleId).toBeNull();
    expect(released.assigneeInstanceId).toBeNull();
    expect((await findSnapshot(wu.id))!.assigneeRoleId).toBeNull();
    expect((await findSnapshot(wu.id))!.assigneeInstanceId).toBeNull();
  });
});

// #318（SSE 负载深化 additive，ADR D2）：workunit.created / workunit.status_changed 负载附 claimable
// 标记，口径与 GET / 列表路由一致（unassigned 且无未了结依赖才 true；其余状态恒 false 不读 index）。
// 前端 WorkUnitListPage 据此负载直更「被阻塞」徽标，不再整页重拉。
describe('事件负载 claimable 标记（#318 additive）', () => {
  let createdEvents: WorkUnitData[];
  let createdHandler: (payload: { workunit: WorkUnitData }) => void;

  beforeEach(() => {
    createdEvents = [];
    createdHandler = (payload) => { createdEvents.push(payload.workunit); };
    eventBus.subscribe('workunit.created', createdHandler);
  });

  afterEach(() => {
    eventBus.unsubscribe('workunit.created', createdHandler);
  });

  it('workunit.created：unassigned 无依赖 → claimable: true', async () => {
    const wu = await service.create({ scope: '可认领', status: 'unassigned' });
    const evt = createdEvents.find(e => e.id === wu.id);
    expect(evt).toBeDefined();
    expect((evt as WorkUnitData & { claimable?: boolean })!.claimable).toBe(true);
  });

  it('workunit.created：无依赖不重读全量 index，有依赖仍按实时状态判定', async () => {
    const reads = vi.spyOn(getWorkUnitStore(), 'querySummaries');
    try {
      await service.create({ scope: '无依赖快速发布', status: 'unassigned' });
      expect(reads).not.toHaveBeenCalled();

      await service.create({ scope: '有依赖按状态发布', status: 'unassigned', metadata: { blockedBy: ['wu-nonexistent'] } });
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  it('workunit.created：unassigned 有未了结依赖 → claimable: false', async () => {
    const wu = await service.create({
      scope: '被阻塞',
      status: 'unassigned',
      metadata: { blockedBy: ['wu-nonexistent'] },
    });
    const evt = createdEvents.find(e => e.id === wu.id);
    expect((evt as WorkUnitData & { claimable?: boolean })!.claimable).toBe(false);
  });

  it('workunit.created：pending（默认人闸）→ claimable: false', async () => {
    const wu = await service.create({ scope: '待确认' });
    const evt = createdEvents.find(e => e.id === wu.id);
    expect(evt!.status).toBe('pending');
    expect((evt as WorkUnitData & { claimable?: boolean })!.claimable).toBe(false);
  });

  it('status_changed：claim → active 时 claimable: false', async () => {
    const wu = await service.create({ scope: '认领后事件', status: 'unassigned' });
    statusEvents.length = 0;
    await service.claim(wu.id, 'inst-1');
    const evt = statusEvents.find(e => e.id === wu.id && e.status === 'active');
    expect(evt).toBeDefined();
    expect((evt as WorkUnitData & { claimable?: boolean })!.claimable).toBe(false);
  });

  it('status_changed：unclaim → unassigned 无依赖时 claimable: true', async () => {
    const wu = await service.create({ scope: '释放后事件', status: 'unassigned' });
    await service.claim(wu.id, 'inst-1');
    statusEvents.length = 0;
    await service.unclaim(wu.id);
    const evt = statusEvents.find(e => e.id === wu.id && e.status === 'unassigned');
    expect(evt).toBeDefined();
    expect((evt as WorkUnitData & { claimable?: boolean })!.claimable).toBe(true);
  });
});
