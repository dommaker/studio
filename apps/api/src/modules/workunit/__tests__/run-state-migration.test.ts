import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { MigrationError, readSchemaVersion, runMigrationsExplicitly } from '@dommaker/studio-shared/migrations';
import { getRunStateStore, getWorkUnitStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import { WorkUnitStore } from '../persistence.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

const FIXTURES = path.join(__dirname, 'fixtures', 'legacy-v11');
const legacyRoots: string[] = [];

function copyFixture(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wu-v12-api-${name}-`));
  legacyRoots.push(root);
  fs.cpSync(path.join(FIXTURES, name, 'data'), path.join(root, 'data'), { recursive: true });
  return root;
}

interface ExpectedCorpus {
  snapshots: WorkUnitSnapshot[];
}

function expectedSnapshots(name: string): WorkUnitSnapshot[] {
  // expected.json 是 v12 迁移后的形状（shared v12 迁移测试使用）；API 接缝跑完整迁移链到当前版本。
  const expected = JSON.parse(fs.readFileSync(path.join(FIXTURES, name, 'expected-current.json'), 'utf8')) as ExpectedCorpus;
  return expected.snapshots;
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

describe('v12 迁移与固定 v11 语料语义等价（API 接缝）', () => {
  it.each(['event-sourced', 'pending-index'])(
    '固定语料 %s：RunStateStore 结果与 v11 预期快照逐项一致',
    async name => {
      const migratedRoot = copyFixture(name);

      await runMigrationsExplicitly(migratedRoot);
      const store = new WorkUnitStore(createFileStoreCore(path.join(migratedRoot, 'data')));
      const snapshots = await store.getIndex();

      expect(sortById(snapshots)).toEqual(sortById(expectedSnapshots(name)));
      const runStates = await store.runStates.list();
      expect(runStates.every(s => s.revision >= 1 && s.outbox.length === 0)).toBe(true);
    },
  );

  it('半行 events：v12 迁移 fail-closed，schema 保持 v11', async () => {
    const migratedRoot = copyFixture('event-sourced');
    fs.appendFileSync(path.join(migratedRoot, 'data', 'workunits', 'events.jsonl'), '{"type":"updated","wuId":"wu-active"');

    const migrationErr = await runMigrationsExplicitly(migratedRoot).catch(e => e);
    expect(migrationErr).toBeInstanceOf(MigrationError);
    expect(migrationErr.message).toContain('incomplete trailing line');
    expect(await readSchemaVersion(migratedRoot)).toBe(11);
  });

  it('legacy pending + 损坏 projection：迁移按 index 恢复且不制造 events', async () => {
    const migratedRoot = copyFixture('pending-index');
    const currentDir = path.join(migratedRoot, 'data', 'workunits', 'current');
    fs.mkdirSync(currentDir, { recursive: true });
    fs.writeFileSync(path.join(currentDir, 'manifest.json'), '{"version":99}');

    await runMigrationsExplicitly(migratedRoot);
    const store = new WorkUnitStore(createFileStoreCore(path.join(migratedRoot, 'data')));
    const snapshots = await store.getIndex();

    expect(sortById(snapshots)).toEqual(sortById(expectedSnapshots('pending-index')));
    expect(snapshots.map(s => s.id)).toEqual(['wu-legacy-only']);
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
