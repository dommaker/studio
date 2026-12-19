import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { ChannelMessageStore } from '../persistence.js';
import type { ChannelMessageData } from '../persistence-types.js';

const emptyArchiveReader = { listArchiveAnchors: async () => [] };
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-message-state-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function message(id: string, content = id): ChannelMessageData {
  return {
    id, channelId: 'ch-1', workUnitId: null, authorType: 'human', agentName: null,
    content, replyToId: null, meta: '{}', createdAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('ChannelMessageStore 状态与压实', () => {
  it('同 id 首现定序、createdAt 不变，tombstone 后旧版本不复活', async () => {
    const store = new ChannelMessageStore(createFileStoreCore(root), emptyArchiveReader);
    await store.appendMessage('ch-1', message('m1'));
    await store.appendMessage('ch-1', message('m2'));
    await store.appendMessage('ch-1', { ...message('m1'), content: 'edited' });

    expect(await store.queryMessages('ch-1')).toEqual([{ ...message('m1'), content: 'edited' }, message('m2')]);

    await store.softDeleteMessage('ch-1', 'm1');

    expect(await store.queryMessages('ch-1')).toEqual([message('m2')]);
    expect(await store.getMessageById('m1', 'ch-1')).toBeNull();
  });

  it('不同 core 不共享压实计数、配置或缓存', async () => {
    const compacting = new ChannelMessageStore(createFileStoreCore(path.join(root, 'a')), emptyArchiveReader, {
      messageCompaction: { checkInterval: 1, minLines: 2, deadRatio: 0 },
    });
    const independent = new ChannelMessageStore(createFileStoreCore(path.join(root, 'b')), emptyArchiveReader, {
      messageCompaction: { checkInterval: 100, minLines: 100, deadRatio: 1 },
    });

    await compacting.appendMessage('ch-1', message('m1'));
    await compacting.appendMessage('ch-1', { ...message('m1'), content: 'edited' });
    await independent.appendMessage('ch-1', message('m1'));
    await independent.appendMessage('ch-1', { ...message('m1'), content: 'edited' });

    const raw = (name: string) => fs.readFileSync(path.join(root, name, 'channels', 'ch-1', 'messages.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line) as ChannelMessageData);
    expect(raw('a').map(row => row.content)).toEqual(['edited']);
    expect(raw('b').map(row => row.content)).toEqual(['m1', 'edited']);
  });
});
