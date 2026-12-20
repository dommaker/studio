/**
 * M5-2：当前 Attempt 的 provider/session/worktree 热数据访问器。
 *
 * 唯一正本 = `snapshot.assignments` 中 `id === snapshot.currentAssignmentId` 的 AssignmentRecord。
 * 旧快照的 legacy execution/metadata 字段只在访问器内部回退（只读），写入器不再写这些旧键。
 * currentAssignmentId 缺失或指向不存在的 Assignment 时 fail-closed（返回 null/未定义，不猜最后一个）。
 */

import type { AssignmentRecord, WorkUnitSnapshot } from './persistence-types.js';
import type { WorkUnitMetadata } from './workunit.types.js';
import { parseWuMetadata } from './wu-metadata.js';

/** 旧快照仍可能携带的 attempt 热数据键（legacy-only；开放 metadata 写边界拒绝写入）。 */
export const LEGACY_ATTEMPT_HOT_KEYS = [
  'sessionId',
  'cliSessionId',
  'worktreePath',
  'worktreeBranch',
  'worktreeBaseBranch',
  'worktreeBaseRepo',
] as const;

export type LegacyAttemptHotKey = (typeof LEGACY_ATTEMPT_HOT_KEYS)[number];

const LEGACY_ATTEMPT_HOT_KEY_SET = new Set<string>(LEGACY_ATTEMPT_HOT_KEYS);

export function isLegacyAttemptHotKey(key: string): key is LegacyAttemptHotKey {
  return LEGACY_ATTEMPT_HOT_KEY_SET.has(key);
}

export interface CurrentSessionMeta {
  provider?: string;
  sessionId?: string;
  cliSessionId?: string;
}

export interface CurrentWorktree {
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBaseBranch?: string;
  worktreeBaseRepo?: string;
}

export type AttemptHotPatch = Partial<Pick<
  AssignmentRecord,
  'provider' | 'sessionId' | 'cliSessionId' | 'worktreePath' | 'worktreeBranch' | 'worktreeBaseBranch' | 'worktreeBaseRepo'
>>;

/** 当前 Attempt 的任意字段 patch；显式 undefined 表示清除该字段。 */
export type CurrentAttemptPatch = {
  [K in keyof AssignmentRecord]?: AssignmentRecord[K] | undefined;
};

export interface AttemptSnapshotCarrier {
  currentAssignmentId?: string | null;
  assignments?: AssignmentRecord[];
  metadata: string | null;
  execution?: unknown;
  [key: string]: unknown;
}

/** 读访问器接受完整 Snapshot，也接受公开 WorkUnitData（metadata 已是当前 Attempt 派生投影）。 */
type AccessorSnapshot = {
  metadata: string | null;
  execution?: unknown;
  currentAssignmentId?: string | null;
  assignments?: AssignmentRecord[];
};

/** 读访问器也接受已解析的 metadata（如 agent-loop 的 mergedWuView 合并视图）。 */
export type AccessorInput = AccessorSnapshot | WorkUnitMetadata;

function asAccessorSnapshot(input: AccessorInput): AccessorSnapshot {
  if (
    isPlainRecord(input)
    && 'metadata' in input
    && (typeof input.metadata === 'string' || input.metadata === null)
  ) {
    return input as AccessorSnapshot;
  }
  return { metadata: JSON.stringify(input) };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 旧快照 legacy execution 分区（排除公开 WorkUnitData.execution 摘要形状）。 */
function legacyExecutionRecord(snapshot: AccessorSnapshot): Record<string, unknown> | undefined {
  const execution = snapshot.execution;
  if (!isPlainRecord(execution) || 'totals' in execution || 'assignments' in execution) return undefined;
  return execution;
}

function legacyString(snapshot: AccessorSnapshot, key: LegacyAttemptHotKey): string | undefined {
  const execution = legacyExecutionRecord(snapshot);
  const fromExecution = execution?.[key];
  if (typeof fromExecution === 'string' && fromExecution.length > 0) return fromExecution;
  const fromMetadata = parseWuMetadata(snapshot.metadata)[key];
  if (typeof fromMetadata === 'string' && fromMetadata.length > 0) return fromMetadata;
  return undefined;
}

export function hasCurrentAssignmentContext(snapshot: AccessorSnapshot): boolean {
  return Array.isArray(snapshot.assignments) || snapshot.currentAssignmentId != null;
}

/** currentAssignmentId 缺失/悬空时返回 null（不猜最后一个 Assignment）。 */
export function getCurrentAttempt(input: AccessorSnapshot | WorkUnitMetadata): AssignmentRecord | null {
  const snapshot = asAccessorSnapshot(input);
  const id = snapshot.currentAssignmentId;
  if (typeof id !== 'string' || id.length === 0) return null;
  const assignments = snapshot.assignments ?? [];
  return assignments.find(assignment => assignment.id === id) ?? null;
}

/** 当前 Attempt 的 provider/session 热数据；legacy 回退只在访问器内部。 */
export function currentSessionMeta(input: AccessorSnapshot | WorkUnitMetadata): CurrentSessionMeta {
  const snapshot = asAccessorSnapshot(input);
  const attempt = getCurrentAttempt(input);
  const meta = parseWuMetadata(snapshot.metadata);
  const provider = typeof attempt?.provider === 'string' && attempt.provider.length > 0
    ? attempt.provider
    : typeof meta.provider === 'string' && meta.provider.length > 0
      ? meta.provider
      : undefined;
  const sessionId = attempt?.sessionId ?? legacyString(snapshot, 'sessionId');
  const cliSessionId = attempt?.cliSessionId ?? legacyString(snapshot, 'cliSessionId');
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(cliSessionId !== undefined ? { cliSessionId } : {}),
  };
}

