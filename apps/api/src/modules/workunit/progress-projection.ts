/**
 * M5-3：步骤进展唯一派生口。
 *
 * 正本 = `snapshot.stepRecords`（append-only，每条带 assignmentId）。
 * 旧的 `metadata.progressLog` / `metadata.sessionSummary`（含 legacy execution 分区同名键）与
 * `AssignmentRecord.progress` 只在对应 Attempt 没有任何 StepRecord 时作为只读回退读取；
 * 本文件是唯一允许读这些旧键的地方。
 */

import type { AssignmentProgress, StepRecord, WorkUnitSnapshot } from './persistence-types.js';
import { getCurrentAttempt, hasCurrentAssignmentContext } from './current-attempt.js';
import { parseWuMetadata } from './wu-metadata.js';

const PROGRESS_LOG_SUMMARY_MAX_CHARS = 200;

/** 公开 progressLog 条目形状（与 legacy metadata.progressLog 兼容，字段保持可选）。 */
export interface ProgressLogEntry {
  step?: number;
  action?: string;
  summary: string;
  at?: string;
}

export interface PublicProgress {
  /** 目标 Attempt 的全部 StepRecord（缺省当前 Attempt）。 */
  steps: StepRecord[];
  /** 公开进度日志视图（当前 Attempt 的 StepRecord 尾部；该 Attempt 无 StepRecord 时回退 legacy）。 */
  progressLog: ProgressLogEntry[];
  /** 会话滚动摘要（所属 Attempt 有 StepRecord 时取 StepRecord.sessionSummary；旧数据回退 legacy）。 */
  sessionSummary?: string;
  /** 目标 Attempt 的成功步计数（progress/complete StepRecord 数；无 StepRecord 时回退 Assignment.progressTotal/progress.length）。 */
  progressTotal: number;
  /** legacy 快照是否带旧 progressLog 键（仅用于公开 metadata 投影保持形状）。 */
  legacyProgressLogPresent: boolean;
}

