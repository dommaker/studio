import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createFileStoreCore } from '../file-io';
import type { MigrationHooks } from './v12-run-state';

/**
 * v15 → v16（greenfield M5-2）：当前 Attempt 热数据正本收敛显式迁移。
 *
 * 旧快照把 provider/session/worktree 热字段同时留在 legacy execution 分区或 metadata JSON；
 * 新正本是 `snapshot.assignments` 中 `id === snapshot.currentAssignmentId` 的 AssignmentRecord。
 * v16 只把「归属明确属于当前 Attempt」的 legacy 字段搬到该 Assignment 并清掉旧键：
 * - currentAssignmentId 缺失/悬空或指向不存在的 Assignment → 不猜，整个 Run 保留 legacy 供只读回退；
 * - legacy execution 与 metadata 同键不同值 → 归属歧义，保留旧键不搬；
 * - 当前 Assignment 已有不同值，或其它历史 Assignment 持有不同值 → legacy 不属于当前 Attempt，保留旧键不搬。
 *
 * 只改当前快照，不改 revision/updatedAt/outbox 与历史 JSONL；无法归属的旧键保留（只读回退），
 * 写入器从此不再写这些旧键。幂等探针：没有可搬字段的 Run 直接跳过，重复执行零写入。
 */
const HOT_KEYS = [
  'sessionId',
  'cliSessionId',
  'worktreePath',
  'worktreeBranch',
  'worktreeBaseBranch',
  'worktreeBaseRepo',
] as const;

type HotKey = (typeof HOT_KEYS)[number];

interface RawOutboxEntry {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
  attempts?: number;
  processedAt?: string;
}

interface RawRunState {
  schemaVersion: number;
  runId: string;
  revision: number;
  updatedAt: string;
  snapshot: Record<string, unknown>;
  outbox: RawOutboxEntry[];
  history?: Record<string, { offset: number; count: number }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseRawState(filePath: string, raw: unknown): RawRunState {
  if (!isRecord(raw)
    || raw.schemaVersion !== 1
    || typeof raw.runId !== 'string' || raw.runId.length === 0
    || !isNonNegativeInt(raw.revision) || raw.revision < 1
    || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))
    || !isRecord(raw.snapshot)
    || !Array.isArray(raw.outbox)) {
    throw new Error(`v16 迁移：非法或损坏的 Run state（${filePath}），拒绝抬版`);
  }
  for (const entry of raw.outbox as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.kind !== 'string'
      || !isRecord(entry.payload) || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt))
      || (entry.attempts !== undefined && !isNonNegativeInt(entry.attempts))
      || (entry.processedAt !== undefined && (typeof entry.processedAt !== 'string' || !Number.isFinite(Date.parse(entry.processedAt))))) {
      throw new Error(`v16 迁移：outbox 条目非法（${filePath}），拒绝抬版`);
    }
  }
  return raw as unknown as RawRunState;
}

function legacyExecution(snapshot: Record<string, unknown>): Record<string, unknown> | undefined {
  const execution = snapshot.execution;
  if (!isRecord(execution)) return undefined;
  // 公开 WorkUnitData.execution 是 Assignment 摘要，不是 execution 分区。
  if ('totals' in execution || 'assignments' in execution) return undefined;
  return execution;
}

function legacyMetadata(snapshot: Record<string, unknown>, filePath: string): Record<string, unknown> | undefined {
  const raw = snapshot.metadata;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    return { ...parsed };
  } catch {
    // metadata 容错口径与 parseWuMetadata 一致：坏 JSON 当空对象，不阻断迁移。
    void filePath;
    return undefined;
  }
}

interface NormalizedSnapshot {
  snapshot: Record<string, unknown>;
  migratedKeys: HotKey[];
  retainedKeys: HotKey[];
}

/** 规范化单个 Run 快照；无变化返回原对象引用（幂等探针）。 */
function normalizeSnapshot(
  snapshot: Record<string, unknown>,
  runId: string,
  filePath: string,
): NormalizedSnapshot {
  const assignments = Array.isArray(snapshot.assignments) ? snapshot.assignments : undefined;
  const currentId = nonEmpty(snapshot.currentAssignmentId);
  const currentIndex = currentId && assignments
    ? assignments.findIndex(item => isRecord(item) && item.id === currentId)
    : -1;
  if (currentIndex < 0) {
    // 当前 Attempt 无法定位 → 不猜归属，保留 legacy 供只读回退。
    return { snapshot, migratedKeys: [], retainedKeys: [...HOT_KEYS] };
  }
  const current = assignments![currentIndex] as Record<string, unknown>;
  const execution = legacyExecution(snapshot);
  const metadata = legacyMetadata(snapshot, filePath);

  const migratedKeys: HotKey[] = [];
  const retainedKeys: HotKey[] = [];
  const deleteFromExecution: HotKey[] = [];
  const deleteFromMetadata: HotKey[] = [];
  const nextCurrent: Record<string, unknown> = { ...current };

  for (const key of HOT_KEYS) {
    const fromExecution = nonEmpty(execution?.[key]);
    const fromMetadata = nonEmpty(metadata?.[key]);
    if (!fromExecution && !fromMetadata) continue;
    if (fromExecution && fromMetadata && fromExecution !== fromMetadata) {
      retainedKeys.push(key);
      continue;
    }
    const legacyValue = (fromExecution ?? fromMetadata)!;
    const existing = nonEmpty(current[key]);
    if (existing !== null && existing !== legacyValue) {
      retainedKeys.push(key);
      continue;
    }
    // 其它历史 Assignment 持有不同值 → legacy 更可能属于旧轮次，归属不一致，不搬。
    const conflictingOther = assignments!.some(item =>
      item !== current
      && isRecord(item)
      && nonEmpty(item[key]) !== null
      && nonEmpty(item[key]) !== legacyValue,
    );
    if (conflictingOther) {
      retainedKeys.push(key);
      continue;
    }
    if (existing === null) nextCurrent[key] = legacyValue;
    migratedKeys.push(key);
    if (fromExecution) deleteFromExecution.push(key);
    if (fromMetadata) deleteFromMetadata.push(key);
  }

  if (migratedKeys.length === 0) {
    return { snapshot, migratedKeys, retainedKeys };
  }

  const nextAssignments = assignments!.map((item, index) => index === currentIndex ? nextCurrent : item);
  const nextSnapshot: Record<string, unknown> = {
    ...snapshot,
    assignments: nextAssignments,
  };

  if (execution && deleteFromExecution.length > 0) {
    const nextExecution: Record<string, unknown> = { ...execution };
    for (const key of deleteFromExecution) delete nextExecution[key];
    if (Object.keys(nextExecution).length === 0) delete nextSnapshot.execution;
    else nextSnapshot.execution = nextExecution;
  }
  if (metadata && deleteFromMetadata.length > 0) {
    const nextMetadata: Record<string, unknown> = { ...metadata };
    for (const key of deleteFromMetadata) delete nextMetadata[key];
    nextSnapshot.metadata = JSON.stringify(nextMetadata);
  }
  void runId;
  return { snapshot: nextSnapshot, migratedKeys, retainedKeys };
}

