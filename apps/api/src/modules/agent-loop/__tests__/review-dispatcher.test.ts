/**
 * ReviewDispatcher 单测（AC-4.1 ~ AC-4.5 + F4 reviewer 解锚）
 *
 * 覆盖：
 *  - F4: in_review + 频道有其他成员 -> 创建未指派子 WU（assigneeId=null），
 *    metadata.excludeAssignee=实现者 profile id（指名未认领 / 已认领 instance id 两种形态）
 *  - F4 决策 5: 频道内除实现者外无成员 -> 自评兜底（不排除 + selfReview=true + 频道提醒）
 *  - F4: 频道 members 未回填（历史频道）-> 保守按自评兜底
 *  - 已有未完结 review 子 WU -> 跳过（同父唯一性）
 *  - child done + approved -> 父 reviewPassed
 *  - child done + rejected -> 父 reviewRejected
 *  - child done + 无 reviewReport -> 父保持 in_review + 频道转人工（P0 修复，不再默认拒绝）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { FileStore, eventBus } from '@dommaker/studio-shared';
import { stringifyChannels } from '../../../core/persistence/string-array-codec.js';
import type { AgentProfileData } from '../../agents/persistence-types.js';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { EffectService, ExecutionJournal, workUnitSnapshotReader } from '../../workunit/index.js';
import type { WorkUnitMetadata } from '../../workunit/workunit.types.js';
import { ReviewDispatcher, REVIEW_DISPATCH_RETRY_DELAY_MS } from '../review-dispatcher.js';
import { getAgentStore, getChannelConfigStore, getChannelMessageStore, getWorkUnitStore, initStore } from '../../../core/store.js';
import { registerAgentPersistencePorts } from '../../../bootstrap/agent-sinks.js';
import { registerChannelPersistencePorts } from '../../../bootstrap/channel-sinks.js';

const { mockPostWuSystemMessage, mockDispatchMonitorAlerts } = vi.hoisted(() => ({
  mockPostWuSystemMessage: vi.fn(),
  mockDispatchMonitorAlerts: vi.fn(),
}));

vi.mock('../../ops/index.js', () => ({
  dispatchMonitorAlerts: mockDispatchMonitorAlerts,
  registerAgentStateCleanupPort: vi.fn(),
  registerDefaultChannelWritePort: vi.fn(),
}));

// wu-messenger 间谍包装：真实发送保留（消息断言不受影响），另断言委托参数（milestone 等）
vi.mock('../../workunit/wu-messenger.js', async (importOriginal) => {
  const orig = await importOriginal() as { postWuSystemMessage: (...args: unknown[]) => Promise<unknown> };
  mockPostWuSystemMessage.mockImplementation(orig.postWuSystemMessage);
  return { ...orig, postWuSystemMessage: mockPostWuSystemMessage };
});

let tmpDir: string;
let fileStore: FileStore;
let wuService: WorkUnitService;
let dispatcher: ReviewDispatcher;

const reviewerProfile: AgentProfileData = {
  id: 'reviewer-1',
  name: 'Reviewer',
  description: 'code reviewer 角色',
  channels: '[]',
  status: 'active',
  provider: 'claude',
  createdAt: '2026-07-01T00:00:00Z',
  updatedAt: '2026-07-01T00:00:00Z',
};

const executorProfile: AgentProfileData = {
  id: 'executor-1',
  name: 'Executor',
  description: '执行角色',
  channels: '[]',
  status: 'active',
  provider: 'claude',
  createdAt: '2026-07-01T00:00:00Z',
  updatedAt: '2026-07-01T00:00:00Z',
};

function metaOf(raw: string | null): WorkUnitMetadata {
  return raw ? JSON.parse(raw) as WorkUnitMetadata : {};
}

beforeEach(async () => {
  mockPostWuSystemMessage.mockClear(); // 清调用记录（保留间谍包装的实现）
  mockDispatchMonitorAlerts.mockClear();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-dispatcher-'));
  fileStore = initStore(tmpDir);
  registerAgentPersistencePorts();
  registerChannelPersistencePorts();
  wuService = new WorkUnitService(fileStore);
  dispatcher = new ReviewDispatcher(fileStore, wuService);

  // Clean eventBus subscribers between tests
  eventBus.unsubscribeAll?.('workunit.status_changed');

  await getAgentStore().createProfile(reviewerProfile);
  await getAgentStore().createProfile(executorProfile);
  await getChannelConfigStore().create({
    id: 'ch-test',
    name: '#test',
    type: 'rnd',
     defaultPath: null,
    discordChannelId: null,
    discordWebhookUrl: null,
    members: stringifyChannels([reviewerProfile.id, executorProfile.id]),
    createdAt: '2026-07-01T00:00:00Z',
    updatedAt: '2026-07-01T00:00:00Z',
  });

  dispatcher.subscribeToEvents();
});

afterEach(() => {
  eventBus.unsubscribeAll?.('workunit.status_changed');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function createParentAndReview(scope: string, assigneeId: string | null) {
  const parent = await wuService.create({
    scope,
    type: 'feature',
    channelId: 'ch-test',
    assigneeId,
    status: 'active',
  });
  await wuService.transitionStatus(parent.id, 'in_review');
  // #228：确定性等待派单事件链落定（替代 100ms 盲等——全量负载下自评兜底
  // 频道提醒在盲等窗口内落不了盘，F4 决策 5 近确定性红）
  await dispatcher.waitForSettled();
  const snapshots = await (await workUnitSnapshotReader()).list();
  return { parent, child: snapshots.find(s => s.parentId === parent.id && s.type === 'review') };
}

describe('ReviewDispatcher (AC-4.1 ~ AC-4.5 + F4)', () => {
  it('AC-4.1 + F4: in_review + 有其他成员 -> 未指派子 WU，excludeAssignee=实现者 profile id', async () => {
    // assigneeId 为 profile id（指名未认领形态）
    const { child } = await createParentAndReview('实现功能 A', executorProfile.id);
    expect(child).toBeDefined();
    expect(child!.assigneeId).toBeNull();
    expect(child!.status).toBe('unassigned');
    expect(child).not.toHaveProperty('workspaceId');
    const meta = metaOf(child!.metadata);
    expect(meta.excludeAssignee).toBe(executorProfile.id);
    expect(meta.selfReview).toBeUndefined();
  });

  it('F4: assigneeId 为 instance id（已认领形态）-> 经 instance.state.roleId 解析排除实现者', async () => {
    await getAgentStore().createState('inst-exec-1', {
      id: 'inst-exec-1',
      roleId: executorProfile.id,
      status: 'idle',
      startedAt: '2026-07-01T00:00:00Z',
      terminatedAt: null,
      lastHeartbeat: null,
      metadata: null,
    });

    const { child } = await createParentAndReview('实现功能 A2', 'inst-exec-1');
    expect(child).toBeDefined();
    const meta = metaOf(child!.metadata);
    expect(meta.excludeAssignee).toBe(executorProfile.id);
  });

  it('F4 决策 5: 频道内除实现者外无成员 -> 自评兜底（不排除 + selfReview + 频道提醒）', async () => {
    // Channel with only executor (无其他可评审成员)
    await getChannelConfigStore().update('ch-test', {
      members: stringifyChannels([executorProfile.id]),
    });

    const { parent, child } = await createParentAndReview('实现功能 B', executorProfile.id);
    expect(child).toBeDefined(); // 不再静默跳过
    expect(child!.assigneeId).toBeNull();
    const meta = metaOf(child!.metadata);
    expect(meta.excludeAssignee).toBeUndefined();
    expect(meta.selfReview).toBe(true);

    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    // #523 起线程里新增「已派评审」出声，自评提醒须按内容过滤而非取首条 Studio 消息
    const sysMsg = messages.find(m => m.authorType === 'agent' && m.agentName === 'Studio' && m.content.includes('自评'));
    expect(sysMsg).toBeDefined();
  });

  it('F4: 频道 members 未回填（历史频道）-> 保守按自评兜底', async () => {
    await getChannelConfigStore().update('ch-test', { members: '[]' });

    const { child } = await createParentAndReview('实现功能 B2', executorProfile.id);
    expect(child).toBeDefined();
    const meta = metaOf(child!.metadata);
    expect(meta.excludeAssignee).toBeUndefined();
    expect(meta.selfReview).toBe(true);
  });

  it('R3: 评审子 WU scope 为 diff-only 输入契约（+code-review + needs-info 出口 + reviewInput 落档）', async () => {
    const { child } = await createParentAndReview('实现功能 R3', executorProfile.id);
    expect(child).toBeDefined();
    expect(child!.scope).toContain('diff-only');
    expect(child!.scope).toContain('+code-review');
    expect(child!.scope).toContain('needs-info');
    expect(child!.scope).toContain('REVIEW_RESULT');
    // M3：契约收紧——缺失/损坏/verdict 非法一律转人工，不按关键词猜测结论
    expect(child!.scope).toContain('关键词猜测');
    const meta = metaOf(child!.metadata);
    expect(meta.reviewInput).toEqual({ mode: 'diff-only', skill: 'code-review' });
  });

  it.each(['claude', 'kimi', 'codex', 'opencode'] as const)(
    '#699: %s review 子 WU 不继承父 WU 的真实 CLI session/执行簿记，域血缘保留',
    async (provider) => {
      await getAgentStore().updateProfile(executorProfile.id, { provider });
      const parent = await wuService.create({
        scope: '实现功能 S',
        type: 'feature',
        channelId: 'ch-test',
        assigneeId: executorProfile.id,
        status: 'active',
        reqId: 'REQ-0042',
        metadata: {
          pmoId: 'proj-1',
          pmoNumber: 'PM-001',
          sessionId: 'sess-parent-123',
          cliSessionId: `cli-${provider}-parent-123`,
          startedAt: '2026-07-29T00:00:00Z',
          sessionResumes: 2,
          stepCount: 3,
          consecutiveStuck: 1,
          _cumulativeTokens: 999,
          errorType: 'execution_failed',
          errorDetail: 'x',
          errorAt: '2026-07-29T01:00:00Z',
          pendingReplies: ['父实现会话未消费回复'],
          waitingForInput: true,
          waitingQuestion: '父实现会话待答问题',
        },
      });
      await wuService.transitionStatus(parent.id, 'in_review');
      await dispatcher.waitForSettled();

      const snapshots = await (await workUnitSnapshotReader()).list();
      const child = snapshots.find(s => s.parentId === parent.id && s.type === 'review');
      expect(child).toBeDefined();
      const meta = metaOf(child!.metadata);
      // 四种 provider 的真实 CLI 会话号与执行簿记一律不继承
      expect(meta.sessionId).toBeUndefined();
      expect(meta.cliSessionId).toBeUndefined();
      expect(meta.startedAt).toBeUndefined();
      expect(meta.sessionResumes).toBeUndefined();
      expect(meta.stepCount).toBeUndefined();
      expect(meta.consecutiveStuck).toBeUndefined();
      expect(meta._cumulativeTokens).toBeUndefined();
      expect(meta.errorType).toBeUndefined();
      expect(meta.errorDetail).toBeUndefined();
      expect(meta.errorAt).toBeUndefined();
      expect(meta.pendingReplies).toBeUndefined();
      expect(meta.waitingForInput).toBeUndefined();
      expect(meta.waitingQuestion).toBeUndefined();
      // 域血缘字段保留（#700：REQ 取父 WU 一等列，不只读开放 metadata）
      expect(child!.reqId).toBe('REQ-0042');
      expect(meta.pmoId).toBe('proj-1');
      expect(meta.pmoNumber).toBe('PM-001');
    },
  );

  it('AC-4.3: 已有未完结 review 子 WU -> 跳过（同父唯一性）', async () => {
    const parent = await wuService.create({
      scope: '实现功能 C',
      type: 'feature',
      channelId: 'ch-test',
      status: 'active',
    });

    // Manually create an existing review child
    await wuService.create({
      scope: '已有审查',
      type: 'review',
      parentId: parent.id,
      assigneeId: reviewerProfile.id,
      channelId: 'ch-test',
      status: 'active',
    });

    await wuService.transitionStatus(parent.id, 'in_review');
    await dispatcher.waitForSettled();

    const snapshots = await (await workUnitSnapshotReader()).list();
    const reviewChildren = snapshots.filter(s => s.parentId === parent.id && s.type === 'review');
    expect(reviewChildren).toHaveLength(1); // 不创建第二个
  });

  it('#707: 事件丢失后重启恢复评审派单，恢复重跑不重复创建子 WU', async () => {
    eventBus.unsubscribeAll?.('workunit.status_changed');
    const parent = await wuService.create({
      scope: '可恢复评审', type: 'feature', channelId: 'ch-test', status: 'active',
    });
    await wuService.transitionStatus(parent.id, 'in_review');
    expect((await (await workUnitSnapshotReader()).list()).filter(s => s.parentId === parent.id && s.type === 'review')).toHaveLength(0);

    const restartedStore = initStore(tmpDir);
    registerAgentPersistencePorts();
    registerChannelPersistencePorts();
    const restarted = new ReviewDispatcher(restartedStore, new WorkUnitService(restartedStore));
    await restarted.recoverEffects();

    let snapshots = await (await workUnitSnapshotReader()).list();
    const children = snapshots.filter(s => s.parentId === parent.id && s.type === 'review');
    expect(children).toHaveLength(1);
    const persistedParent = (await (await workUnitSnapshotReader()).list({ id: parent.id }))[0]!;
    expect(persistedParent.effects?.[0]).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(persistedParent.effectReceipts?.at(-1)).toMatchObject({
      outcome: 'succeeded', recovery: 'queued-restarted',
      result: { reviewWorkUnitId: children[0].id },
    });

    const recoveredMessages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    expect(recoveredMessages.some(message => message.content.includes('评审派单') && message.content.includes('恢复'))).toBe(true);

    await restarted.recoverEffects();
    snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.filter(s => s.parentId === parent.id && s.type === 'review')).toHaveLength(1);
  });

  it('#708: 评审恢复不消费 queued merge Effect', async () => {
    eventBus.unsubscribeAll?.('workunit.status_changed');
    const parent = await wuService.create({
      scope: '持久合并', type: 'task', channelId: 'ch-test', status: 'active',
    });
    await wuService.transitionStatus(parent.id, 'in_review');
    const effects = new EffectService();
    const persisted = (await (await workUnitSnapshotReader()).list({ id: parent.id }))[0]!;
    for (const effect of persisted.effects ?? []) {
      if (effect.kind === 'review-dispatch') await effects.cancel(parent.id, effect.id, 'isolate merge recovery');
    }
    const merge = await effects.enqueue(parent.id, {
      kind: 'merge', idempotencyKey: `merge:${parent.id}`, trigger: 'automatic',
    });

    const restartedStore = initStore(tmpDir);
    registerAgentPersistencePorts();
    registerChannelPersistencePorts();
    const restarted = new ReviewDispatcher(restartedStore, new WorkUnitService(restartedStore));
    await restarted.recoverEffects();

    const snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.filter(s => s.parentId === parent.id && s.type === 'review')).toHaveLength(0);
    expect(snapshots.find(s => s.id === parent.id)?.effects?.find(effect => effect.id === merge.id)).toMatchObject({
      kind: 'merge', status: 'queued', attempts: 0,
    });
  });

  it('#707: 崩溃发生在建单后/回执前时认养原子 WU，并记录去重结果', async () => {
    eventBus.unsubscribeAll?.('workunit.status_changed');
    const parent = await wuService.create({
      scope: '崩溃窗口评审', type: 'feature', channelId: 'ch-test', status: 'active',
    });
    await wuService.transitionStatus(parent.id, 'in_review');
    const persisted = (await (await workUnitSnapshotReader()).list({ id: parent.id }))[0]!;
    const effect = persisted.effects![0]!;
    await wuService.create({
      scope: '已创建但未回执的评审', type: 'review', parentId: parent.id,
      channelId: 'ch-test', status: 'unassigned', metadata: { effectId: effect.id },
    });

    const restartedStore = initStore(tmpDir);
    registerAgentPersistencePorts();
    registerChannelPersistencePorts();
    const restarted = new ReviewDispatcher(restartedStore, new WorkUnitService(restartedStore));
    await restarted.recoverEffects();

    const snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.filter(s => s.parentId === parent.id && s.type === 'review')).toHaveLength(1);
    const persistedParent = (await (await workUnitSnapshotReader()).list({ id: parent.id }))[0]!;
    expect(persistedParent.effectReceipts?.at(-1)).toMatchObject({
      outcome: 'succeeded', recovery: 'queued-restarted',
      result: { duplicatePrevented: true },
    });
  });

  it('AC-4.5: child done + approved -> 父 reviewPassed', async () => {
    const { parent, child } = await createParentAndReview('实现功能 D', executorProfile.id);
    expect(child).toBeDefined();

    // Simulate reviewer workflow: claim -> active -> in_review -> write report -> done
    await wuService.transitionStatus(child!.id, 'active');
    await wuService.transitionStatus(child!.id, 'in_review');
    const childMeta = metaOf(child!.metadata);
    childMeta.reviewReport = { approved: true, reason: '代码质量良好' };
    await new ExecutionJournal().recordStepResult({
      wu: child!, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed review report', metadataUpdates: { reviewReport: childMeta.reviewReport } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await wuService.transitionStatus(child!.id, 'done');
    await dispatcher.waitForSettled();

    const updatedParent = await wuService.getById(parent.id);
    expect(updatedParent!.status).toBe('done');
  });

  it('F6: child done + approved -> 父台账落 l2（agent-review，ref 指回子 WU）', async () => {
    const { parent, child } = await createParentAndReview('实现功能 D2', executorProfile.id);
    expect(child).toBeDefined();

    // 评审者认领（assigneeId = profile id 形态）→ 台账 by 应解析为 reviewer profile id
    await wuService.update(child!.id, { assigneeId: reviewerProfile.id });
    await wuService.transitionStatus(child!.id, 'active');
    await wuService.transitionStatus(child!.id, 'in_review');
    const childMeta = metaOf((await wuService.getById(child!.id))!.metadata);
    childMeta.reviewReport = { approved: true, reason: '代码质量良好' };
    await new ExecutionJournal().recordStepResult({
      wu: child!, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed review report', metadataUpdates: { reviewReport: childMeta.reviewReport } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await wuService.transitionStatus(child!.id, 'done');
    await dispatcher.waitForSettled();

    const updatedParent = await wuService.getById(parent.id);
    const att = metaOf(updatedParent!.metadata).attestations;
    expect(att?.l2?.verdict).toBe('approved');
    expect(att?.l2?.kind).toBe('agent-review');
    expect(att?.l2?.by).toBe(reviewerProfile.id);
    expect(att?.l2?.ref).toBe(child!.id);
    expect(att?.l2?.selfReview).toBeUndefined();
  });

  it('F6 决策 5: 自评兜底场景 -> 父台账 l2 带 selfReview 标记', async () => {
    await getChannelConfigStore().update('ch-test', {
      members: stringifyChannels([executorProfile.id]),
    });
    const { parent, child } = await createParentAndReview('实现功能 D3', executorProfile.id);
    expect(child).toBeDefined();
    expect(metaOf(child!.metadata).selfReview).toBe(true);

    await wuService.transitionStatus(child!.id, 'active');
    await wuService.transitionStatus(child!.id, 'in_review');
    const childMeta = metaOf((await wuService.getById(child!.id))!.metadata);
    childMeta.reviewReport = { approved: true };
    await new ExecutionJournal().recordStepResult({
      wu: child!, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed review report', metadataUpdates: { reviewReport: childMeta.reviewReport } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await wuService.transitionStatus(child!.id, 'done');
    await dispatcher.waitForSettled();

    const updatedParent = await wuService.getById(parent.id);
    const att = metaOf(updatedParent!.metadata).attestations;
    expect(att?.l2?.verdict).toBe('approved');
    expect(att?.l2?.selfReview).toBe(true);
  });

  it('AC-4.5: child done + rejected -> 父 reviewRejected', async () => {
    const { parent, child } = await createParentAndReview('实现功能 E', executorProfile.id);
    expect(child).toBeDefined();

    await wuService.transitionStatus(child!.id, 'active');
    await wuService.transitionStatus(child!.id, 'in_review');
    const childMeta = metaOf(child!.metadata);
    childMeta.reviewReport = { approved: false, reason: '缺少错误处理' };
    await new ExecutionJournal().recordStepResult({
      wu: child!, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed review report', metadataUpdates: { reviewReport: childMeta.reviewReport } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await wuService.transitionStatus(child!.id, 'done');
    await dispatcher.waitForSettled();

    const updatedParent = await wuService.getById(parent.id);
    expect(['active', 'blocked']).toContain(updatedParent!.status);

    // B1：打回出声——父 WU 线程补一条「评审未通过」里程碑（含 reason，经 wu-messenger 统一出口）
    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    const sysMsg = messages.find(m => m.authorType === 'agent' && m.agentName === 'Studio' && m.content.includes('评审未通过：缺少错误处理'));
    expect(sysMsg).toBeDefined();
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: parent.id }),
      expect.stringContaining('已退回返工'),
      expect.objectContaining({ milestone: true, fileStore }),
    );
  });

  it('AC-4.5 + P0 修复: child done + 无 reviewReport -> 父保持 in_review，频道转人工（不再默认拒绝）', async () => {
    const { parent, child } = await createParentAndReview('实现功能 F', executorProfile.id);
    expect(child).toBeDefined();

    // Don't set reviewReport - just transition through to done
    await wuService.transitionStatus(child!.id, 'active');
    await wuService.transitionStatus(child!.id, 'in_review');
    await wuService.transitionStatus(child!.id, 'done');
    await dispatcher.waitForSettled();

    // P0 修复：解析失败不再默认 reviewRejected（误杀）——父 WU 保持 in_review，
    // 频道发系统消息转人工裁决
    const updatedParent = await wuService.getById(parent.id);
    expect(updatedParent!.status).toBe('in_review');

    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    const sysMsg = messages.find(m => m.authorType === 'agent' && m.agentName === 'Studio' && m.content.includes('转人工'));
    expect(sysMsg).toBeDefined();
    // 2026-07 PMO-flow UX（§6-3）：评审结果转人工 → 以里程碑消息委托 wu-messenger
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: parent.id }),
      expect.stringContaining('转人工'),
      expect.objectContaining({ milestone: true, fileStore }),
    );
  });

  it('M3: child done + verdict=needs-info -> 父保持 in_review，结构化转人工（不是 reject 打回）', async () => {
    const { parent, child } = await createParentAndReview('实现功能 F2', executorProfile.id);
    expect(child).toBeDefined();

    await wuService.transitionStatus(child!.id, 'active');
    await wuService.transitionStatus(child!.id, 'in_review');
    const reviewReport = { verdict: 'needs-info' as const, approved: false, reason: 'diff 取不到基线' };
    await new ExecutionJournal().recordStepResult({
      wu: child!, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed needs-info report', metadataUpdates: { reviewReport } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await wuService.transitionStatus(child!.id, 'done');
    await dispatcher.waitForSettled();

    // needs-info = 评审上下文不足，父 WU 保持 in_review 等人工，不走 reviewRejected 返工
    const updatedParent = await wuService.getById(parent.id);
    expect(updatedParent!.status).toBe('in_review');
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: parent.id }),
      expect.stringContaining('needs-info'),
      expect.objectContaining({ milestone: true, fileStore }),
    );
    expect(mockPostWuSystemMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: parent.id }),
      expect.stringContaining('已退回返工'),
      expect.anything(),
    );
  });

  it('PMO 分析接力：analysis WU in_review -> 不派 review 子 WU（人工确认，analysis-handoff 接管）', async () => {
    const analysis = await wuService.create({
      scope: '分析需求 PMO-1: 测试',
      type: 'analysis',
      channelId: 'ch-test',
      assigneeId: executorProfile.id,
      status: 'active',
    });
    await wuService.transitionStatus(analysis.id, 'in_review');
    await dispatcher.waitForSettled();

    const snapshots = await (await workUnitSnapshotReader()).list();
    const reviewChild = snapshots.find(s => s.parentId === analysis.id && s.type === 'review');
    expect(reviewChild).toBeUndefined();
  });

  it('merge queued/running 的 in_review 进度事件不重复派评审', async () => {
    for (const state of ['queued', 'running'] as const) {
      const wu = await wuService.create({
        scope: `merge ${state}`, type: 'task', channelId: 'ch-test', status: 'active',
        metadata: {
          mergeIntent: {
            id: `merge:${state}`, state, requestedAt: new Date().toISOString(),
            sourceBranch: 'task/wu-1', targetBranch: 'main',
          },
        },
      });
      await wuService.transitionStatus(wu.id, 'in_review');
      await dispatcher.waitForSettled();
      const snapshots = await (await workUnitSnapshotReader()).list();
      expect(snapshots.find(s => s.parentId === wu.id && s.type === 'review')).toBeUndefined();
      expect(await dispatcher.redispatchReview((await wuService.getById(wu.id))!)).toBeNull();
      await expect(dispatcher.dispatchReviewNow(wu.id)).rejects.toThrow('merge');
    }
  });

  it('merged+verification unavailable 等人工 L3 时不重派评审', async () => {
    const wu = await wuService.create({
      scope: 'merge unavailable', type: 'task', channelId: 'ch-test', status: 'active',
      metadata: {
        mergeReceipt: {
          id: 'merge:1', merged: true, mergeCommit: 'abc123', targetBranch: 'main',
          verification: { status: 'unavailable', ran: [] },
        },
      },
    });
    await wuService.transitionStatus(wu.id, 'in_review');
    await dispatcher.waitForSettled();
    const snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.find(s => s.parentId === wu.id && s.type === 'review')).toBeUndefined();
  });

  it('#108/#471: decision/spec/plan WU in_review -> 不派 review 子 WU（人工验收类工单，验收闸 = 人工 in_review）', async () => {
    for (const type of ['decision', 'spec', 'plan']) {
      const wu = await wuService.create({
        scope: `${type} 单测试`,
        type,
        channelId: 'ch-test',
        assigneeId: executorProfile.id,
        status: 'active',
      });
      await wuService.transitionStatus(wu.id, 'in_review');
      await dispatcher.waitForSettled();

      const snapshots = await (await workUnitSnapshotReader()).list();
      const reviewChild = snapshots.find(s => s.parentId === wu.id && s.type === 'review');
      expect(reviewChild).toBeUndefined();
    }
  });

  // ─── F6-c 断点 3：dispatchReviewNow 人工补派 ───

  it('F6-c: in_review 父 WU 缺评审子 WU -> dispatchReviewNow 补派成功（未指派 + excludeAssignee=实现者）', async () => {
    // 直接建 in_review（create 只发 workunit.created，不触发路径 A 自动派单）
    const parent = await wuService.create({
      scope: '实现功能 G', type: 'feature', channelId: 'ch-test',
      assigneeId: executorProfile.id, status: 'in_review',
    });

    const child = await dispatcher.dispatchReviewNow(parent.id);

    expect(child.type).toBe('review');
    expect(child.status).toBe('unassigned');
    expect(child.assigneeId).toBeNull();
    expect(child.parentId).toBe(parent.id);
    const meta = metaOf(child.metadata);
    expect(meta.excludeAssignee).toBe(executorProfile.id);
    expect(meta.reviewInput).toEqual({ mode: 'diff-only', skill: 'code-review' });
  });

  it('F6-c: done 父 WU（人工直推，l2 缺失）-> dispatchReviewNow 补派成功', async () => {
    const parent = await wuService.create({
      scope: '实现功能 H', type: 'feature', channelId: 'ch-test',
      assigneeId: executorProfile.id, status: 'in_review',
    });
    await wuService.transitionStatus(parent.id, 'done');
    await dispatcher.waitForSettled();

    const child = await dispatcher.dispatchReviewNow(parent.id);
    expect(child.type).toBe('review');
    expect(child.parentId).toBe(parent.id);
  });

  it('F6-c: type=review/analysis -> 拒绝补派（设计如此：analysis 验收闸是人工 L3）', async () => {
    const review = await wuService.create({
      scope: '评审 X', type: 'review', channelId: 'ch-test', status: 'in_review',
    });
    await expect(dispatcher.dispatchReviewNow(review.id)).rejects.toThrow('not reviewable');

    const analysis = await wuService.create({
      scope: '分析 X', type: 'analysis', channelId: 'ch-test', status: 'in_review',
    });
    await expect(dispatcher.dispatchReviewNow(analysis.id)).rejects.toThrow('not reviewable');
  });

  it('#108/#471: type=decision/spec/plan -> 拒绝补派（人工验收类工单，同 analysis 先例）', async () => {
    for (const type of ['decision', 'spec', 'plan']) {
      const wu = await wuService.create({
        scope: `${type} Y`, type, channelId: 'ch-test', status: 'in_review',
      });
      await expect(dispatcher.dispatchReviewNow(wu.id)).rejects.toThrow('not reviewable');
    }
  });

  it('F6-c: status 不在 in_review/done（active）-> 拒绝补派', async () => {
    const parent = await wuService.create({
      scope: '实现功能 I', type: 'feature', channelId: 'ch-test',
      assigneeId: executorProfile.id, status: 'active',
    });
    await expect(dispatcher.dispatchReviewNow(parent.id)).rejects.toThrow('Cannot dispatch review');
  });

  it('F6-c: l2 已达成 -> 拒绝补派（409 语义）；l2 rejected 留痕 -> 允许重派', async () => {
    const parent = await wuService.create({
      scope: '实现功能 J', type: 'feature', channelId: 'ch-test',
      assigneeId: executorProfile.id, status: 'in_review',
      metadata: {
        attestations: {
          l2: { verdict: 'approved', by: 'reviewer-1', at: '2026-07-30T00:00:00Z', kind: 'agent-review' },
        },
      },
    });
    await expect(dispatcher.dispatchReviewNow(parent.id)).rejects.toThrow('already present');

    const rejected = await wuService.create({
      scope: '实现功能 J2', type: 'feature', channelId: 'ch-test',
      assigneeId: executorProfile.id, status: 'in_review',
      metadata: {
        attestations: {
          l2: { verdict: 'rejected', by: 'reviewer-1', at: '2026-07-30T00:00:00Z', kind: 'agent-review' },
        },
      },
    });
    const child = await dispatcher.dispatchReviewNow(rejected.id);
    expect(child.type).toBe('review');
  });

  it('F6-c: 已有未完结评审子 WU -> 拒绝补派（同父唯一性）', async () => {
    const parent = await wuService.create({
      scope: '实现功能 K', type: 'feature', channelId: 'ch-test',
      assigneeId: executorProfile.id, status: 'in_review',
    });
    await wuService.create({
      scope: '在途评审', type: 'review', parentId: parent.id,
      channelId: 'ch-test', status: 'active',
    });
    await expect(dispatcher.dispatchReviewNow(parent.id)).rejects.toThrow('already in flight');
  });

  it('#170（决策 #65-2）: 并发 dispatchReviewNow 锁内 check-then-create —— 只建一个评审子 WU', async () => {
    const parent = await wuService.create({
      scope: '实现功能 K2', type: 'feature', channelId: 'ch-test',
      assigneeId: executorProfile.id, status: 'in_review',
    });

    const results = await Promise.allSettled([
      dispatcher.dispatchReviewNow(parent.id),
      dispatcher.dispatchReviewNow(parent.id),
      dispatcher.dispatchReviewNow(parent.id),
    ]);

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(String(r.reason)).toContain('already in flight');
    }
    const snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.filter(s => s.parentId === parent.id && s.type === 'review')).toHaveLength(1);
  });

  it('F6-c: WU 不存在 / 无频道 -> 拒绝补派', async () => {
    await expect(dispatcher.dispatchReviewNow('wu-x')).rejects.toThrow('not found');
    const noChannel = await wuService.create({
      scope: '实现功能 L', type: 'feature', status: 'in_review',
    });
    await expect(dispatcher.dispatchReviewNow(noChannel.id)).rejects.toThrow('no channel');
  });

  // ─── F6-c 断点 3：handleReviewChildDone 对 done 父 WU 的幂等补写 ───

  /** 建父 WU（active → in_review 触发路径 A）并确定性等评审子 WU 落地 */
  async function createParentAndReviewWait(scope: string, assigneeId: string | null) {
    const parent = await wuService.create({
      scope, type: 'feature', channelId: 'ch-test', assigneeId, status: 'active',
    });
    await wuService.transitionStatus(parent.id, 'in_review');
    await dispatcher.waitForSettled();
    const snapshots = await (await workUnitSnapshotReader()).list();
    const child = snapshots.find(s => s.parentId === parent.id && s.type === 'review');
    return { parent, child: child! };
  }

  it('F6-c: 父被人工直推 done（l2 缺失）-> 子 done + approved 补写父台账 l2，状态保持 done', async () => {
    const { parent, child } = await createParentAndReviewWait('实现功能 M', executorProfile.id);

    // 人工直推 done（存量双轨路径，不带 attestation → l2 缺失）
    await wuService.reviewPassed(parent.id);
    expect((await wuService.getById(parent.id))!.status).toBe('done');

    // 评审子 WU 迟到回传 approved
    await wuService.update(child.id, { assigneeId: reviewerProfile.id });
    await wuService.transitionStatus(child.id, 'active');
    await wuService.transitionStatus(child.id, 'in_review');
    const childMeta = metaOf((await wuService.getById(child.id))!.metadata);
    childMeta.reviewReport = { approved: true, reason: '迟到但通过' };
    await new ExecutionJournal().recordStepResult({
      wu: child, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed review report', metadataUpdates: { reviewReport: childMeta.reviewReport } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await wuService.transitionStatus(child.id, 'done');

    await dispatcher.waitForSettled();
    const updatedParent = await wuService.getById(parent.id);
    expect(updatedParent!.status).toBe('done'); // 不动状态
    const att = metaOf(updatedParent!.metadata).attestations;
    expect(att?.l2?.kind).toBe('agent-review');
    expect(att?.l2?.by).toBe(reviewerProfile.id);
    expect(att?.l2?.ref).toBe(child.id);
  });

  it('F6-c: 父 done（l2 缺失）+ 子 done 无 reviewReport -> 静默跳过，不写台账不发转人工', async () => {
    const { parent, child } = await createParentAndReviewWait('实现功能 N', executorProfile.id);
    await wuService.reviewPassed(parent.id);

    await wuService.transitionStatus(child.id, 'active');
    await wuService.transitionStatus(child.id, 'in_review');
    await wuService.transitionStatus(child.id, 'done');
    // 「不发生」断言：settled 后事件链已落定，比定长 sleep 窗口更强
    await dispatcher.waitForSettled();

    const updatedParent = await wuService.getById(parent.id);
    expect(updatedParent!.status).toBe('done');
    expect(metaOf(updatedParent!.metadata).attestations?.l2).toBeUndefined();
    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    expect(messages.some(m => m.content.includes('转人工'))).toBe(false);
  });

  it('F6-c: 父 done（l2 缺失）+ 子 done rejected -> 不打回已收口 WU，频道发人工复核提醒，l2 保持缺失', async () => {
    const { parent, child } = await createParentAndReviewWait('实现功能 O', executorProfile.id);
    await wuService.reviewPassed(parent.id);

    await wuService.transitionStatus(child.id, 'active');
    await wuService.transitionStatus(child.id, 'in_review');
    const childMeta = metaOf((await wuService.getById(child.id))!.metadata);
    childMeta.reviewReport = { approved: false, reason: '缺少错误处理' };
    await new ExecutionJournal().recordStepResult({
      wu: child, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed review report', metadataUpdates: { reviewReport: childMeta.reviewReport } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await wuService.transitionStatus(child.id, 'done');

    await dispatcher.waitForSettled();
    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    const notice = messages.find(m => m.authorType === 'agent' && m.agentName === 'Studio' && m.content.includes('人工复核'));
    expect(notice).toBeDefined();
    expect(notice!.content).toContain('缺少错误处理');

    const updatedParent = await wuService.getById(parent.id);
    expect(updatedParent!.status).toBe('done'); // 不打回
    expect(metaOf(updatedParent!.metadata).attestations?.l2).toBeUndefined();
  });

  it('F6-c: 父 done 且 l2 已达成 -> 子 done 仍跳过（其余情况维持现状）', async () => {
    const { parent, child } = await createParentAndReviewWait('实现功能 P', executorProfile.id);

    // 人工直推 done 并自带 l2 已达成（如另一评审链已落账）
    await wuService.reviewPassed(parent.id, {
      by: 'human-lead', kind: 'agent-review', ref: 'wu-other',
    });
    expect(metaOf((await wuService.getById(parent.id))!.metadata).attestations?.l2?.verdict).toBe('approved');

    await wuService.transitionStatus(child.id, 'active');
    await wuService.transitionStatus(child.id, 'in_review');
    const childMeta = metaOf((await wuService.getById(child.id))!.metadata);
    childMeta.reviewReport = { approved: true, reason: '重复结论' };
    await new ExecutionJournal().recordStepResult({
      wu: child, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed review report', metadataUpdates: { reviewReport: childMeta.reviewReport } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await wuService.transitionStatus(child.id, 'done');
    // 「不发生」断言：settled 后事件链已落定，比定长 sleep 窗口更强
    await dispatcher.waitForSettled();

    // l2 保持原值（ref 不被迟到结论覆盖）
    const att = metaOf((await wuService.getById(parent.id))!.metadata).attestations;
    expect(att?.l2?.ref).toBe('wu-other');
  });
});

// #523（#516 决议①，2026-09-12）：review 子单建成即在父 WU 线程出声「已派评审」——
// 建单与出声同一动作，消除 happy path 静默段；认领播报照旧不合并
describe('#523 派评审出声', () => {
  it('路径 A：建单即在父 WU 线程出声「已派评审」（恰好一条，含子单标识）', async () => {
    const { parent, child } = await createParentAndReview('实现功能 T1', executorProfile.id);
    expect(child).toBeDefined();

    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    const dispatched = messages.filter(m => m.authorType === 'agent' && m.content.includes('已派评审'));
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].content).toContain(`#${child!.id.slice(0, 8)}`);
  });

  it('dispatchReviewNow 人工补派同样出声「已派评审」（恰好一条，含子单标识）', async () => {
    // 直接建 in_review（create 不触发路径 A 自动派单），人工补派
    const parent = await wuService.create({
      scope: '实现功能 T2', type: 'feature', channelId: 'ch-test',
      assigneeId: executorProfile.id, status: 'in_review',
    });

    const child = await dispatcher.dispatchReviewNow(parent.id);

    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    const dispatched = messages.filter(m => m.authorType === 'agent' && m.content.includes('已派评审'));
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].content).toContain(`#${child.id.slice(0, 8)}`);
  });
});

