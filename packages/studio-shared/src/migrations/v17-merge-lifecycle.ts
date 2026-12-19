import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createFileStoreCore } from '../file-io';
import type { MigrationHooks } from './v12-run-state';

/**
 * v16 → v17（greenfield M5-4）：merge 生命周期唯一正本收敛显式迁移。
 *
 * 旧快照的 `mergeIntent.state` 是一条与 EffectRecord 平行的状态机；新正本：
 * - 生命周期 = `effects[kind='merge']` 状态 + `mergeReceipt`（结果/verification/failure）；
 * - `mergeIntent` 只保留交付意图元数据（id/requestedAt/sourceBranch/targetBranch/rebasedSourceHead）；
 * - 旧快照缺少对应 effect/receipt 时按新写路径同形状补齐，保证迁移后语义不变：
 *   - `queued`/`running` 且无同幂等键 merge effect → 追加 queued merge effect；
 *   - `failed` 且无 mergeReceipt → 补最小失败回执（legacy metadata 写入位保持一致）；
 *   - `succeeded` 且无终态 receipt → 拒绝抬版（不猜成功，也不把成功降级为 pending）。
 * - 迁移后从快照删除 `mergeIntent.state`/`mergeIntent.startedAt`。
 *
 * 只改当前快照，不改 revision/updatedAt/outbox 与历史 JSONL。幂等探针：没有 `state` 的 Run 零写入。
 */
const MERGE_EFFECT_MAX_ATTEMPTS = 3;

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
    throw new Error(`v17 迁移：非法或损坏的 Run state（${filePath}），拒绝抬版`);
  }
  for (const entry of raw.outbox as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.kind !== 'string'
      || !isRecord(entry.payload) || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt))
      || (entry.attempts !== undefined && !isNonNegativeInt(entry.attempts))
      || (entry.processedAt !== undefined && (typeof entry.processedAt !== 'string' || !Number.isFinite(Date.parse(entry.processedAt))))) {
      throw new Error(`v17 迁移：outbox 条目非法（${filePath}），拒绝抬版`);
    }
  }
  return raw as unknown as RawRunState;
}

function mergeEffectId(workUnitId: string, idempotencyKey: string): string {
  return `effect-${crypto.createHash('sha256').update(`${workUnitId}:${idempotencyKey}`).digest('hex').slice(0, 32)}`;
}

function newMergeEffectRecord(workUnitId: string, intent: Record<string, unknown>, at: string): Record<string, unknown> {
  const idempotencyKey = nonEmpty(intent.id) ?? `merge:${workUnitId}`;
  const requestedAt = nonEmpty(intent.requestedAt);
  const createdAt = requestedAt && Number.isFinite(Date.parse(requestedAt)) ? requestedAt : at;
  return {
    id: mergeEffectId(workUnitId, idempotencyKey),
    workUnitId,
    kind: 'merge',
    idempotencyKey,
    trigger: 'automatic',
    status: 'queued',
    attempts: 0,
    maxAttempts: MERGE_EFFECT_MAX_ATTEMPTS,
    createdAt,
    updatedAt: createdAt,
  };
}

function failedReceipt(intent: Record<string, unknown>, workUnitId: string): Record<string, unknown> {
  return {
    id: nonEmpty(intent.id) ?? `merge:${workUnitId}`,
    merged: false,
    targetBranch: nonEmpty(intent.targetBranch) ?? '',
    verification: { status: 'not-run', ran: [] },
    failure: { kind: 'merge-error' },
  };
}

interface NormalizedSnapshot {
  snapshot: Record<string, unknown>;
  migratedIntents: number;
}

