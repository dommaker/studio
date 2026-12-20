import { isDeepStrictEqual } from 'node:util';
import {
  RUN_HISTORY_LOGS,
  RUN_STATE_SCHEMA_VERSION,
  RunStateValidationError,
  type RunHistoryEntry,
  type RunHistoryWatermarks,
  type RunOutboxEntry,
  type RunSnapshotBase,
  type RunState,
} from './types';

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const ASSIGNMENT_STATUSES = new Set(['queued', 'running', 'waiting', 'succeeded', 'failed', 'superseded', 'cancelled']);
const RECEIPT_OUTCOMES = new Set(['succeeded', 'retrying', 'failed', 'cancelled']);

export function assertSafeRunId(runId: unknown, sourcePath = 'state.json'): asserts runId is string {
  if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId) || runId === '.' || runId === '..') {
    throw new RunStateValidationError(sourcePath, `unsafe or invalid runId: ${JSON.stringify(runId)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validateRunSnapshot<TSnapshot extends RunSnapshotBase>(
  value: unknown,
  runId: string,
  sourcePath = 'state.json',
): TSnapshot {
  if (!isRecord(value)) throw new RunStateValidationError(sourcePath, 'snapshot must be an object');
  if (value.id !== runId) throw new RunStateValidationError(sourcePath, `snapshot.id (${String(value.id)}) !== runId (${runId})`);
  if (!isNonEmptyString(value.status)) throw new RunStateValidationError(sourcePath, 'snapshot.status must be a non-empty string');
  if (!isIsoDate(value.createdAt) || !isIsoDate(value.updatedAt)) {
    throw new RunStateValidationError(sourcePath, 'snapshot.createdAt/updatedAt must be ISO date strings');
  }
  if (value.metadata !== undefined && value.metadata !== null && typeof value.metadata !== 'string') {
    throw new RunStateValidationError(sourcePath, 'snapshot.metadata must be a string or null');
  }
  if (value.assignments !== undefined) {
    if (!Array.isArray(value.assignments)) throw new RunStateValidationError(sourcePath, 'snapshot.assignments must be an array');
    for (const item of value.assignments) {
      if (!isRecord(item) || !isNonEmptyString(item.id) || !isNonNegativeInt(item.attempt) || item.attempt < 1
        || typeof item.status !== 'string' || !ASSIGNMENT_STATUSES.has(item.status)) {
        throw new RunStateValidationError(sourcePath, 'invalid assignment record');
      }
      if (item.workUnitId !== undefined && item.workUnitId !== runId) {
        throw new RunStateValidationError(sourcePath, `assignment.workUnitId (${String(item.workUnitId)}) !== runId`);
      }
      for (const key of [
        'provider', 'sessionId', 'cliSessionId', 'worktreePath', 'worktreeBranch', 'worktreeBaseBranch', 'worktreeBaseRepo',
      ] as const) {
        if (item[key] !== undefined && typeof item[key] !== 'string') {
          throw new RunStateValidationError(sourcePath, `assignment.${key} must be a string`);
        }
      }
    }
    if (typeof value.currentAssignmentId === 'string' && value.assignments.length > 0
      && !value.assignments.some(item => isRecord(item) && item.id === value.currentAssignmentId)) {
      throw new RunStateValidationError(sourcePath, `currentAssignmentId (${value.currentAssignmentId}) not found in assignments`);
    }
  }
  if (value.currentAssignmentId !== undefined && value.currentAssignmentId !== null && !isNonEmptyString(value.currentAssignmentId)) {
    throw new RunStateValidationError(sourcePath, 'currentAssignmentId must be a non-empty string or null');
  }
  if (value.effects !== undefined) {
    if (!Array.isArray(value.effects)) throw new RunStateValidationError(sourcePath, 'snapshot.effects must be an array');
    for (const item of value.effects) {
      if (!isRecord(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.idempotencyKey)
        || !isNonEmptyString(item.status) || !isNonNegativeInt(item.attempts)
        || typeof item.maxAttempts !== 'number' || !Number.isSafeInteger(item.maxAttempts) || item.maxAttempts < 1) {
        throw new RunStateValidationError(sourcePath, 'invalid effect record');
      }
      if (item.workUnitId !== undefined && item.workUnitId !== runId) {
        throw new RunStateValidationError(sourcePath, `effect.workUnitId (${String(item.workUnitId)}) !== runId`);
      }
    }
  }
  if (value.effectReceipts !== undefined) {
    if (!Array.isArray(value.effectReceipts)) throw new RunStateValidationError(sourcePath, 'snapshot.effectReceipts must be an array');
    for (const item of value.effectReceipts) {
      if (!isRecord(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.effectId)
        || !isNonEmptyString(item.idempotencyKey) || typeof item.outcome !== 'string' || !RECEIPT_OUTCOMES.has(item.outcome)) {
        throw new RunStateValidationError(sourcePath, 'invalid effect receipt');
      }
    }
  }
  if (value.mandate !== undefined) {
    if (!isRecord(value.mandate) || value.mandate.workUnitId !== runId
      || !isNonNegativeInt(value.mandate.revision) || value.mandate.revision < 1
      || !isNonEmptyString(value.mandate.policyVersion) || !Array.isArray(value.mandate.history)) {
      throw new RunStateValidationError(sourcePath, 'invalid mandate record');
    }
  }
  if (value.execution !== undefined) {
    const execution = value.execution;
    if (!isRecord(execution)
      || (execution.stepCount !== undefined && !isNonNegativeInt(execution.stepCount))
      || (execution.consecutiveStuck !== undefined && !isNonNegativeInt(execution.consecutiveStuck))
      || (execution.sessionCount !== undefined && !isNonNegativeInt(execution.sessionCount))
      || (execution.sessionId !== undefined && typeof execution.sessionId !== 'string')
      || (execution.cliSessionId !== undefined && typeof execution.cliSessionId !== 'string')) {
      throw new RunStateValidationError(sourcePath, 'invalid execution partition');
    }
  }
  if (value.wait !== undefined) {
    const wait = value.wait;
    if (!isRecord(wait)
      || (wait.waitingForInput !== undefined && typeof wait.waitingForInput !== 'boolean')
      || (wait.waitingReminded !== undefined && typeof wait.waitingReminded !== 'boolean')
      || (wait.waitingReason !== undefined && typeof wait.waitingReason !== 'string')
      || (wait.resumeCount !== undefined && !isNonNegativeInt(wait.resumeCount))
      || (wait.pendingReplies !== undefined && (!Array.isArray(wait.pendingReplies) || !wait.pendingReplies.every(item => typeof item === 'string')))) {
      throw new RunStateValidationError(sourcePath, 'invalid wait partition');
    }
  }
  if (value.approval !== undefined) {
    const approval = value.approval;
    if (!isRecord(approval)
      || (approval.attestations !== undefined && !isRecord(approval.attestations))
      || (approval._consecutiveReviewRejections !== undefined && !isNonNegativeInt(approval._consecutiveReviewRejections))) {
      throw new RunStateValidationError(sourcePath, 'invalid approval partition');
    }
  }
  if (value.delivery !== undefined) {
    const delivery = value.delivery;
    const intent = delivery && isRecord(delivery) ? delivery.mergeIntent : undefined;
    const receipt = delivery && isRecord(delivery) ? delivery.mergeReceipt : undefined;
    if (!isRecord(delivery)
      || (intent !== undefined && (!isRecord(intent) || typeof intent.id !== 'string'
        || (intent.state !== undefined && !['queued', 'running', 'failed', 'succeeded'].includes(String(intent.state)))))
      || (delivery.mergeStage !== undefined && !['none', 'queued', 'running', 'succeeded', 'failed', 'conflict'].includes(String(delivery.mergeStage)))
      || (receipt !== undefined && (!isRecord(receipt) || typeof receipt.merged !== 'boolean' || !isRecord(receipt.verification)))) {
      throw new RunStateValidationError(sourcePath, 'invalid delivery partition');
    }
  }
  return value as unknown as TSnapshot;
}

export const OUTBOX_PROCESSED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOX_PROCESSED_MAX_ENTRIES = 50;

export function pruneRunOutbox(
  entries: readonly RunOutboxEntry[],
  nowMs: number,
  maxProcessed = OUTBOX_PROCESSED_MAX_ENTRIES,
  retentionMs = OUTBOX_PROCESSED_RETENTION_MS,
): RunOutboxEntry[] {
  const inWindow = entries.filter(entry => entry.processedAt && nowMs - Date.parse(entry.processedAt) <= retentionMs);
  // 窗口内的 activity 摘要承载派生指标重建正确性，不受条数 cap 截断；cap 只约束无 activity 的普通已处理条目。
  const activityEntries = inWindow.filter(entry => entry.payload.activity !== undefined);
  const cappedPlain = inWindow
    .filter(entry => entry.payload.activity === undefined)
    .sort((a, b) => Date.parse(b.processedAt!) - Date.parse(a.processedAt!))
    .slice(0, maxProcessed);
  const kept = new Set([...entries.filter(entry => !entry.processedAt), ...activityEntries, ...cappedPlain].map(entry => entry.id));
  return entries.filter(entry => kept.has(entry.id));
}

function validateOutbox(value: unknown, sourcePath: string): RunOutboxEntry[] {
  if (!Array.isArray(value)) throw new RunStateValidationError(sourcePath, 'outbox must be an array');
  for (const item of value) {
    if (!isRecord(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.kind)
      || !isIsoDate(item.createdAt) || !isRecord(item.payload)
      || (item.attempts !== undefined && (!isNonNegativeInt(item.attempts)))
      || (item.processedAt !== undefined && !isIsoDate(item.processedAt))) {
      throw new RunStateValidationError(sourcePath, 'invalid outbox entry');
    }
  }
  return value as RunOutboxEntry[];
}

export function emptyRunHistoryWatermarks(): RunHistoryWatermarks {
  return {
    attempts: { offset: 0, count: 0 },
    steps: { offset: 0, count: 0 },
    receipts: { offset: 0, count: 0 },
    activities: { offset: 0, count: 0 },
  };
}

export function parseRunHistoryWatermarks(value: unknown, sourcePath = 'state.json'): RunHistoryWatermarks {
  if (!isRecord(value)) throw new RunStateValidationError(sourcePath, 'history must be an object');
  const keys = Object.keys(value);
  if (keys.length !== RUN_HISTORY_LOGS.length || keys.some(key => !RUN_HISTORY_LOGS.includes(key as never))) {
    throw new RunStateValidationError(sourcePath, 'history must contain exactly attempts/steps/receipts');
  }
  const result = emptyRunHistoryWatermarks();
  for (const log of RUN_HISTORY_LOGS) {
    const wm = value[log];
    if (!isRecord(wm) || !isNonNegativeInt(wm.offset) || !isNonNegativeInt(wm.count)
      || wm.count > wm.offset || (wm.offset === 0 && wm.count > 0)) {
      throw new RunStateValidationError(sourcePath, `invalid history watermark for ${log}`);
    }
    result[log] = { offset: wm.offset, count: wm.count };
  }
  return result;
}

export function validateRunHistoryEntry<TEntry extends RunHistoryEntry = RunHistoryEntry>(
  value: unknown,
  sourcePath = 'history.jsonl',
): TEntry {
  if (!isRecord(value) || !isNonEmptyString(value.id)) {
    throw new RunStateValidationError(sourcePath, 'history entry must be an object with a non-empty id');
  }
  return value as unknown as TEntry;
}

export function parseRunState<TSnapshot extends RunSnapshotBase>(
  value: unknown,
  expectedRunId?: string,
  sourcePath = 'state.json',
): RunState<TSnapshot> {
  if (!isRecord(value)) throw new RunStateValidationError(sourcePath, 'state must be an object');
  if (value.schemaVersion !== RUN_STATE_SCHEMA_VERSION) {
    throw new RunStateValidationError(sourcePath, `unsupported schemaVersion: ${String(value.schemaVersion)}`);
  }
  assertSafeRunId(value.runId, sourcePath);
  if (expectedRunId !== undefined && value.runId !== expectedRunId) {
    throw new RunStateValidationError(sourcePath, `runId (${value.runId}) !== directory (${expectedRunId})`);
  }
  if (!isNonNegativeInt(value.revision) || value.revision < 1) {
    throw new RunStateValidationError(sourcePath, 'revision must be a positive safe integer');
  }
  if (!isIsoDate(value.updatedAt)) throw new RunStateValidationError(sourcePath, 'updatedAt must be an ISO date string');
  const snapshot = validateRunSnapshot<TSnapshot>(value.snapshot, value.runId, sourcePath);
  const outbox = validateOutbox(value.outbox, sourcePath);
  const history = value.history === undefined ? undefined : parseRunHistoryWatermarks(value.history, sourcePath);
  return {
    schemaVersion: RUN_STATE_SCHEMA_VERSION,
    runId: value.runId,
    revision: value.revision,
    updatedAt: value.updatedAt,
    snapshot,
    outbox,
    ...(history ? { history } : {}),
  };
}

/** 迁移幂等比较：忽略 envelope revision/updatedAt，逐项比对业务快照（含终态/Attempt/Effect/Delivery）。 */
export function sameRunSnapshot(a: RunSnapshotBase, b: RunSnapshotBase): boolean {
  return isDeepStrictEqual(a, b);
}
