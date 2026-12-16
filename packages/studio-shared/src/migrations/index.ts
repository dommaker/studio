/**
 * migrations — 数据区 schema 版本标记 + 启动时迁移框架
 * （#572 实现票；设计冻结正本 = docs/architecture/data-directory-contract.md §5，方案 A）
 *
 * - 版本标记：`data/manifest.json`（`{ schemaVersion, updatedAt }`）；无 manifest = v0。
 *   data 根解析与 FileStore 同口径：`STUDIO_DATA_DIR ?? <rootDir>/data`。
 * - 迁移链：MIGRATIONS 按 version 升序逐条执行；接入点 = apps/api/src/index.ts
 *   启动链 reconcileIndex() 之前；失败抛 MigrationError → 入口外层 catch 拒启。
 * - 四性质（契约 §5，验收即此）：
 *   1. 幂等：每条迁移执行前先跑 isApplied 探针，已应用则跳过；
 *   2. 可重入：每条迁移 apply 成功后立即原子抬 manifest（中断后从断点续跑）；
 *      迁移内部原子 = 写临时文件 + rename，不原地改写；
 *   3. 失败拒启：迁移前备份，任一失败 → MigrationError 携带备份路径 + 回滚指引；
 *   4. 备份范围：只备 data/ 与根级 *.json/*.jsonl；logs/、worktrees/ 等可再生产物不备；
 *      备份命名 `.bak-<YYYYMMDD-HHMMSS>`（沿用数据区既有先例）。
 * - 骨架先行：首个迁移 = 空迁移 v0→v1（只写 manifest）；真实迁移随首次布局变更进，
 *   且按契约 §4 与契约修订同 commit 落地。
 * - M6 最低版本闸门（契约 §5）：正常运行只接受 MIN_SUPPORTED_SCHEMA_VERSION（= 当前版本）；
 *   兼容断面是「v11 只能显式迁移」——已有旧版本 manifest（schema < 12，无论是否有 WU 数据）
 *   正常路径一律 fail-closed 拒启并指向显式迁移；仅全新数据区（无 manifest 且无 v11 文件）自动建链。
 */

import fs from 'node:fs';
import path from 'node:path';
import { studioDir } from '../config/studio-dir';
import type { AtomicWriteHooks } from '../file-io';
import { createFileStoreCore } from '../file-io';
import { applyV12RunStateMigration, type MigrationHooks } from './v12-run-state';
import { applyV13BoundedRunStateMigration } from './v13-bounded-run-state';
import { applyV14ActivityHistoryMigration } from './v14-activity-history';
import { applyV15AssignmentIdentityMigration } from './v15-assignment-identity';
import { applyV16AttemptHotDataMigration } from './v16-attempt-hot-data';
import { applyV17MergeLifecycleMigration } from './v17-merge-lifecycle';
export { applyV13BoundedRunStateMigration } from './v13-bounded-run-state';
export { applyV14ActivityHistoryMigration } from './v14-activity-history';
export { applyV15AssignmentIdentityMigration } from './v15-assignment-identity';
export { applyV16AttemptHotDataMigration } from './v16-attempt-hot-data';
export { applyV17MergeLifecycleMigration } from './v17-merge-lifecycle';

export type { MigrationHooks } from './v12-run-state';

export interface DataManifest {
  schemaVersion: number;
  updatedAt: string;
}

/** 单条迁移：v(N-1) → vN。apply 内部必须原子（临时文件 + rename），禁止原地改写。 */
export interface Migration {
  /** 本迁移产出的目标版本号 */
  version: number;
  name: string;
  /** 幂等探针：迁移效果已落盘（含中断残留）返回 true，runner 跳过 apply 只抬版本 */
  isApplied(rootDir: string): boolean | Promise<boolean>;
  apply(rootDir: string, context?: MigrationContext): Promise<void>;
}

export interface MigrationContext {
  hooks?: MigrationHooks;
}

export interface MigrationResult {
  fromVersion: number;
  toVersion: number;
  /** 本次实际执行的迁移名 */
  applied: string[];
  /** 探针判已应用而跳过的迁移名（中断续跑） */
  skipped: string[];
  /** 本次迁移前产生的备份路径；no-op 时为空 */
  backupPaths: string[];
}

/** 迁移失败 = 拒启信号。message 内含备份路径与回滚指引。 */
export class MigrationError extends Error {
  readonly backupPaths: string[];
  constructor(message: string, backupPaths: string[] = []) {
    super(message);
    this.name = 'MigrationError';
    this.backupPaths = backupPaths;
  }
}

