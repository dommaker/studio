// AC-B1-B4: Message routing contract tests
// RED phase — routeMessage function does not exist yet
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { v4 as uuidv4 } from 'uuid';
import { eventBus, FileStore } from '@dommaker/studio-shared';
import type { AgentProfileData } from '../../agents/persistence-types.js';
import type { ChannelMessageData } from '../persistence-types.js';
import { routeMessage } from '../message-routing.js';
import { detectMention } from '../mention-match.js';
import { getChannelMessageService } from '../channel-message.service.js';
import { ExecutionJournal, parseSnapshotMetadata, workUnitSnapshotReader, type WorkUnitSnapshot } from '../../workunit/index.js';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { getAgentStore, getChannelConfigStore, getChannelMessageStore, initStore } from '../../../core/store.js';

let channelId: string;
let tmpDir: string;
let fileStore: FileStore;
let workUnitService: WorkUnitService;

/** 从 FileStore 中按 id 查找 WorkUnit snapshot */
async function findWu(id: string): Promise<WorkUnitSnapshot | null> {
  const snapshots = await (await workUnitSnapshotReader()).list();
  return snapshots.find(s => s.id === id) ?? null;
}

/** 统计 FileStore 中某个 channelId 的 WorkUnit 数量 */
async function countWu(channelId: string): Promise<number> {
  return (await (await workUnitSnapshotReader()).list()).filter(s => s.channelId === channelId).length;
}