/** 投影读取所需的最小快照形状（projectSnapshotMetadata 的 RunMetadataSource 也满足）。 */
export interface ProjectionSnapshot {
  metadata: string | null;
  /** 快照 execution 分区（未知形状时由投影自行识别 legacy 键）。 */
  execution?: unknown;
  stepRecords?: WorkUnitSnapshot['stepRecords'];
  assignments?: WorkUnitSnapshot['assignments'];
  currentAssignmentId?: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 旧 execution 分区（排除公开 WorkUnitData.execution 摘要形状）。 */
function legacyExecution(snapshot: { execution?: unknown }): Record<string, unknown> | undefined {
  const execution = snapshot.execution;
  if (!isPlainRecord(execution) || 'totals' in execution || 'assignments' in execution) return undefined;
  return execution;
}

/** 旧 progressLog 原始值：typed execution 分区优先，其次 legacy metadata。 */
function legacyProgressLogRaw(snapshot: ProjectionSnapshot): { present: boolean; value: unknown } {
  const execution = legacyExecution(snapshot);
  if (execution && execution.progressLog !== undefined) {
    return { present: true, value: execution.progressLog };
  }
  const meta = parseWuMetadata(snapshot.metadata) as Record<string, unknown>;
  if (meta.progressLog !== undefined) return { present: true, value: meta.progressLog };
  return { present: false, value: undefined };
}

/** 旧 sessionSummary 原始值：typed execution 分区优先，其次 legacy metadata。 */
function legacySessionSummaryRaw(snapshot: ProjectionSnapshot): string | undefined {
  const execution = legacyExecution(snapshot);
  if (typeof execution?.sessionSummary === 'string') return execution.sessionSummary;
  const meta = parseWuMetadata(snapshot.metadata) as Record<string, unknown>;
  return typeof meta.sessionSummary === 'string' ? meta.sessionSummary : undefined;
}

/** 兼容历史畸形条目：只保留有 summary 的对象，其余字段窄断言。 */
function sanitizeProgressLogEntry(entry: unknown): ProgressLogEntry | null {
  if (!isPlainRecord(entry) || typeof entry.summary !== 'string') return null;
  return {
    ...(typeof entry.step === 'number' ? { step: entry.step } : {}),
    ...(typeof entry.action === 'string' ? { action: entry.action } : {}),
    summary: entry.summary,
    ...(typeof entry.at === 'string' ? { at: entry.at } : {}),
  };
}

function isProgressAction(action: string): boolean {
  return action === 'progress' || action === 'complete';
}

function tailEntries<T>(items: T[], limit: number | undefined): T[] {
  if (limit === undefined || !Number.isFinite(limit)) return items;
  const count = Math.max(0, Math.floor(limit));
  return count === 0 ? [] : items.slice(-count);
}

function attemptStepRecords(snapshot: Pick<ProjectionSnapshot, 'stepRecords' | 'assignments' | 'currentAssignmentId'>, assignmentId?: string): StepRecord[] {
  const all = snapshot.stepRecords ?? [];
  const explicit = assignmentId ?? snapshot.currentAssignmentId ?? undefined;
  if (typeof explicit === 'string' && explicit.length > 0) {
    return all.filter(record => record.assignmentId === explicit);
  }
  // 有 Attempt 上下文但当前 Attempt 缺失：fail-closed（不猜最后一个，与 current-attempt.ts 一致）。
  if (hasCurrentAssignmentContext(snapshot as Parameters<typeof hasCurrentAssignmentContext>[0])) return [];
  // 旧快照（完全没有 Attempt 上下文）：全部 StepRecord 视为单轮次正本。
  return all;
}

/** 当前（或指定）Attempt 的 StepRecord，按追加顺序。 */
export function currentSteps(snapshot: ProjectionSnapshot, assignmentId?: string): StepRecord[] {
  return attemptStepRecords(snapshot, assignmentId);
}

/** 只读 legacy 进度日志（不经 StepRecord 派生）：迁移等旧数据适配的唯一读口。 */
export function legacyProgressLogEntries(snapshot: ProjectionSnapshot, limit?: number): ProgressLogEntry[] {
  const legacy = legacyProgressLogRaw(snapshot);
  if (!legacy.present || !Array.isArray(legacy.value)) return [];
  const entries = legacy.value
    .map(sanitizeProgressLogEntry)
    .filter((entry): entry is ProgressLogEntry => entry !== null);
  return tailEntries(entries, limit);
}

/**
 * 公开进度日志：当前 Attempt 的 StepRecord 尾部（仅 progress/complete，不串旧 Attempt）；
 * 对应 Attempt 无任何 StepRecord 时才回退旧 metadata/execution 的 progressLog。
 */
export function progressLogView(snapshot: ProjectionSnapshot, limit = 5): ProgressLogEntry[] {
  const records = attemptStepRecords(snapshot);
  if (records.length > 0) {
    const entries: ProgressLogEntry[] = [];
    for (const record of records) {
      if (!isProgressAction(record.action)) continue;
      entries.push({
        step: record.step,
        action: record.action,
        summary: record.result.slice(0, PROGRESS_LOG_SUMMARY_MAX_CHARS),
        at: record.at,
      });
    }
    return tailEntries(entries, limit);
  }
  // 有 Attempt 上下文但当前 Attempt 缺失：fail-closed，不拿旧日志冒充当前 Attempt。
  if (hasCurrentAssignmentContext(snapshot as Parameters<typeof hasCurrentAssignmentContext>[0]) && getCurrentAttempt(snapshot as Parameters<typeof getCurrentAttempt>[0]) === null) {
    return [];
  }
  return legacyProgressLogEntries(snapshot, limit);
}

/**
 * 会话滚动摘要：当前 Attempt 有 StepRecord 时只从 StepRecord 取最近一条 sessionSummary；
 * 对应 Attempt 无任何 StepRecord 时才回退旧 execution/metadata 的 sessionSummary。
 */
export function sessionSummaryView(snapshot: ProjectionSnapshot): string | undefined {
  const records = attemptStepRecords(snapshot);
  if (records.length > 0) {
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const summary = records[index].sessionSummary;
      if (typeof summary === 'string' && summary.length > 0) return summary;
    }
    return undefined;
  }
  // 有 Attempt 上下文但 currentAssignmentId 悬空/缺失：fail-closed，不拿旧摘要冒充当前 Attempt。
  if (hasCurrentAssignmentContext(snapshot as Parameters<typeof hasCurrentAssignmentContext>[0]) && getCurrentAttempt(snapshot as Parameters<typeof getCurrentAttempt>[0]) === null) {
    return undefined;
  }
  return legacySessionSummaryRaw(snapshot);
}