/** 规范化单个 Run 快照；无变化返回原对象引用（幂等探针）。 */
function normalizeSnapshot(
  snapshot: Record<string, unknown>,
  workUnitId: string,
  updatedAt: string,
  filePath: string,
): NormalizedSnapshot {
  const next: Record<string, unknown> = { ...snapshot };
  const effects = Array.isArray(snapshot.effects) ? [...snapshot.effects] : [];
  let effectsChanged = false;
  let migratedIntents = 0;

  const delivery = isRecord(snapshot.delivery) ? { ...snapshot.delivery } : undefined;
  let deliveryChanged = false;

  let metadata: Record<string, unknown> | undefined;
  if (typeof snapshot.metadata === 'string' && snapshot.metadata.length > 0) {
    try {
      const parsed: unknown = JSON.parse(snapshot.metadata);
      if (isRecord(parsed)) metadata = { ...parsed };
    } catch {
      // metadata 容错口径与 parseWuMetadata 一致：坏 JSON 当空对象。
      void filePath;
    }
  }
  let metadataChanged = false;

  const deliveryIntent = delivery && isRecord(delivery.mergeIntent) ? delivery.mergeIntent : undefined;
  const metadataIntent = metadata && isRecord(metadata.mergeIntent) ? metadata.mergeIntent : undefined;

  if (!deliveryIntent && !metadataIntent) {
    return { snapshot, migratedIntents: 0 };
  }
  const deliveryState = deliveryIntent && typeof deliveryIntent.state === 'string' ? deliveryIntent.state : undefined;
  const metadataState = metadataIntent && typeof metadataIntent.state === 'string' ? metadataIntent.state : undefined;
  const intent = deliveryState !== undefined
    ? deliveryIntent!
    : metadataState !== undefined
      ? metadataIntent!
      : deliveryIntent ?? metadataIntent!;
  const state = deliveryState ?? metadataState;
  if (state === undefined) {
    return { snapshot, migratedIntents: 0 };
  }

  if (state === 'queued' || state === 'running') {
    const key = nonEmpty(intent.id) ?? `merge:${workUnitId}`;
    const hasEffect = effects.some(item =>
      isRecord(item) && item.kind === 'merge' && item.idempotencyKey === key);
    if (!hasEffect) {
      effects.push(newMergeEffectRecord(workUnitId, intent, updatedAt));
      effectsChanged = true;
    }
  } else if (state === 'failed') {
    const deliveryReceipt = delivery && isRecord(delivery.mergeReceipt) ? delivery.mergeReceipt : undefined;
    const metadataReceipt = metadata && isRecord(metadata.mergeReceipt) ? metadata.mergeReceipt : undefined;
    if (!deliveryReceipt && !metadataReceipt) {
      if (deliveryIntent && delivery) {
        delivery.mergeReceipt = failedReceipt(intent, workUnitId);
        deliveryChanged = true;
      } else if (metadata) {
        metadata.mergeReceipt = failedReceipt(intent, workUnitId);
        metadataChanged = true;
      }
    }
  } else if (state === 'succeeded') {
    const deliveryReceipt = delivery && isRecord(delivery.mergeReceipt) ? delivery.mergeReceipt : undefined;
    const metadataReceipt = metadata && isRecord(metadata.mergeReceipt) ? metadata.mergeReceipt : undefined;
    const receipt = deliveryReceipt ?? metadataReceipt;
    if (!receipt || receipt.merged !== true) {
      throw new Error(`v17 迁移：mergeIntent.state=succeeded 但缺少终态 mergeReceipt（${filePath}），拒绝抬版`);
    }
  } else {
    throw new Error(`v17 迁移：未知的 mergeIntent.state=${state}（${filePath}），拒绝抬版`);
  }

  const stripState = (value: Record<string, unknown>): Record<string, unknown> => {
    const nextIntent: Record<string, unknown> = { ...value };
    delete nextIntent.state;
    delete nextIntent.startedAt;
    return nextIntent;
  };
  if (deliveryIntent) {
    delivery!.mergeIntent = stripState(deliveryIntent);
    deliveryChanged = true;
  }
  if (metadataIntent) {
    metadata!.mergeIntent = stripState(metadataIntent);
    metadataChanged = true;
  }
  migratedIntents += 1;

  if (effectsChanged) next.effects = effects;
  if (deliveryChanged && delivery) next.delivery = delivery;
  if (metadataChanged && metadata) next.metadata = JSON.stringify(metadata);

  return { snapshot: next, migratedIntents };
}

async function readJsonFile(filePath: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    throw new Error(`v17 迁移：${label}读取失败（${filePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`v17 迁移：${label}非法 JSON（${filePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * v17 merge 生命周期显式迁移：持 workunits/lock 逐 Run 搬迁并逐项对账，通过后才由 runner 抬 manifest。
 */
export async function applyV17MergeLifecycleMigration(rootDir: string, hooks?: MigrationHooks): Promise<void> {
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
      migratedIntents: number;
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
        throw new Error(`v17 迁移：损坏的 Run state（${statePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
      }
      const state = parseRawState(statePath, raw);
      const workUnitId = nonEmpty(state.snapshot.id) ?? state.runId;
      const normalized = normalizeSnapshot(state.snapshot, workUnitId, state.updatedAt, statePath);
      if (normalized.snapshot === state.snapshot) continue;

      const next: RawRunState = { ...state, snapshot: normalized.snapshot };
      await core.base.writeJsonAtomic(statePath, next, { hooks: hooks?.state });
      migrated.set(state.runId, {
        statePath,
        expected: next,
        before: state,
        migratedIntents: normalized.migratedIntents,
      });
    }

    if (migrated.size === 0) return;

    // 逐项对账：envelope 不变、state 与预期一致、旧 mergeIntent.state/startedAt 已清除。
    for (const [runId, source] of migrated) {
      const raw = await readJsonFile(source.statePath, '迁移后 Run state');
      const actual = parseRawState(source.statePath, raw);
      if (actual.revision !== source.before.revision || actual.updatedAt !== source.before.updatedAt) {
        throw new Error(`v17 迁移对账失败：envelope revision/updatedAt 被改写（runId=${runId}）`);
      }
      if (!isDeepStrictEqual(actual, source.expected)) {
        throw new Error(`v17 迁移对账失败：state 与预期不一致（runId=${runId}）`);
      }
      const snapshot = actual.snapshot;
      const delivery = isRecord(snapshot.delivery) ? snapshot.delivery : undefined;
      const deliveryIntent = delivery && isRecord(delivery.mergeIntent) ? delivery.mergeIntent : undefined;
      let metadataIntent: Record<string, unknown> | undefined;
      if (typeof snapshot.metadata === 'string' && snapshot.metadata.length > 0) {
        try {
          const parsed: unknown = JSON.parse(snapshot.metadata);
          if (isRecord(parsed) && isRecord(parsed.mergeIntent)) metadataIntent = parsed.mergeIntent;
        } catch {
          // 坏 JSON 不阻断对账（迁移口径同 parseWuMetadata）。
        }
      }
      for (const intent of [deliveryIntent, metadataIntent]) {
        if (!intent) continue;
        if ('state' in intent || 'startedAt' in intent) {
          throw new Error(`v17 迁移对账失败：mergeIntent.state/startedAt 未清理（runId=${runId}）`);
        }
      }
      void source.migratedIntents;
    }
  });
}