// #466：路由表 review 档 —— 评审子 WU 查表指名；路由评审=实现者/路由不可用时回池涌现 + 频道出声
describe('#466 routing.review（评审路由）', () => {
  it('频道配置 routing.review → 评审子 WU 指名路由角色（不再涌现/排除约束）', async () => {
    await getChannelConfigStore().update('ch-test', { routing: { review: reviewerProfile.id } });

    const { child } = await createParentAndReview('实现功能 R1', executorProfile.id);
    expect(child).toBeDefined();
    expect(child!.assigneeId).toBe(reviewerProfile.id);
    expect(child!.status).toBe('unassigned');
    const meta = metaOf(child!.metadata);
    expect(meta.excludeAssignee).toBeUndefined();
    expect(meta.selfReview).toBeUndefined();
  });

  it('路由评审 = 实现者本人 → 回池涌现（保留 excludeAssignee）+ 频道出声提醒', async () => {
    await getChannelConfigStore().update('ch-test', { routing: { review: executorProfile.id } });

    const { parent, child } = await createParentAndReview('实现功能 R2', executorProfile.id);
    expect(child).toBeDefined();
    expect(child!.assigneeId).toBeNull();
    const meta = metaOf(child!.metadata);
    expect(meta.excludeAssignee).toBe(executorProfile.id);
    expect(meta.selfReview).toBeUndefined();

    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    const notice = messages.find(m => m.content.includes('路由') && m.content.includes('Executor'));
    expect(notice).toBeDefined();
  });

  it('路由评审 inactive → 回池涌现 + 频道出声提醒', async () => {
    await getChannelConfigStore().update('ch-test', { routing: { review: reviewerProfile.id } });
    await getAgentStore().updateProfile(reviewerProfile.id, { status: 'inactive' });

    const { parent, child } = await createParentAndReview('实现功能 R3', executorProfile.id);
    expect(child).toBeDefined();
    expect(child!.assigneeId).toBeNull();

    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    const notice = messages.find(m => m.content.includes('Reviewer'));
    expect(notice).toBeDefined();
  });

  it('路由评审被移出频道 → 回池涌现 + 频道出声提醒', async () => {
    await getChannelConfigStore().update('ch-test', {
      members: stringifyChannels([executorProfile.id, reviewerProfile.id]),
      routing: { review: 'p-outsider' },
    });
    await getAgentStore().createProfile({
      id: 'p-outsider', name: 'Outsider', description: null,
      channels: '[]', status: 'active', provider: null,
      createdAt: '2026-09-09T00:00:00Z', updatedAt: '2026-09-09T00:00:00Z',
    });

    const { parent, child } = await createParentAndReview('实现功能 R4', executorProfile.id);
    expect(child).toBeDefined();
    expect(child!.assigneeId).toBeNull();

    const messages = await getChannelMessageStore().queryMessages('ch-test', { workUnitId: parent.id });
    const notice = messages.find(m => m.content.includes('Outsider'));
    expect(notice).toBeDefined();
  });
});

