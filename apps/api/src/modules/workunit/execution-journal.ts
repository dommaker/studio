import { randomUUID } from 'node:crypto';
import { parseAttestations } from '@dommaker/studio-shared';
import { getWorkUnitStore } from '../../core/store.js';
import { WorkUnitMetadataRepository } from './persistence/metadata-repository.js';
import type { AssignmentRecord, PresentedContextCursor, StepRecord, StepRecordDetails, WorkUnitSnapshot } from './persistence-types.js';
import type { PersistedWorkUnitSnapshot } from './persistence/run-codec.js';
import { cancelUnresolvedAssignments, verificationFromMetadata, type WorkUnitData } from './workunit-crud.js';
import type { WorkUnitMetadata } from './workunit.types.js';
import { applyMetadataToSnapshot, parseSnapshotMetadata, readRunExecution, readRunWait, writeRunPartition } from './run-partitions.js';
import { parseWuMetadata } from './wu-metadata.js';
import {
  currentSessionMeta,
  extractAttemptHotPatch,
  getCurrentAttempt,
  hasCurrentAssignmentContext,
  updateCurrentAttempt,
  type AttemptHotPatch,
} from './current-attempt.js';
import { assertExecutionMandate } from './mandate.js';

export type ExecutionAction = 'progress' | 'complete' | 'need_input' | 'delegate' | 'failed' | 'skipped';

export interface ExecutionStepResult {
  action: ExecutionAction;
  summary: string;
  assignmentId?: string;
  tokenCount?: number;
  transcriptRecorded?: boolean;
  stepRecord?: StepRecordDetails;
  /** M5-3：滚动摘要随 StepRecord 追加（旧 metadata.sessionSummary 不再写）。 */
  sessionSummary?: string;
  /** #714：仅成功执行结果携带；由 recordStepResult 绑定本 Assignment 的真实 CLI session。 */
  contextCursor?: PresentedContextCursor;
  rulings?: WorkUnitMetadata['planRulings'];
  directions?: WorkUnitMetadata['planDirections'];
  metadataUpdates?: Partial<WorkUnitMetadata>;
}

export interface BeginAssignmentInput {
  wu: WorkUnitData;
  provider: string;
  sessionId?: string;
  cliSessionId?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBaseBranch?: string;
  worktreeBaseRepo?: string;
  /** M5-2：可选 fencing 令牌；提供时必须等于当前 currentAssignmentId。 */
  expectedAssignmentId?: string;
}

export interface StepBookkeeping {
  stepCount: number;
  consecutiveStuck: number;
  waitingUpdates: Partial<WorkUnitMetadata>;
  blockReasonUpdates: Partial<WorkUnitMetadata>;
}

export interface RecordStepResultInput {
  wu: WorkUnitData;
  metadata: WorkUnitMetadata;
  action: ExecutionAction;
  result: ExecutionStepResult;
  guardUpdates: Partial<WorkUnitMetadata>;
  freshnessUpdates: Partial<WorkUnitMetadata>;
  bookkeeping: StepBookkeeping;
}

function currentAssignment(snapshot: WorkUnitSnapshot): AssignmentRecord | undefined {
  return getCurrentAttempt(snapshot) ?? undefined;
}

/** 只保留已定义的 hot 字段（undefined 表示不修改而非清除）。 */
function definedHot<T extends Record<string, unknown>>(patch: T): AttemptHotPatch {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) out[key] = value;
  }
  return out as AttemptHotPatch;
}

/** 从 Assignment 抽取后续轮次应继承的 session/worktree 热字段。 */
function inheritedHot(assignment: AssignmentRecord | undefined): AttemptHotPatch {
  if (!assignment) return {};
  const out: Record<string, unknown> = {};
  for (const key of [
    'provider', 'sessionId', 'cliSessionId', 'worktreePath', 'worktreeBranch', 'worktreeBaseBranch', 'worktreeBaseRepo',
  ] as const) {
    const value = assignment[key];
    if (value !== undefined) out[key] = value;
  }
  return out as AttemptHotPatch;
}

function nextAssignment(
  snapshot: WorkUnitSnapshot,
  reason: AssignmentRecord['reason'],
  at: string,
): AssignmentRecord {
  const summary = (snapshot as PersistedWorkUnitSnapshot).attemptSummary;
  const previous = currentAssignment(snapshot) ?? snapshot.assignments?.[snapshot.assignments.length - 1];
  const maxAttempt = Math.max(summary?.maxAttempt ?? 0, ...(snapshot.assignments ?? []).map(a => a.attempt));
  return {
    id: randomUUID(),
    workUnitId: snapshot.id,
    attempt: maxAttempt + 1,
    previousAssignmentId: previous?.id ?? summary?.lastAssignmentId ?? null,
    status: 'queued',
    reason,
    createdAt: at,
    updatedAt: at,
    tokenCount: 0,
    transcriptCount: 0,
    progress: [],
    evidence: [],
  };
}

