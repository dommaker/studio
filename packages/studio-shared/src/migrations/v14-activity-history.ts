import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createFileStoreCore } from '../file-io';
import { RunStateStore } from '../run-state';
import type { MigrationHooks } from './v12-run-state';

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

/** 与 event-log 读口同口径的紧凑 activity 形状校验；坏条目按旧读口语义静默跳过（不产生历史行）。 */
function extractActivity(entry: RawOutboxEntry): Record<string, unknown> | null {
  const activity = entry.payload?.activity;
  if (!isRecord(activity)) return null;
  if (typeof activity.revision !== 'number' || !Number.isSafeInteger(activity.revision) || activity.revision < 1) return null;
  if (typeof activity.type !== 'string' || typeof activity.timestamp !== 'string') return null;
  if (!Number.isFinite(Date.parse(activity.timestamp))) return null;
  return activity;
}

function parseRawState(filePath: string, raw: unknown): RawRunState {
  if (!isRecord(raw)
    || raw.schemaVersion !== 1
    || typeof raw.runId !== 'string' || raw.runId.length === 0
    || !isNonNegativeInt(raw.revision) || raw.revision < 1
    || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))
    || !isRecord(raw.snapshot)
    || !Array.isArray(raw.outbox)) {
    throw new Error(`v14 迁移：非法或损坏的 Run state（${filePath}），拒绝抬版`);
  }
  for (const entry of raw.outbox as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.kind !== 'string'
      || !isRecord(entry.payload) || typeof entry.createdAt !== 'string'
      || (entry.attempts !== undefined && !isNonNegativeInt(entry.attempts))
      || (entry.processedAt !== undefined && (typeof entry.processedAt !== 'string' || !Number.isFinite(Date.parse(entry.processedAt))))) {
      throw new Error(`v14 迁移：outbox 条目非法（${filePath}），拒绝抬版`);
    }
  }
  return raw as unknown as RawRunState;
}

function normalizeHistory(runId: string, raw: RawRunState['history']): Record<string, { offset: number; count: number }> {
  const base: Record<string, { offset: number; count: number }> = {
    attempts: { offset: 0, count: 0 },
    steps: { offset: 0, count: 0 },
    receipts: { offset: 0, count: 0 },
  };
  for (const log of ['attempts', 'steps', 'receipts'] as const) {
    const wm = raw?.[log];
    if (wm !== undefined) {
      if (!isNonNegativeInt(wm.offset) || !isNonNegativeInt(wm.count) || wm.count > wm.offset) {
        throw new Error(`v14 迁移：history.${log} 水位非法（runId=${runId}），拒绝抬版`);
      }
      base[log] = { offset: wm.offset, count: wm.count };
    }
  }
  return base;
}

/**
 * v13 → v14（greenfield 反方改造 M1）：把仍留在 state outbox 的已处理 activity 搬移到
 * `activities.jsonl`（第四类历史水位），保持原 revision/updatedAt/业务快照与未处理 outbox 不变；
 * 全部写完后逐项对账，通过后才由 runner 抬 manifest。三键/缺省 history 的 v13 state 由本迁移
 * 抬为四键；正常启动对 v13 manifest fail-closed（见契约 §5）。
 */
export async function applyV14ActivityHistoryMigration(rootDir: string, hooks?: MigrationHooks): Promise<void> {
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

    const sources = new Map<string, { activities: Record<string, unknown>[]; snapshot: Record<string, unknown>; revision: number; updatedAt: string }>();

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(runsDir, entry.name);
      const statePath = path.join(dir, 'state.json');
      if (!fs.existsSync(statePath)) continue;

      let raw: unknown;
      try {
        raw = JSON.parse(await fs.promises.readFile(statePath, 'utf8'));
      } catch (error) {
        throw new Error(`v14 迁移：损坏的 Run state（${statePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
      }
      const state = parseRawState(statePath, raw);
      // 幂等探针：已带 activities 水位 = 本迁移已原子完成该 Run（state 重写是单文件原子的）。
      if (state.history?.activities !== undefined) continue;
      const history = normalizeHistory(state.runId, state.history);

      const processed = state.outbox.filter(item => item.processedAt);
      const toMove = processed
        .map(item => ({ entry: item, activity: extractActivity(item) }))
        .filter((row): row is { entry: RawOutboxEntry; activity: Record<string, unknown> } => row.activity !== null);

      let activitiesWatermark = { offset: 0, count: 0 };
      if (toMove.length > 0) {
        const lines = toMove.map(({ entry, activity }) => JSON.stringify({
          id: `activity:${state.runId}:${String(activity.revision)}`,
          ...activity,
        }));
        // committedOffset 显式 0：崩溃残留整文件重放，已提交前缀不可能存在（探针已跳过的 Run 不会到这）。
        const { endOffset } = await core.base.appendJsonlDurable(path.join(dir, 'activities.jsonl'), lines.join('\n') + '\n', {
          committedOffset: 0,
          hooks: hooks?.state,
        });
        activitiesWatermark = { offset: endOffset, count: toMove.length };
      }

      const next: RawRunState = {
        ...state,
        outbox: state.outbox.filter(item => !item.processedAt),
        history: { ...history, activities: activitiesWatermark },
      };
      await core.base.writeJsonAtomic(statePath, next, { hooks: hooks?.state });
      sources.set(state.runId, {
        activities: toMove.map(({ activity }) => activity),
        snapshot: state.snapshot,
        revision: state.revision,
        updatedAt: state.updatedAt,
      });
    }

    if (sources.size === 0) return;

    // 逐项对账：经 RunStateStore 读口重组，与迁移前源逐项深比较；任一不一致拒绝抬版。
    const verifyStore = new RunStateStore({ core, lockDir: false });
    for (const [runId, source] of sources) {
      const state = await verifyStore.readPersistedSnapshot(runId);
      if (!state) throw new Error(`v14 迁移对账失败：Run 缺失（runId=${runId}）`);
      if (state.revision !== source.revision || state.updatedAt !== source.updatedAt) {
        throw new Error(`v14 迁移对账失败：envelope revision/updatedAt 被改写（runId=${runId}）`);
      }
      if (!isDeepStrictEqual(state.snapshot as unknown as Record<string, unknown>, source.snapshot)) {
        throw new Error(`v14 迁移对账失败：业务快照被改写（runId=${runId}）`);
      }
      if (state.outbox.some(item => item.processedAt)) {
        throw new Error(`v14 迁移对账失败：outbox 仍含已处理条目（runId=${runId}）`);
      }
      const committed = await verifyStore.readHistoryLog(runId, 'activities');
      const committedRaw = committed as unknown as Array<Record<string, unknown>>;
      const committedActivities = committedRaw.map(({ id: _id, ...rest }) => rest);
      if (!isDeepStrictEqual(committedActivities, source.activities)) {
        throw new Error(`v14 迁移对账失败：activities 历史与源条目不一致（runId=${runId}）`);
      }
      if (state.history?.activities?.count !== committed.length) {
        throw new Error(`v14 迁移对账失败：activities 水位与已提交条数不符（runId=${runId}）`);
      }
    }
  });
}
