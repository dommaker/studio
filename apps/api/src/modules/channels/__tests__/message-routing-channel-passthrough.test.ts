// #525 P2-2（决策 #517 项 3）：路由层读到的 channel 传参进 routeMessage，
// 消灭 mention 路径的重复 getChannel 读（#632：默认角色路径已退役，
// 无地址路径（合并判定/new-task）本就不读频道记录）。
// 传入 options.channel 时 routeMessage 全程零次 configStore.get；
// 未传入时保持现状读（既有直调 routeMessage 的调用方不受影响）。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import type { AgentProfileData } from '../../agents/persistence-types.js';
import { AgentStore } from '../../agents/persistence.js';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { routeMessage } from '../message-routing.js';
import { getChannelMessageService } from '../channel-message.service.js';
import { ChannelConfigStore, ChannelMessageStore } from '../persistence.js';
import type { ChannelData, WorkUnitArchiveAnchorReader } from '../persistence-types.js';

const emptyArchiveReader: WorkUnitArchiveAnchorReader = { listArchiveAnchors: async () => [] };

/** 计数包装：统计 routeMessage 链路对 ChannelConfigStore.get 的读取次数。 */
class CountingChannelConfigStore extends ChannelConfigStore {
  getChannelCalls = 0;
  override async get(id: string): Promise<ChannelData | null> {
    this.getChannelCalls += 1;
    return super.get(id);
  }
}

let tmpDir: string;
let fileStore: FileStore;
let configStore: CountingChannelConfigStore;
let agentStore: AgentStore;
let messageStore: ChannelMessageStore;

function makeChannel(id: string, overrides?: Partial<ChannelData>): ChannelData {
  const now = new Date().toISOString();
  return {
    id, name: `#${id}`, type: 'rnd',
     defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null,
    members: '[]',
    createdAt: now, updatedAt: now,
    ...overrides,
  };
}

function makeProfile(id: string, name: string): AgentProfileData {
  const now = new Date().toISOString();
  return { id, name, description: `test agent ${name}`, channels: '[]', status: 'active', createdAt: now, updatedAt: now };
}

describe('routeMessage options.channel 传参（#525 P2-2）', () => {
  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-routing-channel-pass-'));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    const core = createFileStoreCore(tmpDir);
    fileStore = new FileStore(tmpDir, core);
    configStore = new CountingChannelConfigStore(core);
    agentStore = new AgentStore(core);
    messageStore = new ChannelMessageStore(core, emptyArchiveReader);
    getChannelMessageService().setFileStore(fileStore, configStore, messageStore);
  });

  it('@mention 路径：传入 channel 时全程零次 getChannel', async () => {
    const channelId = 'ch-mention-pass';
    const channel = makeChannel(channelId);
    await configStore.create(channel);
    await agentStore.createProfile(makeProfile('agent-mention-1', 'MentionAgent'));

    const result = await routeMessage(channelId, '@MentionAgent do this', undefined, { fs: fileStore, configStore, channel });

    expect(result.workUnitId).toBeTruthy();
    expect(configStore.getChannelCalls).toBe(0);
  });

  it('无地址路径（intent=new-task）：传入 channel 时全程零次 getChannel', async () => {
    const channelId = 'ch-newtask-pass';
    const channel = makeChannel(channelId);
    await configStore.create(channel);

    const result = await routeMessage(channelId, 'plain message no mention', undefined, { fs: fileStore, configStore, channel, intent: 'new-task' });

    expect(result.workUnitId).toBeTruthy();
    expect(configStore.getChannelCalls).toBe(0);
  });

  it('@mention 路径：未传 channel 时保持现状读（行为不变）', async () => {
    const channelId = 'ch-mention-nopass';
    await configStore.create(makeChannel(channelId));
    await agentStore.createProfile(makeProfile('agent-mention-2', 'MentionAgent2'));

    const result = await routeMessage(channelId, '@MentionAgent2 do this', undefined, { fs: fileStore, configStore });

    expect(result.workUnitId).toBeTruthy();
    // 现状：routeMessage 自身读（成员界定）+ 归属解析读（频道 defaultPath）
    expect(configStore.getChannelCalls).toBeGreaterThan(0);
  });

  it('无地址路径（合并窗口判定）：未传 channel 时也不读 getChannel（#632 解耦后无频道配置依赖）', async () => {
    const channelId = 'ch-merge-nopass';
    await configStore.create(makeChannel(channelId));

    const result = await routeMessage(channelId, 'plain message no mention', undefined, { fs: fileStore, configStore });

    expect(result.workUnitId).toBeNull(); // 无合并目标 → 纯存储
    expect(configStore.getChannelCalls).toBe(0);
  });
});
