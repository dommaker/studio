/**
 * AC-E1+E2: Convert to Task
 *
 * Contract tests for:
 * - E1: POST /channels/:id/messages/:messageId/convert-to-task
 * - E2: POST /channels/:id/messages/:messageId/convert-to-task/suggest
 */
import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import { eventBus, FileStore } from '@dommaker/studio-shared';
import type { ChannelMessageData } from '../persistence-types.js';
import { workUnitSnapshotReader } from '../../workunit/index.js';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getAgentStore, getChannelConfigStore, getChannelMessageStore, getWorkUnitStore, initStore } from '../../../core/store.js';

// We'll import convert-to-task service once implemented
let ConvertToTaskService: typeof import('../convert-to-task.service.js').ConvertToTaskService;

describe('AC-E1+E2: Convert to Task', () => {
  const testChannelIds: string[] = [];
  const testWorkUnitIds: string[] = [];
  let tmpDir: string;
  let fileStore: FileStore;
  let workUnitService: WorkUnitService;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-task-'));
    fileStore = initStore(tmpDir);
    workUnitService = new WorkUnitService(fileStore);
    try {
      const mod = await import('../convert-to-task.service.js');
      ConvertToTaskService = mod.ConvertToTaskService;
    } catch {
      // Not yet implemented
    }
  });

  afterAll(async () => {
    for (const id of testWorkUnitIds) {
      await workUnitService.delete(id).catch(() => {});
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Recreate FileStore for clean state
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fileStore = initStore(tmpDir);
  });

  /** 在 FileStore 中创建消息，返回 {channelId, msgId} */
  async function createFsMessage(content: string, opts?: { workUnitId?: string; createdAt?: string; files?: Array<{ repo: string; path: string }> }): Promise<{ channelId: string; msgId: string }> {
    const chId = `test-ch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    testChannelIds.push(chId);
    await getChannelConfigStore().create({
      id: chId, name: `#e1-test`, type: 'rnd',
       defaultPath: tmpDir,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const now = new Date().toISOString();
    const msg: ChannelMessageData = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      channelId: chId, authorType: 'human', agentName: null,
      content, replyToId: null, meta: JSON.stringify(opts?.files ? { files: opts.files } : {}),
      workUnitId: opts?.workUnitId ?? null, createdAt: opts?.createdAt ?? now,
    };
    await getChannelMessageStore().appendMessage(chId, msg);
    return { channelId: chId, msgId: msg.id };
  }

  // ── AC-E1: Convert to Task API ──

  describe('AC-E1: Convert to Task API', () => {
    it('normal convert → WorkUnit created + message linked', async () => {
      const { channelId, msgId } = await createFsMessage('Fix the login bug');
      const service = new ConvertToTaskService(fileStore);
      const workUnit = await service.convert(channelId, msgId, {
        title: 'Fix login bug',
        description: 'Users cannot login with SSO',
      });
      testWorkUnitIds.push(workUnit.id);

      expect(workUnit).toBeDefined();
      expect(workUnit.scope).toBe('Fix login bug');
      expect(workUnit.channelId).toBe(channelId);
      expect(workUnit.status).toBe('unassigned');

      // Message should now be linked
      const found = await getChannelMessageStore().getMessageById(msgId);
      expect(found).not.toBeNull();
      expect(found!.message.workUnitId).toBe(workUnit.id);
    });

    it('#700：转任务与频道建单共用频道默认工程归属，并锚定原消息', async () => {
      const { channelId, msgId } = await createFsMessage('Fix the login bug');
      await getChannelConfigStore().update(channelId, { defaultPath: '/data/convert-repo' });
      const service = new ConvertToTaskService(fileStore);

      const workUnit = await service.convert(channelId, msgId, { title: 'Fix login bug' });
      testWorkUnitIds.push(workUnit.id);

      expect(workUnit.reqId).toMatch(/^REQ-\d+$/);
      expect(workUnit.status).toBe('unassigned');
      const metadata = JSON.parse(workUnit.metadata ?? '{}');
      expect(metadata.workspaceRoot).toBe('/data/convert-repo');
      expect(metadata.ownershipSource).toBe('channel-default-path');
      expect(metadata.anchorMessageId).toBe(msgId);
    });

    it('#700：转任务沿用原消息的同仓文件引用确定归属', async () => {
      const { channelId, msgId } = await createFsMessage('Fix the login bug', {
        files: [{ repo: '/data/file-ref-repo', path: 'src/login.ts' }],
      });
      await getChannelConfigStore().update(channelId, { defaultPath: null });
      const service = new ConvertToTaskService(fileStore);

      const workUnit = await service.convert(channelId, msgId, {});
      testWorkUnitIds.push(workUnit.id);

      expect(workUnit.status).toBe('unassigned');
      const metadata = JSON.parse(workUnit.metadata ?? '{}');
      expect(metadata.workspaceRoot).toBe('/data/file-ref-repo');
      expect(metadata.ownershipSource).toBe('file-refs');
    });

    it('关联后新版本消息 createdAt 保持原诞生时刻，不被 bump（#332）', async () => {
      const { channelId, msgId } = await createFsMessage('历史消息', { createdAt: '2026-08-01T00:00:00.000Z' });
      const service = new ConvertToTaskService(fileStore);
      const workUnit = await service.convert(channelId, msgId, {});
      testWorkUnitIds.push(workUnit.id);

      const found = await getChannelMessageStore().getMessageById(msgId);
      expect(found!.message.createdAt).toBe('2026-08-01T00:00:00.000Z');
    });

    it('关联后发布 channel.message_updated（eventBus + SSE 双发，负载挂全量 shaped body，#333）', async () => {
      const { channelId, msgId } = await createFsMessage('convert me');
      const service = new ConvertToTaskService(fileStore);

      const events: unknown[] = [];
      const sseEnvelopes: { data: Record<string, any> }[] = [];
      const updatedHandler = (p: unknown) => { events.push(p); };
      const sseHandler = (e: { event_type: string; data: Record<string, any> }) => {
        if (e.event_type === 'channel.message_updated') sseEnvelopes.push(e);
      };
      eventBus.subscribe('channel.message_updated', updatedHandler);
      eventBus.subscribe('events', sseHandler);
      try {
        const workUnit = await service.convert(channelId, msgId, {});
        testWorkUnitIds.push(workUnit.id);

        expect(events).toHaveLength(1);
        const p = events[0] as Record<string, any>;
        expect(p.channelId).toBe(channelId);
        expect(p.messageId).toBe(msgId);
        expect(p.message.workUnitId).toBe(workUnit.id);

        expect(sseEnvelopes).toHaveLength(1);
        expect(sseEnvelopes[0].data.messageId).toBe(msgId);
        expect(sseEnvelopes[0].data.message.workUnitId).toBe(workUnit.id);
      } finally {
        eventBus.unsubscribe('channel.message_updated', updatedHandler);
        eventBus.unsubscribe('events', sseHandler);
      }
    });

    it('message already has workUnitId → error', async () => {
      const existingWu = await workUnitService.create({
        scope: 'existing', type: 'task', status: 'unassigned',
      });
      testWorkUnitIds.push(existingWu.id);
      const { channelId, msgId } = await createFsMessage('already linked', { workUnitId: existingWu.id });

      const service = new ConvertToTaskService(fileStore);
      await expect(service.convert(channelId, msgId, {})).rejects.toThrow(/already/i);
    });

    it('message not found → error', async () => {
      const service = new ConvertToTaskService(fileStore);
      await expect(service.convert('ch-id', 'nonexistent-msg-id', {})).rejects.toThrow(/not found/i);
    });

    it('convert makes message the anchor (workUnitId set, replyToId null)', async () => {
      const { channelId, msgId } = await createFsMessage('anchor message');
      const service = new ConvertToTaskService(fileStore);
      const workUnit = await service.convert(channelId, msgId, { title: 'Anchor task' });
      testWorkUnitIds.push(workUnit.id);

      const found = await getChannelMessageStore().getMessageById(msgId);
      expect(found).not.toBeNull();
      expect(found!.message.workUnitId).toBe(workUnit.id);
      expect(found!.message.replyToId).toBeNull();
    });

    it('with assigneeId (profile.id) → unassigned + 指名，loop 可认领（L1）', async () => {
      const { channelId, msgId } = await createFsMessage('assign me');
      const agentId = `agent-e1-${Date.now()}`;
      const now = new Date().toISOString();
      await getAgentStore().createProfile({ id: agentId, name: `e1-agent`, description: null, channels: '[]', status: 'active', createdAt: now, updatedAt: now });
      await getChannelConfigStore().update(channelId, { members: JSON.stringify([agentId]) });
      const service = new ConvertToTaskService(fileStore);
      const workUnit = await service.convert(channelId, msgId, { assigneeId: agentId });
      testWorkUnitIds.push(workUnit.id);

      // §1.2-b 双语义：unassigned 时 assigneeId = 被指名的 profile.id；
      // 直接 active + assigneeId=profile.id 是卡死态（myActive 按 instance.id、认领要求 unassigned）
      expect(workUnit.assigneeId).toBe(agentId);
      expect(workUnit.status).toBe('unassigned');

      // 被指名 profile 的 loop 可认领：claim 校验 status==='unassigned' + B6 指名守卫
      // （认领方 roleId 须命中指名；service 层经 getState(instanceId) 取 roleId 传入），
      // 认领即改写为 instance.id
      const instanceId = `inst-e1-${Date.now()}`;
      const claimed = await getWorkUnitStore().claimWorkUnit(workUnit.id, instanceId, { assigneeRoleId: agentId });
      expect(claimed).toBe(true);
      const snapshot = (await (await workUnitSnapshotReader()).list()).find(s => s.id === workUnit.id);
      expect(snapshot?.status).toBe('active');
      // M5-1：assigneeId 写角色别名，实例归属落 assigneeInstanceId
      expect(snapshot?.assigneeId).toBe(agentId);
      expect(snapshot?.assigneeRoleId).toBe(agentId);
      expect(snapshot?.assigneeInstanceId).toBe(instanceId);
    });

    it('#699: 空频道不接受 LLM/调用方建议的非成员 assigneeId', async () => {
      const { channelId, msgId } = await createFsMessage('assign suggested agent');
      const service = new ConvertToTaskService(fileStore);

      await expect(service.convert(channelId, msgId, { assigneeId: 'active-but-not-member' }))
        .rejects.toThrow(/not a channel member/i);
      expect((await (await workUnitSnapshotReader()).list()).filter(s => s.channelId === channelId)).toEqual([]);
    });

    it('without assigneeId → WorkUnit.status = unassigned', async () => {
      const { channelId, msgId } = await createFsMessage('no assignee');
      const service = new ConvertToTaskService(fileStore);
      const workUnit = await service.convert(channelId, msgId, {});
      testWorkUnitIds.push(workUnit.id);

      expect(workUnit.assigneeId).toBeNull();
      expect(workUnit.status).toBe('unassigned');
    });
  });

  // ── AC-E2: LLM 预填建议 ──

  describe('AC-E2: LLM suggest', () => {
    it('normal suggest → returns suggestion object', async () => {
      const { channelId } = await createFsMessage('Please fix the login bug');
      const service = new ConvertToTaskService(fileStore);

      // Mock the LLM call
      const mockSuggest = vi.spyOn(service as unknown as Record<string, unknown>, 'callLLM' as never)
        .mockResolvedValue({ title: 'Fix bug', description: 'Login issue', suggestedAssigneeId: undefined, suggestedProjectPath: undefined });

      const result = await service.suggest(channelId, 'Please fix the login bug', []);
      expect(result).toBeDefined();
      expect(result.title).toBeDefined();

      mockSuggest.mockRestore();
    });

    it('#699: 空频道给 LLM 的 Agent 候选为空', async () => {
      const { channelId } = await createFsMessage('Suggest an assignee');
      const now = new Date().toISOString();
      await getAgentStore().createProfile({ id: 'active-outsider', name: 'Outsider', description: null, channels: '[]', status: 'active', createdAt: now, updatedAt: now });
      const service = new ConvertToTaskService(fileStore);
      const llmSpy = vi.spyOn(service, 'callLLM').mockResolvedValue({});

      await service.suggest(channelId, 'Suggest an assignee', []);

      expect(llmSpy.mock.calls[0][1]).toEqual([]);
    });

    it('empty message → returns empty suggestion', async () => {
      const service = new ConvertToTaskService(fileStore);
      const result = await service.suggest('ch-empty', '', []);
      expect(result).toEqual({});
    });

    it('LLM call failure → returns empty suggestion (non-blocking)', async () => {
      const { channelId } = await createFsMessage('Some message content');
      const service = new ConvertToTaskService(fileStore);

      // Force LLM to fail by mocking the internal call (SystemExecutor 未配置/出错同路径)
      const llmSpy = vi.spyOn(service as unknown as Record<string, unknown>, 'callLLM' as never)
        .mockRejectedValue(new Error('LLM unavailable'));

      const result = await service.suggest(channelId, 'Some message content', []);
      expect(result).toEqual({});

      llmSpy.mockRestore();
    });
  });
});
