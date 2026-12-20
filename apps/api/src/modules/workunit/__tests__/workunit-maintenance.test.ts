import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getWorkUnitStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import { markStaleWorkUnitClaim } from '../workunit-maintenance.js';
import { parseSnapshotMetadata } from '../run-partitions.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

describe('WorkUnit maintenance commands', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'workunit-maintenance-'));
    initStore(root);
  });

  afterEach(() => {
    resetStoreForTesting();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('marks a stale claim without refreshing its updatedAt fence', async () => {
    const timestamp = '2026-01-01T00:00:00.000Z';
    const snapshot: WorkUnitSnapshot = {
      id: 'wu-stale', parentId: null, type: 'task', scope: 'stale', assigneeId: 'agent-1',
      status: 'active', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
      projectPath: null, metadata: null, createdAt: timestamp, updatedAt: timestamp,
      claimedAt: timestamp, completedAt: null,
    };
    await getWorkUnitStore().commitSnapshot(
      { type: 'created', wuId: snapshot.id, timestamp, data: snapshot as unknown as Record<string, unknown> },
      snapshot,
    );

    const updated = await markStaleWorkUnitClaim(snapshot.id, timestamp);

    expect(updated?.updatedAt).toBe(timestamp);
    expect(parseSnapshotMetadata(updated!)).toEqual({ staleGuardBlockedAt: timestamp });
  });
});
