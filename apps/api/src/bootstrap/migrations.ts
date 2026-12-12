// ── 数据区迁移 + 启动对账 ──
// P2-a：自 apps/api/src/index.ts 拆出。迁移失败 = 拒启（抛 MigrationError 由
// bootstrap 装配层 catch → process.exit(1)）；对账失败只 log 不阻断。

import { studioDir as resolveStudioDir } from '@dommaker/studio-shared/studio-dir';
import { logger } from '@dommaker/studio-shared/node';
import { getWorkUnitStore } from '../core/store.js';
import { getRunCommandHandler } from '../modules/workunit/index.js';

export async function runDataMigrations(): Promise<void> {
  // FileStore 自动建目录，无需 DB 连接
  logger.info('Storage initialized (FileStore)');

  // #572 / 契约 §5（data-directory-contract.md）：数据区 schema 版本迁移，必须在 reconcileIndex
  // 之前——迁移后的布局才是对账/读写的正本。失败抛 MigrationError（含备份路径+回滚指引），
  // 由外层 catch 兜底 process.exit(1) = 失败拒启，不留半迁移态带病运行。
  // M6 最低版本闸门：schema < MIN_SUPPORTED 的存量数据区（含 v11 代 WorkUnit 数据，或
  // 已有旧 manifest 无论是否有 WU 数据——v11 只能显式迁移）在此
  // fail-closed 拒启并指向显式迁移 `studio migrate`（cli/migrate.ts）；全新数据区自动建链。
  const { runMigrations } = await import('@dommaker/studio-shared/migrations');
  const migration = await runMigrations(resolveStudioDir());
  if (migration.applied.length > 0 || migration.skipped.length > 0) {
    logger.info('[Migration] 数据区 schema 迁移完成', {
      fromVersion: migration.fromVersion, toVersion: migration.toVersion,
      applied: migration.applied, skipped: migration.skipped, backupPaths: migration.backupPaths,
    });
  }
}

export async function reconcileWorkUnitIndex(): Promise<void> {
  // M3（v12）：启动只扫描 runs/*/state.json 重建内存索引，并续投未处理 outbox；
  // state.json 是唯一正本，扫描/校验/恢复失败必须向上抛错拒启（bootstrap 外层 exit(1)），
  // 禁止以空/旧索引继续开放写入或覆盖损坏文件。
  try {
    const store = getWorkUnitStore();
    const recon = await getRunCommandHandler(store).execute({
      type: 'recovery', runId: '*',
      commit: current => current.reconcileIndex(),
    });
    const { dispatchAllPendingOutbox } = await import('../modules/workunit/run-outbox-dispatcher.js');
    const redelivered = await dispatchAllPendingOutbox(store);
    logger.info('[WorkUnit] Startup reconcile: run-state index rebuilt', {
      indexCount: recon.indexCount,
      redelivered,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const wrapped = new Error(`[WorkUnit] RunState 启动扫描/恢复失败，拒绝启动: ${detail}`);
    (wrapped as Error & { cause?: unknown }).cause = error;
    throw wrapped;
  }
}