/** 当前 Attempt 的 worktree 热数据（含 baseBranch/baseRepo）；legacy 回退只在访问器内部。 */
export function currentWorktree(input: AccessorSnapshot | WorkUnitMetadata): CurrentWorktree {
  const snapshot = asAccessorSnapshot(input);
  const attempt = getCurrentAttempt(input);
  const worktreePath = attempt?.worktreePath ?? legacyString(snapshot, 'worktreePath');
  const worktreeBranch = attempt?.worktreeBranch ?? legacyString(snapshot, 'worktreeBranch');
  const worktreeBaseBranch = attempt?.worktreeBaseBranch ?? legacyString(snapshot, 'worktreeBaseBranch');
  const worktreeBaseRepo = attempt?.worktreeBaseRepo ?? legacyString(snapshot, 'worktreeBaseRepo');
  return {
    ...(worktreePath !== undefined ? { worktreePath } : {}),
    ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
    ...(worktreeBaseBranch !== undefined ? { worktreeBaseBranch } : {}),
    ...(worktreeBaseRepo !== undefined ? { worktreeBaseRepo } : {}),
  };
}

function applyAttemptPatch(assignment: AssignmentRecord, patch: CurrentAttemptPatch): AssignmentRecord {
  const next: Record<string, unknown> = { ...assignment };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as unknown as AssignmentRecord;
}

/**
 * 按 expectedAssignmentId fencing 更新当前 Attempt 热字段；换代后的迟到写返回 null（一字不写）。
 * patch 中显式 undefined 表示清除该字段。
 */
export function updateCurrentAttempt<
  S extends Pick<WorkUnitSnapshot, 'metadata' | 'execution' | 'currentAssignmentId' | 'assignments'>,
>(
  snapshot: S,
  expectedAssignmentId: string,
  patch: CurrentAttemptPatch,
): S | null {
  if (!expectedAssignmentId || snapshot.currentAssignmentId !== expectedAssignmentId) return null;
  const assignments = snapshot.assignments ?? [];
  const existing = assignments.find(assignment => assignment.id === expectedAssignmentId);
  if (!existing) return null;
  const updated = applyAttemptPatch(existing, patch);
  return {
    ...snapshot,
    assignments: assignments.map(assignment => assignment.id === expectedAssignmentId ? updated : assignment),
  };
}

/** 从开放 metadataUpdates 中剥离 attempt 热键（转成 Assignment patch，undefined = 清除）。 */
export function extractAttemptHotPatch(patch: Record<string, unknown>): {
  assignmentPatch: AttemptHotPatch;
  rest: Record<string, unknown>;
} {
  const rest: Record<string, unknown> = {};
  const assignmentPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (LEGACY_ATTEMPT_HOT_KEY_SET.has(key)) assignmentPatch[key] = value;
    else rest[key] = value;
  }
  return { assignmentPatch: assignmentPatch as AttemptHotPatch, rest };
}

/** 仅取 Assignment 上已定义的 attempt 热字段（用于公开 metadata 投影）。 */
export function attemptHotProjection(attempt: AssignmentRecord | null): Partial<Record<LegacyAttemptHotKey, string>> {
  if (!attempt) return {};
  const out: Record<string, string> = {};
  for (const key of LEGACY_ATTEMPT_HOT_KEYS) {
    const value = (attempt as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.length > 0) out[key] = value;
  }
  return out as Partial<Record<LegacyAttemptHotKey, string>>;
}
