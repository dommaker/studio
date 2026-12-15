import fs from 'node:fs';
import path from 'node:path';
import { createFileStoreCore } from '../file-io';
import {
  RunStateStore,
  emptyRunHistoryWatermarks,
  joinBoundedSnapshot,
  sameRunSnapshot,
  splitBoundedSnapshot,
  type BoundedRunHistoryMap,
  type BoundedSnapshotExtras,
  type RunSnapshotBase,
} from '../run-state';
import type { MigrationHooks } from './v12-run-state';

export { COMPLETED_EFFECT_CARD_LIMIT } from '../run-state/bounded-snapshot';

type BoundedSummarySnapshot = RunSnapshotBase & { stepRecords?: Array<{ id: string }> } & BoundedSnapshotExtras;

function isBoundedSnapshot(snapshot: RunSnapshotBase): snapshot is BoundedSummarySnapshot {
  const candidate = snapshot as BoundedSummarySnapshot;
  return candidate.attemptSummary !== undefined && candidate.effectSummary !== undefined;
}

/**
 * v12 → v13：将存量无界 state.json 拆为有界当前态 + attempts/steps/receipts JSONL，
 * 保持原 revision/updatedAt/outbox 不变；全部写完后重组逐项对账，通过后才由 runner 抬 manifest。
 */
export async function applyV13BoundedRunStateMigration(rootDir: string, hooks?: MigrationHooks): Promise<void> {
  const dataRoot = process.env.STUDIO_DATA_DIR ?? path.join(rootDir, 'data');
  const wuDir = path.join(dataRoot, 'workunits');
  const core = createFileStoreCore(dataRoot);

  await core.base.withLock(path.join(wuDir, 'lock'), async () => {
    const runsDir = path.join(wuDir, 'runs');
    await core.base.ensureDir(runsDir);
    const store = new RunStateStore<BoundedSummarySnapshot, BoundedRunHistoryMap>({ core, lockDir: false, hooks: hooks?.state });
    const sources = new Map<string, BoundedSummarySnapshot>();

    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(runsDir, { withFileTypes: true });
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (!fs.existsSync(path.join(runsDir, entry.name, 'state.json'))) continue;
      const persisted = await store.readPersistedSnapshot(entry.name);
      if (!persisted) continue;
      if (isBoundedSnapshot(persisted.snapshot)) {
        await store.readHistory(entry.name);
        continue;
      }
      sources.set(persisted.runId, structuredClone(persisted.snapshot));
      const split = splitBoundedSnapshot(persisted.snapshot, {
        mode: 'full-snapshot',
        currentWatermarks: persisted.history ?? emptyRunHistoryWatermarks(),
      });
      await store.migrateToBounded(persisted.runId, split);
    }

    const verifyStore = new RunStateStore<BoundedSummarySnapshot, BoundedRunHistoryMap>({
      core,
      snapshotCodec: {
        versionedLogs: ['attempts'],
        split: (_current, next) => ({ snapshot: next }),
        join: (state, history) => joinBoundedSnapshot(state.snapshot, history),
      },
    });
    const reloaded = await verifyStore.scan();
    const byId = new Map(reloaded.map(state => [state.runId, state.snapshot]));
    for (const [runId, source] of sources) {
      const actual = byId.get(runId);
      const split = splitBoundedSnapshot(source, {
        mode: 'full-snapshot',
        currentWatermarks: emptyRunHistoryWatermarks(),
      });
      const expected = joinBoundedSnapshot(split.snapshot, split.history);
      if (!actual || !sameRunSnapshot(actual, expected)) {
        throw new Error(`v13 迁移对账失败：Run 业务状态不一致（runId=${runId}）`);
      }
    }
  });
}
