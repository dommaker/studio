// #327 阶段1：WorkUnitSnapshot.closedAt —— WU 关闭时刻落快照，作为频道消息归档的计龄锚点
// （有 workUnitId 的消息按所属 WU closedAt + 30 天判超龄）。
// 约定：真实 FileStore（tmpdir）+ 真实 WorkUnitService。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { getChannelConfigStore, getChannelMessageStore, getWorkUnitStore, initStore } from '../../../core/store.js';
import { ChannelMessageStore } from '../../channels/persistence.js';
import { WorkUnitStore } from '../persistence.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';
import { WorkUnitService } from '../workunit-review.js';

let tmpDir: string;
let fileStore: FileStore;
let wuService: WorkUnitService;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-closedat-test-'));
  process.env.STUDIO_EVENTS_FILE = path.join(tmpDir, 'studio-events.jsonl');
  fileStore = initStore(tmpDir);
  wuService = new WorkUnitService(fileStore);
});

afterEach(() => {
  delete process.env.STUDIO_EVENTS_FILE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function snapshotOf(id: string): Promise<WorkUnitSnapshot> {
  return (await getWorkUnitStore().getIndex()).find(s => s.id === id)!;
}

describe('WorkUnit closedAt（#327 归档计龄锚点）', () => {
  it('transitionStatus → closed：快照写 closedAt，返回 DTO 同步暴露', async () => {
    const wu = await wuService.create({ scope: '关闭计龄任务', type: 'task', status: 'active', assigneeId: 'inst-1' });

    const closed = await wuService.transitionStatus(wu.id, 'closed');

    const snap = await snapshotOf(wu.id);
    expect(snap.status).toBe('closed');
    expect(typeof snap.closedAt).toBe('string');
    expect(Number.isNaN(Date.parse(snap.closedAt!))).toBe(false);
    expect(closed.closedAt).toBeInstanceOf(Date);
    expect(closed.closedAt!.toISOString()).toBe(snap.closedAt);
  });

  it('update() 写路径返回 DTO 保留 closedAt（快照→DTO 转换不丢字段）', async () => {
    const wu = await wuService.create({ scope: '关闭后更新', type: 'task', status: 'active', assigneeId: 'inst-1' });
    await wuService.transitionStatus(wu.id, 'closed');
    const closedAt = (await snapshotOf(wu.id)).closedAt;
    expect(closedAt).toBeTruthy();

    // update 走 crud 基类的 snapshotToData（patchSnapshot 保留快照 closedAt，转换层不得丢）
    const updated = await wuService.update(wu.id, { metadata: { note: 'post-close' } });

    expect(updated.closedAt).toBeInstanceOf(Date);
    expect(updated.closedAt!.toISOString()).toBe(closedAt);
    // 查询路径（getById）与写路径同口径
    const fetched = await wuService.getById(wu.id);
    expect(fetched!.closedAt).toBeInstanceOf(Date);
    expect(fetched!.closedAt!.toISOString()).toBe(closedAt);
  });

  it('迁移到非 closed 状态不写 closedAt', async () => {
    const wu = await wuService.create({ scope: '挂起任务', type: 'task', status: 'active', assigneeId: 'inst-1' });

    await wuService.transitionStatus(wu.id, 'blocked');

    expect((await snapshotOf(wu.id)).closedAt ?? null).toBeNull();
  });

  it('reopen（closed → unassigned）清除 closedAt（计龄锚点不再成立）', async () => {
    const wu = await wuService.create({ scope: '重开任务', type: 'task', status: 'active', assigneeId: 'inst-1' });
    await wuService.transitionStatus(wu.id, 'closed');
    expect((await snapshotOf(wu.id)).closedAt).toBeTruthy();

    await wuService.transitionStatus(wu.id, 'unassigned');

    const snap = await snapshotOf(wu.id);
    expect(snap.status).toBe('unassigned');
    expect(snap.closedAt).toBeNull();
  });

  it('close() 系统侧关闭单口写 closedAt（= completedAt）', async () => {
    const wu = await wuService.create({ scope: '死信任务', type: 'task', status: 'active', assigneeId: 'inst-1' });
    await wuService.transitionStatus(wu.id, 'blocked');

    const closed = await wuService.close(wu.id, {
      reason: 'blocked 超 24h 无人工介入，自动关闭',
      closedBy: 'auto-abandon-stale-blocked',
    });

    expect(closed.status).toBe('closed');
    const snap = await snapshotOf(wu.id);
    expect(snap.status).toBe('closed');
    expect(snap.closedAt).toBe(snap.completedAt);
  });

  it('reopen（closed → unassigned）自动解冻：已归档消息搬回热文件，查询面可见', async () => {
    const channelId = 'ch-reopen-thaw';
    await getChannelConfigStore().create({
      id: channelId, name: '#reopen-thaw', type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const wu = await wuService.create({ scope: '解冻任务', channelId, type: 'task', status: 'active', assigneeId: 'inst-1' });
    await getChannelMessageStore().appendMessage(channelId, {
      id: 'thaw-m1', channelId, workUnitId: wu.id, authorType: 'human', agentName: null,
      content: 'm1', replyToId: null, meta: '{}', createdAt: new Date().toISOString(),
    });
    await wuService.transitionStatus(wu.id, 'closed');

    // 用「未来 now」的消息 Store 跑 sweep：同一 baseDir，closedAt + 30d 已超龄 → 归档
    const futureCore = createFileStoreCore(tmpDir);
    const futureWorkUnits = new WorkUnitStore(futureCore);
    const futureMessages = new ChannelMessageStore(futureCore, {
      listArchiveAnchors: async () => (await futureWorkUnits.getIndex()).map(
        ({ id, status, closedAt, updatedAt }) => ({ id, status, closedAt, updatedAt }),
      ),
    }, {
      messageArchive: { now: () => new Date(Date.now() + 40 * 86_400_000) },
    });
    const swept = await futureMessages.archiveChannelMessages();
    expect(swept.archivedMessages).toBe(1);
    // 归档后热只读查询面失明
    expect(await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id })).toEqual([]);

    await wuService.transitionStatus(wu.id, 'unassigned');

    // 解冻后查询面（热层）恢复可见，原始 id/createdAt 保留
    const visible = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    expect(visible.map(m => m.id)).toEqual(['thaw-m1']);
  });
});