function legacyAttemptProgressTotal(
  snapshot: Pick<ProjectionSnapshot, 'assignments' | 'currentAssignmentId'>,
  assignmentId?: string,
): number {
  const assignments = snapshot.assignments ?? [];
  const targetId = assignmentId ?? snapshot.currentAssignmentId;
  const assignment = typeof targetId === 'string'
    ? assignments.find(entry => entry.id === targetId)
    : undefined;
  if (!assignment) return 0;
  // 旧数据只读回退：Assignment.progress/progressTotal 不再由写入器更新。
  const progress: AssignmentProgress[] = Array.isArray(assignment.progress) ? assignment.progress : [];
  return assignment.progressTotal ?? progress.length ?? 0;
}

/** 当前（或指定）Attempt 的成功步计数：有 StepRecord 时按 progress/complete 计数，旧数据回退 legacy。 */
export function attemptProgressCount(snapshot: ProjectionSnapshot, assignmentId?: string): number {
  const steps = attemptStepRecords(snapshot, assignmentId);
  if (steps.length > 0) return steps.filter(record => isProgressAction(record.action)).length;
  return legacyAttemptProgressTotal(snapshot, assignmentId);
}

/** 当前（或指定）Attempt 的公开进展汇总。 */
export function publicProgress(snapshot: ProjectionSnapshot, assignmentId?: string): PublicProgress {
  const steps = currentSteps(snapshot, assignmentId);
  const progressTotal = attemptProgressCount(snapshot, assignmentId);
  const legacyProgressLogPresent = legacyProgressLogRaw(snapshot).present;
  const current = getCurrentAttempt(snapshot as Parameters<typeof getCurrentAttempt>[0]);
  let sessionSummary: string | undefined;
  if (steps.length > 0) {
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const summary = steps[index].sessionSummary;
      if (typeof summary === 'string' && summary.length > 0) {
        sessionSummary = summary;
        break;
      }
    }
  } else {
    // 旧 sessionSummary 只属于当前 Attempt（或完全没有 Attempt 上下文的历史快照）；
    // 有 Attempt 上下文但当前 Attempt 缺失时 fail-closed；指定其它历史 Attempt 时不借用当前摘要。
    const hasContext = hasCurrentAssignmentContext(snapshot as Parameters<typeof hasCurrentAssignmentContext>[0]);
    const danglingCurrent = hasContext && current === null;
    if (!danglingCurrent) {
      const targetId = assignmentId ?? snapshot.currentAssignmentId;
      const isLegacyTarget = current === null
        ? !hasContext && (targetId == null || assignmentId === undefined)
        : current.id === targetId;
      if (isLegacyTarget) sessionSummary = legacySessionSummaryRaw(snapshot);
    }
  }
  return {
    steps,
    progressLog: progressLogView(snapshot),
    ...(sessionSummary !== undefined ? { sessionSummary } : {}),
    progressTotal,
    legacyProgressLogPresent,
  };
}

/** legacy 快照是否带旧 progressLog 键（公开 metadata 投影保持形状用）。 */
export function hasLegacyProgressLog(snapshot: ProjectionSnapshot): boolean {
  return legacyProgressLogRaw(snapshot).present;
}
