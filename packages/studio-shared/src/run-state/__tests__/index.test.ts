import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as runState from '../index';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('run-state 公共出口 barrel', () => {
  it('导出真实可用的类、常量与纯函数，而非空壳占位', () => {
    expect(runState.RUN_STATE_SCHEMA_VERSION).toBe(1);
    expect(runState.RunStateStore).toBeTypeOf('function');
    expect(runState.RunStateConflictError).toBeTypeOf('function');
    expect(runState.RunStateValidationError).toBeTypeOf('function');
    for (const fn of [
      runState.parseRunState,
      runState.validateRunSnapshot,
      runState.pruneRunOutbox,
      runState.sameRunSnapshot,
      runState.assertSafeRunId,
      runState.recoverLegacyV11Snapshots,
      runState.parseWorkUnitIndexContent,
      runState.reduceWorkUnitEventsToSnapshots,
      runState.applyWorkUnitFilter,
      runState.assertCommittedEventsTail,
    ]) {
      expect(fn).toBeTypeOf('function');
    }
  });

  it('经公共出口完成一次真实 create → update → ackOutbox → remove 闭环', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-state-barrel-'));
    roots.push(root);
    const store = new runState.RunStateStore({ dataDir: root, lockDir: false });
    const now = new Date().toISOString();
    await store.create({ id: 'run-1', status: 'unassigned', createdAt: now, updatedAt: now }, {
      outbox: [{ id: 'ob-1', kind: 'workunit.created', payload: {}, createdAt: now }],
    });
    const updated = await store.update('run-1', current => ({
      snapshot: { ...current.snapshot, status: 'active' },
    }), { expectedRevision: 1 });
    expect(updated?.revision).toBe(2);

    await store.ackOutbox('run-1', ['ob-1']);
    expect((await store.read('run-1'))?.outbox[0].processedAt).toEqual(expect.any(String));
    expect(await store.remove('run-1', { expectedRevision: 3 })).toBe(true);
    expect(await store.list()).toEqual([]);
  });
});
