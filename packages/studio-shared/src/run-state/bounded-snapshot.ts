import { RunStateValidationError, type RunHistoryMap, type RunSnapshotSplitContext, type RunSnapshotBase, type RunHistoryWatermarks } from './types';

export const COMPLETED_EFFECT_CARD_LIMIT = 50;
export const CURRENT_ATTEMPT_PROGRESS_LIMIT = 5;

const UNFINISHED_EFFECT_STATUSES = new Set(['queued', 'running', 'needs_reconciliation']);

export interface BoundedAttemptSummary {
  count: number;
  maxAttempt: number;
  lastAssignmentId: string | null;
  totals: {
    tokenCount: number;
    transcriptCount: number;
    progressCount: number;
    evidenceCount: number;
  };
}

export interface BoundedEffectSummary {
  total: number;
  byStatus: Record<string, number>;
}

export interface BoundedReceiptSummary {
  byOutcome: Record<string, number>;
  recoveryChecks: number;
  duplicatesPrevented: number;
}

export interface BoundedSnapshotExtras {
  attemptSummary?: BoundedAttemptSummary;
  effectSummary?: BoundedEffectSummary;
  receiptSummary?: BoundedReceiptSummary;
}

export type BoundedRunHistoryMap = RunHistoryMap & {
  attempts: { id: string; [key: string]: unknown };
  steps: { id: string; [key: string]: unknown };
  receipts: { id: string; [key: string]: unknown };
};

type AttemptRow = {
  id: string;
  attempt: number;
  status: string;
  tokenCount?: number;
  transcriptCount?: number;
  progress?: unknown[];
  progressTotal?: number;
  evidence?: unknown[];
};

type StepRow = {
  id: string;
  assignmentId?: string;
  action?: string;
};

const PROGRESS_ACTIONS = new Set(['progress', 'complete']);

/**
 * M5-3：步骤进展唯一正本是 StepRecord。某 Attempt 只要已有带 action 的 StepRecord，就只按该
 * Attempt 的 progress/complete StepRecord 计数；没有任何 StepRecord，或旧 v12 记录全部不带
 * action 时，才回退旧 Assignment 字段。
 */
function countAttemptProgress(assignment: AttemptRow | undefined, stepRecords: readonly StepRow[] | undefined): number {
  if (!assignment) return 0;
  const own = (stepRecords ?? []).filter(record => record.assignmentId === assignment.id);
  const withAction = own.filter(record => record.action !== undefined);
  if (withAction.length === 0) return assignment.progressTotal ?? assignment.progress?.length ?? 0;
  return withAction.filter(record => record.action !== undefined && PROGRESS_ACTIONS.has(record.action)).length;
}

type EffectRow = { id: string; status: string };

type ReceiptRow = {
  id: string;
  outcome: string;
  recovery?: string;
  result?: Record<string, unknown>;
};

function boundInlineAttempt<T extends { id: string; attempt: number; status: string }>(assignment: T): T {
  const row = assignment as T & { progress?: unknown[]; progressTotal?: number };
  if (!row.progress || row.progress.length <= CURRENT_ATTEMPT_PROGRESS_LIMIT) return assignment;
  return {
    ...assignment,
    progress: row.progress.slice(-CURRENT_ATTEMPT_PROGRESS_LIMIT),
    progressTotal: row.progressTotal ?? row.progress.length,
  };
}

function attemptCounts(assignment: AttemptRow | undefined, stepRecords: readonly StepRow[] | undefined) {
  return {
    tokenCount: assignment?.tokenCount ?? 0,
    transcriptCount: assignment?.transcriptCount ?? 0,
    progressCount: countAttemptProgress(assignment, stepRecords),
    evidenceCount: assignment?.evidence?.length ?? 0,
  };
}

function summarizeAttempts(assignments: readonly AttemptRow[], stepRecords: readonly StepRow[]): BoundedAttemptSummary {
  const totals = { tokenCount: 0, transcriptCount: 0, progressCount: 0, evidenceCount: 0 };
  let maxAttempt = 0;
  for (const assignment of assignments) {
    if (assignment.attempt > maxAttempt) maxAttempt = assignment.attempt;
    const counts = attemptCounts(assignment, stepRecords);
    totals.tokenCount += counts.tokenCount;
    totals.transcriptCount += counts.transcriptCount;
    totals.progressCount += counts.progressCount;
    totals.evidenceCount += counts.evidenceCount;
  }
  return {
    count: assignments.length,
    maxAttempt,
    lastAssignmentId: assignments[assignments.length - 1]?.id ?? null,
    totals,
  };
}