describe('P7: STUDIO_AUTO_REVIEW 开关（fake/无凭证环境豁免自动评审）', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('STUDIO_AUTO_REVIEW=false：in_review 事件链不自动建评审子 WU', async () => {
    vi.stubEnv('STUDIO_AUTO_REVIEW', 'false');
    const { child } = await createParentAndReview('实现功能 P7', executorProfile.id);
    expect(child).toBeUndefined();
  });

  it('STUDIO_AUTO_REVIEW=false：对账 redispatchReview 同样不建单', async () => {
    vi.stubEnv('STUDIO_AUTO_REVIEW', 'false');
    const parent = await wuService.create({
      scope: '实现功能 P7R',
      type: 'feature',
      channelId: 'ch-test',
      assigneeId: executorProfile.id,
      status: 'active',
    });
    const inReview = await wuService.transitionStatus(parent.id, 'in_review');
    await dispatcher.waitForSettled();
    const out = await dispatcher.redispatchReview(inReview);
    expect(out).toBeNull();
    const snapshots = await (await workUnitSnapshotReader()).list();
    expect(snapshots.find(s => s.parentId === parent.id && s.type === 'review')).toBeUndefined();
  });

  it('默认（未设置/其他值）照旧自动派评审', async () => {
    vi.stubEnv('STUDIO_AUTO_REVIEW', 'true');
    const { child } = await createParentAndReview('实现功能 P7D', executorProfile.id);
    expect(child).toBeDefined();
  });
});