function createTestAgent(name: string, status = 'active', overrides?: Partial<AgentProfileData>): Promise<void> {
  const now = new Date().toISOString();
  return getAgentStore().createProfile({
    id: `test-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    description: `test agent ${name}`,
    channels: '[]',
    status,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

describe('Message Routing (AC-B1-B4)', () => {
  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-routing-test-'));
    fileStore = initStore(tmpDir);
    channelId = `test-routing-${Date.now()}`;
    // Create channel config in FileStore for message routing
    await getChannelConfigStore().create({
      id: channelId, name: `#test-routing-${Date.now()}`, type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null,
      members: '[]',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    // 让 singleton service 使用测试 FileStore
    getChannelMessageService().setFileStore(fileStore, getChannelConfigStore(), getChannelMessageStore());
  });

  afterAll(async () => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // Clean up FileStore — recreate dir
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fileStore = initStore(tmpDir);
    workUnitService = new WorkUnitService(fileStore);
    // Re-create channel config + re-inject into singleton
    await getChannelConfigStore().create({
      id: channelId, name: `#test-routing`, type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null,
      members: '[]',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    getChannelMessageService().setFileStore(fileStore, getChannelConfigStore(), getChannelMessageStore());
  });

  // ── AC-A1: @mention binds assigneeId ──

  describe('AC-A1: @mention → assigneeId binding', () => {
    it('sets assigneeId when @mention matches active AgentProfile', async () => {
      const agentData = {
        id: 'assign-agent-1',
        name: 'AssignAgent',
        description: 'assignable',
        channels: '[]',
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await getAgentStore().createProfile(agentData);
      await getChannelConfigStore().update(channelId, { members: JSON.stringify([agentData.id]) });

      const result = await routeMessage(channelId, '@AssignAgent do this', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBe(agentData.id);
    });

    it('sets assigneeId=null when @mention does not match any Agent', async () => {
      const result = await routeMessage(channelId, '@Nobody help me', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBeNull();
    });

    it('sets assigneeId=null when @mention matches inactive Agent', async () => {
      await createTestAgent('InactiveAgent', 'inactive');

      const result = await routeMessage(channelId, '@InactiveAgent do this', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBeNull();
    });

    it('still binds assigneeId when agent is active but has existing WorkUnit', async () => {
      const agentData = {
        id: 'busy-agent-1',
        name: 'BusyAgent',
        description: 'busy',
        channels: '[]',
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await getAgentStore().createProfile(agentData);
      await getChannelConfigStore().update(channelId, { members: JSON.stringify([agentData.id]) });
      // Pre-create a WorkUnit for this agent (simulating busy state)
      await workUnitService.create({ scope: 'existing task', channelId, type: 'task', status: 'active', assigneeId: agentData.id });

      const result = await routeMessage(channelId, '@BusyAgent new task', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBe(agentData.id);
    });
  });

  // ── AC-B1: @mention creates WorkUnit ──

  describe('AC-B1: @mention → WorkUnit', () => {
    it('creates WorkUnit when @mention matches active AgentProfile', async () => {
      await createTestAgent('TestAgent', 'active', { id: 'test-agent-1' });
      await getChannelConfigStore().update(channelId, { members: JSON.stringify(['test-agent-1']) });

      const result = await routeMessage(channelId, '@TestAgent do this task', undefined, { fs: fileStore });

      expect(result.workUnitId).toBeTruthy();
      const wu = await findWu(result.workUnitId!);
      expect(wu).toBeTruthy();
      expect(wu!.scope).toBe('do this task');
      expect(wu!.channelId).toBe(channelId);
      expect(wu!.type).toBe('task');
      // B3a 归属链（决策 D2）：测试频道无默认工程、无显式/需求归属
      // → WU 立即 NEED_INPUT 挂起（blocked），等人回复工程名/路径
      expect(wu!.status).toBe('blocked');
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(true);
      expect(meta.mentionName).toBe('TestAgent');
      expect(meta.waitingForInput).toBe(true);
      expect(meta.waitingReason).toBe('ownership');
    });

    it('creates WorkUnit with matched=false when Agent not found', async () => {
      const result = await routeMessage(channelId, '@UnknownAgent help me', undefined, { fs: fileStore });

      expect(result.workUnitId).toBeTruthy();
      const wu = await findWu(result.workUnitId!);
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(false);
    });

    it('#464：@ 未匹配 → 频道回「未找到角色」说明（转自动认领）', async () => {
      const result = await routeMessage(channelId, '@UnknownAgent help me', undefined, { fs: fileStore });

      const msgs = await getChannelMessageStore().queryMessages(channelId, { workUnitId: result.workUnitId! });
      const notice = msgs.find(m => m.authorType === 'agent' && m.content.includes('未找到角色'));
      expect(notice).toBeTruthy();
      expect(notice!.content).toContain('UnknownAgent');
      expect(notice!.content).toContain('自动认领');
    });

    it('#464：无归属挂起提问带 atHuman（milestone 响铃）', async () => {
      await createTestAgent('ParkedAgent');

      const result = await routeMessage(channelId, '@ParkedAgent do this task', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.status).toBe('blocked'); // parked（无归属挂起）
      const msgs = await getChannelMessageStore().queryMessages(channelId, { workUnitId: result.workUnitId! });
      const question = msgs.find(m => m.authorType === 'agent' && m.content.includes('正在等待你的回复'));
      expect(question).toBeTruthy();
      expect(JSON.parse(question!.meta ?? '{}').atHuman).toBe(true);
    });

    it('scope strips @name prefix', async () => {
      const result = await routeMessage(channelId, '@Agent please analyze this code', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.scope).toBe('please analyze this code');
    });

    it('takes first @mention when multiple present', async () => {
      await createTestAgent('First');

      const result = await routeMessage(channelId, '@First and @Second both look at this', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.mentionName).toBe('First');
    });

    it('publishes workunit.created event', async () => {
      const events: Array<{ workunit: { id: string } }> = [];
      const handler = (payload: { workunit: { id: string } }) => events.push(payload);
      eventBus.subscribe('workunit.created', handler);

      await routeMessage(channelId, '@Someone do something', undefined, { fs: fileStore });

      expect(events.length).toBe(1);
      eventBus.unsubscribe('workunit.created', handler);
    });

    it('associates workUnitId with ChannelMessage', async () => {
      const result = await routeMessage(channelId, '@Agent do this', undefined, { fs: fileStore });

      const found = await getChannelMessageStore().getMessageById(result.id);
      expect(found).not.toBeNull();
      expect(found!.message.workUnitId).toBe(result.workUnitId);
    });
  });

  // ── AC-B2: Thread reply inherits workUnitId ──

  describe('AC-B2: Thread reply inherits workUnitId', () => {
    it('inherits workUnitId from replied message', async () => {
      // Create original message with workUnitId via FileStore
      const wu = await workUnitService.create({ scope: 'original task', channelId, type: 'task', status: 'unassigned' });
      const now = new Date().toISOString();
      const original: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'human', agentName: null,
        content: 'original', replyToId: null, meta: '{}', workUnitId: wu.id, createdAt: now,
      };
      await getChannelMessageStore().appendMessage(channelId, original);

      const reply = await routeMessage(channelId, 'follow up', original.id, { fs: fileStore });

      expect(reply.workUnitId).toBe(wu.id);
      expect(reply.replyToId).toBe(original.id);
    });

    it('workUnitId=null when replied message has no workUnitId', async () => {
      const now = new Date().toISOString();
      const original: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'human', agentName: null,
        content: 'plain msg', replyToId: null, meta: '{}', workUnitId: null, createdAt: now,
      };
      await getChannelMessageStore().appendMessage(channelId, original);

      const reply = await routeMessage(channelId, 'reply to plain', original.id, { fs: fileStore });

      expect(reply.workUnitId).toBeNull();
    });

    it('degrades (no throw) when replyToId points to non-existent message (#327: 与已归档父消息不可区分，统一降级放行)', async () => {
      const reply = await routeMessage(channelId, 'reply to nothing', 'non-existent-id');
      expect(reply.replyToId).toBe('non-existent-id');
      expect(reply.workUnitId ?? null).toBeNull();
    });
  });

  // ── #492: 回复冷层父消息 → 频道系统提示（方案 a，不再静默失效）──

  describe('#492: reply to cold-tier parent posts archive notice', () => {
    it('父消息在冷层（热层不可见）→ 帖子成立 + Studio 系统提示挂在回复线程', async () => {
      const reply = await routeMessage(channelId, '回复已归档话题', 'cold-parent-id', { fs: fileStore });

      // 降级放行行为不变（#327）：帖子成立、workUnitId 落 null、不抛错
      expect(reply.replyToId).toBe('cold-parent-id');
      expect(reply.workUnitId ?? null).toBeNull();
      // #492：频道给出明确反馈，Studio 系统提示挂在该回复线程
      const msgs = await getChannelMessageStore().queryMessages(channelId, {});
      const notice = msgs.find(m =>
        m.authorType === 'agent' && m.agentName === 'Studio' && m.content.includes('该话题已归档'),
      );
      expect(notice).toBeTruthy();
      expect(notice!.content).toContain('回复不会触达任务');
      expect(notice!.replyToId).toBe(reply.id);
    });

    it('热层父消息（正常回复路径）→ 不发归档提示', async () => {
      const now = new Date().toISOString();
      const original: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'human', agentName: null,
        content: 'original', replyToId: null, meta: '{}', workUnitId: null, createdAt: now,
      };
      await getChannelMessageStore().appendMessage(channelId, original);

      const reply = await routeMessage(channelId, 'follow up', original.id, { fs: fileStore });

      expect(reply.replyToId).toBe(original.id);
      const msgs = await getChannelMessageStore().queryMessages(channelId, {});
      expect(msgs.find(m => m.content.includes('该话题已归档'))).toBeUndefined();
    });
  });

  // ── AC-B3: Thread @mention = feedback, no new WorkUnit ──

  describe('AC-B3: Thread @mention does not create new WorkUnit', () => {
    it('does not create WorkUnit when replyToId present + @mention', async () => {
      const wu = await workUnitService.create({ scope: 'task', channelId, type: 'task', status: 'unassigned' });
      const now = new Date().toISOString();
      const original: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'human', agentName: null,
        content: 'original', replyToId: null, meta: '{}', workUnitId: wu.id, createdAt: now,
      };
      await getChannelMessageStore().appendMessage(channelId, original);

      const wuCountBefore = await countWu(channelId);

      const reply = await routeMessage(channelId, '@Agent fix this', original.id, { fs: fileStore });

      const wuCountAfter = await countWu(channelId);
      expect(wuCountAfter).toBe(wuCountBefore);
      expect(reply.workUnitId).toBe(wu.id); // inherited, not new
    });

    it('stores message with replyToId and inherited workUnitId', async () => {
      const wu = await workUnitService.create({ scope: 'task', channelId, type: 'task', status: 'unassigned' });
      const now = new Date().toISOString();
      const original: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'human', agentName: null,
        content: 'original', replyToId: null, meta: '{}', workUnitId: wu.id, createdAt: now,
      };
      await getChannelMessageStore().appendMessage(channelId, original);

      const reply = await routeMessage(channelId, '@Agent please fix', original.id, { fs: fileStore });

      expect(reply.replyToId).toBe(original.id);
      expect(reply.workUnitId).toBe(wu.id);
    });
  });

  // ── AC-B4: Message routing priority ──

  describe('AC-B4: Message routing priority', () => {
    it('plain text → no WorkUnit', async () => {
      const result = await routeMessage(channelId, 'just a message', undefined, { fs: fileStore });

      expect(result.workUnitId).toBeNull();
    });

    it('@mention without replyToId → WorkUnit created', async () => {
      const result = await routeMessage(channelId, '@Someone help', undefined, { fs: fileStore });

      expect(result.workUnitId).toBeTruthy();
    });

    it('replyToId without @mention → no new WorkUnit, inherits', async () => {
      const wu = await workUnitService.create({ scope: 'task', channelId, type: 'task', status: 'unassigned' });
      const now = new Date().toISOString();
      const original: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'human', agentName: null,
        content: 'original', replyToId: null, meta: '{}', workUnitId: wu.id, createdAt: now,
      };
      await getChannelMessageStore().appendMessage(channelId, original);

      const reply = await routeMessage(channelId, 'follow up', original.id, { fs: fileStore });

      expect(reply.workUnitId).toBe(wu.id);
    });

    it('replyToId + @mention → replyToId wins, no new WorkUnit', async () => {
      const wu = await workUnitService.create({ scope: 'task', channelId, type: 'task', status: 'unassigned' });
      const now = new Date().toISOString();
      const original: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'human', agentName: null,
        content: 'original', replyToId: null, meta: '{}', workUnitId: wu.id, createdAt: now,
      };
      await getChannelMessageStore().appendMessage(channelId, original);

      const wuCountBefore = await countWu(channelId);
      const reply = await routeMessage(channelId, '@Agent feedback', original.id, { fs: fileStore });
      const wuCountAfter = await countWu(channelId);

      expect(wuCountAfter).toBe(wuCountBefore);
      expect(reply.workUnitId).toBe(wu.id);
    });
  });

  // ── #632: 无 @ 兜底退役 —— 决策12 默认角色（defaultProfileId）已删 ──

  describe('#632: 无 @ 无 replyTo 消息归宿（决策12 退役后）', () => {
    it('无合并目标 → 纯存储（不建 WU，不再有任何自动建单路径）', async () => {
      const result = await routeMessage(channelId, '纯聊天', undefined, { fs: fileStore });

      expect(result.workUnitId).toBeNull();
      expect(await countWu(channelId)).toBe(0);
    });

    it('intent=new-task → 有归属时显式建未指派 WU（creationMode=channel-new-task，走涌现认领）', async () => {
      await getChannelConfigStore().update(channelId, { defaultPath: tmpDir });
      const result = await routeMessage(channelId, '没有点名的消息', undefined, { fs: fileStore, intent: 'new-task' });

      expect(result.workUnitId).toBeTruthy();
      const wu = await findWu(result.workUnitId!);
      expect(wu).not.toBeNull();
      expect(wu!.assigneeId).toBeNull();
      expect(wu!.type).toBe('task');
      expect(wu!.scope).toBe('没有点名的消息');
      expect(wu!.status).toBe('unassigned');
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.creationMode).toBe('channel-new-task');
    });
  });

  // ── F5: 回复挂起中的 WorkUnit → 恢复执行 ──

  describe('F5: reply to waiting WorkUnit resumes it', () => {
    /** 创建挂起（blocked + waitingForInput）的 WorkUnit 及 anchor 消息 */
    async function setupParkedWorkUnit() {
      const wu = await workUnitService.create({
        scope: '实现登录功能', channelId, type: 'task', status: 'active', assigneeId: 'instance-1',
      });
      await workUnitService.transitionStatus(wu.id, 'blocked');
      await new ExecutionJournal().recordStepResult({
        wu, metadata: {}, action: 'need_input',
        result: { action: 'need_input', summary: '使用 OAuth 还是账号密码？' },
        guardUpdates: {}, freshnessUpdates: {},
        bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
      });
      const anchor: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'agent', agentName: 'f5-agent',
        content: '需要输入: 使用 OAuth 还是账号密码？', replyToId: null, meta: '{}',
        workUnitId: wu.id, createdAt: new Date().toISOString(),
      };
      await getChannelMessageStore().appendMessage(channelId, anchor);
      return { wu, anchor };
    }

    it('human thread reply → WorkUnit un-parks (blocked → active) with reply in pendingReplies', async () => {
      const { wu, anchor } = await setupParkedWorkUnit();

      const reply = await routeMessage(channelId, '用 OAuth', anchor.id, { fs: fileStore });

      expect(reply.workUnitId).toBe(wu.id);
      const after = await findWu(wu.id);
      expect(after!.status).toBe('active');
      const meta = parseSnapshotMetadata(after!);
      expect(meta.waitingForInput).toBe(false);
      expect(meta.pendingReplies).toEqual(['用 OAuth']);
    });

    it('#176（决策 #57 D2）：reply to non-waiting blocked WorkUnit → 回复即复活（status → active + pendingReplies 注入）', async () => {
      const wu = await workUnitService.create({
        scope: '卡住的任务', channelId, type: 'task', status: 'active', assigneeId: 'instance-1',
      });
      await workUnitService.transitionStatus(wu.id, 'blocked'); // 卡住型 blocked（无 waitingForInput）
      const anchor: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'agent', agentName: 'f5-agent',
        content: '连续 3 步无进展', replyToId: null, meta: '{}',
        workUnitId: wu.id, createdAt: new Date().toISOString(),
      };
      await getChannelMessageStore().appendMessage(channelId, anchor);

      await routeMessage(channelId, '看看情况', anchor.id, { fs: fileStore });

      const after = await findWu(wu.id);
      expect(after!.status).toBe('active');
      const meta = parseSnapshotMetadata(after!);
      expect(meta.pendingReplies).toEqual(['看看情况']);
      expect(meta.resumeCount).toBe(1);
    });

    it('#499：reply to ACTIVE WorkUnit（执行中、无 pendingReplies）→ 回复入 pendingReplies 缓冲，状态不动（不再低于 newReplies 水位线被吞）', async () => {
      const wu = await workUnitService.create({
        scope: '进行中的任务', channelId, type: 'task', status: 'active', assigneeId: 'instance-1',
      });
      const anchor: ChannelMessageData = {
        id: uuidv4(), channelId, authorType: 'agent', agentName: 'f5-agent',
        content: '开始执行', replyToId: null, meta: '{}',
        workUnitId: wu.id, createdAt: new Date().toISOString(),
      };
      await getChannelMessageStore().appendMessage(channelId, anchor);

      const reply = await routeMessage(channelId, '顺便把文案改一下', anchor.id, { fs: fileStore });

      expect(reply.workUnitId).toBe(wu.id);
      const after = await findWu(wu.id);
      expect(after!.status).toBe('active');
      const meta = parseSnapshotMetadata(after!);
      expect(meta.pendingReplies).toEqual(['顺便把文案改一下']);
    });
  });

  // ── detectMention utility ──

  describe('detectMention', () => {
    it('extracts @name from content', () => {
      expect(detectMention('@Agent do this')).toBe('Agent');
    });

    it('returns null when no @mention', () => {
      expect(detectMention('plain text')).toBeNull();
    });

    it('extracts first @name when multiple', () => {
      expect(detectMention('@First and @Second')).toBe('First');
    });

    it('supports hyphens and underscores in names', () => {
      expect(detectMention('@my-agent do this')).toBe('my-agent');
      expect(detectMention('@my_agent do this')).toBe('my_agent');
    });

    it('supports Unicode (CJK) names', () => {
      expect(detectMention('@开发 你好')).toBe('开发');
      expect(detectMention('@测试')).toBe('测试');
      expect(detectMention('@开发 test')).toBe('开发');
    });
  });

  // ── §9.5: mention 匹配以 channel.members 为界 ──

  describe('§9.5: mention matching scoped to channel members', () => {
    function activeProfile(id: string, name: string): AgentProfileData {
      return {
        id, name, description: `test agent ${name}`,
        channels: '[]', status: 'active', provider: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
    }

    it('matches when the named profile IS a channel member', async () => {
      const agent = activeProfile('member-agent-1', 'MemberAgent');
      await getAgentStore().createProfile(agent);
      await getChannelConfigStore().update(channelId, { members: JSON.stringify([agent.id]) });

      const result = await routeMessage(channelId, '@MemberAgent do this', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBe(agent.id);
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(true);
    });

    it('treats active but NON-member profile as no-match (assigneeId null, WorkUnit still created)', async () => {
      const outsider = activeProfile('outsider-agent-1', 'OutsiderAgent');
      await getAgentStore().createProfile(outsider);
      // 频道有 members，但不含 OutsiderAgent
      await getChannelConfigStore().update(channelId, { members: JSON.stringify(['some-other-profile']) });

      const result = await routeMessage(channelId, '@OutsiderAgent do this', undefined, { fs: fileStore });

      expect(result.workUnitId).toBeTruthy(); // WorkUnit 创建行为不变
      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBeNull();
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(false);
    });

    it('#699: does not match any active profile when channel members is empty', async () => {
      const agent = activeProfile('legacy-agent-1', 'LegacyAgent');
      await getAgentStore().createProfile(agent);
      await getChannelConfigStore().update(channelId, { members: '[]' });

      const result = await routeMessage(channelId, '@LegacyAgent do this', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBeNull();
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(false);
    });

    it('matches a CJK-named member and strips the mention from scope', async () => {
      const agent = activeProfile('cjk-agent-1', '开发');
      await getAgentStore().createProfile(agent);
      await getChannelConfigStore().update(channelId, { members: JSON.stringify([agent.id]) });

      const result = await routeMessage(channelId, '@开发 看一下这个问题', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBe(agent.id);
      expect(wu!.scope).toBe('看一下这个问题');
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(true);
      expect(meta.mentionName).toBe('开发');
    });
  });

  // ── #496: mention 手打中文连写——成员名最长前缀匹配兜底 ──

  describe('#496: 手打连写 mention 的成员名前缀匹配兜底', () => {
    function activeProfile(id: string, name: string): AgentProfileData {
      return {
        id, name, description: `test agent ${name}`,
        channels: '[]', status: 'active', provider: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
    }

    it('成员名前缀连写可命中（中文名）：@开发你好 → 成员「开发」，scope 保留剩余文本', async () => {
      const dev = activeProfile('dev-agent-1', '开发');
      await getAgentStore().createProfile(dev);
      await getChannelConfigStore().update(channelId, { members: JSON.stringify([dev.id]) });

      const result = await routeMessage(channelId, '@开发你好', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBe(dev.id);
      expect(wu!.scope).toBe('你好');
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(true);
      expect(meta.mentionName).toBe('开发');
      // 命中即无 #464 未匹配提示
      const msgs = await getChannelMessageStore().queryMessages(channelId, { workUnitId: result.workUnitId! });
      expect(msgs.find(m => m.content.includes('未找到角色'))).toBeUndefined();
    });

    it('多成员互为前缀取最长：成员「开发」「开发组长」，@开发组长看下 → 命中「开发组长」', async () => {
      const dev = activeProfile('dev-agent-1', '开发');
      const lead = activeProfile('lead-agent-1', '开发组长');
      await getAgentStore().createProfile(dev);
      await getAgentStore().createProfile(lead);
      await getChannelConfigStore().update(channelId, { members: JSON.stringify([dev.id, lead.id]) });

      const result = await routeMessage(channelId, '@开发组长看下这个问题', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBe(lead.id);
      expect(wu!.scope).toBe('看下这个问题');
    });

    it('等长歧义回退现状：两个同名 profile 并列最长 → 未匹配（转自动认领提示）', async () => {
      const a = activeProfile('dup-agent-a', '开发');
      const b = activeProfile('dup-agent-b', '开发');
      await getAgentStore().createProfile(a);
      await getAgentStore().createProfile(b);
      await getChannelConfigStore().update(channelId, { members: JSON.stringify([a.id, b.id]) });

      // 精确匹配本身也歧义（find 取第一个）——用连写构造纯前缀歧义场景
      const result = await routeMessage(channelId, '@开发你好', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBeNull();
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(false);
      const msgs = await getChannelMessageStore().queryMessages(channelId, { workUnitId: result.workUnitId! });
      const notice = msgs.find(m => m.authorType === 'agent' && m.content.includes('未找到角色'));
      expect(notice).toBeTruthy();
    });

    it('非成员文本不误命中：成员为界——「开发」在册但非本频道成员 → 行为同现状', async () => {
      const outsider = activeProfile('outsider-dev', '开发');
      await getAgentStore().createProfile(outsider);
      await getChannelConfigStore().update(channelId, { members: JSON.stringify(['some-other-profile']) });

      const result = await routeMessage(channelId, '@开发团队 看一下', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBeNull();
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(false);
    });

    it('无此成员时行为同现状：@开发团队 无成员「开发」→ matched=false + 未找到角色提示', async () => {
      const result = await routeMessage(channelId, '@开发团队 看一下', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu!.assigneeId).toBeNull();
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.matched).toBe(false);
      const msgs = await getChannelMessageStore().queryMessages(channelId, { workUnitId: result.workUnitId! });
      const notice = msgs.find(m => m.authorType === 'agent' && m.content.includes('未找到角色'));
      expect(notice).toBeTruthy();
      expect(notice!.content).toContain('开发团队');
    });
  });

  // ── #494: 派单建 WU 与派发消息非原子 → anchorMessageId 显式传递消竞态 ──

  describe('#494 派单线程单根（anchorMessageId 显式传递）', () => {
    it('@mention 派单：WU metadata.anchorMessageId = 派发消息 id，派发消息回填 workUnitId', async () => {
      await createTestAgent('AnchorAgent');

      const result = await routeMessage(channelId, '@AnchorAgent 处理这个任务', undefined, { fs: fileStore });

      const wu = await findWu(result.workUnitId!);
      expect(wu).not.toBeNull();
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.anchorMessageId).toBe(result.id);
      const stored = await getChannelMessageStore().getMessageById(result.id);
      expect(stored!.message.workUnitId).toBe(wu!.id);
    });

    it('竞态时序：created 处理器内同步抢跑认领 → 认领播报锚在派发消息下，线程单根', async () => {
      await createTestAgent('RaceAgent', 'active', { id: 'profile-race' });
      // B6：claim 锁内校验指名人——认领方 roleId 须命中指名 profile，生产 loop 实例必有
      // state（getState 命中取 roleId），此处为 'instance-race' 补种
      await getAgentStore().createState('instance-race', {
        id: 'instance-race', roleId: 'profile-race', sessionId: null, status: 'active',
        currentWorkUnitId: null, startedAt: new Date().toISOString(), terminatedAt: null,
        lastHeartbeat: null, metadata: null,
      });
      // 构造竞态：eventBus.publish 同步派发、不等待订阅侧（event-bus.ts），
      // 在 created 处理器内立即认领并发声——复刻 agent-loop observe→claim→announce
      // 与派发消息落库的抢跑（#494 票体时序）。修复后 anchor 取自 WU metadata
      // （建单时已落档），不依赖 findAnchorMessage 的落库先后。
      const { claimWorkUnitAndAnnounce } = await import('../../workunit/claim-announce.js');
      let claimed: Promise<unknown> | null = null;
      const handler = (payload: { workunit: { id: string } }) => {
        claimed = claimWorkUnitAndAnnounce(payload.workunit.id, 'instance-race', 'RaceAgent', {
          wuService: workUnitService, fileStore,
        });
      };
      eventBus.subscribe('workunit.created', handler);
      try {
        // 频道默认工程：跳过 B3a 无归属挂起（blocked 不可认领），聚焦 anchor 竞态本身
        // （#481 前用显式 workspaceId；机器指针退役后改用 defaultPath 提供归属）
        await getChannelConfigStore().update(channelId, { defaultPath: '/tmp/race-repo' });
        const result = await routeMessage(channelId, '@RaceAgent 抢跑认领', undefined, { fs: fileStore });
        await claimed;

        const msgs = await getChannelMessageStore().queryMessages(channelId, { workUnitId: result.workUnitId! });
        const roots = msgs.filter(m => !m.replyToId);
        expect(roots.map(m => m.id)).toEqual([result.id]);
        const announce = msgs.find(m => m.content.includes('已认领任务'));
        expect(announce).toBeDefined();
        expect(announce!.replyToId).toBe(result.id);
      } finally {
        eventBus.unsubscribe('workunit.created', handler);
      }
    });

    it('#632 intent=new-task 显式建单：同样落 anchorMessageId + 回填 workUnitId', async () => {
      const result = await routeMessage(channelId, '没有点名的消息', undefined, { fs: fileStore, intent: 'new-task' });

      const wu = await findWu(result.workUnitId!);
      const meta = wu!.metadata ? JSON.parse(wu!.metadata) : {};
      expect(meta.anchorMessageId).toBe(result.id);
      const stored = await getChannelMessageStore().getMessageById(result.id);
      expect(stored!.message.workUnitId).toBe(wu!.id);
    });
  });
});
