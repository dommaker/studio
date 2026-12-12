// ── 显式数据区迁移（M6）：studio migrate ──
// v11 代 WorkUnit 数据（schema < 最低支持版本）只能经本命令升级：
// 正常启动一律 fail-closed 拒启（契约 §5 最低版本闸门），显式迁移保留
// 备份 / 幂等 / 可重入 / 对账 / 失败拒启全套语义（runMigrationsExplicitly）。

import { STUDIO_DIR } from './shared.js';

/** 返回进程退出码：0 = 完成或本就当前版本；1 = 迁移失败（错误已含备份路径与回滚指引）。 */
export async function studioMigrate(rootDir: string = STUDIO_DIR): Promise<number> {
  const { runMigrationsExplicitly, readSchemaVersion, MIN_SUPPORTED_SCHEMA_VERSION }
    = await import('@dommaker/studio-shared/migrations');

  const fromVersion = await readSchemaVersion(rootDir);
  if (fromVersion >= MIN_SUPPORTED_SCHEMA_VERSION) {
    console.log(`[Migration] 数据区已是当前版本（v${fromVersion}），无需迁移。`);
    return 0;
  }

  const result = await runMigrationsExplicitly(rootDir);
  console.log(`[Migration] 迁移完成：v${result.fromVersion} → v${result.toVersion}`, {
    applied: result.applied,
    skipped: result.skipped,
  });
  for (const backup of result.backupPaths) console.log(`[Migration] 备份位置：${backup}`);
  console.log('[Migration] 现在可以正常启动服务（studio run web）。');
  return 0;
}
