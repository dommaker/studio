import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventBus } from '@dommaker/studio-shared';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { getWorkUnitStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import { WorkUnitStore } from '../persistence.js';
import { dispatchAllPendingOutbox, dispatchRunOutbox } from '../run-outbox-dispatcher.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

describe('run-outbox-dispatcher 聚焦单元行为', () => {
  let root: string;
  let store: WorkUnitStore;
  const received: string[] = [];
  const listener = (payload: { workunit: { id: string } }) => { received.push(payload.workunit.id); };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-outbox-unit-'));
    initStore(root);
    store = getWorkUnitStore();
    received.length = 0;
    eventBus.subscribe('workunit.status_changed', listener);
  });

  afterEach(() => {
    eventBus.unsubscribe('workunit.status_changed', listener);
    resetStoreForTesting();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function seedPending(id: string, kind = 'workunit.status_changed'): Promise<void> {
    const now = new Date().toISOString();
    const snapshot: WorkUnitSnapshot = {
      id, parentId: null, type: 'task', scope: id, assigneeId: null, status: 'active',
      failureType: null, retryCount: 0, timeoutAt: null, channelId: null, projectPath: null,
      metadata: null, createdAt: now, updatedAt: now, claimedAt: null, completedAt: null,
    };
    await store.runStates.create(snapshot, {
      outbox: [{
        id: `ob:${id}`, kind,
        payload: { snapshot, previousStatus: 'unassigned', activity: { revision: 1, type: 'updated', timestamp: now } },
        createdAt: now,
      }],
    });
  }

  it('并发重复 dispatchRunOutbox 共享在途投递：只发布一次、ack 压缩大快照，二次调用零重复', async () => {
    await seedPending('wu-1');
    const ackSpy = vi.spyOn(store, 'ackOutbox');
    await Promise.all([
      dispatchRunOutbox('wu-1', store),
      dispatchRunOutbox('wu-1', store),
      dispatchAllPendingOutbox(store),
    ]);

    expect(received).toEqual(['wu-1']);
    expect(ackSpy).toHaveBeenCalledTimes(1);
    const raw = JSON.parse(fs.readFileSync(store.runStates.statePath('wu-1'), 'utf8'));
    // M1 ack 搬移：已处理条目移出 state outbox，activity 追加进 activities.jsonl（第四类历史水位）。
    expect(raw.outbox).toEqual([]);
    expect(raw.history.activities.count).toBe(1);
    const activities = fs.readFileSync(path.join(path.dirname(store.runStates.statePath('wu-1')), 'activities.jsonl'), 'utf8').trim().split('\n');
    expect(activities).toHaveLength(1);
    expect(JSON.parse(activities[0])).toMatchObject({ id: 'activity:wu-1:1', revision: 1, type: 'updated' });

    received.length = 0;
    expect(await dispatchAllPendingOutbox(store)).toBe(0);
    expect(received).toEqual([]);
  });

  it('快速连续提交未即时投递时，created 事件仍携带创建时刻的有界快照状态而非最新状态', async () => {
    const now = new Date().toISOString();
    const created: import('../persistence-types.js').WorkUnitSnapshot = {
      id: 'wu-seq', parentId: null, type: 'task', scope: 'wu-seq', assigneeId: null, status: 'unassigned',
      failureType: null, retryCount: 0, timeoutAt: null, channelId: null, projectPath: null,
      metadata: null, createdAt: now, updatedAt: now, claimedAt: null, completedAt: null,
    };
    await store.runStates.create(created, {
      outbox: [{ id: 'ob:created', kind: 'workunit.created', payload: { snapshot: created, activity: { revision: 1, type: 'created', timestamp: now } }, createdAt: now }],
    });
    await store.commitSnapshot({ type: 'updated', wuId: 'wu-seq', timestamp: now }, { ...created, status: 'active', updatedAt: new Date(Date.now() + 1000).toISOString() });

    const statuses: string[] = [];
    const listener = (payload: { workunit: { status: string } }) => { statuses.push(payload.workunit.status); };
    eventBus.subscribe('workunit.created', listener);
    try {
      await dispatchRunOutbox('wu-seq', store);
    } finally {
      eventBus.unsubscribe('workunit.created', listener);
    }
    expect(statuses).toEqual(['unassigned']);
  });

  it('未知 outbox kind 不发布业务事件但正常 ack（条目移出 outbox，其 activity 仍搬移进历史），避免重启毒丸循环', async () => {
    await seedPending('wu-unknown', 'custom.unknown');
    expect(await dispatchAllPendingOutbox(store)).toBe(1);
    expect(received).toEqual([]);
    const state = await store.runStates.read('wu-unknown');
    expect(state?.outbox).toEqual([]);
    expect(state?.history?.activities.count).toBe(1);
    const activities = fs.readFileSync(path.join(path.dirname(store.runStates.statePath('wu-unknown')), 'activities.jsonl'), 'utf8').trim().split('\n');
    expect(activities).toHaveLength(1);
  });
});