async function readJsonFile(filePath: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    throw new Error(`v16 迁移：${label}读取失败（${filePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`v16 迁移：${label}非法 JSON（${filePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * v16 当前 Attempt 热数据显式迁移：持 workunits/lock 逐 Run 搬迁并逐项对账，通过后才由 runner 抬 manifest。
 */
export async function applyV16AttemptHotDataMigration(rootDir: string, hooks?: MigrationHooks): Promise<void> {
  const dataRoot = process.env.STUDIO_DATA_DIR ?? path.join(rootDir, 'data');
  const wuDir = path.join(dataRoot, 'workunits');
  const core = createFileStoreCore(dataRoot);

  await core.base.withLock(path.join(wuDir, 'lock'), async () => {
    const runsDir = path.join(wuDir, 'runs');
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(runsDir, { withFileTypes: true });
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    }

    const migrated = new Map<string, {
      statePath: string;
      expected: RawRunState;
      before: RawRunState;
      migratedKeys: HotKey[];
      retainedKeys: HotKey[];
    }>();

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(runsDir, entry.name);
      const statePath = path.join(dir, 'state.json');
      if (!fs.existsSync(statePath)) continue;

      let raw: unknown;
      try {
        raw = JSON.parse(await fs.promises.readFile(statePath, 'utf8'));
      } catch (error) {
        throw new Error(`v16 迁移：损坏的 Run state（${statePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
      }
      const state = parseRawState(statePath, raw);
      const normalized = normalizeSnapshot(state.snapshot, state.runId, statePath);
      if (normalized.snapshot === state.snapshot) continue;

      const next: RawRunState = { ...state, snapshot: normalized.snapshot };
      await core.base.writeJsonAtomic(statePath, next, { hooks: hooks?.state });
      migrated.set(state.runId, {
        statePath,
        expected: next,
        before: state,
        migratedKeys: normalized.migratedKeys,
        retainedKeys: normalized.retainedKeys,
      });
    }

    if (migrated.size === 0) return;

    // 逐项对账：envelope 不变、state 与预期一致、搬迁键已落到当前 Assignment 且 legacy 旧键已清。
    for (const [runId, source] of migrated) {
      const raw = await readJsonFile(source.statePath, '迁移后 Run state');
      const actual = parseRawState(source.statePath, raw);
      if (actual.revision !== source.before.revision || actual.updatedAt !== source.before.updatedAt) {
        throw new Error(`v16 迁移对账失败：envelope revision/updatedAt 被改写（runId=${runId}）`);
      }
      if (!isDeepStrictEqual(actual, source.expected)) {
        throw new Error(`v16 迁移对账失败：state 与预期不一致（runId=${runId}）`);
      }
      const assignments = Array.isArray(actual.snapshot.assignments) ? actual.snapshot.assignments : [];
      const currentId = nonEmpty(actual.snapshot.currentAssignmentId);
      const current = currentId
        ? assignments.find(item => isRecord(item) && item.id === currentId)
        : undefined;
      if (!isRecord(current)) {
        throw new Error(`v16 迁移对账失败：当前 Attempt 丢失（runId=${runId}）`);
      }
      const execution = legacyExecution(actual.snapshot);
      const metadata = legacyMetadata(actual.snapshot, source.statePath);
      for (const key of source.migratedKeys) {
        if (nonEmpty(current[key]) === null) {
          throw new Error(`v16 迁移对账失败：${key} 未落到当前 Attempt（runId=${runId}）`);
        }
        if (nonEmpty(execution?.[key]) !== null || nonEmpty(metadata?.[key]) !== null) {
          throw new Error(`v16 迁移对账失败：${key} legacy 旧键未清理（runId=${runId}）`);
        }
      }
      for (const key of source.retainedKeys) {
        const stillLegacy = nonEmpty(execution?.[key]) !== null || nonEmpty(metadata?.[key]) !== null;
        const alreadyOnCurrent = nonEmpty(current[key]) !== null;
        if (!stillLegacy && !alreadyOnCurrent) {
          throw new Error(`v16 迁移对账失败：归属不明的 ${key} 被丢弃（runId=${runId}）`);
        }
      }
    }
  });
}
