import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { MigrationError, readSchemaVersion, runMigrationsExplicitly } from '@dommaker/studio-shared/migrations';
import { RunStateStore } from '@dommaker/studio-shared/run-state';
import { workUnitSnapshotCodec, type WorkUnitHistoryMap } from '../persistence/run-codec.js';
import { getRunStateStore, getWorkUnitStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import { WorkUnitStore } from '../persistence.js';
import { LegacyV11WorkUnitStore } from '../persistence/legacy-v11-store.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

const FIXTURES = path.join(__dirname, 'fixtures', 'legacy-v11');
const legacyRoots: string[] = [];

function copyFixture(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wu-v12-api-${name}-`));
  legacyRoots.push(root);
  fs.cpSync(path.join(FIXTURES, name, 'data'), path.join(root, 'data'), { recursive: true });
  return root;
}

async function v11RecoveredSnapshots(root: string): Promise<WorkUnitSnapshot[]> {
  const store = new LegacyV11WorkUnitStore(createFileStoreCore(path.join(root, 'data')));
  await store.reconcileIndex();
  return store.getIndex();
}

function sortById<T extends { id: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.id.localeCompare(b.id));
}

beforeEach(() => {
  vi.stubEnv('STUDIO_DATA_DIR', undefined);
});

afterEach(() => {
  resetStoreForTesting();
  vi.unstubAllEnvs();
  for (const root of legacyRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('v12 迁移与 v11 启动恢复语义等价（API 接缝）', () => {
  it.each(['event-sourced', 'pending-index'])(
    '固定语料 %s：RunStateStore 结果与 WorkUnitStore.reconcileIndex 逐项一致',
    async name => {
      const migratedRoot = copyFixture(name);
      const v11Root = copyFixture(name);

      await runMigrationsExplicitly(migratedRoot);
      const runStates = await new RunStateStore<WorkUnitSnapshot, WorkUnitHistoryMap>({
        dataDir: path.join(migratedRoot, 'data'),
        lockDir: false,
        snapshotCodec: workUnitSnapshotCodec,
      }).scan();
      const v11Snapshots = await v11RecoveredSnapshots(v11Root);

      expect(runStates.map(s => s.snapshot)).toEqual(sortById(v11Snapshots));
      expect(runStates.every(s => s.revision >= 1 && s.outbox.length === 0)).toBe(true);
    },
  );

  it('半行 events：v12 迁移与 v11 启动对账抛同一 fail-closed 错误', async () => {
    const migratedRoot = copyFixture('event-sourced');
    const v11Root = copyFixture('event-sourced');
    for (const root of [migratedRoot, v11Root]) {
      fs.appendFileSync(path.join(root, 'data', 'workunits', 'events.jsonl'), '{"type":"updated","wuId":"wu-active"');
    }

    const migrationErr = await runMigrationsExplicitly(migratedRoot).catch(e => e);
    expect(migrationErr).toBeInstanceOf(MigrationError);
    expect(migrationErr.message).toContain('incomplete trailing line');
    expect(await readSchemaVersion(migratedRoot)).toBe(11);

    const store = new LegacyV11WorkUnitStore(createFileStoreCore(path.join(v11Root, 'data')));
    await expect(store.reconcileIndex()).rejects.toThrow(/incomplete trailing line/);
  });

  it('legacy pending + 损坏 projection：先按现行协议恢复 index 直写，再迁移且不制造 events', async () => {
    const migratedRoot = copyFixture('pending-index');
    const v11Root = copyFixture('pending-index');
    for (const root of [migratedRoot, v11Root]) {
      const currentDir = path.join(root, 'data', 'workunits', 'current');
      fs.mkdirSync(currentDir, { recursive: true });
      fs.writeFileSync(path.join(currentDir, 'manifest.json'), '{"version":99}');
    }

    const v11Snapshots = await v11RecoveredSnapshots(v11Root);
    await runMigrationsExplicitly(migratedRoot);
    const runStates = await new RunStateStore<WorkUnitSnapshot, WorkUnitHistoryMap>({
      dataDir: path.join(migratedRoot, 'data'),
      lockDir: false,
        snapshotCodec: workUnitSnapshotCodec,
    }).scan();

    expect(runStates.map(s => s.snapshot)).toEqual(sortById(v11Snapshots));
    expect(runStates.map(s => s.runId)).toEqual(['wu-legacy-only']);
    expect(fs.existsSync(path.join(migratedRoot, 'data', 'workunits', 'events.jsonl'))).toBe(false);
  });

  it('M3 切换后：getWorkUnitStore 与 getRunStateStore 共享同一 v12 引擎，正常写只更新 state.json', async () => {
    const root = copyFixture('event-sourced');
    initStore(path.join(root, 'data'));
    await runMigrationsExplicitly(root);

    const eventsPath = path.join(root, 'data', 'workunits', 'events.jsonl');
    const eventsBefore = fs.readFileSync(eventsPath, 'utf8');
    const wuStore = getWorkUnitStore();
    await wuStore.reconcileIndex();
    const before = (await wuStore.getIndex({ id: 'wu-active' }))[0];
    const updated = await wuStore.mutateSnapshot('wu-active', current => ({
      ...current,
      retryCount: current.retryCount + 1,
    }));
    expect(updated?.retryCount).toBe((before?.retryCount ?? 0) + 1);

    const runStore = getRunStateStore();
    expect(runStore).toBe(wuStore.runStates);
    const migrated = await runStore.read('wu-active');
    expect(migrated?.snapshot.retryCount).toBe(before?.retryCount + 1);
    expect(fs.readFileSync(eventsPath, 'utf8')).toBe(eventsBefore);
  });
});
