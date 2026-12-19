import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  MigrationError,
  MIN_SUPPORTED_SCHEMA_VERSION,
  readSchemaVersion,
  runMigrations,
  runMigrationsExplicitly,
} from '../index';
import {
  joinBoundedSnapshot,
  RunStateStore,
  sameRunSnapshot,
  type RunHistoryMap,
  type RunSnapshotBase,
} from '../../run-state';

interface HistoryMap extends RunHistoryMap {
  attempts: { id: string; attempt: number; status: string };
  steps: { id: string; step: number };
  receipts: { id: string; effectId: string; outcome: string };
}

const NOW = '2026-12-15T00:00:00.000Z';
let roots: string[];

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v13-migration-'));
  roots.push(root);
  return root;
}

function unboundedSnapshot(id: string): RunSnapshotBase & Record<string, unknown> {
  return {
    id,
    status: 'done',
    createdAt: NOW,
    updatedAt: NOW,
    currentAssignmentId: 'att-2',
    assignments: [
      { id: 'att-1', workUnitId: id, attempt: 1, status: 'succeeded', tokenCount: 10, progress: [{}], evidence: [] },
      { id: 'att-2', workUnitId: id, attempt: 2, status: 'running', tokenCount: 5, progress: [], evidence: [] },
    ],
    stepRecords: [
      { id: 'step-1', workUnitId: id, assignmentId: 'att-1', step: 1, result: 'one' },
      { id: 'step-2', workUnitId: id, assignmentId: 'att-1', step: 2, result: 'two' },
      { id: 'step-3', workUnitId: id, assignmentId: 'att-2', step: 3, result: 'three' },
    ],
    effects: [
      { id: 'eff-1', workUnitId: id, kind: 'merge', idempotencyKey: `merge:${id}`, status: 'succeeded', attempts: 1, maxAttempts: 3, createdAt: NOW, updatedAt: NOW, payload: { large: 'x'.repeat(500) } },
      { id: 'eff-2', workUnitId: id, kind: 'external-reply', idempotencyKey: `reply:${id}`, status: 'queued', attempts: 0, maxAttempts: 3, createdAt: NOW, updatedAt: NOW },
    ],
    effectReceipts: [
      { id: 'rcpt-1', effectId: 'eff-1', idempotencyKey: `merge:${id}`, outcome: 'succeeded', at: NOW, attempts: 1, recovery: 'queued-restarted' },
      { id: 'rcpt-2', effectId: 'eff-1', idempotencyKey: `merge:${id}`, outcome: 'retrying', at: NOW, attempts: 1, result: { duplicatePrevented: true } },
    ],
  };
}

async function seedV12Run(root: string, id = 'run-1'): Promise<RunSnapshotBase> {
  const snapshot = unboundedSnapshot(id);
  const store = new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false });
  await store.create(snapshot, {
    outbox: [{ id: `ob-${id}`, kind: 'workunit.status_changed', payload: { snapshot }, createdAt: NOW }],
  });
  fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 12, updatedAt: NOW }));
  return snapshot;
}

function stateFile(root: string, id = 'run-1'): string {
  return path.join(root, 'data', 'workunits', 'runs', id, 'state.json');
}