describe('2026-09 性能治理：路径 A 事件链失败 30s 进程内重试', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function createActiveParent(scope: string) {
    return wuService.create({
      scope,
      type: 'feature',
      channelId: 'ch-test',
      assigneeId: executorProfile.id,
      status: 'active',
    });
  }

  async function findReviewChild(parentId: string) {
    return (await workUnitSnapshotReader()).list().then(snaps =>
      snaps.find(s => s.parentId === parentId && s.type === 'review'));
  }

  it('首次建单瞬时失败 → 30s 后自动重试成功建评审子 WU', async () => {
    vi.useFakeTimers();
    // 首次事件链 getChannel 抖动失败一次，其后恢复正常（spyOn 默认透传原实现）
    const getChannelSpy = vi.spyOn(getChannelConfigStore(), 'get')
      .mockRejectedValueOnce(new Error('fs jitter'));

    const parent = await createActiveParent('实现功能 RT1');
    await wuService.transitionStatus(parent.id, 'in_review');
    await dispatcher.waitForSettled(); // 首链落定：失败 + 重试已挂
    expect(await findReviewChild(parent.id)).toBeUndefined();
    expect(getChannelSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(REVIEW_DISPATCH_RETRY_DELAY_MS);
    await dispatcher.waitForSettled();

    const child = await findReviewChild(parent.id);
    expect(child).toBeDefined();
    expect(child!.status).toBe('unassigned');
    getChannelSpy.mockRestore();
  });

  it('#707: 重启时为未到期的持久重试补建定时器', async () => {
    vi.useFakeTimers();
    eventBus.unsubscribeAll?.('workunit.status_changed');
    const parent = await createActiveParent('实现功能 RT1R');
    await wuService.transitionStatus(parent.id, 'in_review');
    const current = (await (await workUnitSnapshotReader()).list({ id: parent.id }))[0]!;
    const nextAttemptAt = new Date(Date.now() + REVIEW_DISPATCH_RETRY_DELAY_MS).toISOString();
    const queued = {
      ...current,
      effects: current.effects?.map(effect => ({ ...effect, nextAttemptAt })),
    };
    await getWorkUnitStore().commitSnapshot({
      type: 'updated', wuId: parent.id, timestamp: new Date().toISOString(),
      data: queued as unknown as Record<string, unknown>,
    }, queued);

    const restartedStore = initStore(tmpDir);
    registerAgentPersistencePorts();
    registerChannelPersistencePorts();
    const restarted = new ReviewDispatcher(restartedStore, new WorkUnitService(restartedStore));
    const getChannelSpy = vi.spyOn(getChannelConfigStore(), 'get');
    await restarted.recoverEffects();
    expect(getChannelSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(REVIEW_DISPATCH_RETRY_DELAY_MS);
    await restarted.waitForSettled();
    expect(getChannelSpy).toHaveBeenCalled();
    expect(await (await workUnitSnapshotReader()).list().then(snaps => snaps.find(s => s.parentId === parent.id && s.type === 'review'))).toBeDefined();
  });

  it('三次执行都失败 → 永久失败，不再叠加重试', async () => {
    vi.useFakeTimers();
    const getChannelSpy = vi.spyOn(getChannelConfigStore(), 'get')
      .mockRejectedValue(new Error('persistent jitter'));

    const parent = await createActiveParent('实现功能 RT2');
    await wuService.transitionStatus(parent.id, 'in_review');
    await dispatcher.waitForSettled();

    for (let retry = 0; retry < 2; retry++) {
      await vi.advanceTimersByTimeAsync(REVIEW_DISPATCH_RETRY_DELAY_MS);
      await dispatcher.waitForSettled();
    }
    expect(await findReviewChild(parent.id)).toBeUndefined();
    expect(getChannelSpy).toHaveBeenCalledTimes(3);
    const persisted = (await (await workUnitSnapshotReader()).list({ id: parent.id }))[0]!;
    expect(persisted.effects?.[0]).toMatchObject({ status: 'failed', attempts: 3 });
    expect(mockDispatchMonitorAlerts).toHaveBeenCalledWith([expect.objectContaining({
      source: 'review_redispatch', level: 'critical', relatedTaskIds: [parent.id],
    })]);

    // 永久失败后不再执行。
    await vi.advanceTimersByTimeAsync(REVIEW_DISPATCH_RETRY_DELAY_MS * 2);
    await dispatcher.waitForSettled();
    expect(getChannelSpy).toHaveBeenCalledTimes(3);
    getChannelSpy.mockRestore();
  });

  it('#707: 启动恢复期间达到重试上限同样升 critical', async () => {
    eventBus.unsubscribeAll?.('workunit.status_changed');
    const parent = await createActiveParent('实现功能 RT2R');
    await wuService.transitionStatus(parent.id, 'in_review');
    const current = (await (await workUnitSnapshotReader()).list({ id: parent.id }))[0]!;
    const queued = {
      ...current,
      effects: current.effects?.map(effect => ({ ...effect, attempts: 2 })),
    };
    await getWorkUnitStore().commitSnapshot({
      type: 'updated', wuId: parent.id, timestamp: new Date().toISOString(),
      data: queued as unknown as Record<string, unknown>,
    }, queued);

    const restartedStore = initStore(tmpDir);
    registerChannelPersistencePorts();
    vi.spyOn(getChannelConfigStore(), 'get').mockRejectedValue(new Error('still failing'));
    const restarted = new ReviewDispatcher(restartedStore, new WorkUnitService(restartedStore));
    await restarted.recoverEffects();

    expect(mockDispatchMonitorAlerts).toHaveBeenCalledWith([expect.objectContaining({
      source: 'review_redispatch', level: 'critical', relatedTaskIds: [parent.id],
    })]);
  });

  it('重试触发时父 WU 已离开 in_review（人工已收口）→ 跳过不建单', async () => {
    vi.useFakeTimers();
    vi.spyOn(getChannelConfigStore(), 'get').mockRejectedValueOnce(new Error('fs jitter'));

    const parent = await createActiveParent('实现功能 RT3');
    await wuService.transitionStatus(parent.id, 'in_review');
    await dispatcher.waitForSettled();

    // 人工在对账/重试前直接收口到 done
    await wuService.transitionStatus(parent.id, 'done');
    await dispatcher.waitForSettled();

    await vi.advanceTimersByTimeAsync(REVIEW_DISPATCH_RETRY_DELAY_MS);
    await dispatcher.waitForSettled();
    expect(await findReviewChild(parent.id)).toBeUndefined();
  });
});
