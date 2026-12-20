import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { getWorkUnitStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import { FileWorkUnitEventLogReader } from '../persistence/event-log-reader.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

const ISO = '2026-12-15T00:00:00.000Z';

function baseSnapshot(id: string, updatedAt = ISO): WorkUnitSnapshot {
  return {
    id, parentId: null, type: 'task', scope: id, assigneeId: null, status: 'active',
    failureType: null, retryCount: 0, timeoutAt: null, channelId: null, projectPath: null,
    metadata: null, createdAt: ISO, updatedAt, claimedAt: null, completedAt: null,
  };
}

function outboxEntry(runId: string, revision: number): {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
} {
  return {
    id: `outbox:${runId}:${revision}:status_changed`,
    kind: 'workunit.status_changed',
    payload: {
      snapshot: baseSnapshot(runId),
      activity: { revision, type: 'updated', timestamp: ISO },
    },
    createdAt: ISO,
  };
}

describe('M1 已处理 activity 追加历史：10k 规模 state 有界与写量证据', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-activities-scale-'));
    initStore(root);
  });

  afterEach(() => {
    resetStoreForTesting();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function stateBytes(runId: string): number {
    return fs.statSync(getWorkUnitStore().runStates.statePath(runId)).size;
  }

  /** 小更新写盘量：捕获一次 metadata 簿记写经 writeJsonAtomic 落 state.json tmp 的字节数。 */
  async function smallUpdateWriteBytes(runId: string): Promise<number> {
    const written: number[] = [];
    const originalOpen = fs.promises.open.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'open');
    spy.mockImplementation(async (target, ...rest) => {
      const fh = await originalOpen(target, ...rest);
      if (String(target).includes(`${path.sep}runs${path.sep}`) && String(target).includes('state.json.tmp-')) {
        const originalWriteFile = fh.writeFile.bind(fh);
        (fh as { writeFile: unknown }).writeFile = async (data: unknown, ...args: unknown[]) => {
          written.push(typeof data === 'string' ? Buffer.byteLength(data) : (data as Buffer).byteLength);
          return (originalWriteFile as (...a: unknown[]) => Promise<void>)(data, ...args);
        };
      }
      return fh;
    });
    try {
      await getWorkUnitStore().updateMetadata(runId, latest => ({ ...latest, probe: true }));
    } finally {
      spy.mockRestore();
    }
    expect(written.length).toBeGreaterThan(0);
    return written.reduce((sum, n) => sum + n, 0);
  }

  it('10k activity：state.json 字节有界（不随已处理活动增长），小更新写盘量与零活动 Run 持平', async () => {
    const store = getWorkUnitStore();
    const TEN_K = 10_000;

    // 零活动对照 Run：一条 outbox 条目并 ack
    await store.runStates.create(baseSnapshot('wu-cold'), { outbox: [outboxEntry('wu-cold', 1)] });
    await store.runStates.ackOutbox('wu-cold', ['outbox:wu-cold:1:status_changed']);
    const coldBytes = stateBytes('wu-cold');
    const coldUpdateBytes = await smallUpdateWriteBytes('wu-cold');

    // 高频 Run：10k 条已处理 activity（单次批量 ack 搬移进 activities.jsonl）
    await store.runStates.create(baseSnapshot('wu-hot'), {
      outbox: Array.from({ length: TEN_K }, (_, i) => outboxEntry('wu-hot', i + 1)),
    });
    await store.runStates.ackOutbox('wu-hot',
      Array.from({ length: TEN_K }, (_, i) => `outbox:wu-hot:${i + 1}:status_changed`));

    // state.json 严格有界：10k 活动后仍与零活动 Run 同量级（仅 revision/历史水位数字位差）
    const hotBytes = stateBytes('wu-hot');
    expect(hotBytes).toBeLessThan(8 * 1024);
    expect(Math.abs(hotBytes - coldBytes)).toBeLessThan(64);

    // activities.jsonl 承载全部历史（长期追加，不按窗口删除）
    const activitiesFile = path.join(path.dirname(store.runStates.statePath('wu-hot')), 'activities.jsonl');
    const lines = fs.readFileSync(activitiesFile, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(TEN_K);
    expect(JSON.parse(lines[TEN_K - 1])).toMatchObject({ id: 'activity:wu-hot:10000', revision: TEN_K });
    const state = await store.runStates.readPersistedSnapshot('wu-hot');
    expect(state?.history?.activities.count).toBe(TEN_K);
    expect(state?.history?.activities.offset).toBe(fs.statSync(activitiesFile).size);
    expect(state?.outbox).toEqual([]);

    // 小更新写盘量 = 整份 state.json 重写，与零活动 Run 持平（写量不随已处理活动增长）
    const hotUpdateBytes = await smallUpdateWriteBytes('wu-hot');
    expect(hotUpdateBytes).toBeLessThan(8 * 1024);
    expect(Math.abs(hotUpdateBytes - coldUpdateBytes)).toBeLessThan(64);
  }, 60_000);

  it('event-log 读口：10k 已提交 activities 全量重放有序、稳态增量零事件、崩溃尾部不可见', async () => {
    const store = getWorkUnitStore();
    const TEN_K = 10_000;
    await store.runStates.create(baseSnapshot('wu-scale'), {
      outbox: Array.from({ length: TEN_K }, (_, i) => outboxEntry('wu-scale', i + 1)),
    });
    await store.runStates.ackOutbox('wu-scale',
      Array.from({ length: TEN_K }, (_, i) => `outbox:wu-scale:${i + 1}:status_changed`));

    const reader = new FileWorkUnitEventLogReader(createFileStoreCore(root), { runStates: store.runStates });
    const replay = await reader.readCommitted(null);
    expect(replay.reset).toBe(false);
    expect(replay.events).toHaveLength(TEN_K);
    expect(replay.events.map(e => e.type)).toEqual(Array.from({ length: TEN_K }, () => 'updated'));
    expect(replay.head?.v12?.['wu-scale']).toMatchObject({ activities: TEN_K, createdAt: ISO });

    const steady = await reader.readCommitted(replay.head);
    expect(steady).toEqual({ head: replay.head, events: [], reset: false });

    // 未提交尾部（超出 state.history.activities 水位）对所有读口不可见
    const activitiesFile = path.join(path.dirname(store.runStates.statePath('wu-scale')), 'activities.jsonl');
    fs.appendFileSync(activitiesFile, JSON.stringify({ id: 'activity:wu-scale:shadow', revision: TEN_K + 1, type: 'updated', timestamp: ISO }) + '\n');
    const afterTail = await reader.readCommitted(replay.head);
    expect(afterTail.events).toEqual([]);
    expect(fs.readFileSync(activitiesFile, 'utf8').trim().split('\n')).toHaveLength(TEN_K + 1);
  }, 60_000);
});
