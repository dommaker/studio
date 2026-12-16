import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { RunStateStore } from '@dommaker/studio-shared/run-state';
import { FileWorkUnitEventLogReader } from '../event-log-reader.js';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../../persistence-types.js';

const ISO = '2026-11-01T11:00:00.000Z';

function event(id: string): WorkUnitEvent {
  return { type: 'created', wuId: id, timestamp: ISO };
}

describe('FileWorkUnitEventLogReader（M6 起 v12-only）', () => {
  let root: string;
  let eventsFile: string;
  let runStates: RunStateStore<WorkUnitSnapshot>;
  let reader: FileWorkUnitEventLogReader;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-event-log-reader-'));
    eventsFile = path.join(root, 'workunits', 'events.jsonl');
    runStates = new RunStateStore<WorkUnitSnapshot>({ dataDir: root, lockDir: false });
    reader = new FileWorkUnitEventLogReader(createFileStoreCore(root), { runStates });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeLegacyEvents(content: string): void {
    fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
    fs.writeFileSync(eventsFile, content);
  }

  it('只暴露稳定 sourceId（沿用原 events.jsonl 路径哈希）；空 v12 根返回 null head', async () => {
    expect(reader.sourceId).toMatch(/^[a-f0-9]{64}$/);
    expect(reader.sourceId).not.toContain(root);
    expect(new FileWorkUnitEventLogReader(createFileStoreCore(root), { runStates }).sourceId).toBe(reader.sourceId);
    await expect(reader.readCommitted(null)).resolves.toEqual({ head: null, events: [], reset: false });
  });

  it('M6 政策：即使存在 v11 events.jsonl（含完整行/坏行/半行）也不合并、不读 offset', async () => {
    writeLegacyEvents(
      `${JSON.stringify(event('wu-legacy'))}\nnot-json\n${JSON.stringify(event('wu-legacy-2'))}\n{"type":"created"`,
    );

    await expect(reader.readCommitted(null)).resolves.toEqual({ head: null, events: [], reset: false });
    // v11 事件读取只保留在显式迁移 codec：读口对坏行/半行零感知
    const withPrevious = await reader.readCommitted({ dev: 1, ino: 2, offset: 3, v12: {} });
    expect(withPrevious.events).toEqual([]);
    expect(withPrevious.reset).toBe(false);
    expect(withPrevious.head).toEqual({ dev: 0, ino: 0, offset: 0, v12: {} });
  });

  it('projection 锁继续使用原 events.jsonl.overview.lock 路径', async () => {
    await reader.withProjectionLock(async () => {
      expect(fs.existsSync(`${eventsFile}.overview.lock`)).toBe(true);
    });
  });

  it('无 persistentIndex 回退走 listBounded：只读 state.json，不调用全量 list() join 历史 JSONL', async () => {
    const codecRunStates = new RunStateStore<WorkUnitSnapshot>({
      dataDir: root,
      lockDir: false,
      snapshotCodec: {
        split: (_current, next) => ({ snapshot: next }),
        join: (state, history) => ({ ...state.snapshot, stepRecords: history.steps as WorkUnitSnapshot['stepRecords'] }),
      },
    });
    const codecReader = new FileWorkUnitEventLogReader(createFileStoreCore(root), { runStates: codecRunStates });
    await codecRunStates.create(
      { id: 'wu-no-index', status: 'active', createdAt: ISO, updatedAt: ISO },
      { history: { steps: [{ id: 'step-1' }] } },
    );
    const listSpy = vi.spyOn(codecRunStates, 'list');
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    try {
      const delta = await codecReader.readCommitted(null);
      expect(delta.head?.v12).toEqual({ 'wu-no-index': { revision: 1, updatedAt: ISO, activities: 0, createdAt: ISO } });
      expect(listSpy).not.toHaveBeenCalled();
      // 无 activity 的 Run 零水位返回，不触碰 JSONL 文件
      const jsonlReads = readSpy.mock.calls.filter(call => String(call[0]).endsWith('.jsonl'));
      expect(jsonlReads).toEqual([]);
    } finally {
      listSpy.mockRestore();
      readSpy.mockRestore();
    }
  });
});

