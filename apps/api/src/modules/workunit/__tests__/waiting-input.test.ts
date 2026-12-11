// F5 双向沟通：waiting-input（挂起恢复 + 超时提醒）测试
// #176（决策 #57 D2/D3）：复活扩全 blocked + 「关闭」指令 + CTA 统一 + 提醒扫描扩面
// #585：requirement-guard 挂起的放行口令（「确认执行」→ requirementOverride 标记放行）
// 约定与 message-routing.test.ts 一致：真实 FileStore（tmpdir）+ 真实 WorkUnitService
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { v4 as uuidv4 } from 'uuid';
import { FileStore } from '@dommaker/studio-shared';
import type { ChannelMessageData } from '../../channels/persistence-types.js';
import { getChannelConfigStore, getChannelMessageStore, getWorkUnitStore, initStore } from '../../../core/store.js';
import { WorkUnitService } from '../workunit-review.js';
import { ExecutionJournal } from '../execution-journal.js';
import { parseSnapshotMetadata } from '../run-partitions.js';
import type { WorkUnitMetadata } from '../workunit.types.js';
import {
  resumeWaitingWorkUnit,
  resumeBlockedWorkUnitFromWeb,
  closeBlockedWorkUnitFromWeb,
  WEB_RESUME_PLACEHOLDER,
  scanWaitingForInputReminders,
  getReminderThresholdMs,
} from '../waiting-input.js';

const { mockPostWuSystemMessage } = vi.hoisted(() => ({ mockPostWuSystemMessage: vi.fn() }));

