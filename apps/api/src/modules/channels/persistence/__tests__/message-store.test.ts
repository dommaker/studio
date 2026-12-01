import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { ChannelMessageStore } from '../message-store.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'message-store-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('ChannelMessageStore', () => {
  it('组合 append 与 point query', async () => {
    const store = new ChannelMessageStore(createFileStoreCore(root), { listArchiveAnchors: async () => [] });
    const message = {
      id: 'm1', channelId: 'ch-1', workUnitId: null, authorType: 'human', agentName: null,
      content: 'hello', replyToId: null, meta: '{}', createdAt: '2026-01-01T00:00:00.000Z',
    };
    await store.appendMessage('ch-1', message);
    expect(await store.getMessageById('m1', 'ch-1')).toEqual({ channelId: 'ch-1', message });
  });
});