function summarizeEffects(effects: readonly EffectRow[]): BoundedEffectSummary {
  const byStatus: Record<string, number> = {};
  for (const effect of effects) byStatus[effect.status] = (byStatus[effect.status] ?? 0) + 1;
  return { total: effects.length, byStatus };
}

function foldAttemptSummary(
  previous: TSnapshotLike | null | undefined,
  nextAssignments: AttemptRow[],
  nextCurrent: AttemptRow | undefined,
  watermarks: RunHistoryWatermarks,
  stepRecords: readonly StepRow[],
): BoundedAttemptSummary {
  const prevSummary = previous?.attemptSummary;
  if (!previous || !prevSummary) {
    const full = summarizeAttempts(nextAssignments, stepRecords);
    return {
      ...full,
      count: Math.max(full.count, watermarks.attempts.count + (nextCurrent ? 1 : 0)),
      lastAssignmentId: nextCurrent?.id ?? full.lastAssignmentId,
    };
  }
  const prevInline = previous.currentAssignmentId
    ? (previous.assignments ?? []).find(a => a.id === previous.currentAssignmentId)
    : undefined;
  // bounded-update 的 stepRecords 是本批增量；上一份有界快照不保留历史 StepRecord，因此旧内联的
  // StepRecord 贡献已在 prevSummary 里，只扣它可能残留的 legacy 字段贡献。
  const previousRecords = previous.stepRecords ?? [];
  const nextRecords = [...previousRecords, ...stepRecords];
  const prevCounts = attemptCounts(prevInline, previousRecords);
  const nextCounts = attemptCounts(nextCurrent, nextRecords);
  const isNewCurrent = Boolean(nextCurrent && nextCurrent.id !== previous.currentAssignmentId);
  // 换新/清空当前轮次时，退休轮次的最终值已离开内联槽位：累计 = 旧摘要 - 旧内联 + 退休最终值 + 新当前值
  const retiredInline = isNewCurrent || (!nextCurrent && previous.currentAssignmentId)
    ? (nextAssignments.find(a => a.id === previous.currentAssignmentId) ?? prevInline)
    : undefined;
  const retiredCounts = attemptCounts(retiredInline, nextRecords);
  return {
    count: prevSummary.count + (isNewCurrent ? 1 : 0),
    maxAttempt: Math.max(prevSummary.maxAttempt, nextCurrent?.attempt ?? 0),
    lastAssignmentId: nextCurrent?.id ?? prevSummary.lastAssignmentId,
    totals: {
      tokenCount: prevSummary.totals.tokenCount - prevCounts.tokenCount + retiredCounts.tokenCount + nextCounts.tokenCount,
      transcriptCount: prevSummary.totals.transcriptCount - prevCounts.transcriptCount + retiredCounts.transcriptCount + nextCounts.transcriptCount,
      progressCount: prevSummary.totals.progressCount - prevCounts.progressCount + retiredCounts.progressCount + nextCounts.progressCount,
      evidenceCount: prevSummary.totals.evidenceCount - prevCounts.evidenceCount + retiredCounts.evidenceCount + nextCounts.evidenceCount,
    },
  };
}

type TSnapshotLike = {
  currentAssignmentId?: string | null;
  assignments?: readonly AttemptRow[];
  stepRecords?: readonly StepRow[];
  effects?: readonly EffectRow[];
  attemptSummary?: BoundedAttemptSummary;
  effectSummary?: BoundedEffectSummary;
  receiptSummary?: BoundedReceiptSummary;
};

function foldEffectSummary(previous: TSnapshotLike | null | undefined, nextEffects: readonly EffectRow[]): BoundedEffectSummary {
  if (!previous?.effectSummary) return summarizeEffects(nextEffects);
  const prevById = new Map((previous.effects ?? []).map(effect => [effect.id, effect]));
  const byStatus = { ...previous.effectSummary.byStatus };
  let added = 0;
  for (const effect of nextEffects) {
    const prev = prevById.get(effect.id);
    if (!prev) {
      added += 1;
      byStatus[effect.status] = (byStatus[effect.status] ?? 0) + 1;
    } else if (prev.status !== effect.status) {
      const remaining = (byStatus[prev.status] ?? 0) - 1;
      if (remaining > 0) byStatus[prev.status] = remaining;
      else delete byStatus[prev.status];
      byStatus[effect.status] = (byStatus[effect.status] ?? 0) + 1;
    }
  }
  return { total: previous.effectSummary.total + added, byStatus };
}

