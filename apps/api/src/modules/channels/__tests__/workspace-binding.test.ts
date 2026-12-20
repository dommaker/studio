/**
 * WorkUnit 工程绑定回归：路由与消息转任务不写 workspaceId 机器指针。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import { routeMessage } from '../message-routing.js';
import { getChannelMessageService } from '../channel-message.service.js';
import { ConvertToTaskService } from '../convert-to-task.service.js';
import { workUnitSnapshotReader } from '../../workunit/index.js';
import { getChannelConfigStore, getChannelMessageStore, initStore } from '../../../core/store.js';

let tmpDir: string;
let fileStore: FileStore;
let channelId: string;

async function createChannel(): Promise<string> {
  const id = `ch-f6-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  await getChannelConfigStore().create({
    id, name: `#f6-${id.slice(-8)}`, type: 'rnd',
    defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null,
    members: '[]',
    createdAt: now, updatedAt: now,
  });
  return id;
}

async function findWu(id: string) {
  const snapshots = await (await workUnitSnapshotReader()).list();
  return snapshots.find(s => s.id === id) ?? null;
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'f6-binding-test-'));
  fileStore = initStore(tmpDir);
  getChannelMessageService().setFileStore(fileStore, getChannelConfigStore(), getChannelMessageStore());
});

afterAll(async () => {
  delete process.env.STUDIO_PROJECTS_ROOT;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(async () => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  fileStore = initStore(tmpDir);
  getChannelMessageService().setFileStore(fileStore, getChannelConfigStore(), getChannelMessageStore());
  channelId = await createChannel();
  // B3a：线程回复触发归属解析时会查 project-discovery —— 指向空 tmp 目录保持隔离
  process.env.STUDIO_PROJECTS_ROOT = tmpDir;
});

describe('routeMessage workspace binding（#481：机器指针退役）', () => {
  it('does not write legacy workspaceId when channel has no default and none given', async () => {
    const msg = await routeMessage(channelId, '@Agent do this', undefined, { fs: fileStore });

    const wu = await findWu(msg.workUnitId!);
    expect(wu).not.toHaveProperty('workspaceId');
  });

  it('thread reply does not create/bind WorkUnit (unchanged)', async () => {
    const anchor = await routeMessage(channelId, '@Agent do this', undefined, { fs: fileStore });
    const reply = await routeMessage(channelId, 'follow up', anchor.id, { fs: fileStore });
    expect(reply.workUnitId).toBe(anchor.workUnitId);
  });
});

describe('F6: convert-to-task workspace binding（B4：机器指针停落）', () => {
  async function createSourceMessage(): Promise<string> {
    const now = new Date().toISOString();
    const msgId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await getChannelMessageStore().appendMessage(channelId, {
      id: msgId, channelId, authorType: 'human', agentName: null,
      content: 'source message', replyToId: null, meta: '{}', workUnitId: null, createdAt: now,
    });
    return msgId;
  }

  it('does not write legacy workspaceId when channel has no default', async () => {
    const msgId = await createSourceMessage();
    const service = new ConvertToTaskService(fileStore);

    const wu = await service.convert(channelId, msgId, { title: 'task' });

    expect(wu).not.toHaveProperty('workspaceId');
  });
});
