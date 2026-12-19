// ChannelMessageService integration test (FileStore)
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { eventBus, FileStore } from '@dommaker/studio-shared';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ChannelMessageService } from '../channel-message.service.js';
import { getChannelConfigStore, getChannelMessageStore, initStore } from '../../../core/store.js';

let channelId: string;
let tmpDir: string;
let fileStore: FileStore;
let service: ChannelMessageService;

describe('ChannelMessageService', () => {
  beforeAll(async () => {
    // Temporary directory for FileStore
    tmpDir = path.join(os.tmpdir(), `channel-msg-test-${Date.now()}`);
    fileStore = initStore(tmpDir);
    service = new ChannelMessageService(fileStore);

    // Create a dedicated test channel in FileStore
    channelId = `test-channel-${Date.now()}`;
    await getChannelConfigStore().create({
      id: channelId,
      name: `#test-service-${Date.now()}`,
      type: 'rnd',
       defaultPath: null,
      discordChannelId: null,
      discordWebhookUrl: null,
      members: '[]',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    // 清理临时目录
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // 清理 messages.jsonl（保留 config.json）
    const msgsPath = path.join(tmpDir, 'channels', channelId, 'messages.jsonl');
    try { fs.unlinkSync(msgsPath); } catch { /* ignore */ }
  });

  // ── createHumanMessage ──

  it('creates human message with correct authorType', async () => {
    const msg = await service.createHumanMessage(channelId, 'Hello world');
    expect(msg.authorType).toBe('human');
    expect(msg.agentName).toBeNull();
    expect(msg.content).toBe('Hello world');
  });

  it('trims content and rejects empty', async () => {
    await expect(
      service.createHumanMessage(channelId, '   ')
    ).rejects.toThrow('Content cannot be empty');
  });

  it('publishes channel.message_sent event', async () => {
    const events: any[] = [];
    const handler = (payload: any) => events.push(payload);
    eventBus.subscribe('channel.message_sent', handler);

    const msg = await service.createHumanMessage(channelId, 'Event test');
    expect(events.length).toBe(1);
    expect(events[0].channelId).toBe(channelId);
    expect(events[0].message.id).toBe(msg.id);

    eventBus.unsubscribe('channel.message_sent', handler);
  });

  // ── createAgentMessage ──

  it('creates agent message with correct agentName', async () => {
    const msg = await service.createAgentMessage(
      channelId, 'Triage', 'System alert', { meta: { status: 'diagnosing' } }
    );
    expect(msg.authorType).toBe('agent');
    expect(msg.agentName).toBe('Triage');
    expect(msg.content).toBe('System alert');
    expect(msg.meta).toMatchObject({ status: 'diagnosing' });
  });

  it('rejects missing agentName', async () => {
    await expect(
      service.createAgentMessage(channelId, '', 'No agent')
    ).rejects.toThrow('agentName is required');
  });

  // ── updateMessageMeta ──

  it('merges meta and publishes channel.message_updated', async () => {
    const msg = await service.createHumanMessage(channelId, 'Base');

    const events: any[] = [];
    const handler = (payload: any) => events.push(payload);
    eventBus.subscribe('channel.message_updated', handler);

    const updated = await service.updateMessageMeta(msg.id, { status: 'confirmed' });
    expect(updated.meta).toMatchObject({ status: 'confirmed' });
    expect(events.length).toBe(1);
    expect(events[0].messageId).toBe(msg.id);

    eventBus.unsubscribe('channel.message_updated', handler);
  });

  it('deep-merges with existing meta', async () => {
    const msg = await service.createAgentMessage(
      channelId, 'Executor', 'AC check', { meta: { goalId: 'g1', status: 'pending' } }
    );
    const updated = await service.updateMessageMeta(msg.id, { status: 'done' });
    expect(updated.meta).toMatchObject({ goalId: 'g1', status: 'done' });
  });

  // ── updateMessage ──

  it('updates both content and meta', async () => {
    const msg = await service.createAgentMessage(
      channelId, 'Analyst', 'Thinking...', { meta: { status: 'thinking' } }
    );
    const updated = await service.updateMessage(msg.id, {
      content: 'Error occurred',
      meta: { status: 'error' },
    });
    expect(updated.content).toBe('Error occurred');
    expect(updated.meta).toMatchObject({ status: 'error' });
  });

  // ── #742：channel.message_updated 双发只带全量 message 本体 ──

  it('updateMessageMeta: payload carries full shaped message body', async () => {
    const msg = await service.createAgentMessage(
      channelId, 'Auditor', 'Card body', { meta: { cardType: 'auditor_suggestion', status: 'ready' } }
    );

    const events: any[] = [];
    const handler = (payload: any) => events.push(payload);
    eventBus.subscribe('channel.message_updated', handler);

    await service.updateMessageMeta(msg.id, { status: 'confirmed' });
    eventBus.unsubscribe('channel.message_updated', handler);

    expect(events.length).toBe(1);
    const p = events[0];
    expect(Object.keys(p).sort()).toEqual(['channelId', 'message', 'messageId']);
    expect(p.channelId).toBe(channelId);
    expect(p.messageId).toBe(msg.id);
    // message = 落库后完整 shaped message（meta 为合并后全量、content 原样）
    expect(p.message.id).toBe(msg.id);
    expect(p.messageId).toBe(p.message.id);
    expect(p.message.channelId).toBe(channelId);
    expect(p.message.content).toBe('Card body');
    expect(p.message.meta).toMatchObject({ cardType: 'auditor_suggestion', status: 'confirmed' });
  });

  it('updateMessage: payload carries only full shaped body for content-only / meta-only / both', async () => {
    const base = await service.createAgentMessage(
      channelId, 'Analyst', 'Thinking...', { meta: { status: 'thinking', goalId: 'g1' } }
    );

    const events: any[] = [];
    const handler = (payload: any) => events.push(payload);
    eventBus.subscribe('channel.message_updated', handler);

    await service.updateMessage(base.id, { content: '  Half done  ' });
    await service.updateMessage(base.id, { meta: { status: 'error' } });
    await service.updateMessage(base.id, { content: '  Final  ', meta: { status: 'done' } });
    eventBus.unsubscribe('channel.message_updated', handler);

    expect(events.length).toBe(3);
    for (const p of events) {
      expect(Object.keys(p).sort()).toEqual(['channelId', 'message', 'messageId']);
      expect(p.messageId).toBe(p.message.id);
    }

    expect(events[0].message.content).toBe('Half done');
    expect(events[0].message.meta).toMatchObject({ status: 'thinking', goalId: 'g1' });

    expect(events[1].message.content).toBe('Half done');
    expect(events[1].message.meta).toMatchObject({ goalId: 'g1', status: 'error' });

    expect(events[2].message.content).toBe('Final');
    expect(events[2].message.meta).toMatchObject({ goalId: 'g1', status: 'done' });
  });

  it('updateMessageMeta SSE payload carries only the full message body', async () => {
    const spy = vi.spyOn(eventBus, 'publish').mockImplementation(() => {});
    try {
      const msg = await service.createHumanMessage(channelId, 'SSE body');
      spy.mockClear();

      await service.updateMessageMeta(msg.id, { status: 'done' });

      const call = spy.mock.calls.find(([channel]) => channel === 'events');
      expect(call).toBeDefined();
      const envelope = call![1] as { event_type: string; data: { channelId: string; messageId: string; message: Record<string, unknown> } };
      expect(envelope.event_type).toBe('channel.message_updated');
      expect(Object.keys(envelope.data).sort()).toEqual(['channelId', 'message', 'messageId']);
      expect(envelope.data.message.id).toBe(msg.id);
      expect(envelope.data.messageId).toBe(envelope.data.message.id);
      expect(envelope.data.message.content).toBe('SSE body');
      expect(envelope.data.message.meta).toMatchObject({ status: 'done' });
    } finally {
      spy.mockRestore();
    }
  });

  it('updateMessage SSE payload carries only the trimmed content and merged meta in the full body', async () => {
    const spy = vi.spyOn(eventBus, 'publish').mockImplementation(() => {});
    try {
      const msg = await service.createAgentMessage(
        channelId, 'Analyst', 'SSE body', { meta: { goalId: 'g1', status: 'thinking' } },
      );
      spy.mockClear();

      await service.updateMessage(msg.id, { content: '  Updated  ', meta: { status: 'done' } });

      const call = spy.mock.calls.find(([channel]) => channel === 'events');
      expect(call).toBeDefined();
      const envelope = call![1] as { event_type: string; data: { channelId: string; messageId: string; message: Record<string, unknown> } };
      expect(envelope.event_type).toBe('channel.message_updated');
      expect(Object.keys(envelope.data).sort()).toEqual(['channelId', 'message', 'messageId']);
      expect(envelope.data.messageId).toBe(envelope.data.message.id);
      expect(envelope.data.message.content).toBe('Updated');
      expect(envelope.data.message.meta).toMatchObject({ goalId: 'g1', status: 'done' });
    } finally {
      spy.mockRestore();
    }
  });

  // ── #317：createdAt = 诞生时刻，更新不可变 ──

  it('updateMessageMeta preserves the original createdAt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-08-24T08:00:00.000Z'));
      const msg = await service.createHumanMessage(channelId, 'Original');

      vi.setSystemTime(new Date('2026-08-24T09:00:00.000Z'));
      const updated = await service.updateMessageMeta(msg.id, { status: 'done' });

      expect(updated.createdAt.toISOString()).toBe('2026-08-24T08:00:00.000Z');
      // 落库行同样保留原值（REST 刷新路径读到的是它）
      const stored = await getChannelMessageStore().getMessageById(msg.id);
      expect(stored!.message.createdAt).toBe('2026-08-24T08:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('updateMessage preserves the original createdAt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-08-24T08:00:00.000Z'));
      const msg = await service.createAgentMessage(
        channelId, 'Analyst', 'Thinking...', { meta: { status: 'thinking' } }
      );

      vi.setSystemTime(new Date('2026-08-24T09:00:00.000Z'));
      const updated = await service.updateMessage(msg.id, {
        content: 'Error occurred',
        meta: { status: 'error' },
      });

      expect(updated.createdAt.toISOString()).toBe('2026-08-24T08:00:00.000Z');
      const stored = await getChannelMessageStore().getMessageById(msg.id);
      expect(stored!.message.createdAt).toBe('2026-08-24T08:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('anchor stays before its replies in REST listing after updateMessageMeta', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-08-24T08:00:00.000Z'));
      const anchor = await service.createHumanMessage(channelId, 'anchor', undefined, 'WU-317');
      vi.setSystemTime(new Date('2026-08-24T08:01:00.000Z'));
      const reply = await service.createHumanMessage(channelId, 'reply', anchor.id, 'WU-317');

      // anchor 被更新（如卡片决策回写）——即使更新时刻晚于 reply，归位仍按诞生时刻
      vi.setSystemTime(new Date('2026-08-24T09:00:00.000Z'));
      await service.updateMessageMeta(anchor.id, { status: 'confirmed' });

      const { data } = await service.listByWorkUnitId('WU-317');
      expect(data.map(m => m.id)).toEqual([anchor.id, reply.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  // ── #333：linkWorkUnit —— 关联 WorkUnit 的统一更新路径 ──

  it('linkWorkUnit sets workUnitId and publishes channel.message_updated with full shaped body', async () => {
    const msg = await service.createHumanMessage(channelId, 'Link me');

    const events: any[] = [];
    const handler = (payload: any) => events.push(payload);
    eventBus.subscribe('channel.message_updated', handler);

    const updated = await service.linkWorkUnit(msg.id, 'WU-333', channelId);
    eventBus.unsubscribe('channel.message_updated', handler);

    expect(updated.workUnitId).toBe('WU-333');
    expect(events.length).toBe(1);
    const p = events[0];
    expect(Object.keys(p).sort()).toEqual(['channelId', 'message', 'messageId']);
    expect(p.channelId).toBe(channelId);
    expect(p.messageId).toBe(msg.id);
    expect(p.messageId).toBe(p.message.id);
    expect(p.message.workUnitId).toBe('WU-333');
    expect(p.message.content).toBe('Link me');
    // 落库行同样挂上
    const stored = await getChannelMessageStore().getMessageById(msg.id);
    expect(stored!.message.workUnitId).toBe('WU-333');
  });

  it('linkWorkUnit SSE payload carries only the full message body', async () => {
    const spy = vi.spyOn(eventBus, 'publish').mockImplementation(() => {});
    try {
      const msg = await service.createHumanMessage(channelId, 'SSE link');
      spy.mockClear();

      await service.linkWorkUnit(msg.id, 'WU-333', channelId);

      const call = spy.mock.calls.find(([channel]) => channel === 'events');
      expect(call).toBeDefined();
      const envelope = call![1] as { event_type: string; data: { channelId: string; messageId: string; message: Record<string, unknown> } };
      expect(envelope.event_type).toBe('channel.message_updated');
      expect(Object.keys(envelope.data).sort()).toEqual(['channelId', 'message', 'messageId']);
      expect(envelope.data.messageId).toBe(envelope.data.message.id);
      expect(envelope.data.message.workUnitId).toBe('WU-333');
    } finally {
      spy.mockRestore();
    }
  });

  it('linkWorkUnit preserves the original createdAt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-08-24T08:00:00.000Z'));
      const msg = await service.createHumanMessage(channelId, 'Original');

      vi.setSystemTime(new Date('2026-08-24T09:00:00.000Z'));
      const updated = await service.linkWorkUnit(msg.id, 'WU-333', channelId);

      expect(updated.createdAt.toISOString()).toBe('2026-08-24T08:00:00.000Z');
      const stored = await getChannelMessageStore().getMessageById(msg.id);
      expect(stored!.message.createdAt).toBe('2026-08-24T08:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  // ── createCardMessage ──

  it('creates card message with cardType and cardData in meta', async () => {
    const msg = await service.createCardMessage(
      channelId, 'Analyst', '## Card Content', 'requirements_doc', { requirementsDocId: 'doc-123' }
    );
    expect(msg.authorType).toBe('agent');
    expect(msg.meta).toMatchObject({
      cardType: 'requirements_doc',
      cardData: { requirementsDocId: 'doc-123' },
      status: 'ready',
    });
  });
});

// ── #529：listByWorkUnitId 频道直查（消灭全频道扇出，#524 P1-1 同构收口） ──
describe('#529 listByWorkUnitId channelId 直查', () => {
  let fs529: FileStore;
  let svc529: ChannelMessageService;
  let chA: string;
  let chB: string;
  let dir529: string;

  beforeAll(async () => {
    dir529 = path.join(os.tmpdir(), `channel-msg-529-${Date.now()}`);
    fs529 = initStore(dir529);
    svc529 = new ChannelMessageService(fs529);
    const mk = async (id: string) => getChannelConfigStore().create({
      id,
      name: `#${id}`,
      type: 'rnd',
       defaultPath: null,
      discordChannelId: null,
      discordWebhookUrl: null,
      members: '[]',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    chA = `ch-a-529-${Date.now()}`;
    chB = `ch-b-529-${Date.now()}`;
    await mk(chA);
    await mk(chB);
  });

  afterAll(() => {
    fs.rmSync(dir529, { recursive: true, force: true });
  });

  it('带 channelId：只直查归属频道，不读无关频道（spy queryMessages 调用参数）', async () => {
    const mA = await svc529.createHumanMessage(chA, 'in A', undefined, 'wu-529');
    await svc529.createHumanMessage(chB, 'unrelated other WU', undefined, 'wu-other');
    await svc529.createHumanMessage(chB, 'no WU');

    const spyQuery = vi.spyOn(getChannelMessageStore(), 'queryMessages');
    const spyListChannels = vi.spyOn(getChannelConfigStore(), 'list');
    try {
      const result = await svc529.listByWorkUnitId('wu-529', { channelId: chA });
      expect(result.data.map(m => m.id)).toEqual([mA.id]);
      expect(result.total).toBe(1);
      // 只读归属频道：单次直查、首参 = channelId，不再 listChannels 扇出
      expect(spyQuery).toHaveBeenCalledTimes(1);
      expect(spyQuery.mock.calls[0][0]).toBe(chA);
      expect(spyQuery).not.toHaveBeenCalledWith(chB, expect.anything());
      expect(spyListChannels).not.toHaveBeenCalled();
    } finally {
      spyQuery.mockRestore();
      spyListChannels.mockRestore();
    }
  });

  it('缺 channelId（legacy WU 无频道归属）：保留扇出 fallback，跨频道收集', async () => {
    const mA = await svc529.createHumanMessage(chA, 'legacy A', undefined, 'wu-529-legacy');
    const mB = await svc529.createHumanMessage(chB, 'legacy B', undefined, 'wu-529-legacy');

    const result = await svc529.listByWorkUnitId('wu-529-legacy');

    expect(result.total).toBe(2);
    expect([...result.data.map(m => m.id)].sort()).toEqual([mA.id, mB.id].sort());
  });
});

// ── #576：listByWorkUnitId 查询形态改造——对齐「取最新 N 条」语义并下推 limit（B5 快径遗留收口） ──
describe('#576 listByWorkUnitId limit 下推（命中 B5 谓词倒扫快径）', () => {
  let fs576: FileStore;
  let svc576: ChannelMessageService;
  let ch576: string;
  let dir576: string;

  beforeAll(async () => {
    dir576 = path.join(os.tmpdir(), `channel-msg-576-${Date.now()}`);
    fs576 = initStore(dir576);
    svc576 = new ChannelMessageService(fs576);
    ch576 = `ch-576-${Date.now()}`;
    await getChannelConfigStore().create({
      id: ch576,
      name: `#${ch576}`,
      type: 'rnd',
       defaultPath: null,
      discordChannelId: null,
      discordWebhookUrl: null,
      members: '[]',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  afterAll(() => {
    fs.rmSync(dir576, { recursive: true, force: true });
  });

  it('limit 下推为 limit+1（取最新 N 条 + 判 hasMore），before 透传为 ISO 字符串', async () => {
    await svc576.createHumanMessage(ch576, 'shape', undefined, 'wu-576-shape');
    const spyQuery = vi.spyOn(getChannelMessageStore(), 'queryMessages');
    try {
      await svc576.listByWorkUnitId('wu-576-shape', {
        channelId: ch576,
        limit: 50,
        before: new Date('2027-01-01T00:00:00Z'),
      });
      expect(spyQuery).toHaveBeenCalledTimes(1);
      expect(spyQuery).toHaveBeenCalledWith(ch576, {
        workUnitId: 'wu-576-shape',
        before: '2027-01-01T00:00:00.000Z',
        limit: 51,
      });
    } finally {
      spyQuery.mockRestore();
    }
  });

  it('匹配数超过 limit：返回最新 N 条（升序），total = limit+1 下界口径（路由 hasMore 为真）', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 15; i++) {
      const m = await svc576.createHumanMessage(ch576, `hot-${i}`, undefined, 'wu-576-hot');
      ids.push(m.id);
    }

    const result = await svc576.listByWorkUnitId('wu-576-hot', { channelId: ch576, limit: 10 });

    expect(result.data.map(m => m.id)).toEqual(ids.slice(5));
    expect(result.total).toBe(11); // 下界：至少 11 条；精确总数需全扫，与有界扫描不可兼得
  });

  it('匹配数不超过 limit：total 精确（hasMore 为假）', async () => {
    await svc576.createHumanMessage(ch576, 'a', undefined, 'wu-576-few');
    await svc576.createHumanMessage(ch576, 'b', undefined, 'wu-576-few');

    const result = await svc576.listByWorkUnitId('wu-576-few', { channelId: ch576, limit: 10 });

    expect(result.data).toHaveLength(2);
    expect(result.total).toBe(2);
  });

  it('before + limit：取 before 之前最新 N 条（倒序翻页语义），createdAt 严格 <', async () => {
    vi.useFakeTimers();
    try {
      const ids: string[] = [];
      for (let i = 1; i <= 5; i++) {
        vi.setSystemTime(new Date(Date.UTC(2026, 8, 1, 0, 0, i)));
        const m = await svc576.createHumanMessage(ch576, `p-${i}`, undefined, 'wu-576-page');
        ids.push(m.id);
      }

      // before = 第 4 条时刻 → 严格小于 → m1..m3
      const result = await svc576.listByWorkUnitId('wu-576-page', {
        channelId: ch576,
        limit: 10,
        before: new Date(Date.UTC(2026, 8, 1, 0, 0, 4)),
      });

      expect(result.data.map(m => m.id)).toEqual(ids.slice(0, 3));
      expect(result.total).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('缺 channelId 扇出 fallback：每频道下推 limit+1，归并后仍取全局最新 N 条', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 15; i++) {
      const m = await svc576.createHumanMessage(ch576, `fan-${i}`, undefined, 'wu-576-fanout');
      ids.push(m.id);
    }

    const result = await svc576.listByWorkUnitId('wu-576-fanout', { limit: 10 });

    expect(result.data.map(m => m.id)).toEqual(ids.slice(5));
    expect(result.total).toBe(11);
  });

  it('3000 行热文件：直查不走 readJsonl 全量读口（倒扫行数上界由 studio-shared 热扫测试断言）', async () => {
    const big = `ch-576-big-${Date.now()}`;
    await getChannelConfigStore().create({
      id: big,
      name: `#${big}`,
      type: 'rnd',
       defaultPath: null,
      discordChannelId: null,
      discordWebhookUrl: null,
      members: '[]',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // 直写热文件：b1..b3000（createdAt 严格递增），wu-576-big = 尾部 30 条
    const rows: string[] = [];
    for (let i = 1; i <= 3000; i++) {
      rows.push(JSON.stringify({
        id: `b${i}`,
        channelId: big,
        workUnitId: i > 2970 ? 'wu-576-big' : null,
        authorType: 'human',
        agentName: null,
        content: `big ${i}`,
        replyToId: null,
        meta: '{}',
        createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      }));
    }
    fs.writeFileSync(path.join(dir576, 'channels', big, 'messages.jsonl'), rows.join('\n') + '\n');

    const spyRead = vi.spyOn(fs576, 'readJsonl');
    try {
      const result = await svc576.listByWorkUnitId('wu-576-big', { channelId: big, limit: 10 });
      expect(result.data.map(m => m.id)).toEqual(Array.from({ length: 10 }, (_, k) => `b${2991 + k}`));
      expect(result.total).toBe(11); // 30 条匹配 → 下界 limit+1
      expect(spyRead).not.toHaveBeenCalled(); // 未走 resolveActiveMessages 全量读口
    } finally {
      spyRead.mockRestore();
    }
  });
});