function summarizeReceipts(receipts: readonly ReceiptRow[]): BoundedReceiptSummary {
  const byOutcome: Record<string, number> = {};
  let recoveryChecks = 0;
  let duplicatesPrevented = 0;
  for (const receipt of receipts) {
    byOutcome[receipt.outcome] = (byOutcome[receipt.outcome] ?? 0) + 1;
    if (receipt.recovery === 'queued-restarted' || receipt.recovery === 'running-reconciled') recoveryChecks += 1;
    if (receipt.result?.duplicatePrevented === true) duplicatesPrevented += 1;
  }
  return { byOutcome, recoveryChecks, duplicatesPrevented };
}

/** Receipt 仅追加：bounded-update 下 nextReceipts 即本批新增增量（同批按 id 去重），在旧摘要上累计。 */
function foldReceiptSummary(
  previous: TSnapshotLike | null | undefined,
  nextReceipts: readonly ReceiptRow[],
): BoundedReceiptSummary {
  if (!previous?.receiptSummary) return summarizeReceipts(nextReceipts);
  const byOutcome = { ...previous.receiptSummary.byOutcome };
  let recoveryChecks = previous.receiptSummary.recoveryChecks;
  let duplicatesPrevented = previous.receiptSummary.duplicatesPrevented;
  const seen = new Set<string>();
  for (const receipt of nextReceipts) {
    if (seen.has(receipt.id)) continue;
    seen.add(receipt.id);
    byOutcome[receipt.outcome] = (byOutcome[receipt.outcome] ?? 0) + 1;
    if (receipt.recovery === 'queued-restarted' || receipt.recovery === 'running-reconciled') recoveryChecks += 1;
    if (receipt.result?.duplicatePrevented === true) duplicatesPrevented += 1;
  }
  return { byOutcome, recoveryChecks, duplicatesPrevented };
}

export function boundTerminalEffects<T extends { id: string; status: string }>(effects: readonly T[]): T[] {
  const terminal = effects.filter(effect => !UNFINISHED_EFFECT_STATUSES.has(effect.status));
  if (terminal.length <= COMPLETED_EFFECT_CARD_LIMIT) return [...effects];
  const kept = new Set(terminal.slice(-COMPLETED_EFFECT_CARD_LIMIT).map(effect => effect.id));
  return effects.filter(effect => UNFINISHED_EFFECT_STATUSES.has(effect.status) || kept.has(effect.id));
}

export interface BoundedHistoryDelta {
  attempts: Array<{ id: string; [key: string]: unknown }>;
  steps: Array<{ id: string; [key: string]: unknown }>;
  receipts: Array<{ id: string; [key: string]: unknown }>;
}

/**
 * 有界快照拆分唯一正本（显式区分输入模式，杜绝靠全扫/大尾窗去重）：
 * - bounded-update：mutator 基于有界当前态，attempts 仅产出刚离开内联槽位的上一轮次（旧轮次修正走显式 versioned history batch）；
 *   steps/receipts 数组即本次新增增量；attemptSummary/effectSummary 在上一轮次摘要上增量累计。
 * - full-snapshot：调用方传入完整业务快照，attempts 仅产出上一轮次内联项或 attempt 编号超过既有 maxAttempt 的新轮次；
 *   steps/receipts 按已提交 count 截取前缀增量；摘要从完整输入重算。
 */
export function splitBoundedSnapshot<
  TSnapshot extends RunSnapshotBase & { stepRecords?: StepRow[] },