// wu-messenger 间谍包装：真实发送保留（消息断言不受影响），另断言委托参数（milestone 等）
vi.mock('../wu-messenger.js', async (importOriginal) => {
  const orig = await importOriginal() as { postWuSystemMessage: (...args: unknown[]) => Promise<unknown> };
  mockPostWuSystemMessage.mockImplementation(orig.postWuSystemMessage);
  return { ...orig, postWuSystemMessage: mockPostWuSystemMessage };
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-input-test-'));
let fileStore: FileStore;
let wuService: WorkUnitService;
let channelId: string;
let studioEventsFile: string;

/** 读测试隔离的 studio-events.jsonl（STUDIO_EVENTS_FILE 指向），返回解析后的事件行 */
function readStudioEvents(): Array<{ type: string; payload: string; level?: string }> {
  if (!fs.existsSync(studioEventsFile)) return [];
  return fs.readFileSync(studioEventsFile, 'utf8')
    .split('\n').filter(Boolean)
    .map(line => JSON.parse(line));
}

function metaOf(snapshot: { metadata: string | null }): WorkUnitMetadata {
  return parseSnapshotMetadata(snapshot);
}

async function findWu(id: string) {
  const snapshots = await getWorkUnitStore().getIndex();
  return snapshots.find(s => s.id === id)!;
}

/** 创建挂起中的 WorkUnit（blocked + waitingForInput）并写一条 anchor 消息 */
async function createParkedWorkUnit(overrides?: Partial<WorkUnitMetadata>, waitingSince?: string) {
  const wu = await wuService.create({
    scope: '实现登录功能',
    channelId,
    type: 'task',
    status: 'active',
    assigneeId: 'instance-1',
    metadata: { title: '登录功能' },
  });
  await wuService.transitionStatus(wu.id, 'blocked');
  const parkedMeta: WorkUnitMetadata = {
    title: '登录功能',
    waitingForInput: true,
    waitingQuestion: '使用 OAuth 还是账号密码？',
    waitingSince: waitingSince ?? new Date().toISOString(),
    ...(waitingSince ? { blockedAt: waitingSince } : {}),
    waitingReminded: false,
    ...overrides,
  };
  await new ExecutionJournal().recordStepResult({
    wu, metadata: {}, action: 'need_input',
    result: { action: 'need_input', summary: parkedMeta.waitingQuestion ?? '等待输入', metadataUpdates: parkedMeta },
    guardUpdates: {}, freshnessUpdates: {},
    bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
  });

  const anchor: ChannelMessageData = {
    id: uuidv4(), channelId, authorType: 'human', agentName: null,
    content: '@agent 实现登录功能', replyToId: null, meta: '{}',
    workUnitId: wu.id, createdAt: new Date().toISOString(),
  };
  await getChannelMessageStore().appendMessage(channelId, anchor);
  return { wu, anchor };
}

beforeEach(async () => {
  mockPostWuSystemMessage.mockClear(); // 清调用记录（保留间谍包装的实现）
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  studioEventsFile = path.join(tmpDir, 'studio-events.jsonl');
  process.env.STUDIO_EVENTS_FILE = studioEventsFile; // 事件落盘隔离到 tmpdir
  fileStore = initStore(tmpDir);
  wuService = new WorkUnitService(fileStore);
  channelId = `ch-waiting-${Date.now()}`;
  await getChannelConfigStore().create({
    id: channelId, name: '#waiting-test', type: 'rnd',
     defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null, members: '[]',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
});

afterAll(() => {
  delete process.env.STUDIO_EVENTS_FILE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('resumeWaitingWorkUnit', () => {
  it('人类回复 → 解除挂起（blocked → active），回复写入 pendingReplies（无挂载 loop 也生效）', async () => {
    const { wu } = await createParkedWorkUnit();

    // 注意：此处没有任何 AgentLoop 挂载 —— 恢复只依赖 WorkUnit 状态
    const resumed = await resumeWaitingWorkUnit(wu.id, '用 OAuth', fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('active');
    const meta = metaOf(after);
    expect(meta.waitingForInput).toBe(false);
    expect(meta.waitingReminded).toBe(false);
    expect(meta.pendingReplies).toEqual(['用 OAuth']);
  });

  it('恢复前多条回复 → 追加拼接', async () => {
    const { wu } = await createParkedWorkUnit();

    await resumeWaitingWorkUnit(wu.id, '用 OAuth', fileStore);
    // 第二条回复到达时 loop 尚未消费 pendingReplies（仍 active）
    const again = await resumeWaitingWorkUnit(wu.id, '只接 Google', fileStore);

    expect(again).toBe(true);
    const meta = metaOf(await findWu(wu.id));
    expect(meta.pendingReplies).toEqual(['用 OAuth', '只接 Google']);
  });

  it('#176（决策 #57 D2）：卡住型 blocked（无 waitingForInput）回复即复活 —— 重置 consecutiveStuck/blockReason、记 resumeCount、timeoutReleaseCount 终身保留', async () => {
    const { wu } = await createParkedWorkUnit({
      waitingForInput: false,
      consecutiveStuck: 3,
      blockReason: 'stuck: 连续 3 步无进展',
      timeoutReleaseCount: 3,
    });

    const resumed = await resumeWaitingWorkUnit(wu.id, '重试，换方案 B', fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('active');
    const meta = metaOf(after);
    expect(meta.consecutiveStuck).toBe(0);
    expect(meta.blockReason).toBeUndefined();
    expect(meta.resumeCount).toBe(1);
    expect(meta.timeoutReleaseCount).toBe(3); // 终身保留（#63 的 3 次上限不可被复活绕过）
    expect(meta.pendingReplies).toEqual(['重试，换方案 B']);
  });

  it('#176（决策 #57 D5）：复活不限次，resumeCount 在既有值上累加（观测钩子）', async () => {
    const { wu } = await createParkedWorkUnit({ waitingForInput: false, resumeCount: 2 });

    await resumeWaitingWorkUnit(wu.id, '继续', fileStore);

    expect(metaOf(await findWu(wu.id)).resumeCount).toBe(3);
  });

  it('#499：active WorkUnit（无 pendingReplies）线程回复 → 入 pendingReplies 缓冲（不再静默吞掉），状态不动', async () => {
    const wu = await wuService.create({ scope: 't', channelId, type: 'task', status: 'active', assigneeId: 'i-1' });

    const resumed = await resumeWaitingWorkUnit(wu.id, 'hello', fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('active');
    expect(metaOf(after).pendingReplies).toEqual(['hello']);
  });

  it('#499：active WorkUnit 执行中连续回复（缓冲空 → 有）逐条保留，下轮 prompt 注入', async () => {
    const wu = await wuService.create({ scope: 't', channelId, type: 'task', status: 'active', assigneeId: 'i-1' });

    await resumeWaitingWorkUnit(wu.id, '第一条', fileStore);
    await resumeWaitingWorkUnit(wu.id, '第二条', fileStore);

    const meta = metaOf(await findWu(wu.id));
    expect(meta.pendingReplies).toEqual(['第一条', '第二条']);
  });

  it('in_review WorkUnit（终态审阅中）回复不缓冲 → false，不动状态', async () => {
    const wu = await wuService.create({ scope: 't', channelId, type: 'task', status: 'active', assigneeId: 'i-1' });
    await wuService.transitionStatus(wu.id, 'in_review');

    const resumed = await resumeWaitingWorkUnit(wu.id, 'hello', fileStore);

    expect(resumed).toBe(false);
    const after = await findWu(wu.id);
    expect(after.status).toBe('in_review');
    expect(metaOf(after).pendingReplies).toBeUndefined();
  });

  it('WorkUnit 不存在 → false，不抛错', async () => {
    await expect(resumeWaitingWorkUnit('no-such-wu', 'hi', fileStore)).resolves.toBe(false);
  });

  it('#170（决策 #65-1）: 并发人类回复经锁内合并写不丢（pendingReplies 全部保留）', async () => {
    const { wu } = await createParkedWorkUnit();

    // 第一条回复解除挂起（→ active + pendingReplies=['回复1']）
    await resumeWaitingWorkUnit(wu.id, '回复1', fileStore);
    // 已恢复但 loop 尚未消费 pendingReplies 的窗口内，两条回复并发到达
    await Promise.all([
      resumeWaitingWorkUnit(wu.id, '回复2', fileStore),
      resumeWaitingWorkUnit(wu.id, '回复3', fileStore),
    ]);

    const meta = metaOf(await findWu(wu.id));
    expect(meta.pendingReplies).toHaveLength(3);
    expect(meta.pendingReplies).toEqual(expect.arrayContaining(['回复1', '回复2', '回复3']));
  });
});

describe('#176（决策 #57 D2）：「关闭」显式关闭指令', () => {
  it('blocked 线程回复「关闭」→ closed + 频道确认 + workunit:closed 结构化事件（双出声）', async () => {
    const { wu } = await createParkedWorkUnit({
      waitingForInput: false,
      blockReason: 'stuck: 连续 3 步无进展',
      blockedAt: new Date().toISOString(),
    });

    const handled = await resumeWaitingWorkUnit(wu.id, '关闭', fileStore);

    expect(handled).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('closed');
    // 关闭指令不进入 pendingReplies（不复活、无下一步可注入）
    expect(metaOf(after).pendingReplies ?? []).toEqual([]);
    // 频道出声
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    expect(messages.some(m => m.content.includes('已按你的要求关闭'))).toBe(true);
    // 结构化事件出声（含原因与关闭来源）
    const closedEvents = readStudioEvents()
      .filter(e => e.type === 'workunit:closed')
      .map(e => ({ ...e, payload: JSON.parse(e.payload) }));
    expect(closedEvents).toHaveLength(1);
    expect(closedEvents[0].payload).toMatchObject({
      workUnitId: wu.id,
      closedBy: 'human-command',
    });
  });

  it('「关闭」容忍首尾空白（「  关闭  」同样生效）', async () => {
    const { wu } = await createParkedWorkUnit({ waitingForInput: false });

    const handled = await resumeWaitingWorkUnit(wu.id, '  关闭\n', fileStore);

    expect(handled).toBe(true);
    expect((await findWu(wu.id)).status).toBe('closed');
  });

  it('decision/spec 裁剪状态机无 closed → 关闭被拒，频道说明，状态不变', async () => {
    const wu = await wuService.create({
      scope: '决策单', channelId, type: 'decision', status: 'unassigned',
      metadata: { title: '决策单' },
    });
    await wuService.transitionStatus(wu.id, 'active');
    await wuService.transitionStatus(wu.id, 'blocked');

    const handled = await resumeWaitingWorkUnit(wu.id, '关闭', fileStore);

    expect(handled).toBe(true); // 指令已被消费（拒绝也是一种处理）
    expect((await findWu(wu.id)).status).toBe('blocked');
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    expect(messages.some(m => m.content.includes('不支持'))).toBe(true);
  });
});

describe('scanWaitingForInputReminders', () => {
  it('挂起超过阈值 → 发一条提醒（含标题与问题摘要），并标记 waitingReminded', async () => {
    const old = new Date(Date.now() - 31 * 60_000).toISOString();
    const { wu, anchor } = await createParkedWorkUnit({}, old);

    const count = await scanWaitingForInputReminders(fileStore);

    expect(count).toBe(1);
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    const reminders = messages.filter(m => m.content.includes('正在等待你的回复'));
    expect(reminders).toHaveLength(1);
    expect(reminders[0].content).toContain('登录功能');
    expect(reminders[0].content).toContain('使用 OAuth 还是账号密码？');
    expect(reminders[0].authorType).toBe('agent');
    expect(reminders[0].replyToId).toBe(anchor.id); // 挂在同一线程
    // #176（决策 #57 D3-1）：提醒携带统一 CTA（回复继续 / 回复「关闭」/ 24h 死信预告）
    expect(reminders[0].content).toContain('回复本线程即可继续执行');
    expect(reminders[0].content).toContain('回复「关闭」即可');
    expect(reminders[0].content).toContain('24 小时无介入将自动关闭');
    // 2026-07 PMO-flow UX §10：超时提醒 → 以里程碑消息委托 wu-messenger
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: wu.id }),
      expect.stringContaining('正在等待你的回复'),
      expect.objectContaining({ milestone: true, fileStore }),
    );
    expect(metaOf(await findWu(wu.id)).waitingReminded).toBe(true);
  });

  it('同一挂起只提醒一次（重复扫描不再发）', async () => {
    const old = new Date(Date.now() - 31 * 60_000).toISOString();
    await createParkedWorkUnit({}, old);

    expect(await scanWaitingForInputReminders(fileStore)).toBe(1);
    expect(await scanWaitingForInputReminders(fileStore)).toBe(0);
    expect(await scanWaitingForInputReminders(fileStore)).toBe(0);
  });

  it('未超阈值的挂起不提醒', async () => {
    await createParkedWorkUnit(); // waitingSince = now

    expect(await scanWaitingForInputReminders(fileStore)).toBe(0);
  });

  it('恢复后重置提醒标记 → 下次挂起可再提醒', async () => {
    const old = new Date(Date.now() - 31 * 60_000).toISOString();
    const { wu } = await createParkedWorkUnit({}, old);
    await scanWaitingForInputReminders(fileStore);

    // 人类回复恢复（waitingReminded 重置）
    await resumeWaitingWorkUnit(wu.id, '用 OAuth', fileStore);
    expect(metaOf(await findWu(wu.id)).waitingReminded).toBe(false);

    // 恢复后不再提醒（已不再挂起）
    expect(await scanWaitingForInputReminders(fileStore)).toBe(0);
  });

  it('#176（决策 #57 D3-2）：扫描扩面 —— 非 waitingForInput 的卡住型 blocked 同样提醒（含原因摘要 + 统一 CTA）', async () => {
    const blockedAt = new Date(Date.now() - 31 * 60_000).toISOString();
    const wu = await wuService.create({
      scope: '卡住的任务', channelId, type: 'task', status: 'active', assigneeId: 'instance-1',
      metadata: { title: '卡住的任务' },
    });
    await wuService.transitionStatus(wu.id, 'blocked');
    await new ExecutionJournal().recordStepResult({
      wu, metadata: {}, action: 'need_input',
      result: { action: 'need_input', summary: '卡住', metadataUpdates: { blockReason: 'stuck: 连续 3 步无进展', blockedAt } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    const anchor: ChannelMessageData = {
      id: uuidv4(), channelId, authorType: 'human', agentName: null,
      content: '@agent 卡住的任务', replyToId: null, meta: '{}',
      workUnitId: wu.id, createdAt: new Date().toISOString(),
    };
    await getChannelMessageStore().appendMessage(channelId, anchor);

    const count = await scanWaitingForInputReminders(fileStore);

    expect(count).toBe(1);
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    const reminders = messages.filter(m => m.content.includes('回复本线程即可继续执行'));
    expect(reminders).toHaveLength(1);
    expect(reminders[0].content).toContain('卡住的任务');
    expect(reminders[0].content).toContain('stuck: 连续 3 步无进展'); // blockReason 摘要
    expect(metaOf(await findWu(wu.id)).waitingReminded).toBe(true);
    // 一次性标记：复扫不再发
    expect(await scanWaitingForInputReminders(fileStore)).toBe(0);
  });

  it('#176（决策 #57 D3-2）：提醒计时基准取 blockedAt（刚 blocked 的老 WU 不被秒提醒）', async () => {
    const wu = await wuService.create({
      scope: '老任务刚卡住', channelId, type: 'task', status: 'active', assigneeId: 'instance-1',
      metadata: { title: '老任务刚卡住' },
    });
    await wuService.transitionStatus(wu.id, 'blocked');
    // blockedAt 仅 10 分钟前（< 30min 阈值），即使 updatedAt 更老也不提醒
    await new ExecutionJournal().recordStepResult({
      wu, metadata: {}, action: 'need_input',
      result: { action: 'need_input', summary: '刚卡住', metadataUpdates: { blockReason: 'stuck: x', blockedAt: new Date(Date.now() - 10 * 60_000).toISOString() } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    expect(await scanWaitingForInputReminders(fileStore)).toBe(0);
  });
});

describe('#185（决策 #87 D2）：Web 按钮通道（纯授权复活 + 关闭原语）', () => {
  it('卡住型 blocked → resumeBlockedWorkUnitFromWeb：共享复活原语（重置计数 + 固定占位文案注入 pendingReplies）+ Studio 里程碑消息（#62 双出声）', async () => {
    const { wu } = await createParkedWorkUnit({
      waitingForInput: false,
      consecutiveStuck: 3,
      blockReason: 'stuck: 连续 3 步无进展',
      timeoutReleaseCount: 2,
      resumeCount: 1,
    });

    const resumed = await resumeBlockedWorkUnitFromWeb(wu.id, fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('active');
    const meta = metaOf(after);
    expect(meta.consecutiveStuck).toBe(0);
    expect(meta.blockReason).toBeUndefined();
    expect(meta.resumeCount).toBe(2); // 既有值上累加
    expect(meta.timeoutReleaseCount).toBe(2); // 终身保留
    expect(meta.pendingReplies).toEqual([WEB_RESUME_PLACEHOLDER]);
    expect(WEB_RESUME_PLACEHOLDER).toBe('（人类在 Web 端授权继续执行）');
    // #62 双出声：按钮动作在频道不可见 → 补 Studio 系统消息里程碑
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: wu.id }),
      expect.stringContaining('继续执行'),
      expect.objectContaining({ milestone: true, fileStore }),
    );
  });

  it('NEED_INPUT 型 blocked 同样可复活（端点不设类型门槛，分类型显示是 UI 层决策 D3）', async () => {
    const { wu } = await createParkedWorkUnit(); // waitingForInput: true

    const resumed = await resumeBlockedWorkUnitFromWeb(wu.id, fileStore);

    expect(resumed).toBe(true);
    expect((await findWu(wu.id)).status).toBe('active');
  });

  it('active WorkUnit（无 pendingReplies）→ false，不动状态', async () => {
    const wu = await wuService.create({ scope: 't', channelId, type: 'task', status: 'active', assigneeId: 'i-1' });

    await expect(resumeBlockedWorkUnitFromWeb(wu.id, fileStore)).resolves.toBe(false);
    expect((await findWu(wu.id)).status).toBe('active');
  });

  it('WorkUnit 不存在 → false，不抛错', async () => {
    await expect(resumeBlockedWorkUnitFromWeb('no-such-wu', fileStore)).resolves.toBe(false);
  });

  it('blocked task → closeBlockedWorkUnitFromWeb：closed + 频道确认 + workunit:closed 事件（human-command，死信关闭路径）', async () => {
    const { wu } = await createParkedWorkUnit({
      waitingForInput: false,
      blockReason: 'stuck: 连续 3 步无进展',
      blockedAt: new Date().toISOString(),
    });

    const outcome = await closeBlockedWorkUnitFromWeb(wu.id, fileStore);

    expect(outcome).toBe('closed');
    expect((await findWu(wu.id)).status).toBe('closed');
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    expect(messages.some(m => m.content.includes('已按你的要求关闭'))).toBe(true);
    const closedEvents = readStudioEvents()
      .filter(e => e.type === 'workunit:closed')
      .map(e => ({ ...e, payload: JSON.parse(e.payload) }));
    expect(closedEvents).toHaveLength(1);
    expect(closedEvents[0].payload).toMatchObject({
      workUnitId: wu.id,
      closedBy: 'human-command',
    });
  });

  it('decision 类型（裁剪状态机无 closed）→ rejected-no-closed-state + 频道说明，状态不变', async () => {
    const wu = await wuService.create({
      scope: '决策单', channelId, type: 'decision', status: 'unassigned',
      metadata: { title: '决策单' },
    });
    await wuService.transitionStatus(wu.id, 'active');
    await wuService.transitionStatus(wu.id, 'blocked');

    const outcome = await closeBlockedWorkUnitFromWeb(wu.id, fileStore);

    expect(outcome).toBe('rejected-no-closed-state');
    expect((await findWu(wu.id)).status).toBe('blocked');
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    expect(messages.some(m => m.content.includes('不支持'))).toBe(true);
  });

  it('非 blocked / 不存在 → not-found-or-not-blocked', async () => {
    const wu = await wuService.create({ scope: 't', channelId, type: 'task', status: 'active', assigneeId: 'i-1' });

    await expect(closeBlockedWorkUnitFromWeb(wu.id, fileStore)).resolves.toBe('not-found-or-not-blocked');
    await expect(closeBlockedWorkUnitFromWeb('no-such-wu', fileStore)).resolves.toBe('not-found-or-not-blocked');
  });
});

describe('getReminderThresholdMs', () => {
  it('默认 30 分钟', () => {
    expect(getReminderThresholdMs({})).toBe(30 * 60_000);
  });

  it('STUDIO_INPUT_REMINDER_MINUTES 覆盖', () => {
    expect(getReminderThresholdMs({ STUDIO_INPUT_REMINDER_MINUTES: '5' })).toBe(5 * 60_000);
  });

  it('非法值回落默认', () => {
    expect(getReminderThresholdMs({ STUDIO_INPUT_REMINDER_MINUTES: 'abc' })).toBe(30 * 60_000);
    expect(getReminderThresholdMs({ STUDIO_INPUT_REMINDER_MINUTES: '-3' })).toBe(30 * 60_000);
  });
});

describe('#162（T8-E1）: WU 级 token 预算到线挂起的人三选', () => {
  /** 预算到线挂起中的 WU：blocked + waitingForInput + waitingReason='wu-token-budget' */
  const createBudgetParkedWu = () => createParkedWorkUnit({
    waitingReason: 'wu-token-budget',
    waitingQuestion: '已消耗 1,500 token，达到上限 1,000，已暂停等你决定',
    tokenBudget: 1000,
    _cumulativeTokens: 1500,
  });

  it('「追加预算」→ 已用量之上再加一份原上限，清挂起回 active', async () => {
    const { wu } = await createBudgetParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '追加预算', fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('active');
    const meta = metaOf(after);
    expect(meta.tokenBudget).toBe(2500); // 1500 已用量 + 1000 原上限
    expect(meta.waitingForInput).toBe(false);
    expect(meta.waitingReason).toBeUndefined();
    expect(meta.blockReason).toBeUndefined();
    expect(meta.pendingReplies).toBeUndefined(); // 机制交互回复不进 prompt
  });

  it('「追加预算 <数值>」→ 上限改为指定数值后回 active', async () => {
    const { wu } = await createBudgetParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '追加预算 3000000', fileStore);

    expect(resumed).toBe(true);
    expect((await findWu(wu.id)).status).toBe('active');
    expect(metaOf(await findWu(wu.id)).tokenBudget).toBe(3_000_000);
  });

  it('指定数值 ≤ 已用量 → 拒绝并继续等待（仍 blocked 挂起 + 提示重发）', async () => {
    const { wu } = await createBudgetParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '追加预算 1200', fileStore);

    expect(resumed).toBe(false);
    const after = await findWu(wu.id);
    expect(after.status).toBe('blocked');
    const meta = metaOf(after);
    expect(meta.waitingForInput).toBe(true);
    expect(meta.tokenBudget).toBe(1000); // 上限未被改小
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: wu.id }),
      expect.stringContaining('新上限需要大于'),
      expect.objectContaining({ fileStore }),
    );
  });

  it('「收尾」→ 用现有产出提交审查（blocked 经 active 中转到 in_review）', async () => {
    const { wu } = await createBudgetParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '收尾', fileStore);

    expect(resumed).toBe(true);
    expect((await findWu(wu.id)).status).toBe('in_review');
    const meta = metaOf(await findWu(wu.id));
    expect(meta.waitingForInput).toBe(false);
    expect(meta.waitingReason).toBeUndefined();
  });

  it('「放弃」→ 结束任务（closed）', async () => {
    const { wu } = await createBudgetParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '放弃', fileStore);

    expect(resumed).toBe(true);
    expect((await findWu(wu.id)).status).toBe('closed');
  });

  it('未识别回复 → 继续等待并重述三选（人读面无机制黑话）', async () => {
    const { wu } = await createBudgetParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '我先想想', fileStore);

    expect(resumed).toBe(false);
    const after = await findWu(wu.id);
    expect(after.status).toBe('blocked');
    expect(metaOf(after).waitingForInput).toBe(true);
    const repost = mockPostWuSystemMessage.mock.calls.find(
      (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('追加预算'),
    );
    expect(repost).toBeDefined();
    for (const jargon of ['WU', 'metadata', '熔断', '闸']) {
      expect(repost![1] as string).not.toContain(jargon);
    }
  });
});

describe('#471（Triage 定稿 1）: plan 步数额度到线挂起的回复续期', () => {
  /** plan 步数到线挂起中的 WU：type=plan + blocked + waitingForInput + waitingReason='plan-step-limit' */
  async function createPlanStepParkedWu(overrides?: Partial<WorkUnitMetadata>) {
    const wu = await wuService.create({
      scope: '规划需求 PMO-1: 测试 +requirement-clarify +to-tickets',
      channelId,
      type: 'plan',
      status: 'active',
      assigneeId: 'instance-1',
      metadata: { title: '规划单' },
    });
    await wuService.transitionStatus(wu.id, 'blocked');
    await new ExecutionJournal().recordStepResult({
      wu, metadata: {}, action: 'need_input',
      result: {
        action: 'need_input', summary: '这次规划已推进 60 步，达到步数额度 60，已暂停等你决定',
        metadataUpdates: { waitingReason: 'plan-step-limit', stepCount: 60, ...overrides },
      },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    return wu;
  }

  it('任意回复 → planStepAllowance +60（60→120），清挂起回 active，回复入 pendingReplies', async () => {
    const wu = await createPlanStepParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '继续', fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('active');
    const meta = metaOf(after);
    expect(meta.planStepAllowance).toBe(120); // PLAN_STEP_LIMIT 60 缺省额度 + 续期 60
    expect(meta.waitingForInput).toBe(false);
    expect(meta.waitingReason).toBeUndefined();
    expect(meta.pendingReplies).toEqual(['继续']);
  });

  it('已有授权额度（planStepAllowance=120）→ 在其上续期（120→180）', async () => {
    const wu = await createPlanStepParkedWu({ stepCount: 120, planStepAllowance: 120 });

    const resumed = await resumeWaitingWorkUnit(wu.id, '接着跑', fileStore);

    expect(resumed).toBe(true);
    expect(metaOf(await findWu(wu.id)).planStepAllowance).toBe(180);
  });

  it('「关闭」指令优先于续期（plan 有 closed 边 → 正常关闭）', async () => {
    const wu = await createPlanStepParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '关闭', fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('closed');
    expect(metaOf(after).planStepAllowance).toBeUndefined();
  });
});

describe('#585（ADR 2026-09-17-hooks-layer-shrink 衍生）: 需求/AC 守卫挂起的放行口令', () => {
  /** 需求/AC 守卫挂起中的 WU：blocked + waitingForInput + waitingReason='requirement-guard' */
  const createRequirementParkedWu = () => createParkedWorkUnit({
    waitingReason: 'requirement-guard',
    waitingQuestion: '这项任务缺少需求编号（REQ-xxx）和验收标准，已暂停等你处理',
  });

  it('回复口令「确认执行」→ 落 requirementOverride 放行标记，清挂起回 active', async () => {
    const { wu } = await createRequirementParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '确认执行', fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('active');
    const meta = metaOf(after);
    expect(meta.requirementOverride).toBe(true);
    expect(meta.waitingForInput).toBe(false);
    expect(meta.waitingReason).toBeUndefined();
    expect(meta.pendingReplies).toEqual(['确认执行']);
  });

  it('口令前后带空白同样命中（trim 判定）', async () => {
    const { wu } = await createRequirementParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '  确认执行\n', fileStore);

    expect(resumed).toBe(true);
    expect(metaOf(await findWu(wu.id)).requirementOverride).toBe(true);
  });

  it('非口令回复 → 继续等待并重述处理方式（不落放行标记，仍 blocked）', async () => {
    const { wu } = await createRequirementParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '我再想想', fileStore);

    expect(resumed).toBe(false);
    const after = await findWu(wu.id);
    expect(after.status).toBe('blocked');
    const meta = metaOf(after);
    expect(meta.waitingForInput).toBe(true);
    expect(meta.waitingReason).toBe('requirement-guard');
    expect(meta.requirementOverride).toBeUndefined();
    const repost = mockPostWuSystemMessage.mock.calls.find(
      (c: unknown[]) => typeof c[1] === 'string' && (c[1] as string).includes('确认执行'),
    );
    expect(repost).toBeDefined();
  });

  it('「关闭」指令优先于口令分流（task 有 closed 边 → 正常关闭，不落放行标记）', async () => {
    const { wu } = await createRequirementParkedWu();

    const resumed = await resumeWaitingWorkUnit(wu.id, '关闭', fileStore);

    expect(resumed).toBe(true);
    const after = await findWu(wu.id);
    expect(after.status).toBe('closed');
    expect(metaOf(after).requirementOverride).toBeUndefined();
  });
});

describe('B2：opts.traceId 折进锁内 metadata 写（消路由层独立 refresh 的一次全量 index R/W）', () => {
  it('blocked 复活：traceId 与 pendingReplies 同一次原子落盘', async () => {
    const { wu } = await createParkedWorkUnit();
    const spy = vi.spyOn(getWorkUnitStore(), 'mutateSnapshot');

    const resumed = await resumeWaitingWorkUnit(wu.id, '用 OAuth', fileStore, { traceId: 'trace-fold-blocked' });

    expect(resumed).toBe(true);
    const waitWrite = spy.mock.calls.find(([id]) => id === wu.id);
    expect(waitWrite).toBeDefined();
    const after = await findWu(wu.id);
    expect(after.status).toBe('active');
    const meta = metaOf(after);
    expect(meta.waitingForInput).toBe(false);
    expect(meta.pendingReplies).toEqual(['用 OAuth']);
    expect(meta.traceId).toBe('trace-fold-blocked');
    spy.mockRestore();
  });

  it('active 缓冲：traceId 折进 pendingReplies 追加的同一次锁内写', async () => {
    const wu = await wuService.create({ scope: 't', channelId, type: 'task', status: 'active', assigneeId: 'i-1' });
    const spy = vi.spyOn(getWorkUnitStore(), 'mutateSnapshot');

    const resumed = await resumeWaitingWorkUnit(wu.id, '补充一点', fileStore, { traceId: 'trace-fold-active' });

    expect(resumed).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const meta = metaOf(await findWu(wu.id));
    expect(meta.pendingReplies).toEqual(['补充一点']);
    expect(meta.traceId).toBe('trace-fold-active');
    spy.mockRestore();
  });

  it('不传 opts：行为同前（metadata 不写 traceId）', async () => {
    const { wu } = await createParkedWorkUnit();

    await resumeWaitingWorkUnit(wu.id, '用 OAuth', fileStore);

    expect(metaOf(await findWu(wu.id)).traceId).toBeUndefined();
  });

  it('未消费分支（WU 不存在 / 非 blocked/active）不折叠，返回 false 由调用方补写', async () => {
    const wu = await wuService.create({ scope: 't', channelId, type: 'task', status: 'in_review', assigneeId: 'i-1' });

    expect(await resumeWaitingWorkUnit('wu-ghost', '回复', fileStore, { traceId: 'trace-x' })).toBe(false);
    expect(await resumeWaitingWorkUnit(wu.id, '回复', fileStore, { traceId: 'trace-x' })).toBe(false);
    expect(metaOf(await findWu(wu.id)).traceId).toBeUndefined();
  });
});
