import fs from 'node:fs';
import path from 'node:path';
import type { AtomicWriteHooks } from '../file-io';
import { createFileStoreCore } from '../file-io';
import {
  RUN_STATE_SCHEMA_VERSION,
  RunStateStore,
  parseRunState,
  recoverLegacyV11Snapshots,
  sameRunSnapshot,
  validateRunSnapshot,
  type RunSnapshotBase,
} from '../run-state';

export interface MigrationHooks {
  state?: AtomicWriteHooks;
  manifest?: AtomicWriteHooks;
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * v11 → v12：先按现行协议处理 legacy pending/index，再 fold events，
 * 逐 Run 原子写 state.json 并对账（数量/ID 集/业务快照逐项深比较），
 * 全部通过后才由 runner 抬 manifest。旧 events/index/current 保留只读。
 */
export async function applyV12RunStateMigration(rootDir: string, hooks?: MigrationHooks): Promise<void> {
  const dataRoot = process.env.STUDIO_DATA_DIR ?? path.join(rootDir, 'data');
  const wuDir = path.join(dataRoot, 'workunits');
  const core = createFileStoreCore(dataRoot);

  await core.base.withLock(path.join(wuDir, 'lock'), async () => {
    const eventsPath = path.join(wuDir, 'events.jsonl');
    const indexPath = path.join(wuDir, 'index.json');
    const hasLegacyPending = fs.existsSync(path.join(wuDir, 'current', 'legacy-pending.json'));
    const eventsContent = await readTextIfExists(eventsPath);
    const indexContent = await readTextIfExists(indexPath);

    const { snapshots } = recoverLegacyV11Snapshots<RunSnapshotBase>({
      eventsContent,
      indexContent,
      hasLegacyPending,
      eventsPath,
      indexPath,
    });

    const runsDir = path.join(wuDir, 'runs');
    await core.base.ensureDir(runsDir);
    const store = new RunStateStore({ core, hooks: hooks?.state });
    const expectedIds = new Set(snapshots.map(snapshot => snapshot.id));

    for (const entry of await fs.promises.readdir(runsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !expectedIds.has(entry.name)) {
        await fs.promises.rm(path.join(runsDir, entry.name), { recursive: true, force: true });
      }
    }

    for (const snapshot of snapshots) {
      validateRunSnapshot(snapshot, snapshot.id, indexPath);
      const filePath = store.statePath(snapshot.id);
      // 已存在 state 损坏必须 fail-closed 拒启，不得当作不存在洗白覆盖；仅 ENOENT 返回 null 时重建。
      const existing = await store.read(snapshot.id);
      if (existing && sameRunSnapshot(existing.snapshot, snapshot)) continue;

      const fileState = parseRunState({
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId: snapshot.id,
        revision: 1,
        updatedAt: snapshot.updatedAt,
        snapshot,
        outbox: [],
      }, snapshot.id, filePath);
      await core.base.writeJsonAtomic(filePath, fileState, { hooks: hooks?.state });
    }

    const persisted = await store.scan();
    const persistedById = new Map(persisted.map(state => [state.runId, state.snapshot]));
    if (persisted.length !== snapshots.length) {
      throw new Error(`v12 迁移对账失败：Run 数量不一致（expected=${snapshots.length}, actual=${persisted.length}）`);
    }
    for (const snapshot of snapshots) {
      const actual = persistedById.get(snapshot.id);
      if (!actual || !sameRunSnapshot(actual, snapshot)) {
        throw new Error(`v12 迁移对账失败：Run 业务状态不一致（runId=${snapshot.id}）`);
      }
    }
  });
}
