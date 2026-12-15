import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getWorkUnitEventLogReader, getWorkUnitStore, initStore, resetStoreForTesting } from '../../core/store.js';
import {
  resetWorkUnitReadPorts,
  workUnitEventLogReader,
  workUnitLeasePort,
  workUnitObservationReader,
  workUnitSnapshotReader,
} from '../../modules/workunit/index.js';
import type { WorkUnitSnapshot } from '../../modules/workunit/index.js';
import { registerWorkUnitPersistencePorts } from '../workunit-persistence-sinks.js';

describe('WorkUnit persistence sinks', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'workunit-persistence-sinks-'));
    initStore(root);
    registerWorkUnitPersistencePorts();
  });

  afterEach(() => {
    resetWorkUnitReadPorts();
    resetStoreForTesting();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('adapts the same composed store and event reader to the narrow ports', async () => {
    const timestamp = '2026-01-01T00:00:00.000Z';
    const snapshot: WorkUnitSnapshot = {
      id: 'wu-1', parentId: null, type: 'task', scope: 'one', assigneeId: null,
      status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null,
      channelId: null, projectPath: null, metadata: null, createdAt: timestamp,
      updatedAt: timestamp, claimedAt: null, completedAt: null,
    };
    await getWorkUnitStore().commitSnapshot(
      { type: 'created', wuId: snapshot.id, timestamp, data: snapshot as unknown as Record<string, unknown> },
      snapshot,
    );

    const bounded = {
      ...snapshot,
      attemptSummary: { count: 0, maxAttempt: 0, lastAssignmentId: null, totals: { tokenCount: 0, transcriptCount: 0, progressCount: 0, evidenceCount: 0 } },
      effectSummary: { total: 0, byStatus: {} },
      receiptSummary: { byOutcome: {}, recoveryChecks: 0, duplicatesPrevented: 0 },
    };
    await expect((await workUnitSnapshotReader()).list({ id: snapshot.id })).resolves.toEqual([snapshot]);
    await expect((await workUnitSnapshotReader()).listCurrent()).resolves.toEqual([bounded]);
    expect((await workUnitObservationReader()).getVersion()).toBe(getWorkUnitStore().getIndexVersion());
    await expect((await workUnitObservationReader()).list()).resolves.toEqual([bounded]);
    expect(await workUnitEventLogReader()).toBe(getWorkUnitEventLogReader());
    expect(await workUnitLeasePort()).not.toHaveProperty('flushWorkUnitLeases');
  });
});