describe('FileWorkUnitEventLogReader v12 outbox 活动读口', () => {
  it('纯 v12 根按 revision 游标增量返回 created/claimed/blocked，重启与 ack 搬移后不重复不丢窗口', async () => {
    const { WorkUnitStore } = await import('../../persistence.js');
    const { getWorkUnitStore, initStore, resetStoreForTesting } = await import('../../../../core/store.js');
    const v12Root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-v12-event-reader-'));
    try {
      resetStoreForTesting();
      initStore(v12Root);
      const serviceStore = getWorkUnitStore();
      const baseTime = Date.now();
      const base = {
        id: 'wu-v12', parentId: null, type: 'task', scope: 'v12', assigneeId: null,
        status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
        projectPath: null, metadata: null,
        createdAt: new Date(baseTime).toISOString(), updatedAt: new Date(baseTime).toISOString(),
        claimedAt: null, completedAt: null,
      };
      await serviceStore.commitSnapshot(
        { type: 'created', wuId: base.id, timestamp: base.createdAt, data: base },
        base,
      );
      await serviceStore.claimWorkUnit(base.id, 'inst-1', { assigneeRoleId: 'inst-1', assigneeInstanceId: null });
      const blockedAt = new Date(baseTime + 2000).toISOString();
      await serviceStore.commitSnapshot(
        { type: 'blocked', wuId: base.id, timestamp: blockedAt },
        {
          ...base, status: 'blocked', assigneeId: 'inst-1',
          updatedAt: blockedAt, claimedAt: blockedAt,
          metadata: JSON.stringify({ waitingForInput: true, waitingReason: 'clarify' }),
        },
        { notify: 'status_changed' },
      );
      // M1 ack 搬移：activity 追加进 activities.jsonl（第四类历史水位），条目移出 state outbox
      const pending = (await serviceStore.runStates.read(base.id))!.outbox.filter(entry => !entry.processedAt);
      await serviceStore.runStates.ackOutbox(base.id, pending.map(entry => entry.id));
      const state = JSON.parse(fs.readFileSync(serviceStore.runStates.statePath(base.id), 'utf8'));
      expect(state.outbox).toEqual([]);
      expect(state.history.activities.count).toBe(3);

      const v12Reader = new FileWorkUnitEventLogReader(createFileStoreCore(v12Root), { runStates: serviceStore.runStates });
      const first = await v12Reader.readCommitted(null);
      expect(first.reset).toBe(false);
      expect(first.events.map(e => e.type)).toEqual(['created', 'claimed', 'blocked']);
      expect(first.events[1].data?.assigneeId).toBe('inst-1');
      expect(first.head).toEqual({
        dev: 0, ino: 0, offset: 0,
        v12: { 'wu-v12': { revision: state.revision, updatedAt: state.updatedAt, activities: 3, createdAt: base.createdAt } },
      });

      const restartedStore = new WorkUnitStore(createFileStoreCore(v12Root));
      const restartedReader = new FileWorkUnitEventLogReader(createFileStoreCore(v12Root), { runStates: restartedStore.runStates });
      const second = await restartedReader.readCommitted(first.head);
      expect(second.events).toEqual([]);
      expect(second.reset).toBe(false);

      await serviceStore.updateMetadata(base.id, latest => ({ ...latest, touched: true }));
      const third = await restartedReader.readCommitted(second.head);
      expect(third.events).toEqual([]);
    } finally {
      resetStoreForTesting();
      fs.rmSync(v12Root, { recursive: true, force: true });
    }
  });

  it('Run 整批删除：不 reset，游标随 Run 消失自动丢弃，不重复投递已投影活动', async () => {
    const { WorkUnitStore } = await import('../../persistence.js');
    const { getWorkUnitStore, initStore, resetStoreForTesting } = await import('../../../../core/store.js');
    const v12Root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-v12-event-reader-'));
    try {
      resetStoreForTesting();
      initStore(v12Root);
      const serviceStore = getWorkUnitStore();
      const base = {
        id: 'wu-del', parentId: null, type: 'task', scope: 'v12', assigneeId: null,
        status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
        projectPath: null, metadata: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        claimedAt: null, completedAt: null,
      };
      await serviceStore.commitSnapshot(
        { type: 'created', wuId: base.id, timestamp: base.createdAt, data: base },
        base,
      );
      const pending = (await serviceStore.runStates.read(base.id))!.outbox.filter(entry => !entry.processedAt);
      await serviceStore.runStates.ackOutbox(base.id, pending.map(entry => entry.id));
      const v12Reader = new FileWorkUnitEventLogReader(createFileStoreCore(v12Root), { runStates: serviceStore.runStates });
      const first = await v12Reader.readCommitted(null);
      expect(first.events.map(e => e.type)).toEqual(['created']);
      expect(Object.keys(first.head!.v12 ?? {})).toEqual(['wu-del']);

      // 整批删除（备份清理/管理员删除）：state.json 移除
      await serviceStore.runStates.remove('wu-del');
      const second = await v12Reader.readCommitted(first.head);
      expect(second.reset).toBe(false);
      expect(second.events).toEqual([]);
      expect(second.head).toEqual({ dev: 0, ino: 0, offset: 0, v12: {} });

      const restartedStore = new WorkUnitStore(createFileStoreCore(v12Root));
      const restartedReader = new FileWorkUnitEventLogReader(createFileStoreCore(v12Root), { runStates: restartedStore.runStates });
      await expect(restartedReader.readCommitted(second.head)).resolves.toMatchObject({ events: [], reset: false });
    } finally {
      resetStoreForTesting();
      fs.rmSync(v12Root, { recursive: true, force: true });
    }
  });

  it('state 已读、activity 尚未 ack 落日志：下轮按 activities 水位补投不丢，ack 后重复读零事件', async () => {
    const { getWorkUnitStore, initStore, resetStoreForTesting } = await import('../../../../core/store.js');
    const v12Root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-v12-event-reader-'));
    try {
      resetStoreForTesting();
      initStore(v12Root);
      const serviceStore = getWorkUnitStore();
      const base = {
        id: 'wu-pending-ack', parentId: null, type: 'task', scope: 'v12', assigneeId: null,
        status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
        projectPath: null, metadata: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        claimedAt: null, completedAt: null,
      };
      await serviceStore.commitSnapshot(
        { type: 'created', wuId: base.id, timestamp: base.createdAt, data: base },
        base,
      );
      const reader = new FileWorkUnitEventLogReader(createFileStoreCore(v12Root), { runStates: serviceStore.runStates });

      // 第一轮：entry 未 ack，activities 日志为空 → 零事件；游标 revision 已前进到 1、activities=0
      const first = await reader.readCommitted(null);
      expect(first.events).toEqual([]);
      expect(first.head?.v12?.['wu-pending-ack']).toMatchObject({ revision: 1, activities: 0 });

      // ack 后（revision 2）：activity(revision=1) 已落日志，按旧游标 1 > revision? 否——
      // 靠「revision 前进重读日志 + activities 水位过滤」补投，不丢
      const pending = (await serviceStore.runStates.read(base.id))!.outbox.filter(entry => !entry.processedAt);
      await serviceStore.runStates.ackOutbox(base.id, pending.map(entry => entry.id));
      const second = await reader.readCommitted(first.head);
      expect(second.events.map(e => e.type)).toEqual(['created']);
      expect(second.head?.v12?.['wu-pending-ack']).toMatchObject({ activities: 1 });

      // 已投递的不重复
      const third = await reader.readCommitted(second.head);
      expect(third.events).toEqual([]);
      expect(third.head).toEqual(second.head);
    } finally {
      resetStoreForTesting();
      fs.rmSync(v12Root, { recursive: true, force: true });
    }
  });

  it('Run 代际回绕（整批删除后同 id 重建/备份还原）：reset 一次全量重放，之后恢复增量游标', async () => {
    const { WorkUnitStore } = await import('../../persistence.js');
    const { getWorkUnitStore, initStore, resetStoreForTesting } = await import('../../../../core/store.js');
    const v12Root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-v12-event-reader-'));
    try {
      resetStoreForTesting();
      initStore(v12Root);
      const serviceStore = getWorkUnitStore();
      const t0 = Date.now();
      const base = {
        id: 'wu-rewind', parentId: null, type: 'task', scope: 'v12', assigneeId: null,
        status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
        projectPath: null, metadata: null,
        createdAt: new Date(t0).toISOString(), updatedAt: new Date(t0).toISOString(),
        claimedAt: null, completedAt: null,
      };
      await serviceStore.commitSnapshot(
        { type: 'created', wuId: base.id, timestamp: base.createdAt, data: base },
        base,
      );
      await serviceStore.claimWorkUnit(base.id, 'inst-1', { assigneeRoleId: 'inst-1', assigneeInstanceId: null });
      const ackAll = async () => {
        const current = (await serviceStore.runStates.read(base.id))!.outbox.filter(entry => !entry.processedAt);
        await serviceStore.runStates.ackOutbox(base.id, current.map(entry => entry.id));
      };
      await ackAll();
      const v12Reader = new FileWorkUnitEventLogReader(createFileStoreCore(v12Root), { runStates: serviceStore.runStates });
      const first = await v12Reader.readCommitted(null);
      expect(first.reset).toBe(false);
      expect(first.events.map(e => e.type)).toEqual(['created', 'claimed']);
      const oldCursor = first.head!.v12!['wu-rewind'];
      expect(oldCursor.revision).toBeGreaterThanOrEqual(2);

      // 代际回绕：整批删除后同 id 重建（等价备份还原的别代替换），revision 从 1 重起
      await serviceStore.runStates.remove('wu-rewind');
      const reborn = { ...base, createdAt: new Date(t0 + 60_000).toISOString(), updatedAt: new Date(t0 + 60_000).toISOString() };
      await serviceStore.commitSnapshot(
        { type: 'created', wuId: base.id, timestamp: reborn.createdAt, data: reborn },
        reborn,
      );
      await serviceStore.claimWorkUnit(base.id, 'inst-2', { assigneeRoleId: 'inst-2', assigneeInstanceId: null });
      await ackAll();

      const rewound = await v12Reader.readCommitted(first.head);
      expect(rewound.reset).toBe(true);
      // 全量重放：新代际的整条 activities 历史都进入本 delta——按旧游标（activities ≤ 2）这些活动
      // 会被静默跳过（created@1、claimed@2 均 ≤ 旧水位），投影整窗重建不依赖旧水位
      expect([...rewound.events.map(e => e.type)].sort()).toEqual(['claimed', 'created']);
      expect(rewound.events.find(e => e.type === 'created')?.timestamp).toBe(reborn.createdAt);
      const newCursor = rewound.head!.v12!['wu-rewind'];
      // 新代际 revision 与旧代际持平且 createdAt/updatedAt 均不同：仍被识别为回绕
      expect(newCursor.revision).toBeLessThanOrEqual(oldCursor.revision);
      expect(newCursor.updatedAt).not.toBe(oldCursor.updatedAt);
      expect(newCursor.createdAt).not.toBe(oldCursor.createdAt);

      // 一次性重建后回到正常增量：同一游标重复读零事件、不再 reset、不全量重放
      const steady = await v12Reader.readCommitted(rewound.head);
      expect(steady.reset).toBe(false);
      expect(steady.events).toEqual([]);
      expect(steady.head).toEqual(rewound.head);
    } finally {
      resetStoreForTesting();
      fs.rmSync(v12Root, { recursive: true, force: true });
    }
  });
});