function evidenceFromMetadata(metadata: WorkUnitMetadata): AssignmentRecord['evidence'] {
  const attestations = parseAttestations(metadata);
  if (!attestations) return [];
  return Object.entries(attestations).flatMap(([level, entry]) => entry ? [{
    level,
    verdict: entry.verdict,
    at: entry.at,
  }] : []);
}

/** Agent 执行账本与 Assignment 生命周期的唯一语义写口。 */
export class ExecutionJournal {
  constructor(
    private readonly repository: WorkUnitMetadataRepository = new WorkUnitMetadataRepository(getWorkUnitStore(), 'attempt'),
  ) {}

  /** 开始一个执行步：复用未决轮次；失败/恢复后的下一轮建立链接记录。 */
  async beginStep(input: BeginAssignmentInput): Promise<WorkUnitSnapshot | null> {
    const at = new Date().toISOString();
    return this.repository.mutateSnapshot(input.wu.id, current => {
      assertExecutionMandate(current);
      const existing = currentAssignment(current);
      if (input.expectedAssignmentId !== undefined && current.currentAssignmentId !== input.expectedAssignmentId) {
        return null;
      }
      if (existing && ['queued', 'running'].includes(existing.status)) {
        const updatedPatch: AttemptHotPatch & { updatedAt: string; startedAt: string } = {
          ...definedHot({
            provider: input.provider,
            sessionId: input.sessionId,
            cliSessionId: input.cliSessionId,
            worktreePath: input.worktreePath,
            worktreeBranch: input.worktreeBranch,
            worktreeBaseBranch: input.worktreeBaseBranch,
            worktreeBaseRepo: input.worktreeBaseRepo,
          }),
          startedAt: existing.startedAt ?? at,
          updatedAt: at,
        };
        const fenced = updateCurrentAttempt(current, existing.id, updatedPatch);
        if (!fenced) return null;
        const updated: AssignmentRecord = {
          ...(fenced.assignments ?? []).find(a => a.id === existing.id)!,
          status: 'running',
        };
        return {
          ...fenced,
          assignments: (fenced.assignments ?? []).map(a => a.id === existing.id ? updated : a),
        };
      }
      if ((current.assignments ?? []).some(a => ['queued', 'running'].includes(a.status))) return null;
      const assignment = nextAssignment(current, existing?.status === 'failed' ? 'retry' : 'recovery', at);
      const running: AssignmentRecord = {
        ...assignment,
        status: 'running',
        provider: input.provider,
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.cliSessionId !== undefined ? { cliSessionId: input.cliSessionId } : {}),
        ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
        ...(input.worktreeBranch !== undefined ? { worktreeBranch: input.worktreeBranch } : {}),
        ...(input.worktreeBaseBranch !== undefined ? { worktreeBaseBranch: input.worktreeBaseBranch } : {}),
        ...(input.worktreeBaseRepo !== undefined ? { worktreeBaseRepo: input.worktreeBaseRepo } : {}),
        startedAt: at,
      };
      return {
        ...current,
        currentAssignmentId: running.id,
        assignments: [
          ...(current.assignments ?? []).map(old => old.status === 'waiting'
            ? { ...old, status: 'superseded' as const, updatedAt: at, endedAt: at }
            : old),
          running,
        ],
      };
    });
  }

  /** CLI 会话替换不重写旧轮次：supersede 当前轮次并启动链接的新轮次。 */
  replaceForSession(wuId: string, expectedAssignmentId: string, sessionId: string): Promise<WorkUnitSnapshot | null> {
    const at = new Date().toISOString();
    return this.repository.mutateSnapshot(wuId, current => {
      assertExecutionMandate(current);
      const existing = currentAssignment(current);
      if (!existing || existing.id !== expectedAssignmentId || !['queued', 'running'].includes(existing.status)) return null;
      if (updateCurrentAttempt(current, expectedAssignmentId, { updatedAt: at }) === null) return null;
      const assignment = nextAssignment(current, 'session-replacement', at);
      const running: AssignmentRecord = {
        ...assignment,
        ...inheritedHot(existing),
        status: 'running',
        sessionId,
        startedAt: at,
      };
      return {
        ...current,
        currentAssignmentId: running.id,
        assignments: [
          ...(current.assignments ?? []).map(old => old.id === existing.id
            ? { ...old, status: 'superseded' as const, updatedAt: at, endedAt: at }
            : old),
          running,
        ],
      };
    });
  }

  /** 人类回复结束等待轮次，并以链接的新 queued 轮次继续同一 WU。 */
  resumeWaiting(wuId: string): Promise<WorkUnitSnapshot | null> {
    const at = new Date().toISOString();
    return this.repository.mutateSnapshot(wuId, current => {
      // close 可能插在 metadata 回复与本操作之间；已关闭 WU 不得再复活 queued 轮次。
      if (current.status !== 'blocked') return null;
      assertExecutionMandate(current);
      const existing = currentAssignment(current);
      if (existing && ['queued', 'running'].includes(existing.status)) return current;
      if ((current.assignments ?? []).some(a => ['queued', 'running'].includes(a.status))) return null;
      const assignment: AssignmentRecord = {
        ...nextAssignment(current, 'need-input-reply', at),
        ...inheritedHot(existing),
      };
      const assignments = (current.assignments ?? []).map(old =>
        old.id === existing?.id && old.status === 'waiting'
          ? { ...old, status: 'superseded' as const, updatedAt: at, endedAt: at }
          : old
      );
      return {
        ...current,
        currentAssignmentId: assignment.id,
        assignments: [...assignments, assignment],
      };
    }, 'resume');
  }

  /** 超时/系统终止结束时，未决执行不得继续以 running 展示或被人回复复用。 */
  cancelUnresolved(wuId: string): Promise<WorkUnitSnapshot | null> {
    const at = new Date().toISOString();
    return this.repository.mutateSnapshot(wuId, current => ({
      ...current,
      ...cancelUnresolvedAssignments(current, at),
    }));
  }

  /** Token 在实际消耗的 Assignment 上记账；换代后的迟到写同样被 fencing。 */
  recordTokenUsage(wuId: string, assignmentId: string, tokenCount: number): Promise<WorkUnitSnapshot | null> {
    if (!Number.isFinite(tokenCount) || tokenCount <= 0) return Promise.resolve(null);
    const at = new Date().toISOString();
    return this.repository.mutateSnapshot(wuId, current => {
      const assignment = getCurrentAttempt(current);
      if (!assignment || current.currentAssignmentId !== assignmentId
        || !['queued', 'running'].includes(assignment.status)) return null;
      return updateCurrentAttempt(current, assignmentId, {
        tokenCount: (assignment.tokenCount ?? 0) + tokenCount,
        updatedAt: at,
      } as AttemptHotPatch & { tokenCount: number });
    });
  }

  /** Discord retry 标记：经 typed 执行分区落档，不经开放 metadata patch。 */
  markRetry(wuId: string, retry: { extraRounds?: number; freshPrompt?: boolean }): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutatePartition(wuId, 'execution', current => ({
      ...current,
      resumeAfterRetry: true,
      ...(retry.extraRounds !== undefined ? { extraRounds: retry.extraRounds } : {}),
      ...(retry.freshPrompt !== undefined ? { freshPrompt: retry.freshPrompt } : {}),
    }), { commandType: 'attempt' });
  }

  /** 认领前适任判断结果落档：仅更新 unfitRoles 约束，不整写 legacy metadata。 */
  markUnfitRoles(wuId: string, unfitRoles: NonNullable<WorkUnitMetadata['unfitRoles']>): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutateSnapshot(wuId, current => ({
      ...current,
      metadata: JSON.stringify({ ...parseWuMetadata(current.metadata), unfitRoles }),
    }), 'attempt');
  }

  /** B2 测试特征 WU 守卫留痕：同事务写 execution.testWorkUnitGuard 与 wait.blockReason。 */
  markTestWorkUnitGuard(wuId: string, reason: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutateSnapshot(wuId, current => {
      const withExecution = writeRunPartition(current, 'execution', {
        ...readRunExecution(current),
        testWorkUnitGuard: true,
      });
      return writeRunPartition(withExecution, 'wait', {
        ...readRunWait(withExecution),
        blockReason: reason,
      });
    }, 'attempt');
  }

  /** 超时/实例死亡释放计数：原子递增 timeoutReleaseCount、落 timeoutReleasedAt、清 timeoutAt 并列可选阻塞原因。 */
  recordTimeoutRelease(wuId: string, opts: { blockReason?: string } = {}): Promise<WorkUnitSnapshot | null> {
    const at = new Date().toISOString();
    return this.repository.mutateSnapshot(wuId, current => {
      const execution = readRunExecution(current);
      const withExecution = writeRunPartition(current, 'execution', {
        ...execution,
        timeoutReleasedAt: at,
        timeoutReleaseCount: (execution.timeoutReleaseCount ?? 0) + 1,
      });
      const withWait = opts.blockReason !== undefined
        ? writeRunPartition(withExecution, 'wait', { ...readRunWait(withExecution), blockReason: opts.blockReason })
        : withExecution;
      return { ...withWait, timeoutAt: null };
    }, 'attempt');
  }

  async recordStepResult(input: RecordStepResultInput): Promise<WorkUnitSnapshot | null> {
    const { wu, action, result, guardUpdates, freshnessUpdates, bookkeeping } = input;
    const stepUpdates = result.metadataUpdates ?? {};
    const stepStartReplyCount = parseWuMetadata(wu.metadata).pendingReplies?.length ?? 0;
    const consumedPending = 'pendingReplies' in stepUpdates && stepUpdates.pendingReplies === undefined;
    const freshnessHeld = Array.isArray(freshnessUpdates.pendingReplies) ? freshnessUpdates.pendingReplies : [];
    const assignmentId = result.assignmentId ?? wu.execution?.current?.id;

    const updated = await this.repository.mutateSnapshot(wu.id, current => {
      const assignment = assignmentId
        ? (current.assignments ?? []).find(a => a.id === assignmentId)
        : undefined;
      // Assignment 是 claimedAt 之外的第二代际令牌；旧轮次迟到结果在锁内一字不写。
      if (assignmentId && (
        current.currentAssignmentId !== assignmentId
        || !assignment
        || !['queued', 'running'].includes(assignment.status)
      )) return null;

      const latest = parseSnapshotMetadata(current);
      const nextStepCount = (latest.stepCount ?? 0) + 1;
      const at = new Date().toISOString();
      // M5-2：metadataUpdates 里的 provider/session/worktree 热键拆到当前 Attempt；
      // M5-3：旧进度副本键（progressLog/sessionSummary）为 legacy-only，写入器忽略（正本在 StepRecord）。
      const { assignmentPatch: stepHotPatch, rest: stepNonHot } = extractAttemptHotPatch(stepUpdates as Record<string, unknown>);
      const {
        progressLog: _legacyProgressLog,
        sessionSummary: _legacySessionSummary,
        ...stepNonLegacy
      } = stepNonHot as Record<string, unknown>;
      const patch: WorkUnitMetadata = {
        ...(stepNonLegacy as Partial<WorkUnitMetadata>),
        ...bookkeeping.waitingUpdates,
        ...guardUpdates,
        ...freshnessUpdates,
        ...bookkeeping.blockReasonUpdates,
        stepCount: nextStepCount,
        consecutiveStuck: action === 'progress' ? 0 : (latest.consecutiveStuck ?? 0) + 1,
      };
      const currentWait = readRunWait(current);
      let replies = Array.isArray(currentWait.pendingReplies) ? [...currentWait.pendingReplies] : [];
      if (consumedPending) replies = replies.slice(stepStartReplyCount);
      if (freshnessHeld.length > 0) replies.push(...freshnessHeld);
      if (replies.length > 0) patch.pendingReplies = replies;
      else patch.pendingReplies = undefined;
      // 旧快照无当前 Attempt（迁移前）：热键保留在 legacy metadata 供只读回退；有当前 Attempt 时只落 Assignment。
      // M5-3：legacy 进度副本键已被剥离，不回写；热键在有 Attempt 时由 updateCurrentAttempt 落正本。
      const next = applyMetadataToSnapshot(current, { ...patch, ...(assignment ? {} : stepHotPatch) }, {
        preserveLegacyHotKeys: !assignment,
      });
      const assignmentHotFenced = assignment
        ? updateCurrentAttempt(
            { ...next, currentAssignmentId: current.currentAssignmentId, assignments: current.assignments },
            assignment.id,
            { ...stepHotPatch, updatedAt: at },
          )
        : null;
      const assignmentWithHot = assignmentHotFenced
        ? (assignmentHotFenced.assignments ?? []).find(a => a.id === assignment?.id) ?? assignment
        : assignment;

      let assignments = current.assignments;
      let stepRecords = current.stepRecords;
      // M5-3：StepRecord 是唯一正本。有 Attempt 上下文但当前 Attempt 缺失时 fail-closed；
      // 仅完全无 Attempt 上下文的历史快照（迁移前）用固定 legacy id 追加，迁移后会归到同一 Attempt。
      const attemptContext = hasCurrentAssignmentContext(current);
      const recordAssignmentId = assignmentWithHot?.id
        ?? (attemptContext ? null : `legacy-assignment:${current.id}:1`);
      if (recordAssignmentId) {
        const nextMeta = parseSnapshotMetadata(assignmentHotFenced ?? next);
        const details = result.stepRecord ?? {};
        const record: StepRecord = {
          id: randomUUID(),
          workUnitId: current.id,
          assignmentId: recordAssignmentId,
          step: nextStepCount,
          action,
          result: result.summary,
          at,
          acProgress: details.acProgress ?? [],
          modifiedFiles: details.modifiedFiles ?? [],
          commands: details.commands ?? [],
          verification: stepVerification(latest, nextMeta, details),
          decisions: details.decisions ?? [],
          artifacts: details.artifacts ?? [],
          nextStep: details.nextStep ?? null,
          transcriptRefs: details.transcriptRefs ?? [],
          ...(result.sessionSummary !== undefined ? { sessionSummary: result.sessionSummary } : {}),
        };
        const existing = current.stepRecords ?? [];
        stepRecords = [...existing, record];
        if (assignment && assignmentWithHot) {
          const assignmentIdSafe = assignmentWithHot.id;
          const status = action === 'complete' ? 'succeeded'
            : action === 'need_input' ? 'waiting'
              : action === 'failed' ? 'failed'
                : assignmentWithHot.status === 'queued' ? 'running' : assignmentWithHot.status;
          const priorEvidence = assignmentWithHot.evidence ?? [];
          const nextEvidence = evidenceFromMetadata(nextMeta).filter(entry =>
            !priorEvidence.some(old => old.level === entry.level && old.at === entry.at)
          );
          const cliSessionId = typeof nextMeta.cliSessionId === 'string'
            ? nextMeta.cliSessionId
            : assignmentWithHot.provider === 'claude' && typeof nextMeta.sessionId === 'string'
              ? nextMeta.sessionId
              : assignmentWithHot.cliSessionId;
          // M5-3：progress[]/progressTotal 仅作旧数据只读回退，不再写副本；进度总数由投影按该 Attempt
          // 的 progress/complete StepRecord 计数派生（有界写窗口内拿不到历史 StepRecord，不能局部计数）。
          // 该 Attempt 一旦有 StepRecord，旧 progress 副本立即清空，避免有界摘要把旧值和新 StepRecord 重复计入。
          const { progressTotal: _legacyProgressTotal, progress: _legacyProgress, ...assignmentBase } = assignmentWithHot;
          const updated: AssignmentRecord = {
            ...assignmentBase,
            progress: [],
            status,
            updatedAt: at,
            startedAt: assignmentWithHot.startedAt ?? at,
            waitingAt: status === 'waiting' ? at : assignmentWithHot.waitingAt,
            endedAt: status === 'succeeded' || status === 'failed' ? at : assignmentWithHot.endedAt,
            lastError: action === 'failed' ? result.summary.slice(0, 500) : assignmentWithHot.lastError,
            tokenCount: (assignmentWithHot.tokenCount ?? 0) + (result.tokenCount ?? 0),
            transcriptCount: (assignmentWithHot.transcriptCount ?? 0) + (result.transcriptRecorded ? 1 : 0),
            evidence: [...priorEvidence, ...nextEvidence],
            ...(cliSessionId ? { cliSessionId } : {}),
            ...(action !== 'failed' && result.contextCursor && cliSessionId
              ? { presentedContext: result.contextCursor }
              : {}),
          };
          assignments = (current.assignments ?? []).map(a => a.id === assignmentIdSafe ? updated : a);
        }
      }
      return {
        ...next,
        ...(assignments ? { assignments } : {}),
        ...(stepRecords ? { stepRecords } : {}),
      };
    }, 'recordStepResult');
    // 步结果返回完整重组快照：供调用方 reconcileTranscriptAssignments 与知识提取读取本步 StepRecord
    return updated ? getWorkUnitStore().hydrateSnapshot(updated, { preferPersisted: true }) : null;
  }
}

function stepVerification(
  beforeMetadata: WorkUnitMetadata,
  afterMetadata: WorkUnitMetadata,
  details: StepRecordDetails,
) {
  if (details.verification !== undefined) return details.verification;
  const before = parseAttestations(beforeMetadata)?.l1;
  const after = parseAttestations(afterMetadata)?.l1;
  if (!after || JSON.stringify(before) === JSON.stringify(after)) return null;
  return verificationFromMetadata(afterMetadata);
}
