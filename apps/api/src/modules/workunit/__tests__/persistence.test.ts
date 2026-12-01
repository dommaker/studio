import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { WorkUnitSnapshotConflictError, WorkUnitStore } from '../persistence.js';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../persistence-types.js';

function snapshot(id: string, updatedAt = new Date().toISOString()): WorkUnitSnapshot {
  return {
    id,
    parentId: null,
    type: 'task',
    scope: id,
    assigneeId: null,
    status: 'unassigned',
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: null,
    projectPath: null,
    metadata: null,
    createdAt: updatedAt,
    updatedAt,
    claimedAt: null,
    completedAt: null,
  };
}

function createdEvent(value: WorkUnitSnapshot): WorkUnitEvent {
  return {
    type: 'created',
    wuId: value.id,
    timestamp: value.updatedAt,
    data: value as unknown as Record<string, unknown>,
  };
}

describe('WorkUnit persistence', () => {
  let root: string;
  let store: WorkUnitStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'workunit-persistence-'));
    store = new WorkUnitStore(createFileStoreCore(root));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects a stale CAS write without changing the committed snapshot', async () => {
    const original = snapshot('wu-1', '2026-01-01T00:00:00.000Z');
    await store.commitSnapshot(createdEvent(original), original);
    const accepted = { ...original, scope: 'accepted', updatedAt: '2026-01-01T00:00:01.000Z' };
    await store.commitSnapshot({ type: 'updated', wuId: original.id, timestamp: accepted.updatedAt, data: accepted as unknown as Record<string, unknown> }, accepted, {
      expectedUpdatedAt: original.updatedAt,
    });

    const rejected = { ...original, scope: 'rejected', updatedAt: '2026-01-01T00:00:02.000Z' };
    await expect(store.commitSnapshot(
      { type: 'updated', wuId: original.id, timestamp: rejected.updatedAt, data: rejected as unknown as Record<string, unknown> },
      rejected,
      { expectedUpdatedAt: original.updatedAt },
    )).rejects.toBeInstanceOf(WorkUnitSnapshotConflictError);

    expect(await store.getIndex({ id: original.id })).toEqual([accepted]);
  });
});
