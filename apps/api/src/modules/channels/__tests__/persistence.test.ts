/**
 * Channels 域 config persistence 回归：只拥有 channels/<id>/config.json。
 * Messages 已归同目录 ChannelMessageStore；本 config store 不暴露消息读写方法。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FileStore } from '@dommaker/studio-shared';
import { createFileStoreCore, type FileStoreCore } from '@dommaker/studio-shared/file-io';
import { ChannelConfigStore } from '../persistence.js';
import type { ChannelData } from '../persistence-types.js';

function makeChannel(id: string, overrides: Partial<ChannelData> = {}): ChannelData {
  return {
    id,
    name: `#${id}`,
    type: 'rnd',
    defaultPath: null,
    discordChannelId: null,
    discordWebhookUrl: null,
    members: '[]',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('ChannelConfigStore persistence', () => {
  let tmpDir: string;
  let core: FileStoreCore;
  let store: ChannelConfigStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'channels-persistence-'));
    core = createFileStoreCore(tmpDir);
    store = new ChannelConfigStore(core);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates, reads and lists channels with name/type/archive filters', async () => {
    const channel = makeChannel('channel-1', { name: '#研发' });
    await store.create(channel);
    await store.create(makeChannel('channel-2', { name: '#系统', type: 'system' }));
    await store.create(makeChannel('channel-3', { name: '#old-archived-123' }));

    await expect(store.get('channel-1')).resolves.toEqual(channel);
    await expect(store.get('missing')).resolves.toBeNull();
    expect((await store.list()).map(item => item.id)).toEqual(['channel-1', 'channel-2', 'channel-3']);
    expect((await store.list({ name: '#研发' })).map(item => item.id)).toEqual(['channel-1']);
    expect((await store.list({ type: 'system' })).map(item => item.id)).toEqual(['channel-2']);
    expect((await store.list({ excludeArchived: true })).map(item => item.id)).toEqual(['channel-1', 'channel-2']);
    expect(fs.existsSync(path.join(tmpDir, 'channels', 'channel-1', 'config.json'))).toBe(true);
  });

  it('preserves duplicate/not-found errors and forces updatedAt on shallow update', async () => {
    const channel = makeChannel('channel-1', { routing: { plan: 'planner' } });
    await store.create(channel);
    await expect(store.create(channel)).rejects.toThrow('Channel already exists: channel-1');
    await expect(store.update('missing', { name: '#missing' })).rejects.toThrow('Channel not found: missing');

    await store.update('channel-1', {
      defaultPath: '/repo',
      routing: { review: 'reviewer' },
      updatedAt: '2000-01-01T00:00:00.000Z',
    });
    const updated = await store.get('channel-1');
    expect(updated).toMatchObject({
      ...channel,
      defaultPath: '/repo',
      routing: { review: 'reviewer' },
      updatedAt: expect.any(String),
    });
    expect(updated?.updatedAt).not.toBe('2000-01-01T00:00:00.000Z');
    expect(Date.parse(updated!.updatedAt)).toBeGreaterThan(Date.parse(channel.updatedAt));
  });

  it('returns null for corrupt config and lists only direct child directories', async () => {
    await store.create(makeChannel('valid'));
    const channelsDir = path.join(tmpDir, 'channels');
    fs.mkdirSync(path.join(channelsDir, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(channelsDir, 'broken', 'config.json'), '{bad', 'utf8');
    fs.mkdirSync(path.join(channelsDir, 'nested', 'inner'), { recursive: true });
    fs.writeFileSync(path.join(channelsDir, 'nested', 'inner', 'config.json'), JSON.stringify(makeChannel('inner')), 'utf8');
    fs.writeFileSync(path.join(channelsDir, 'loose.json'), JSON.stringify(makeChannel('loose')), 'utf8');

    await expect(store.get('broken')).resolves.toBeNull();
    expect((await store.list()).map(item => item.id)).toEqual(['valid']);
  });

  it('deletes the whole channel directory including messages and keeps missing deletion idempotent', async () => {
    await store.create(makeChannel('channel-1'));
    const channelDir = path.join(tmpDir, 'channels', 'channel-1');
    fs.writeFileSync(path.join(channelDir, 'messages.jsonl'), '{"id":"message-1"}\n', 'utf8');
    fs.mkdirSync(path.join(channelDir, 'archive'), { recursive: true });
    fs.writeFileSync(path.join(channelDir, 'archive', 'messages-2026-11.jsonl'), '', 'utf8');

    await expect(store.delete('missing')).resolves.toBeUndefined();
    await store.delete('channel-1');
    expect(fs.existsSync(channelDir)).toBe(false);
  });

  it('shares visibility and precise cache invalidation with legacy FileStore on the same core', async () => {
    const legacy = new FileStore(tmpDir, undefined, core);
    await legacy.createChannel(makeChannel('channel-1'));
    await expect(store.get('channel-1')).resolves.toMatchObject({ id: 'channel-1' });
    await store.update('channel-1', { name: '#from-new' });
    await expect(legacy.getChannel('channel-1')).resolves.toMatchObject({ name: '#from-new' });

    await legacy.updateChannel('channel-1', { name: '#from-old' });
    await expect(store.get('channel-1')).resolves.toMatchObject({ name: '#from-old' });
    await legacy.appendMessage('channel-1', {
      id: 'message-1', channelId: 'channel-1', workUnitId: null, authorType: 'human',
      agentName: null, content: 'hello', replyToId: null, meta: '{}', createdAt: new Date().toISOString(),
    });
    await expect(store.get('channel-1')).resolves.toMatchObject({ name: '#from-old' });

    await store.list();
    await store.delete('channel-1');
    await expect(legacy.getChannel('channel-1')).resolves.toBeNull();
    await expect(legacy.listChannels()).resolves.toEqual([]);
  });

  it('does not expose Messages persistence methods', () => {
    expect(store).not.toHaveProperty('appendMessage');
    expect(store).not.toHaveProperty('queryMessages');
    expect(store).not.toHaveProperty('queryMessagesPage');
    expect(store).not.toHaveProperty('archiveMessages');
    expect(store).not.toHaveProperty('thawWorkUnitMessages');
  });
});
