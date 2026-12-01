/** ChannelMessageStore 组合壳与基本 append/version/since 行为表征。 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { ChannelMessageStore } from '../persistence.js';
import type { ChannelMessageData } from '../persistence-types.js';

const CH = 'ch-msgs-base';
const BASE_MS = Date.UTC(2026, 0, 1);
const emptyArchiveReader = { listArchiveAnchors: async () => [] };

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-msgs-base-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeRow(id: string, createdAtMs: number): ChannelMessageData {
  return {
    id,
    channelId: CH,
    workUnitId: null,
    authorType: 'human',
    agentName: null,
    content: `message ${id}`,
    replyToId: null,
    meta: '{}',
    createdAt: new Date(createdAtMs).toISOString(),
  };
}

const MESSAGE_METHODS = [
  'appendMessage',
  'getChannelVersion',
  'getMessagesSince',
  'readMessagesTail',
  'readChannelMessagesDelta',
  'listMessageChannelIds',
  'queryMessages',
  'queryMessagesPage',
  'softDeleteMessage',
  'archiveChannelMessages',
  'thawWorkUnitMessages',
  'queryAllMessages',
  'getMessageById',
] as const;

describe('ChannelMessageStore', () => {
  it('承载全部 Messages 域方法', () => {
    for (const name of MESSAGE_METHODS) {
      expect(typeof (ChannelMessageStore.prototype as Record<string, unknown>)[name], name).toBe('function');
    }
  });

  it('appendMessage → getChannelVersion → getMessagesSince 回读一致', async () => {
    const store = new ChannelMessageStore(createFileStoreCore(tmpDir), emptyArchiveReader);
    await store.appendMessage(CH, makeRow('m1', BASE_MS + 1000));
    await store.appendMessage(CH, makeRow('m2', BASE_MS + 2000));

    expect((await store.getChannelVersion(CH)).lastMessageId).toBe('m2');
    expect((await store.getMessagesSince(CH, null)).map(m => m.id)).toEqual(['m1', 'm2']);
    expect((await store.getMessagesSince(CH, 'm1')).map(m => m.id)).toEqual(['m2']);
  });
});