>(
  snapshot: TSnapshot,
  context: RunSnapshotSplitContext,
  previousSnapshot?: TSnapshot | null,
): { snapshot: TSnapshot & BoundedSnapshotExtras; history: BoundedHistoryDelta; assumedCommitted?: { attempts: AttemptRow[] } } {
  const { mode, currentWatermarks: watermarks } = context;
  const assignments = (snapshot.assignments ?? []) as AttemptRow[];
  if (new Set(assignments.map(assignment => assignment.id)).size !== assignments.length) {
    throw new RunStateValidationError(`runs/${snapshot.id}/state.json`, 'duplicate assignment id in full snapshot');
  }
  const current = snapshot.currentAssignmentId
    ? assignments.find(assignment => assignment.id === snapshot.currentAssignmentId)
    : undefined;
  const candidates = assignments.filter(assignment => assignment.id !== current?.id);
  const prev = previousSnapshot as (TSnapshot & TSnapshotLike) | null | undefined;

  let attemptsToAppend: AttemptRow[];
  let assumedCommitted: AttemptRow[] = [];
  if (mode === 'bounded-update') {
    const prevInlineId = prev?.currentAssignmentId;
    attemptsToAppend = prevInlineId ? candidates.filter(c => c.id === prevInlineId) : candidates.slice(watermarks.attempts.count);
  } else if (!prev?.attemptSummary) {
    attemptsToAppend = candidates.slice(watermarks.attempts.count);
  } else {
    const prevInlineId = prev.currentAssignmentId;
    if (snapshot.currentAssignmentId !== undefined && prevInlineId && prevInlineId !== current?.id && !candidates.some(c => c.id === prevInlineId)) {
      throw new RunStateValidationError(`runs/${snapshot.id}/state.json`, `retiring inline attempt missing from full snapshot: ${prevInlineId}`);
    }
    const prevMax = prev.attemptSummary.maxAttempt;
    attemptsToAppend = candidates.filter(c => c.id === prevInlineId || c.attempt > prevMax);
    assumedCommitted = candidates.filter(c => c.id !== prevInlineId && c.attempt <= prevMax);
  }

  const stepRecords = snapshot.stepRecords ?? [];
  const stepsBatch = mode === 'bounded-update'
    ? stepRecords
    : stepRecords.length >= watermarks.steps.count ? stepRecords.slice(watermarks.steps.count) : stepRecords;

  const receipts = snapshot.effectReceipts ?? [];
  const receiptsBatch = mode === 'bounded-update'
    ? receipts
    : receipts.length >= watermarks.receipts.count ? receipts.slice(watermarks.receipts.count) : receipts;

  const effects = (snapshot.effects ?? []) as readonly EffectRow[];
  const { stepRecords: _steps, effectReceipts: _receipts, ...rest } = snapshot;
  return {
    snapshot: {
      ...rest,
      ...(stepRecords.length === 0 && snapshot.stepRecords ? { stepRecords: [] } : {}),
      ...(receipts.length === 0 && snapshot.effectReceipts ? { effectReceipts: [] } : {}),
      ...(snapshot.assignments ? { assignments: current ? [boundInlineAttempt(current)] : [] } : {}),
      attemptSummary: mode === 'full-snapshot'
        ? summarizeAttempts(assignments, stepRecords)
        : foldAttemptSummary(prev, assignments, current, watermarks, stepRecords),
      ...(snapshot.effects ? { effects: boundTerminalEffects(effects) } : {}),
      effectSummary: mode === 'full-snapshot'
        ? summarizeEffects(effects)
        : foldEffectSummary(prev, effects),
      receiptSummary: mode === 'full-snapshot'
        ? summarizeReceipts(receipts)
        : foldReceiptSummary(prev, receipts),
    } as unknown as TSnapshot & BoundedSnapshotExtras,
    history: {
      attempts: attemptsToAppend,
      steps: [...stepsBatch],
      receipts: [...receiptsBatch],
    },
    ...(assumedCommitted.length > 0 ? { assumedCommitted: { attempts: assumedCommitted } } : {}),
  };
}

/** 按稳定 id 折叠版本化历史行：保留首次出现顺序，同 id 取最后一行；内联当前轮次覆盖同 id 历史版本。 */
export function foldVersionedEntries<T extends { id: string }>(entries: readonly T[]): T[] {
  const order: string[] = [];
  const byId = new Map<string, T>();
  for (const entry of entries) {
    if (!byId.has(entry.id)) order.push(entry.id);
    byId.set(entry.id, entry);
  }
  return order.map(id => byId.get(id)!);
}

export function joinBoundedSnapshot<TSnapshot extends RunSnapshotBase & { stepRecords?: StepRow[] }>(
  persisted: TSnapshot & BoundedSnapshotExtras,
  history: { attempts: ReadonlyArray<{ id: string }>; steps: ReadonlyArray<{ id: string }>; receipts: ReadonlyArray<{ id: string }>; activities?: ReadonlyArray<{ id: string }> },
): TSnapshot {
  // activities 历史只服务活动读口（event-log/Overview），不参与业务快照重组，此处显式忽略。
  const { attemptSummary: _attempts, effectSummary: _effects, receiptSummary: _receipts, ...rest } = persisted;
  const inline = persisted.assignments ?? [];
  const foldedAttempts = foldVersionedEntries(history.attempts);
  const mergedAttempts = [
    ...foldedAttempts.filter(assignment => !inline.some(current => current.id === assignment.id)),
    ...inline,
  ];
  return {
    ...rest,
    ...(persisted.assignments || mergedAttempts.length > 0 ? { assignments: mergedAttempts } : {}),
    ...(persisted.stepRecords !== undefined || history.steps.length > 0 ? { stepRecords: history.steps } : {}),
    ...(persisted.effectReceipts !== undefined || history.receipts.length > 0 ? { effectReceipts: history.receipts } : {}),
  } as unknown as TSnapshot;
}