/** data 根：与 FileStore baseDir 同口径（file-store-base.ts：STUDIO_DATA_DIR ?? studioPath('data')）。 */
export function dataDir(rootDir: string): string {
  return process.env.STUDIO_DATA_DIR ?? path.join(rootDir, 'data');
}

export function manifestPath(rootDir: string): string {
  return path.join(dataDir(rootDir), 'manifest.json');
}

/** 当前 schema 版本：无 manifest = v0；manifest 损坏/版本字段非法 = 拒启（不静默当 v0 重迁移）。 */
export async function readSchemaVersion(rootDir: string): Promise<number> {
  const p = manifestPath(rootDir);
  if (!fs.existsSync(p)) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.promises.readFile(p, 'utf-8'));
  } catch (e) {
    throw new MigrationError(
      `[Migration] 数据区 manifest 损坏（${p}），拒绝启动：${e instanceof Error ? e.message : String(e)}\n`
      + '回滚指引：修复 JSON 后重启；或删除该文件（= 按 v0 重新迁移，迁移前会自动备份）。',
    );
  }
  const v = (parsed as Partial<DataManifest> | null)?.schemaVersion;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
    throw new MigrationError(
      `[Migration] 数据区 manifest 缺少合法 schemaVersion（${p}），拒绝启动。\n`
      + '回滚指引：修复 schemaVersion 为非负整数后重启；或删除该文件（= 按 v0 重新迁移，迁移前会自动备份）。',
    );
  }
  return v;
}

/** manifest 原子写：同目录临时文件 + 文件 fsync + rename + 目录 fsync（可重入性质的正身示范）。 */
async function writeManifestAtomic(rootDir: string, version: number, hooks?: AtomicWriteHooks): Promise<void> {
  const dir = dataDir(rootDir);
  const manifest: DataManifest = { schemaVersion: version, updatedAt: new Date().toISOString() };
  await createFileStoreCore(dir).base.writeJsonAtomic(manifestPath(rootDir), manifest, { hooks });
}

