import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { ChannelMessageStore } from '../message-store.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'message-archive-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('message-archive', () => {
  it('只经锚点 reader 归档，冷层分页仍可读', async () => {
    const store = new ChannelMessageStore(createFileStoreCore(root), {
      listArchiveAnchors: async () => [{ id: 'wu-1', status: 'closed', closedAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' }],
    }, { messageArchive: { maxAgeDays: 30, now: () => new Date('2026-01-01T00:00:00.000Z') } });
    const message = {
      id: 'm1', channelId: 'ch-1', workUnitId: 'wu-1', authorType: 'human', agentName: null,
      content: 'old', replyToId: null, meta: '{}', createdAt: '2025-01-01T00:00:00.000Z',
    };
    await store.appendMessage('ch-1', message);

    await expect(store.archiveChannelMessages()).resolves.toEqual({ archivedMessages: 1 });
    expect(await store.queryMessages('ch-1')).toEqual([]);
    expect((await store.queryMessagesPage('ch-1')).messages).toEqual([message]);
  });
});