beforeEach(() => {
  roots = [];
  vi.stubEnv('STUDIO_DATA_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('v13 有界 RunState 显式迁移与最低版本闸门', () => {
  it('全新数据区正常路径自动建链到当前版本（v16），CURRENT/MIN 均为 16', async () => {
    const root = mkRoot();
    const result = await runMigrations(root);
    expect(CURRENT_SCHEMA_VERSION).toBe(17);
    expect(MIN_SUPPORTED_SCHEMA_VERSION).toBe(17);
    expect(result.toVersion).toBe(17);
    expect(result.applied).toContain('v13-bounded-run-state');
    expect(result.applied).toContain('v14-activity-history');
    expect(result.applied).toContain('v15-assignment-identity');
    expect(result.applied).toContain('v16-attempt-hot-data');
    expect(await readSchemaVersion(root)).toBe(17);
  });

  it('v12 存量区正常启动 fail-closed 指向 studio migrate；显式迁移拆分历史、保留 revision/updatedAt 且重组等价', async () => {
    const root = mkRoot();
    const source = await seedV12Run(root);

    const err = await runMigrations(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('studio migrate');
    expect(await readSchemaVersion(root)).toBe(12);
    expect(err.backupPaths).toEqual([]);

    const migrated = await runMigrationsExplicitly(root);
    expect(migrated.applied).toEqual(['v13-bounded-run-state', 'v14-activity-history', 'v15-assignment-identity', 'v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(migrated.backupPaths.some(p => p.includes('data.bak-'))).toBe(true);
    expect(await readSchemaVersion(root)).toBe(17);

    const raw = JSON.parse(fs.readFileSync(stateFile(root), 'utf8'));
    expect(raw.revision).toBe(1);
    expect(raw.updatedAt).toBe(NOW);
    expect(raw.snapshot.assignments).toHaveLength(1);
    expect(raw.snapshot.assignments[0].id).toBe('att-2');
    expect(raw.snapshot.stepRecords).toBeUndefined();
    expect(raw.snapshot.effectReceipts).toBeUndefined();
    expect(raw.snapshot.effects.find((e: { id: string }) => e.id === 'eff-1').payload).toEqual({ large: 'x'.repeat(500) });
    expect(raw.snapshot.effectSummary).toEqual({ total: 2, byStatus: { succeeded: 1, queued: 1 } });
    expect(raw.snapshot.receiptSummary).toEqual({
      byOutcome: { succeeded: 1, retrying: 1 }, recoveryChecks: 1, duplicatesPrevented: 1,
    });
    expect(raw.snapshot.attemptSummary).toMatchObject({ count: 2, maxAttempt: 2, lastAssignmentId: 'att-2' });
    expect(raw.history).toMatchObject({
      attempts: { count: 1 },
      steps: { count: 3 },
      receipts: { count: 2 },
    });
    expect(fs.statSync(path.join(path.dirname(stateFile(root)), 'steps.jsonl')).mode & 0o777).toBe(0o600);

    const store = new RunStateStore<RunSnapshotBase, HistoryMap>({
      dataDir: path.join(root, 'data'),
      lockDir: false,
      snapshotCodec: {
        split: (_current, next) => ({ snapshot: next }),
        join: (state, history) => joinBoundedSnapshot(state.snapshot, history),
      },
    });
    const reloaded = (await store.scan())[0];
    expect(sameRunSnapshot(reloaded.snapshot, source)).toBe(true);
    expect(reloaded.outbox).toHaveLength(1);

    const rawAgain = fs.readFileSync(stateFile(root), 'utf8');
    const repeat = await runMigrationsExplicitly(root);
    expect(repeat.applied).toEqual([]);
    expect(repeat.backupPaths).toEqual([]);
    expect(fs.readFileSync(stateFile(root), 'utf8')).toBe(rawAgain);
  });

  it('可重入：manifest 停在 v12 且首个 Run 已拆分时续跑不重复历史；损坏 state fail-closed 拒抬版', async () => {
    const root = mkRoot();
    const source = await seedV12Run(root);
    await runMigrationsExplicitly(root);
    const migratedBytes = fs.readFileSync(stateFile(root), 'utf8');
    const stepsBytes = fs.readFileSync(path.join(path.dirname(stateFile(root)), 'steps.jsonl'), 'utf8');

    fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 12, updatedAt: NOW }));
    await seedV12Run(root, 'run-2');
    const resumed = await runMigrationsExplicitly(root);
    expect(resumed.applied).toEqual(['v13-bounded-run-state', 'v14-activity-history', 'v15-assignment-identity', 'v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(fs.readFileSync(stateFile(root), 'utf8')).toBe(migratedBytes);
    expect(fs.readFileSync(path.join(path.dirname(stateFile(root)), 'steps.jsonl'), 'utf8')).toBe(stepsBytes);

    fs.rmSync(path.join(root, 'data', 'manifest.json'));
    fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 12, updatedAt: NOW }));
    fs.writeFileSync(stateFile(root, 'run-2'), '{"schemaVersion":1,"runId":"run-2","revision":');
    await expect(runMigrationsExplicitly(root)).rejects.toBeInstanceOf(MigrationError);
    expect(await readSchemaVersion(root)).toBe(12);
    expect(sameRunSnapshot(source, unboundedSnapshot('run-1'))).toBe(true);
  });

  it('当前 Attempt 携带 >5 条 progress 的存量 v12 Run 迁移对账通过，progressTotal 保留总数且内联最近 5 条', async () => {
    const root = mkRoot();
    const source = unboundedSnapshot('run-progress');
    source.assignments = [{
      id: 'att-2', workUnitId: 'run-progress', attempt: 2, status: 'running',
      progress: Array.from({ length: 7 }, (_, i) => ({ step: i + 1, action: 'progress', summary: `s${i}`, at: NOW })),
    }];
    source.currentAssignmentId = 'att-2';
    const store = new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false });
    await store.create(source);
    fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 12, updatedAt: NOW }));

    const result = await runMigrationsExplicitly(root);
    expect(result.applied).toEqual(['v13-bounded-run-state', 'v14-activity-history', 'v15-assignment-identity', 'v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(await readSchemaVersion(root)).toBe(17);
    const raw = JSON.parse(fs.readFileSync(stateFile(root, 'run-progress'), 'utf8'));
    expect(raw.snapshot.assignments[0].progress).toHaveLength(5);
    expect(raw.snapshot.assignments[0].progressTotal).toBe(7);
    expect(raw.snapshot.attemptSummary.totals.progressCount).toBe(7);
  });
});
