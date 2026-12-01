import { beforeEach, describe, expect, it } from 'vitest';
import {
  registerWorkUnitReadPorts,
  resetWorkUnitReadPorts,
  workUnitEventLogReader,
  workUnitLeasePort,
  workUnitMaintenancePort,
  workUnitObservationReader,
  workUnitSnapshotReader,
} from '../workunit-read-ports.js';

describe('WorkUnit provider-owned read ports', () => {
  beforeEach(() => resetWorkUnitReadPorts());

  it('fails fast until bootstrap registers the requested port', async () => {
    await expect(workUnitSnapshotReader()).rejects.toThrow('WorkUnit snapshots port 未注册');
  });

  it('returns the registered narrow provider without exposing the physical store', async () => {
    const snapshots = { list: async () => [], listCurrent: async () => [] };
    const observation = { getVersion: () => 7, list: async () => [] };
    const events = { sourceId: 'wu-test', withProjectionLock: async fn => fn(), readCommitted: async () => ({ head: null, events: [], reset: false }) };
    const lease = { refresh: async () => 'ok' as const };
    const maintenance = { markStaleClaim: async () => null };
    registerWorkUnitReadPorts({ snapshots, observation, events, lease, maintenance });

    await expect(workUnitSnapshotReader()).resolves.toBe(snapshots);
    await expect(workUnitObservationReader()).resolves.toBe(observation);
    await expect(workUnitEventLogReader()).resolves.toBe(events);
    await expect(workUnitLeasePort()).resolves.toBe(lease);
    await expect(workUnitMaintenancePort()).resolves.toBe(maintenance);
    expect(snapshots).not.toHaveProperty('commitSnapshot');
    expect(events).not.toHaveProperty('eventsPath');
  });
});