/** 备份时间戳：.bak-<YYYYMMDD-HHMMSS>（沿用数据区既有备份命名先例，本地时区）。 */
export function backupTimestamp(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
    + `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 同秒重跑防撞名：目标已存在则追加 -2、-3… */
async function copyWithCollision(src: string, destBase: string): Promise<string> {
  let dest = destBase;
  for (let n = 2; fs.existsSync(dest); n++) dest = `${destBase}-${n}`;
  await fs.promises.cp(src, dest, { recursive: true });
  return dest;
}

const ROOT_BACKUP_RE = /\.(json|jsonl)$/;

/**
 * 迁移前备份（契约 §5）：只备 data/ 整树与根级 *.json/*.jsonl 文件；
 * logs/、worktrees/ 等可再生产物（契约 §2③）不备；既有 .bak-* 天然不匹配后缀，不二次备份。
 */
export async function backupDataArea(rootDir: string, ts: string = backupTimestamp()): Promise<string[]> {
  const backups: string[] = [];
  const data = dataDir(rootDir);
  if (fs.existsSync(data)) {
    backups.push(await copyWithCollision(data, `${data}.bak-${ts}`));
  }
  for (const entry of await fs.promises.readdir(rootDir)) {
    if (!ROOT_BACKUP_RE.test(entry)) continue;
    const src = path.join(rootDir, entry);
    if (!fs.statSync(src).isFile()) continue;
    backups.push(await copyWithCollision(src, `${src}.bak-${ts}`));
  }
  return backups;
}

/** 骨架迁移：v0（无标记）→ v1。无布局变更，manifest 由 runner 在 apply 后统一落盘。 */
const v1EmptyManifest: Migration = {
  version: 1,
  name: 'v1-empty-manifest',
  // 探针：manifest 已在 v1+ 即已应用（正常路径由 version 过滤先行挡住，探针兜中断残留）
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 1,
  apply: async () => {},
};

/** SEC-09：新增短期 webhook 重放台账；已有台账视为中断残留，不覆盖。 */
const v2WebhookReplayLedger: Migration = {
  version: 2,
  name: 'v2-webhook-replay-ledger',
  isApplied: async (rootDir) => fs.existsSync(path.join(dataDir(rootDir), 'webhook-replays.json')),
  apply: async (rootDir) => {
    const dir = dataDir(rootDir);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(dir, 0o700);
    const target = path.join(dir, 'webhook-replays.json');
    const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, entries: {} }, null, 2) + '\n', {
        encoding: 'utf-8',
        mode: 0o600,
      });
      await fs.promises.chmod(tmp, 0o600);
      await fs.promises.rename(tmp, target);
    } catch (error) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw error;
    }
  },
};

/** PERF-02：WU 当前态 projection 目录；文件由锁内写/重建懒生成，迁移不 fold 历史。 */
const v3WorkUnitCurrentProjection: Migration = {
  version: 3,
  name: 'v3-workunit-current-projection',
  isApplied: async (rootDir) => fs.existsSync(path.join(dataDir(rootDir), 'workunits', 'current')),
  apply: async (rootDir) => {
    const workunits = path.join(dataDir(rootDir), 'workunits');
    const current = path.join(workunits, 'current');
    await fs.promises.mkdir(current, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(workunits, 0o700);
    await fs.promises.chmod(current, 0o700);
  },
};

/** PERF-05：可重建 overview/notification 投影目录；内容在首次读取时懒生成。 */
const v4ReadModelProjections: Migration = {
  version: 4,
  name: 'v4-read-model-projections',
  isApplied: async (rootDir) => fs.existsSync(path.join(rootDir, 'logs', 'projections')),
  apply: async (rootDir) => {
    const logs = path.join(rootDir, 'logs');
    const projections = path.join(logs, 'projections');
    await fs.promises.mkdir(projections, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(logs, 0o700);
    await fs.promises.chmod(projections, 0o700);
  },
};

/** #704：同交付腿跨进程锁目录；锁目录及 owner 文件均可回收重建，不备份。 */
const v5DeliveryLegLocks: Migration = {
  version: 5,
  name: 'v5-delivery-leg-locks',
  isApplied: async (rootDir) => fs.existsSync(path.join(rootDir, 'worktrees', '.delivery-locks')),
  apply: async (rootDir) => {
    const worktrees = path.join(rootDir, 'worktrees');
    const locks = path.join(worktrees, '.delivery-locks');
    await fs.promises.mkdir(locks, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(worktrees, 0o700);
    await fs.promises.chmod(locks, 0o700);
  },
};

/** #707：Effect/Receipt 是既有 WU 事件/快照的可选 typed 字段，无需重写历史数据。 */
const v6EffectReceipts: Migration = {
  version: 6,
  name: 'v6-effect-receipts',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 6,
  apply: async () => {},
};

/** #718：角色记忆新增 per-role maintenance.jsonl；既有记忆无需重写，run 懒创建。 */
const v7RoleMemoryMaintenance: Migration = {
  version: 7,
  name: 'v7-role-memory-maintenance',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 7,
  apply: async () => {},
};

/** #720：PMO 整体评审派单/结果复用既有 WU Effect/Receipt；项目候选字段 additive。 */
const v8PmoCandidateReview: Migration = {
  version: 8,
  name: 'v8-pmo-candidate-review',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 8,
  apply: async () => {},
};

/** #722：终局学习结果复用既有 WU Effect/Receipt；知识来源 revision additive，无需重写历史。 */
const v9KnowledgeOutcomes: Migration = {
  version: 9,
  name: 'v9-knowledge-outcomes',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 9,
  apply: async () => {},
};

/** #613：检索评测考卷与成绩目录；考卷由维护者提供，成绩首次运行时懒追加。 */
const v10RetrievalEvals: Migration = {
  version: 10,
  name: 'v10-retrieval-evals',
  isApplied: async (rootDir) => fs.existsSync(path.join(rootDir, 'retrieval-evals')),
  apply: async (rootDir) => {
    const dir = path.join(rootDir, 'retrieval-evals');
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(dir, 0o700);
  },
};

/** #775：检索评测提案、生成记录与考卷锁均懒创建；既有考卷和成绩不重写。 */
const v11RetrievalEvalProposals: Migration = {
  version: 11,
  name: 'v11-retrieval-eval-proposals',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 11,
  apply: async () => {},
};

/** v12（M2）：每个 Run 独立写 runs/<runId>/state.json 并对账通过后才抬版；旧 events/index/current 保留只读。 */
const v12WorkUnitRunState: Migration = {
  version: 12,
  name: 'v12-workunit-run-state',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 12,
  apply: async (rootDir, context) => applyV12RunStateMigration(rootDir, context?.hooks),
};

/** v13（M2）：存量 v12 无界 RunState 拆为有界当前态 + attempts/steps/receipts JSONL，逐项对账后抬版。 */
const v13BoundedRunState: Migration = {
  version: 13,
  name: 'v13-bounded-run-state',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 13,
  apply: async (rootDir, context) => applyV13BoundedRunStateMigration(rootDir, context?.hooks),
};

/** v14（greenfield M1）：已处理 outbox activity 搬入 activities.jsonl 第四类历史水位，逐项对账后抬版。 */
const v14ActivityHistory: Migration = {
  version: 14,
  name: 'v14-activity-history',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 14,
  apply: async (rootDir, context) => applyV14ActivityHistoryMigration(rootDir, context?.hooks),
};

/** v15（greenfield M5-1）：归属字段去双语义显式迁移：按 agents 登记表把旧 assigneeId 映射为角色/实例三字段，冲突或无法判定拒绝抬版。 */
const v15AssignmentIdentity: Migration = {
  version: 15,
  name: 'v15-assignment-identity',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 15,
  apply: async (rootDir, context) => applyV15AssignmentIdentityMigration(rootDir, context?.hooks),
};

/** v16（greenfield M5-2）：当前 Attempt 热数据正本收敛：legacy execution/metadata 的 session/worktree 字段搬到当前 AssignmentRecord，归属不明保留旧键只读回退。 */
const v16AttemptHotData: Migration = {
  version: 16,
  name: 'v16-attempt-hot-data',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 16,
  apply: async (rootDir, context) => applyV16AttemptHotDataMigration(rootDir, context?.hooks),
};

/** v17（greenfield M5-4）：merge 生命周期正本收敛：旧 mergeIntent.state 转成 merge Effect/Receipt，intent 只留交付意图元数据。 */
const v17MergeLifecycle: Migration = {
  version: 17,
  name: 'v17-merge-lifecycle',
  isApplied: async (rootDir) => (await readSchemaVersion(rootDir)) >= 17,
  apply: async (rootDir, context) => applyV17MergeLifecycleMigration(rootDir, context?.hooks),
};

/** 迁移链（升序）。真实迁移随首次布局变更进，与契约修订同 commit（契约 §4）。 */
export const MIGRATIONS: Migration[] = [v1EmptyManifest, v2WebhookReplayLedger, v3WorkUnitCurrentProjection, v4ReadModelProjections, v5DeliveryLegLocks, v6EffectReceipts, v7RoleMemoryMaintenance, v8PmoCandidateReview, v9KnowledgeOutcomes, v10RetrievalEvals, v11RetrievalEvalProposals, v12WorkUnitRunState, v13BoundedRunState, v14ActivityHistory, v15AssignmentIdentity, v16AttemptHotData, v17MergeLifecycle];

export const CURRENT_SCHEMA_VERSION = 17;

/**
 * 最低支持数据区版本（M6）：正常运行（启动链）只接受本版本；v11 代数据区
 * 必须经显式迁移（`studio migrate` / runMigrationsExplicitly）升级——兼容断面是
 * 「v11 只能显式迁移」：低于本版本且已有旧 manifest 的数据区无论是否有 WU 数据都拒启。
 */
export const MIN_SUPPORTED_SCHEMA_VERSION = CURRENT_SCHEMA_VERSION;

/**
 * 是否含 v11 代 WorkUnit 数据（events.jsonl / index.json / current 投影或 legacy-pending）。
 * 只用于 M6 最低版本闸门的「无 manifest（v0）」分支：v0 代数据区若有 v11 文件说明不是全新区，
 * 同样只能走显式迁移；有 manifest 的旧数据区由版本号直接判。注意 current/ 目录本身由 v3 迁移
 * 对任何数据区都创建，不作为判据；只看其中有内容的投影/pending 文件。
 */
async function hasLegacyV11WorkUnitData(rootDir: string): Promise<boolean> {
  const wuDir = path.join(dataDir(rootDir), 'workunits');
  const eventsPath = path.join(wuDir, 'events.jsonl');
  try {
    if (fs.statSync(eventsPath).size > 0) return true;
  } catch { /* ENOENT = 无遗产事件流 */ }
  if (fs.existsSync(path.join(wuDir, 'index.json'))) return true;
  const currentDir = path.join(wuDir, 'current');
  if (fs.existsSync(path.join(currentDir, 'legacy-pending.json'))) return true;
  try {
    for (const entry of await fs.promises.readdir(currentDir)) {
      if (entry === 'manifest.json') continue;
      if (entry.endsWith('.json')) return true;
    }
  } catch { /* ENOENT = 无 current 目录 */ }
  return false;
}

export interface RunMigrationsOptions {
  /** 测试注入用；缺省 = MIGRATIONS */
  migrations?: Migration[];
  /** 故障注入钩子：逐 Run state 原子写与 manifest 原子写 */
  hooks?: MigrationHooks;
  /**
   * M6 显式迁移模式：允许含 v11 代数据的数据区升级到最低支持版本。
   * 仅 `studio migrate` 与迁移测试可开启；正常启动（缺省 false）一律 fail-closed。
   */
  allowLegacyUpgrade?: boolean;
}

/**
 * 迁移 runner：幂等（探针）/ 可重入（逐条原子抬版）/ 失败拒启（先备份，失败抛 MigrationError）。
 * 接入点 = apps/api 启动链 reconcileIndex() 之前。
 *
 * M6 最低版本闸门（兼容断面：v11 只能显式迁移）：低于 MIN_SUPPORTED_SCHEMA_VERSION 且
 * 已有旧版本 manifest 的数据区，正常路径（allowLegacyUpgrade 缺省）一律拒绝启动并指向显式迁移——
 * 无论是否探测到 v11 WU 数据文件（旧 manifest 本身即「非全新区」判据）；仅无 manifest 且无
 * v11 文件的全新数据区自动建链。显式路径见 runMigrationsExplicitly。
 */
export async function runMigrations(
  rootDir: string = studioDir(),
  opts: RunMigrationsOptions = {},
): Promise<MigrationResult> {
  const chain = (opts.migrations ?? MIGRATIONS).slice().sort((a, b) => a.version - b.version);
  const fromVersion = await readSchemaVersion(rootDir);

  if (!opts.allowLegacyUpgrade && fromVersion < MIN_SUPPORTED_SCHEMA_VERSION) {
    // 已有旧 manifest（fromVersion > 0）= 存量数据区，v11 只能显式迁移；v0 无 manifest 时
    // 用 v11 数据文件探针区分「全新区（放行自动建链）」与「无标记的旧区（拒启）」。
    const legacyArea = fromVersion > 0 || await hasLegacyV11WorkUnitData(rootDir);
    if (legacyArea) {
      throw new MigrationError(
        `[Migration] 数据区 schema 版本 v${fromVersion} 低于最低支持版本 v${MIN_SUPPORTED_SCHEMA_VERSION}（旧版本数据区只能显式迁移升级），拒绝启动。\n`
        + '请先执行显式迁移：停服后运行 `studio migrate`（迁移前自动备份，逐 Run 迁移并对账）。\n'
        + '迁移完成后再正常启动；若显式迁移失败，按 MigrationError 中的备份路径与回滚指引还原。',
      );
    }
  }

  const applied: string[] = [];
  const skipped: string[] = [];
  let backupPaths: string[] = [];
  let toVersion = fromVersion;

  const todo: Migration[] = [];
  for (const m of chain) {
    if (m.version <= fromVersion) continue;
    if (await m.isApplied(rootDir)) {
      skipped.push(m.name);
      toVersion = m.version;
    } else {
      todo.push(m);
    }
  }

  if (todo.length === 0) {
    // 纯探针命中（中断续跑）：把 manifest 抬到探针确认的版本，收尾中断现场
    if (toVersion > fromVersion) await writeManifestAtomic(rootDir, toVersion, opts.hooks?.manifest);
    return { fromVersion, toVersion, applied, skipped, backupPaths };
  }

  backupPaths = await backupDataArea(rootDir);

  for (const m of todo) {
    try {
      await m.apply(rootDir, { hooks: opts.hooks });
      await writeManifestAtomic(rootDir, m.version, opts.hooks?.manifest);
    } catch (e) {
      throw new MigrationError(
        `[Migration] 迁移 ${m.name}（v${m.version}）失败，已拒绝启动：${e instanceof Error ? e.message : String(e)}\n`
        + `备份位置：\n${backupPaths.map((p) => `  - ${p}`).join('\n')}\n`
        + '回滚指引：停止服务 → 删除迁移产生的半成品 → 用上述 .bak-* 备份改名还原 data/ 与对应根级文件 → 修复后重启。',
        backupPaths,
      );
    }
    applied.push(m.name);
    toVersion = m.version;
  }

  return { fromVersion, toVersion, applied, skipped, backupPaths };
}

/**
 * 显式迁移入口（M6，`studio migrate`）：允许含 v11 代数据的数据区升级，
 * 备份 / 幂等 / 可重入 / 对账 / 失败拒启全套语义与正常 runner 一致。
 */
export async function runMigrationsExplicitly(
  rootDir: string = studioDir(),
  opts: RunMigrationsOptions = {},
): Promise<MigrationResult> {
  return runMigrations(rootDir, { ...opts, allowLegacyUpgrade: true });
}
