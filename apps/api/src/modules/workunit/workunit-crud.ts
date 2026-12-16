/**
 * WorkUnit Repository 用例 owner —— CRUD + Claim 持久化与领域事件。
 *
 * AS-025 §3.28c-1 Task 2-4
 * 存储迁移: 已从 Prisma 迁移到 FileStore (Event Sourcing)
 *
 * 本文件：create/update/delete + claim/unclaim + updateMetadata 增量合并语义口（#554）、
 * workunit.created 与 workunit.status_changed 事件发布、父状态聚合（aggregateParentStatus），
 * 以及快照转换函数与输入/数据类型。ARCH-05 起 Query/Lifecycle/Review 各自独立，
 * WorkUnitService 在 workunit-review.ts 中组合四类用例接口。
 */

import { randomUUID } from 'crypto';
import { eventBus, FileStore, isStaleClaimSleep, parseAttestations, parseWuPmoId } from '@dommaker/studio-shared';
import type { WuAttestations } from '@dommaker/studio-shared';
import { WorkUnitSnapshotConflictError, type WorkUnitStore } from './persistence.js';
import { WorkUnitMetadataRepository } from './persistence/metadata-repository.js';
import type { AssignmentRecord, EffectReceipt, EffectRecord, MandateRecord, StepVerificationRecord, WorkUnitSnapshot, WorkUnitEvent } from './persistence-types.js';
import { assertExecutionMandate, issueMandate, type MandateAuthorization } from './mandate.js';
import { workUnitPort } from './workunit-ports.js';
import { postWuSystemMessage } from './wu-messenger.js';
import { resolveInitialStatus, WU_LEASE_TTL_MS } from './workunit.types.js';
import { buildStatusById, hasUnfinishedDeps, parseBlockedBy, resolveClaimable } from './wu-dependencies.js';
import { assertNoDomainMetadataKeys, projectSnapshotMetadata, readRunAnalysis, readRunApproval, readRunDelivery, readRunExecution, readRunTask, readRunWait, replaceLegacyMetadataOnSnapshot, type RunAnalysisState } from './run-partitions.js';
import { currentWorktree, getCurrentAttempt } from './current-attempt.js';
import { attemptProgressCount, hasLegacyProgressLog, progressLogView } from './progress-projection.js';
import type { WorkUnitMetadata } from './workunit.types.js';
import { publicDelivery } from './merge-projection.js';
import { getStore, getWorkUnitStore } from '../../core/store.js';
import { logger } from '@dommaker/studio-shared/node';
import type { WorkUnit } from '@dommaker/studio-contract';
import { inspectionOpportunitySchema, mergeIntentSchema, mergeReceiptSchema, taskSpecSchema } from '@dommaker/studio-contract';
import { getRunCommandHandler, type RunCommandHandler } from './run-command-handler.js';
import { dispatchRunOutbox } from './run-outbox-dispatcher.js';
import {
  assignedInstanceId,
  assignedRoleId,
  claimAssignment,
  claimAssignmentForClaimant,
  createAssignmentFields,
  updateAssignmentFields,
  allowsClaimBy,
  clearedAssignment,
  hasDesignatedRole,
} from './assignment-identity.js';
import { WorkQueueFullError } from './work-queue-policy.js';

export interface CreateWorkUnitInput {
  type?: string;
  scope: string;
  assigneeId?: string;
  /** M5-1 additive：角色归属正本（旧 assigneeId 输入按角色兼容） */
  assigneeRoleId?: string | null;
  /** M5-1 additive：执行实例归属 */
  assigneeInstanceId?: string | null;
  status?: string;
  channelId?: string | null;
  parentId?: string | null;
  projectPath?: string | null;
  reqId?: string | null;        // REQ 需求编号（vision §5.3：显式/#REQ-XXXX/自动新建）
  failureType?: string;
  retryCount?: number;
  timeoutAt?: Date | null;
  completedAt?: Date | null;
  metadata?: WorkUnitMetadata;
  /** 服务端认证主体与来源；请求体没有该字段，路由只能由 req.user 构造。 */
  authorization?: MandateAuthorization;
  /** 由 create/createGuarded 锁前读取父单填充，调用方不能直接指定。 */
  parentMandate?: MandateRecord;
}

export interface UpdateWorkUnitInput {
  type?: string;
  scope?: string;
  assigneeId?: string | null;
  /** M5-1 additive：显式角色归属；与 assigneeId 同口径 */
  assigneeRoleId?: string | null;
  /** M5-1 additive：显式执行实例归属 */
  assigneeInstanceId?: string | null;
  channelId?: string | null;
  parentId?: string | null;
  projectPath?: string | null;
  reqId?: string | null;        // REQ 需求编号
  failureType?: string | null;
  retryCount?: number;
  timeoutAt?: Date | null;
  completedAt?: Date | null;
  metadata?: WorkUnitMetadata;
}

/**
 * WorkUnitData — 与 Prisma WorkUnit 类型兼容的平面字段（无 relations）。
 * 日期字段使用 Date 对象（与 Prisma 行为一致），来源是 FileStore 的字符串日期。
 */
export interface AssignmentSummary {
  id: string;
  workUnitId: string;
  attempt: number;
  previousAssignmentId: string | null;
  status: AssignmentRecord['status'];
  reason: AssignmentRecord['reason'];
  provider?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  waitingAt?: string;
  endedAt?: string;
  lastError?: string;
  tokenCount: number;
  transcriptCount: number;
  progressCount: number;
  evidenceCount: number;
}

export interface WorkUnitExecutionSummary {
  current: AssignmentSummary | null;
  assignments: AssignmentSummary[];
  stepCount: number;
  progressLog: Array<{ step?: number; action?: string; summary: string; at?: string }>;
  hasWorktree: boolean;
  /** M2-B1：认领陈旧守卫沉睡标记（服务端处理 staleGuardBlockedAt===updatedAt 协议）。 */
  staleSleeping: boolean;
  totals: { tokenCount: number; transcriptCount: number; progressCount: number; evidenceCount: number };
}

export interface WorkUnitTaskSummary {
  title: string;
  ac?: string[];
  blockedBy?: string[];
  pmoId: string | null;
  fogId: string | null;
}

/** M2-B1：公开评审读模型——分层证据台账（复用 WuAttestations 形状）+ 自评标记。 */
export interface WorkUnitApprovalSummary {
  attestations?: WuAttestations;
  selfReview?: boolean;
}

/** M2-B1：公开交付读模型——持久合并意图/回执（复用 WorkUnitMetadata 形状，不另造解释）。 */
export interface WorkUnitDeliverySummary {
  /** M5-4 additive：merge 生命周期投影（Effect/Receipt 派生）。 */
  mergeStage?: import('./merge-projection.js').MergeStage;
  mergeIntent?: WorkUnitMetadata['mergeIntent'] & { state?: import('./merge-projection.js').LegacyMergeIntentState };
  mergeReceipt?: WorkUnitMetadata['mergeReceipt'];
}

export interface WorkUnitWaitingSummary {
  waitingForInput: boolean;
  waitingQuestion?: string;
  waitingSince?: string;
  waitingReason?: string;
  planRulings?: WorkUnitMetadata['planRulings'];
  planDirections?: WorkUnitMetadata['planDirections'];
}

export interface WorkUnitData {
  id: string;
  parentId: string | null;
  type: string;
  scope: string;
  assigneeId: string | null;
  status: string;
  failureType: string | null;
  retryCount: number;
  timeoutAt: Date | null;
  channelId: string | null;
  projectPath: string | null;
  reqId?: string | null;        // REQ 需求编号（旧 WorkUnit 无此字段 → null）
  assigneeRoleId?: string | null;  // 角色归属正本（旧 WorkUnit 无此字段 → null）
  /** M5-1 additive：执行实例归属；claim 后非空，释放/requeue 清空 */
  assigneeInstanceId?: string | null;
  metadata: string | null;
  createdAt: Date;
  updatedAt: Date;
  claimedAt: Date | null;
  completedAt: Date | null;
  /** #327（additive）：关闭时刻——归档计龄锚点。仅 closed 状态有值，reopen 清除 */
  closedAt?: Date | null;
  /** #318（additive，ADR D2）：可认领标记——仅事件负载（workunit.created/status_changed）与 GET / 列表项附带；
      unassigned 且无未了结依赖才 true，其余状态恒 false；snapshotToData 本体不产此字段 */
  claimable?: boolean;
  /** M1：公开任务与等待读模型；原始 metadata 仅为兼容旧客户端保留。
      M2-B1 起 task 增 ac/blockedBy/pmoId/fogId。 */
  task?: WorkUnitTaskSummary;
  waiting?: WorkUnitWaitingSummary;
  /** M2-B1：公开评审读模型（证据台账/自评标记）。 */
  approval?: WorkUnitApprovalSummary;
  /** M2-B1：公开交付读模型（合并意图/回执）。 */
  delivery?: WorkUnitDeliverySummary;
  /** M2-B1：公开分析读模型（巡检机会/拆单/方向/物化/结论建议）。 */
  analysis?: RunAnalysisState;
  /** #706：长期授权只读事实；扩权与撤销只能走 Mandate 语义命令。 */
  mandate?: MandateRecord;
  /** #705：跨 Assignment 的只读执行摘要，不暴露内部写口。 */
  execution?: WorkUnitExecutionSummary;
  /** #707：持久副作用与回执只读投影；写路径仅接受领域命令。 */
  effects?: EffectRecord[];
  effectReceipts?: EffectReceipt[];
}

/**
 * #178（2026-08-16，#63 决议 1）：claim 租约化 —— timeoutAt = 固定 5min 租约
 * （WU_LEASE_TTL_MS，常量在 workunit.types.ts），持有方 loop 每 30s 心跳推前；
 * 废除按 type 的 30/60min 预算默认值、metadata.timeoutAt 显式值优先与「已有列值不动」
 * （租约语义下认领即发新租约；任务预算归 maxTurns + token 记账，#54）。
 */

// ── 转换函数 ──

/** 保留全部 Assignment 历史，只终结仍未决的轮次。 */
export function cancelUnresolvedAssignments(
  snapshot: WorkUnitSnapshot,
  at: string,
): Pick<WorkUnitSnapshot, 'assignments'> {
  const assignments = (snapshot.assignments ?? []).map(assignment =>
    ['queued', 'running', 'waiting'].includes(assignment.status)
      ? { ...assignment, status: 'cancelled' as const, updatedAt: at, endedAt: at }
      : assignment
  );
  return { assignments };
}

/** StepRecord 与恢复包共用的当前 L1 验证事实转换口径。 */
export function verificationFromMetadata(metadata: WorkUnitMetadata): StepVerificationRecord | null {
  const l1 = parseAttestations(metadata)?.l1;
  if (!l1) return null;
  return {
    status: l1.verdict === 'approved' ? 'passed' : 'failed',
    commands: l1.verdict === 'approved' ? metadata.verifyReport?.commands ?? [] : [],
    at: l1.at,
  };
}

/** 评审/人工确认在 Assignment 结束后仍归入当前轮次；WU 证据台账保持原真源。 */
export function syncCurrentAssignmentEvidence(
  snapshot: WorkUnitSnapshot,
  metadata: WorkUnitMetadata,
  at: string,
): Partial<Pick<WorkUnitSnapshot, 'assignments'>> {
  const currentId = snapshot.currentAssignmentId;
  const assignment = (snapshot.assignments ?? []).find(a => a.id === currentId);
  if (!assignment) return {};
  const entries = Object.entries(parseAttestations(metadata) ?? {}).flatMap(([level, entry]) => entry ? [{
    level, verdict: entry.verdict, at: entry.at,
  }] : []);
  const previous = assignment.evidence ?? [];
  const added = entries.filter(entry => !previous.some(old => old.level === entry.level && old.at === entry.at));
  if (added.length === 0) return {};
  return {
    assignments: (snapshot.assignments ?? []).map(old => old.id === assignment.id
      ? { ...old, evidence: [...previous, ...added], updatedAt: at }
      : old),
  };
}

function toAssignmentSummary(assignment: AssignmentRecord, snapshot: WorkUnitSnapshot): AssignmentSummary {
  return {
    id: assignment.id,
    workUnitId: assignment.workUnitId,
    attempt: assignment.attempt,
    previousAssignmentId: assignment.previousAssignmentId,
    status: assignment.status,
    reason: assignment.reason,
    provider: assignment.provider,
    createdAt: assignment.createdAt,
    updatedAt: assignment.updatedAt,
    startedAt: assignment.startedAt,
    waitingAt: assignment.waitingAt,
    endedAt: assignment.endedAt,
    lastError: assignment.lastError,
    tokenCount: assignment.tokenCount ?? 0,
    transcriptCount: assignment.transcriptCount ?? 0,
    progressCount: attemptProgressCount(snapshot, assignment.id),
    evidenceCount: assignment.evidence?.length ?? 0,
  };
}

function toPublicProgressLog(value: unknown): WorkUnitExecutionSummary['progressLog'] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.summary !== 'string') return [];
    return [{
      ...(typeof candidate.step === 'number' ? { step: candidate.step } : {}),
      ...(typeof candidate.action === 'string' ? { action: candidate.action } : {}),
      summary: candidate.summary,
      ...(typeof candidate.at === 'string' ? { at: candidate.at } : {}),
    }];
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined;
}

/** 逐任务拆分条目（analysisTaskDetails/specTasks）：缺标题剔除，ac/blockedBy 过滤非串，坏条目整行丢弃。 */
function sanitizeTaskSpecs(
  value: unknown,
): Array<{ title: string; ac: string[]; blockedBy: string[]; leg?: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap(entry => {
    if (!isPlainRecord(entry)) return [];
    // 兼容归一（与 wire 行为一致）：ac/blockedBy 缺省补空数组、非串元素过滤；
    // 形状校验走 contract taskSpecSchema safeParse（正本，漂移即报警）
    const parsed = taskSpecSchema.safeParse({
      ...entry,
      ac: stringList(entry.ac) ?? [],
      blockedBy: stringList(entry.blockedBy) ?? [],
    });
    if (!parsed.success || !parsed.data.title.trim()) return [];
    return [parsed.data];
  });
}

/** 巡检机会条目：contract inspectionOpportunitySchema safeParse，坏条目整行丢弃。 */
function sanitizeOpportunities(value: unknown): WorkUnitMetadata['opportunities'] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap(entry => {
    const parsed = inspectionOpportunitySchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** 合并意图：contract mergeIntentSchema safeParse；空 id/分支视为坏数据，整字段省略不投影。 */
function sanitizeMergeIntent(value: unknown): WorkUnitMetadata['mergeIntent'] | undefined {
  const parsed = mergeIntentSchema.safeParse(value);
  if (!parsed.success || !parsed.data.id || !parsed.data.targetBranch) return undefined;
  return parsed.data;
}

/** 合并回执：contract mergeReceiptSchema safeParse；空 id/目标分支即整字段省略。 */
function sanitizeMergeReceipt(value: unknown): WorkUnitMetadata['mergeReceipt'] | undefined {
  const parsed = mergeReceiptSchema.safeParse(value);
  if (!parsed.success || !parsed.data.id || !parsed.data.targetBranch) return undefined;
  return parsed.data;
}

export function toTaskSummary(snapshot: WorkUnitSnapshot): WorkUnitTaskSummary {
  const task = readRunTask(snapshot);
  const ac = stringList(task.ac);
  const blockedBy = stringList(task.blockedBy);
  return {
    title: typeof task.title === 'string' && task.title ? task.title : snapshot.scope,
    ...(ac !== undefined ? { ac } : {}),
    ...(blockedBy !== undefined ? { blockedBy } : {}),
    pmoId: typeof task.pmoId === 'string' && task.pmoId ? task.pmoId : null,
    fogId: typeof task.fogId === 'string' && task.fogId ? task.fogId : null,
  };
}

export function toApprovalSummary(snapshot: WorkUnitSnapshot): WorkUnitApprovalSummary | undefined {
  const state = readRunApproval(snapshot);
  const approval: WorkUnitApprovalSummary = {};
  // parseAttestations 逐层容错：verdict/by/at 缺失的层丢弃，全无有效层返回 undefined
  const attestations = parseAttestations({ attestations: state.attestations });
  if (attestations) approval.attestations = attestations;
  if (state.selfReview === true) approval.selfReview = true;
  return Object.keys(approval).length > 0 ? approval : undefined;
}

export function toDeliverySummary(snapshot: WorkUnitSnapshot): WorkUnitDeliverySummary | undefined {
  const projected = publicDelivery(snapshot);
  if (!projected) return undefined;
  const delivery: WorkUnitDeliverySummary = { mergeStage: projected.mergeStage };
  const mergeIntent = sanitizeMergeIntent(projected.mergeIntent);
  if (mergeIntent) delivery.mergeIntent = mergeIntent;
  const mergeReceipt = sanitizeMergeReceipt(projected.mergeReceipt);
  if (mergeReceipt) delivery.mergeReceipt = mergeReceipt;
  return delivery;
}

function toAnalysisSummary(snapshot: WorkUnitSnapshot): RunAnalysisState | undefined {
  const state = readRunAnalysis(snapshot);
  const analysis: RunAnalysisState = {};
  const opportunities = sanitizeOpportunities(state.opportunities);
  if (opportunities) analysis.opportunities = opportunities;
  const analysisTasks = stringList(state.analysisTasks);
  if (analysisTasks) analysis.analysisTasks = analysisTasks;
  const analysisTaskDetails = sanitizeTaskSpecs(state.analysisTaskDetails);
  if (analysisTaskDetails) analysis.analysisTaskDetails = analysisTaskDetails;
  const analysisFog = stringList(state.analysisFog);
  if (analysisFog) analysis.analysisFog = analysisFog;
  if (typeof state.analysisDestination === 'string' && state.analysisDestination) {
    analysis.analysisDestination = state.analysisDestination;
  }
  const specTasks = sanitizeTaskSpecs(state.specTasks);
  if (specTasks) analysis.specTasks = specTasks;
  if (typeof state.decisionSuggestion === 'string') analysis.decisionSuggestion = state.decisionSuggestion;
  return Object.keys(analysis).length > 0 ? analysis : undefined;
}

function toExecutionSummary(snapshot: WorkUnitSnapshot): WorkUnitExecutionSummary | undefined {
  const assignments = snapshot.assignments ?? [];
  const state = readRunExecution(snapshot);
  const worktree = currentWorktree(snapshot);
  // M2-B1：认领陈旧守卫协议在服务端收口——unassigned 且守卫首拦时间戳未随 updatedAt 前进 = 仍在沉睡；
  // 内部时间戳不公开，只暴露布尔（Web StaleSleepBadge 同源消费）。
  const staleSleeping = snapshot.status === 'unassigned'
    && typeof state.staleGuardBlockedAt === 'string'
    && state.staleGuardBlockedAt === snapshot.updatedAt;
  const progressLog = progressLogView(snapshot);
  const hasProgressSource = (snapshot.stepRecords?.length ?? 0) > 0 || hasLegacyProgressLog(snapshot);
  if (assignments.length === 0 && state.stepCount === undefined
    && !hasProgressSource && worktree.worktreePath === undefined && !staleSleeping) return undefined;
  const summaries = assignments.map(assignment => toAssignmentSummary(assignment, snapshot));
  const current = getCurrentAttempt(snapshot);
  return {
    current: current ? toAssignmentSummary(current, snapshot) : null,
    assignments: summaries,
    stepCount: typeof state.stepCount === 'number' && Number.isInteger(state.stepCount) && state.stepCount >= 0
      ? state.stepCount : 0,
    progressLog: toPublicProgressLog(progressLog),
    hasWorktree: typeof worktree.worktreePath === 'string' && worktree.worktreePath.length > 0,
    staleSleeping,
    totals: (snapshot as import('./persistence/run-codec.js').PersistedWorkUnitSnapshot).attemptSummary
      && assignments.length < (snapshot as import('./persistence/run-codec.js').PersistedWorkUnitSnapshot).attemptSummary!.count
      ? (snapshot as import('./persistence/run-codec.js').PersistedWorkUnitSnapshot).attemptSummary!.totals
      : summaries.reduce((totals, assignment) => ({
          tokenCount: totals.tokenCount + assignment.tokenCount,
          transcriptCount: totals.transcriptCount + assignment.transcriptCount,
          progressCount: totals.progressCount + assignment.progressCount,
          evidenceCount: totals.evidenceCount + assignment.evidenceCount,
        }), { tokenCount: 0, transcriptCount: 0, progressCount: 0, evidenceCount: 0 }),
  };
}

function toWaitingSummary(snapshot: WorkUnitSnapshot): WorkUnitWaitingSummary {
  const state = readRunWait(snapshot);
  const waiting: WorkUnitWaitingSummary = { waitingForInput: state.waitingForInput === true };
  if (typeof state.waitingQuestion === 'string') waiting.waitingQuestion = state.waitingQuestion;
  if (typeof state.waitingSince === 'string') waiting.waitingSince = state.waitingSince;
  if (typeof state.waitingReason === 'string') waiting.waitingReason = state.waitingReason;
  if (Array.isArray(state.planRulings)) {
    const rulings = state.planRulings.flatMap(row => {
      if (!row || typeof row.question !== 'string' || typeof row.suggestion !== 'string') return [];
      return [{
        question: row.question,
        suggestion: row.suggestion,
        ...(typeof row.default === 'string' ? { default: row.default } : {}),
      }];
    });
    if (rulings.length > 0) waiting.planRulings = rulings;
  }
  const directions = state.planDirections;
  if (directions && typeof directions.question === 'string' && Array.isArray(directions.options)) {
    const options = directions.options.flatMap(option => {
      if (!option || typeof option.name !== 'string' || typeof option.summary !== 'string'
        || typeof option.tradeoffs !== 'string' || typeof option.impact !== 'string'
        || typeof option.recommended !== 'boolean') return [];
      return [{
        name: option.name,
        summary: option.summary,
        tradeoffs: option.tradeoffs,
        impact: option.impact,
        recommended: option.recommended,
      }];
    });
    if (options.length > 0) waiting.planDirections = { question: directions.question, options };
  }
  return waiting;
}

export function snapshotToData(s: WorkUnitSnapshot): WorkUnitData {
  const execution = toExecutionSummary(s);
  const approval = toApprovalSummary(s);
  const delivery = toDeliverySummary(s);
  const analysis = toAnalysisSummary(s);
  return {
    id: s.id,
    parentId: s.parentId,
    type: s.type,
    scope: s.scope,
    assigneeId: assignedRoleId(s),
    assigneeRoleId: s.assigneeRoleId ?? null,
    status: s.status,
    failureType: s.failureType,
    retryCount: s.retryCount,
    timeoutAt: s.timeoutAt ? new Date(s.timeoutAt) : null,
    channelId: s.channelId,
    projectPath: s.projectPath,
    reqId: s.reqId ?? null,
    assigneeInstanceId: assignedInstanceId(s),
    metadata: projectSnapshotMetadata(s),
    createdAt: new Date(s.createdAt),
    updatedAt: new Date(s.updatedAt),
    claimedAt: s.claimedAt ? new Date(s.claimedAt) : null,
    completedAt: s.completedAt ? new Date(s.completedAt) : null,
    closedAt: s.closedAt ? new Date(s.closedAt) : null,
    task: toTaskSummary(s),
    waiting: toWaitingSummary(s),
    ...(approval ? { approval } : {}),
    ...(delivery ? { delivery } : {}),
    ...(analysis ? { analysis } : {}),
    ...(s.mandate ? { mandate: s.mandate } : {}),
    ...(execution ? { execution } : {}),
    ...(s.effects ? { effects: s.effects } : {}),
    ...(s.effectReceipts ? { effectReceipts: s.effectReceipts } : {}),
  };
}

function isoDate(value: Date | string): string {
  return typeof value === 'string' ? value : value.toISOString();
}

/** service 内存型的 Date 在 HTTP 边界归一为 contract 的 ISO wire 形状。 */
export function toWorkUnitWire(wu: WorkUnitData): WorkUnit {
  return {
    ...wu,
    timeoutAt: wu.timeoutAt === null ? null : isoDate(wu.timeoutAt),
    createdAt: isoDate(wu.createdAt),
    updatedAt: isoDate(wu.updatedAt),
    claimedAt: wu.claimedAt === null ? null : isoDate(wu.claimedAt),
    completedAt: wu.completedAt === null ? null : isoDate(wu.completedAt),
  };
}

function inputToSnapshot(
  id: string,
  input: CreateWorkUnitInput,
  now: Date,
): WorkUnitSnapshot {
  const isoNow = now.toISOString();
  return {
    id,
    parentId: input.parentId ?? null,
    type: input.type ?? 'task',
    scope: input.scope,
    ...createAssignmentFields(input),
    // #126（T4）：扩范围类型（feature/task/spec）未显式给 status 时默认落 pending（待确认人闸）
    status: resolveInitialStatus(input.type ?? 'task', input.status),
    failureType: input.failureType ?? null,
    retryCount: input.retryCount ?? 0,
    timeoutAt: input.timeoutAt?.toISOString() ?? null,
    channelId: input.channelId ?? null,
    projectPath: input.projectPath ?? null,
    reqId: input.reqId ?? null,
    metadata: input.metadata ? JSON.stringify(input.metadata) : null,
    mandate: issueMandate({
      workUnitId: id,
      reqId: input.reqId,
      metadata: input.metadata ?? {},
      authorization: input.authorization,
      parentMandate: input.parentMandate,
      now,
    }),
    createdAt: isoNow,
    updatedAt: isoNow,
    claimedAt: null,
    completedAt: input.completedAt?.toISOString() ?? null,
  };
}

function patchSnapshot(
  existing: WorkUnitSnapshot,
  input: UpdateWorkUnitInput,
  now: Date,
): WorkUnitSnapshot {
  const isoNow = now.toISOString();
  const base = input.metadata !== undefined ? replaceLegacyMetadataOnSnapshot(existing, input.metadata) : existing;
  return {
    ...base,
    type: input.type ?? existing.type,
    scope: input.scope ?? existing.scope,
    ...(updateAssignmentFields(existing, input) ?? {}),
    channelId: input.channelId !== undefined ? input.channelId : existing.channelId,
    parentId: input.parentId !== undefined ? input.parentId : existing.parentId,
    projectPath: input.projectPath !== undefined ? input.projectPath : existing.projectPath,
    reqId: input.reqId !== undefined ? input.reqId : existing.reqId ?? null,
    failureType: input.failureType !== undefined ? input.failureType : existing.failureType,
    retryCount: input.retryCount ?? existing.retryCount,
    timeoutAt: input.timeoutAt !== undefined ? input.timeoutAt?.toISOString() ?? null : existing.timeoutAt,
    completedAt: input.completedAt !== undefined ? input.completedAt?.toISOString() ?? null : existing.completedAt,
    updatedAt: isoNow,
  };
}

interface WorkUnitMessageLinker {
  linkWorkUnit(messageId: string, workUnitId: string, channelId?: string): Promise<unknown>;
}

/** 队列认领失败码（与 WorkQueue 对外契约同口径）。 */
export type WorkUnitClaimFailCode =
  | 'NOT_CLAIMABLE'
  | 'ALREADY_CLAIMED'
  | 'WORK_QUEUE_FULL'
  | 'ASSIGNEE_MISMATCH'
  | 'VERSION_CONFLICT';

export interface ClaimForQueueInput {
  workUnitId: string;
  instanceId: string;
  roleId: string;
  expectedUpdatedAt?: string;
}

export type ClaimForQueueResult =
  | { ok: true; workUnit: WorkUnitSnapshot }
  | { ok: false; code: WorkUnitClaimFailCode; message: string };

/** Repository 用例面：持久化 CRUD、认领与生命周期段所需的领域事件原语。 */
export interface WorkUnitRepository {
  create(input: CreateWorkUnitInput): Promise<WorkUnitData>;
  createGuarded(input: CreateWorkUnitInput, guard: (snapshots: WorkUnitSnapshot[]) => boolean): Promise<WorkUnitData | null>;
  createFromMessage(messageId: string, options?: { type?: string; metadata?: WorkUnitMetadata; channelId?: string; authorization?: MandateAuthorization }): Promise<WorkUnitData>;
  update(id: string, input: UpdateWorkUnitInput): Promise<WorkUnitData>;
  updateMetadata(id: string, patch: WorkUnitMetadata): Promise<WorkUnitData | null>;
  delete(id: string, opts?: { reason?: string }): Promise<void>;
  claim(id: string, agentId: string): Promise<WorkUnitData>;
  claimForQueue(input: ClaimForQueueInput): Promise<ClaimForQueueResult>;
  unclaim(id: string): Promise<WorkUnitData>;
  aggregateParentStatus(childId: string): Promise<void>;
}

/** Lifecycle 实际依赖的三个 Repository 原语；不继承完整 CRUD 用例面。 */
export interface WorkUnitLifecycleRepository {
  aggregateParentStatus(childId: string): Promise<void>;
  expandRoutingHead(parent: WorkUnitData): Promise<void>;
  publishStatusChanged(snapshot: WorkUnitSnapshot, previousStatus?: string): Promise<void>;
}

class QueueClaimRejectedError extends Error {
  constructor(readonly code: 'NOT_CLAIMABLE' | 'ASSIGNEE_MISMATCH', message: string) {
    super(message);
    this.name = 'QueueClaimRejectedError';
  }
}

export class WorkUnitCrudService implements WorkUnitRepository, WorkUnitLifecycleRepository {
  private readonly fileStore: FileStore;
  private readonly workUnitStore: WorkUnitStore;
  private readonly metadataRepository: WorkUnitMetadataRepository;
  private readonly commands: RunCommandHandler;
  private readonly messageService?: WorkUnitMessageLinker;

  constructor(
    fileStore?: FileStore,
    messageService?: WorkUnitMessageLinker,
    workUnitStore: WorkUnitStore = getWorkUnitStore(),
  ) {
    this.fileStore = fileStore ?? getStore();
    this.workUnitStore = workUnitStore;
    this.metadataRepository = new WorkUnitMetadataRepository(workUnitStore);
    this.commands = getRunCommandHandler(workUnitStore);
    // #333：关联 WU 经 message 端口走 ChannelMessageService 统一更新路径。
    this.messageService = messageService;
  }

  private getMessageService(): Promise<WorkUnitMessageLinker> {
    if (this.messageService) return Promise.resolve(this.messageService);
    return Promise.resolve({
      linkWorkUnit: async (messageId, workUnitId, channelId) => (await workUnitPort('message')).linkWorkUnit({
        fileStore: this.fileStore, messageId, workUnitId, channelId: channelId!,
      }),
    });
  }

  /**
   * #402 归因传播：带 parentId 的建单，显式 metadata 未带归因戳（pmoId）时
   * 从父 WU 继承。
   * 创建期一次性落档语义不变——只在建单瞬间补齐可推导归属，此后不再改写；
   * 显式传入优先，父缺失/无戳则不动（无归属 WU 合法存在，不伪造）。
   */
  private async inheritParentPmoId(input: CreateWorkUnitInput): Promise<CreateWorkUnitInput> {
    if (!input.parentId) return input;
    const parent = (await this.workUnitStore.getIndex({ id: input.parentId }))[0];
    if (parent && !parent.mandate) throw new Error('Mandate authorization required for legacy parent');
    const stamp = parseWuPmoId(input.metadata ? JSON.stringify(input.metadata) : null)
      ?? (parent ? parseWuPmoId(parent.metadata) : null);
    return {
      ...input,
      parentMandate: parent?.mandate,
      ...(stamp ? { metadata: { ...input.metadata, pmoId: stamp } } : {}),
    };
  }

  /**
   * Create a new WorkUnit.
   */
  async create(input: CreateWorkUnitInput): Promise<WorkUnitData> {
    input = await this.inheritParentPmoId(input);
    const id = randomUUID();
    const now = new Date();
    const snapshot = inputToSnapshot(id, input, now);

    // M3：在 workunits flock 内经 RunStateStore 单文件原子提交 state.json
    const event: WorkUnitEvent = {
      type: 'created',
      wuId: id,
      timestamp: now.toISOString(),
      data: snapshot as unknown as Record<string, unknown>,
    };
    await this.commands.execute({
      type: 'create', runId: id,
      commit: store => store.commitSnapshot(event, snapshot),
    });

    // Publish event for EVENT trigger consumers (AgentLoop, etc.)
    await this.publishCreated(snapshot);

    const parentWu = snapshotToData(snapshot);

    // #464：pending = 待确认人闸——落闸即频道出声（此前唯一入口是 WU 列表统计 chip，
    // 角色不动工用户无感知）。milestone 形态：atHuman 响铃 + #468 行动中心通知双写，
    // 与状态派生的 confirm 段（action-center）同源不重复（事件持久面 + 状态派生面各司其职）。
    if (parentWu.status === 'pending' && parentWu.channelId) {
      await postWuSystemMessage(
        parentWu,
        `新工单「${parentWu.scope.slice(0, 50)}」已进入待确认（人闸）——在工单列表/详情点「确认」后才会派工`,
        { milestone: true, fileStore: this.fileStore },
      ).catch(err =>
        logger.warn('[WorkUnit] pending gate notice failed (non-blocking)', {
          workUnitId: parentWu.id,
          error: String(err),
        }),
      );
    }

    // #466: 频道工单路由展开（吞并 AC-6.3 defaultPipeline；D10: 只展开第一跳，后续靠 agent DELEGATE）
    // #126（T4）：feature 落 pending（待确认人闸）时不展开——确认（pending→unassigned）
    // 时由 transitionStatus 补展开，避免未确认需求先烧 token。
    if (input.type === 'feature' && input.channelId && parentWu.status === 'unassigned') {
      await this.expandRoutingHead(parentWu).catch(err =>
        logger.warn('[WorkUnit] routing expansion failed (non-blocking)', {
          parentId: parentWu.id,
          error: String(err),
        }),
      );
    }

    return parentWu;
  }

  /**
   * #170（决策 #65-2）：锁内 check-then-create 建单——guard 在 workunits flock 内对
   * 最新 index 复查，通过才落 created 事件 + 索引快照（并发下同守卫建单只有一个成功）。
   * 供 ReviewDispatcher 的同父唯一性建单使用；不做默认管线展开（guard 型调用方非 feature 链头）。
   * @returns 建单成功返回 WorkUnitData；guard 拒绝返回 null（未落任何数据）
   */
  async createGuarded(
    input: CreateWorkUnitInput,
    guard: (snapshots: WorkUnitSnapshot[]) => boolean,
  ): Promise<WorkUnitData | null> {
    input = await this.inheritParentPmoId(input);
    const id = randomUUID();
    const now = new Date();
    const snapshot = inputToSnapshot(id, input, now);

    const created = await this.commands.execute({
      type: 'create', runId: id,
      commit: store => store.createSnapshotGuarded(snapshot, guard),
    });
    if (!created) return null;

    await this.publishCreated(snapshot);
    return snapshotToData(snapshot);
  }

  /**
   * #318（SSE 负载深化 additive，ADR D2）：事件负载附 claimable 标记，口径与 GET / 列表路由一致——
   * unassigned 且无未了结依赖才 true；其余状态恒 false 且不读 index。前端列表据此负载直更「被阻塞」徽标。
   */
  private async resolveEventClaimable(snapshot: WorkUnitSnapshot): Promise<boolean> {
    if (snapshot.status !== 'unassigned') return false;
    if (parseBlockedBy(projectSnapshotMetadata(snapshot)).length === 0) return true;
    const statusById = buildStatusById((await this.workUnitStore.querySummaries()).items);
    return resolveClaimable(snapshot, statusById);
  }

  /** workunit.created 经 state outbox 提交后投递（best-effort，不阻断主流程；create/createGuarded 共用） */
  private async publishCreated(snapshot: WorkUnitSnapshot): Promise<void> {
    try {
      await dispatchRunOutbox(snapshot.id, this.workUnitStore);
    } catch (err) {
      logger.warn('[WorkUnit] Failed to publish workunit.created (non-blocking)', {
        workUnitId: snapshot.id,
        error: String(err),
      });
    }
  }

  /**
   * #466（吞并 AC-6.3 + D10）：展开频道工单路由的第一跳。
   * 仅 type='feature' 父 WU 触发；routing.implement 配置的角色作为链头子 WU 指名人，
   * 后续跳由 agent DELEGATE 协议接管（不全链路代码展开）。
   * 未配置 implement 档 → 不展开（父单留池涌现）；
   * 配置了但角色 inactive/被移出频道 → 不展开（回池涌现）+ 频道出声提醒（票体回退语义）。
   * #126（T4）：幂等——父单已有任何子单则跳过（create 与确认后补展开两处调用点）。
   */
  async expandRoutingHead(parent: WorkUnitData): Promise<void> {
    // #477：路由解析经 message 端口；出声通道/时机留本点。
    const { resolution: routing, notice } = await (await workUnitPort('message')).resolveRouting({
      fileStore: this.fileStore,
      channelId: parent.channelId!,
      stage: 'implement',
      // #464：未配置也要出声；文案保持原样。
      notConfiguredText: '工单路由提示：本频道未配置「执行」阶段路由，本单已回池涌现（频道成员自动认领）——如需固定角色派工请到频道设置配置路由表，或手动拆单',
    });
    if (!routing.profileId) {
      if (routing.fallback) {
        logger.warn('[WorkUnit] routing.implement 配置不可用，回池涌现', {
          parentId: parent.id,
          fallback: routing.fallback,
          profileName: routing.profileName,
        });
      }
      if (notice) {
        await postWuSystemMessage(parent, notice, {
          fileStore: this.fileStore,
        }).catch(err =>
          logger.warn('[WorkUnit] routing notice failed (non-blocking)', {
            parentId: parent.id,
            error: String(err),
          }),
        );
      }
      return;
    }

    const existing = await this.workUnitStore.querySummaries({ parentId: parent.id });
    if (existing.total > 0) return;

    const firstProfile = await (await workUnitPort('agentProfiles')).get(routing.profileId);
    if (!firstProfile) return; // 解析与建单间的竞态（角色刚被删）——按不展开处理

    const childMeta: WorkUnitMetadata = {
      collab: {
        rootId: parent.id,
        depth: 1,
        chain: [firstProfile.id],
        delegatedBy: { profileId: assignedRoleId(parent) ?? '', workUnitId: parent.id },
        delegationCount: 0,
      },
    };

    // 递归 create：子 WU type=阶段名（profile.acceptedTypes[0]，缺省 'task'；原为角色名，决策 10 语义清理）。
    // type 非 'feature'，不会再次触发展开
    await this.create({
      type: firstProfile.acceptedTypes?.[0] ?? 'task',
      scope: parent.scope,
      assigneeId: firstProfile.id,
      status: 'unassigned',
      channelId: parent.channelId,
      parentId: parent.id,
      reqId: parent.reqId ?? null,
      metadata: childMeta,
    });
  }

  /**
   * Convert a ChannelMessage to a WorkUnit (emergence path).
   * Links the source message to the new WorkUnit via workUnitId.
   * #524 P1-1（#514 定案）：options.channelId 由上游路由透传 → 按频道直查，
   * 消灭最后一个全频道扫描反查；缺省保留扇出兼容（无频道上下文的冷调用）。
   * @throws Error if message not found or already converted
   */
  async createFromMessage(
    messageId: string,
    options?: { type?: string; metadata?: WorkUnitMetadata; channelId?: string; authorization?: MandateAuthorization },
  ): Promise<WorkUnitData> {
    const found = await (await workUnitPort('message')).getMessageById({
      fileStore: this.fileStore, messageId, channelId: options?.channelId,
    });
    if (!found) throw new Error(`Message ${messageId} not found`);
    if (found.message.workUnitId) throw new Error(`Message already linked to WorkUnit ${found.message.workUnitId}`);

    const wu = await this.create({
      scope: found.message.content.slice(0, 500),
      type: options?.type ?? 'task',
      channelId: found.channelId,
      authorization: options?.authorization,
      metadata: {
        ...options?.metadata,
        sourceMessageId: messageId,
        creationMode: 'from-message',
      },
    });

    // Link message to WorkUnit —— #333：经 ChannelMessageService 统一更新路径
    // （append 新版保留原 createdAt，自带 eventBus + SSE channel.message_updated 双发）
    await (await this.getMessageService()).linkWorkUnit(messageId, wu.id, found.channelId);

    return wu;
  }

  /**
   * Update a WorkUnit.
   */
  async update(id: string, input: UpdateWorkUnitInput): Promise<WorkUnitData> {
    if (input.metadata !== undefined) assertNoDomainMetadataKeys(input.metadata, 'update');
    const existing = (await this.workUnitStore.getIndex({ id }))[0];
    if (!existing) throw new Error(`WorkUnit not found: ${id}`);

    const now = new Date();
    const updated = patchSnapshot(existing, input, now);

    // M3：在 workunits flock 内经 RunStateStore 单文件原子提交 state.json
    const event: WorkUnitEvent = {
      type: 'updated',
      wuId: id,
      timestamp: now.toISOString(),
      data: updated as unknown as Record<string, unknown>,
    };
    await this.commands.execute({
      type: 'update', runId: id,
      commit: store => store.commitSnapshot(event, updated),
    });

    return snapshotToData(updated);
  }

  /**
   * metadata 增量合并语义口（#554，ADR 2026-09-15 决策 1/6）：patch 浅并入既有
   * metadata——既有键保留、同名键被 patch 覆盖、undefined 值键序列化时丢弃（清除语义）。
   * 委托 WorkUnitMetadataRepository 锁内原语（基于锁内最新值求值，消读-改-写竞态）；
   * 业务模块不直摸该原语。不动状态机/业务守卫，updatedAt 沿用原语缺省刷新。
   * @returns 更新后的 WorkUnitData；WU 不存在返回 null（不抛错，与 FileStore 原语同口径，
   *          与 update() 的抛错口径不同——批量/标记类调用方按忽略语义处理）
   */
  /**
   * @deprecated legacy 兼容写口（浅并入开放 metadata）；新生产代码必须使用命名语义命令
   * （WaitingGate / ExecutionJournal / WorkUnitReviewService / EffectService / DerivationLedger）。
   */
  async updateMetadata(id: string, patch: WorkUnitMetadata): Promise<WorkUnitData | null> {
    assertNoDomainMetadataKeys(patch, 'updateMetadata');
    const updated = await this.metadataRepository.patch(id, patch);
    return updated ? snapshotToData(updated) : null;
  }

  /**
   * Delete a WorkUnit.
   * #538（ADR 2026-09-15 决策 3/4/5）：墓碑事件行（closed + deleted:true）由本方法
   * 单点构造，调用方不自拼；reason 可选落墓碑（GC/TTL 死因留痕）。删除后发
   * workunit:removed（负载 id + channelId，经 SSE 桥转发前端删行）——只走事件流，
   * 不进频道出声（数据卫生非对账修复）。
   */
  async delete(id: string, opts?: { reason?: string }): Promise<void> {
    const existing = (await this.workUnitStore.getIndex({ id }))[0];
    if (!existing) throw new Error(`WorkUnit not found: ${id}`);

    const now = new Date();

    // #170（决策 #65-3）：删除墓碑事件 + 索引移除同锁成对——
    // data.deleted=true 墓碑让 rebuildIndex/reconcileIndex 不复活已删 WU
    const event: WorkUnitEvent = {
      type: 'closed',
      wuId: id,
      timestamp: now.toISOString(),
      data: { deleted: true, ...(opts?.reason ? { reason: opts.reason } : {}) },
    };
    await this.commands.execute({
      type: 'delete', runId: id,
      commit: store => store.commitRemoval(event, id),
    });

    // best-effort：删除出声失败只记日志（同 publishStatusChanged 口径）
    try {
      eventBus.publish('workunit:removed', { id, channelId: existing.channelId ?? null });
    } catch (err) {
      logger.warn('[WorkUnit] Failed to publish workunit:removed (non-blocking)', {
        workUnitId: id,
        error: String(err),
      });
    }
  }

  /**
   * Check if the WorkUnit's files overlap with any active WorkUnit's files.
   * Files stored in metadata.files (string[]).
   * @returns array of conflicting WorkUnit IDs (empty if no conflict)
   */
  private async checkFileConflicts(id: string, metadataRaw: string | null): Promise<string[]> {
    if (!metadataRaw) return [];
    let meta: WorkUnitMetadata;
    try {
      meta = JSON.parse(metadataRaw) as WorkUnitMetadata;
    } catch {
      // 元数据损坏按无文件列表处理，不阻断 claim
      return [];
    }
    const files = meta.files;
    if (!files || !Array.isArray(files) || files.length === 0) return [];

    const fileSet = new Set(files);
    // B6：一次有界摘要查询，内存过滤 active/in_review 两状态（不重组历史）
    const { items: snapshots } = await this.workUnitStore.querySummaries({ statuses: ['active', 'in_review'] });
    const activeWorkUnits = snapshots.filter(s => s.id !== id);

    const conflicts: string[] = [];
    for (const wu of activeWorkUnits) {
      if (!wu.metadata) continue;
      const wuMeta: WorkUnitMetadata = JSON.parse(wu.metadata);
      const wuFiles = wuMeta.files;
      if (!Array.isArray(wuFiles)) continue;
      const hasOverlap = wuFiles.some(f => fileSet.has(f));
      if (hasOverlap) conflicts.push(wu.id);
    }
    return conflicts;
  }

  private async channelMemberRoles(channelId: string | null): Promise<readonly string[] | null> {
    if (!channelId) return null;
    try {
      const channels = await workUnitPort('channel');
      const channel = await channels.get(channelId);
      const raw = channel?.members;
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string')
        : null;
    } catch {
      // 频道端口未装配/查询失败按开放处理（与 claimableView 频道缺省口径一致）。
      return null;
    }
  }

  /**
   * 队列认领语义口：物理写只经（命名命令）claim 提交，完整保留 mandate 校验、file conflict 检查、
   * claimAssignment 归属写入、5min 租约与 status_changed 发布；锁内 guard 再校验陈旧/频道/身份防竞态。
   */
  async claimForQueue(input: ClaimForQueueInput): Promise<ClaimForQueueResult> {
    const { workUnitId, instanceId, roleId, expectedUpdatedAt } = input;
    const wuToClaim = (await this.workUnitStore.getIndex({ id: workUnitId }))[0];
    if (!wuToClaim) {
      return { ok: false, code: 'NOT_CLAIMABLE', message: `WorkUnit ${workUnitId} not found` };
    }
    assertExecutionMandate(wuToClaim);
    const conflicts = await this.checkFileConflicts(workUnitId, wuToClaim.metadata);
    if (conflicts.length > 0) {
      throw new Error(`File conflict with WorkUnit(s): ${conflicts.join(', ')}`);
    }
    if (expectedUpdatedAt !== undefined && wuToClaim.updatedAt !== expectedUpdatedAt) {
      return { ok: false, code: 'VERSION_CONFLICT', message: 'WorkUnit updatedAt changed' };
    }
    if (wuToClaim.status !== 'unassigned') {
      return {
        ok: false,
        code: wuToClaim.status === 'active' ? 'ALREADY_CLAIMED' : 'NOT_CLAIMABLE',
        message: `WorkUnit ${workUnitId} status is ${wuToClaim.status}`,
      };
    }
    if (!allowsClaimBy(wuToClaim, { claimantId: instanceId, roleId })) {
      return { ok: false, code: 'ASSIGNEE_MISMATCH', message: 'WorkUnit is designated to another role' };
    }
    const channelMembers = hasDesignatedRole(wuToClaim) ? null : await this.channelMemberRoles(wuToClaim.channelId);
    if (!hasDesignatedRole(wuToClaim) && channelMembers !== null && !channelMembers.includes(roleId)) {
      return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit channel excludes this role' };
    }
    if (isStaleClaimSleep(wuToClaim.updatedAt, Date.now())) {
      return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit is stale' };
    }
    const all = (await this.workUnitStore.querySummaries()).items;
    if (hasUnfinishedDeps(wuToClaim.metadata, buildStatusById(all))) {
      return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit has unfinished dependencies' };
    }

    let claimed = false;
    try {
      claimed = await this.commands.execute({
        type: 'claim', runId: workUnitId,
        commit: store => store.claimWorkUnit(workUnitId, instanceId, {
          assignment: claimAssignment({ roleId, instanceId }),
          timeoutAt: new Date(Date.now() + WU_LEASE_TTL_MS).toISOString(),
          ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
          guard: (snapshot) => {
            assertExecutionMandate(snapshot);
            if (!allowsClaimBy(snapshot, { claimantId: instanceId, roleId })) {
              throw new QueueClaimRejectedError('ASSIGNEE_MISMATCH', 'WorkUnit is designated to another role');
            }
            if (!hasDesignatedRole(snapshot) && channelMembers !== null
              && !channelMembers.includes(roleId)) {
              throw new QueueClaimRejectedError('NOT_CLAIMABLE', 'WorkUnit channel excludes this role');
            }
            if (isStaleClaimSleep(snapshot.updatedAt, Date.now())) {
              throw new QueueClaimRejectedError('NOT_CLAIMABLE', 'WorkUnit is stale');
            }
          },
        }),
      });
    } catch (error) {
      if (error instanceof WorkQueueFullError) {
        return { ok: false, code: 'WORK_QUEUE_FULL', message: error.message };
      }
      if (error instanceof WorkUnitSnapshotConflictError) {
        return { ok: false, code: 'VERSION_CONFLICT', message: error.message };
      }
      if (error instanceof QueueClaimRejectedError) {
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }
    if (!claimed) {
      const latest = (await this.workUnitStore.getIndex({ id: workUnitId }))[0];
      if (!latest) return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit disappeared' };
      if (expectedUpdatedAt !== undefined && latest.updatedAt !== expectedUpdatedAt) {
        return { ok: false, code: 'VERSION_CONFLICT', message: 'WorkUnit updatedAt changed' };
      }
      if (latest.status !== 'unassigned') {
        return {
          ok: false,
          code: latest.status === 'active' ? 'ALREADY_CLAIMED' : 'NOT_CLAIMABLE',
          message: `WorkUnit ${workUnitId} status is ${latest.status}`,
        };
      }
      if (!allowsClaimBy(latest, { claimantId: instanceId, roleId })) {
        return { ok: false, code: 'ASSIGNEE_MISMATCH', message: 'WorkUnit is designated to another role' };
      }
      if (isStaleClaimSleep(latest.updatedAt, Date.now())) {
        return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit is stale' };
      }
      return { ok: false, code: 'NOT_CLAIMABLE', message: 'Claim lost CAS race' };
    }
    const wu = (await this.workUnitStore.getIndex({ id: workUnitId }))[0];
    if (!wu) return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit disappeared' };
    await this.publishStatusChanged(wu);
    return { ok: true, workUnit: wu };
  }

  /**
   * Claim a WorkUnit（flock 悲观互斥锁，mkdir 原子目录跨进程互斥；非乐观锁——
   * 无版本号/读后再验，冲突在锁内以 status!=='unassigned' 拒绝）。
   * B6 指名校验：WU assigneeId 非空（mention 指名=profile id / 显式指派）时，
   * 只许同 id 认领方或该 profile 的运行实例（经 roleId 匹配）认领，其余抛
   * 'Claim failed: already assigned to …'（沿用既有错误前缀 → REST 409 CLAIM_FAILED）。
   * 锁外预检给出明确文案，fileStore.claimWorkUnit 锁内同判据兜底竞态窗口；
   * 涌现认领（assigneeId 空）路径不受影响。
   * 决策 7: skill 匹配/注入在 agent-loop step 时进行，claim 不再触发 skill 加载。
   * @throws Error if claim fails (already claimed or invalid state)
   */
  async claim(id: string, agentId: string): Promise<WorkUnitData> {
    logger.info(`[WorkUnit] Claiming WorkUnit: ${id} by agent ${agentId}`);

    // Read current state
    const wuToClaim = (await this.workUnitStore.getIndex({ id }))[0];
    if (!wuToClaim) throw new Error('WorkUnit not found');
    assertExecutionMandate(wuToClaim);

    // File conflict check before claiming
    const conflicts = await this.checkFileConflicts(id, wuToClaim.metadata);
    if (conflicts.length > 0) {
      throw new Error(`File conflict with WorkUnit(s): ${conflicts.join(', ')}`);
    }

    // M5-1：认领方是运行实例时取其实例 roleId，分别落角色归属与实例归属；
    // 人工 REST 认领 agentId=用户 id，getState 落空 → 只写角色别名，不伪造实例归属。
    const claimantState = await (await workUnitPort('agentStates')).get(agentId);
    const assignment = claimAssignmentForClaimant({
      claimantId: agentId,
      isInstance: claimantState !== null,
      instanceRoleId: claimantState?.roleId ?? null,
    });

    // B6 指名预检统一走 assignment-identity：只看角色归属，不因实例字段拒绝
    if (!allowsClaimBy(wuToClaim, { claimantId: agentId, roleId: assignment.assigneeRoleId })) {
      throw new Error(`Claim failed: already assigned to ${assignedRoleId(wuToClaim) ?? wuToClaim.assigneeId}`);
    }

    // Use flock-based claim
    // 决策 7: skill 匹配已从 claim 挪到 agent-loop step 时（消竞态、吃到 skill 库最新版），
    // claim 不再做 skill 自动加载/落盘。
    // #178（#63 决议 1）：租约制 —— 认领即写固定 5min 租约 timeoutAt（workunit-timeout
    // 扫描的判定字段；已有列值/显式 metadata 值一律刷新，租约语义下认领即发新租约）。
    // 持有期间由 loop 30s 心跳经 refreshWorkUnitLease 推前（agents/loop/lease-heartbeat）。
    // 2026-09 性能治理：timeoutAt 随 claim 锁内一次写入，不再二次 flock + updated 事件。
    const timeoutAt = new Date(Date.now() + WU_LEASE_TTL_MS);
    const claimed = await this.commands.execute({
      type: 'claim', runId: id,
      commit: store => store.claimWorkUnit(id, agentId, {
        assignment,
        timeoutAt: timeoutAt.toISOString(),
        guard: assertExecutionMandate,
      }),
    });
    if (!claimed) {
      throw new Error('Claim failed');
    }

    // Re-read after claim
    const wu = (await this.workUnitStore.getIndex({ id }))[0];
    if (!wu) throw new Error('WorkUnit not found');

    // 认领即状态变化（unassigned → active）：补发 status_changed（WU 列表实时刷新/接力订阅消费）
    await this.publishStatusChanged(wu);
    return snapshotToData(wu);
  }

  /**
   * Unclaim a WorkUnit. Resets to unassigned state.
   */
  async unclaim(id: string): Promise<WorkUnitData> {
    const existing = (await this.workUnitStore.getIndex({ id }))[0];
    if (!existing) throw new Error(`WorkUnit not found: ${id}`);

    const now = new Date();
    const updated: WorkUnitSnapshot = {
      ...existing,
      ...cancelUnresolvedAssignments(existing, now.toISOString()),
      ...clearedAssignment(),
      status: 'unassigned',
      claimedAt: null,
      updatedAt: now.toISOString(),
    };

    const event: WorkUnitEvent = {
      type: 'updated',
      wuId: id,
      timestamp: now.toISOString(),
      data: updated as unknown as Record<string, unknown>,
    };
    await this.commands.execute({
      type: 'claim', runId: id,
      commit: store => store.commitSnapshot(event, updated),
    });

    // 释放回池（→ unassigned）同样发 status_changed（列表实时刷新/重新派工可见）
    await this.publishStatusChanged(updated);

    return snapshotToData(updated);
  }

  /**
   * 发布 workunit.status_changed（best-effort，不阻断主流程）。
   * REQ 需求状态汇总（vision §5.3）等订阅方消费。
   * #318：负载附 claimable（additive，见 resolveEventClaimable）。
   */
  async publishStatusChanged(snapshot: WorkUnitSnapshot, previousStatus?: string): Promise<void> {
    try {
      const pending = (await this.workUnitStore.runStates.read(snapshot.id))?.outbox.some(entry => !entry.processedAt);
      if (pending) {
        await dispatchRunOutbox(snapshot.id, this.workUnitStore);
        return;
      }
      const claimable = await this.resolveEventClaimable(snapshot);
      eventBus.publish('workunit.status_changed', {
        workunit: { ...snapshotToData(snapshot), claimable },
        ...(previousStatus !== undefined ? { previousStatus } : {}),
      });
    } catch (err) {
      logger.warn('[WorkUnit] Failed to publish workunit.status_changed (non-blocking)', {
        workUnitId: snapshot.id,
        error: String(err),
      });
    }
  }

  /**
   * Compute aggregated parent status from children statuses.
   * Returns null if no change needed.
   */
  private computeAggregatedStatus(statuses: string[]): string | null {
    if (statuses.every(s => s === 'unassigned')) return 'unassigned';
    if (statuses.some(s => s === 'blocked')) return 'blocked';
    if (statuses.some(s => s === 'active')) return 'active';
    if (statuses.every(s => s === 'done' || s === 'closed') && statuses.some(s => s === 'done')) return 'in_review';
    if (statuses.every(s => s === 'closed')) return 'closed';
    return null;
  }

  /**
   * Cascade: aggregate parent WorkUnit status from children.
   * Called after a child's status changes.
   *
   * Aggregation rules (ordered):
   *  - All children unassigned → parent unassigned
   *  - Any child blocked → parent blocked
   *  - Any child active → parent active
   *  - All done/closed (≥1 done) → parent in_review
   *  - All closed → parent closed
   *
   * Only applies to organizational parents (children exist).
   * Skips if parent doesn't exist.
   */
  async aggregateParentStatus(childId: string): Promise<void> {
    const { items: snapshots } = await this.workUnitStore.querySummaries();
    const child = snapshots.find(s => s.id === childId);
    if (!child?.parentId) return;

    // Re-read children right before update to avoid stale overwrites
    const siblings = snapshots.filter(s => s.parentId === child.parentId);
    if (siblings.length === 0) return;

    const newStatus = this.computeAggregatedStatus(siblings.map(s => s.status));
    if (!newStatus) return;

    const parentSummary = snapshots.find(s => s.id === child.parentId);
    if (!parentSummary || parentSummary.status === newStatus) return;
    const parent = (await this.workUnitStore.getIndex({ id: parentSummary.id }))[0];
    if (!parent || parent.status !== parentSummary.status) return;

    // #126（T4）：pending = 待确认人闸，只能人工确认（pending→unassigned）解除，
    // 子单聚合不覆盖（否则子单 active 会顶掉人闸）。
    if (parent.status === 'pending') return;

    // State ordering guard: don't overwrite a parent that's already at a "later" state.
    const ORDER: Record<string, number> = { unassigned: 0, active: 1, blocked: 2, in_review: 3, done: 4, closed: 5 };
    if ((ORDER[parent.status] ?? 0) >= (ORDER[newStatus] ?? 0)) return;

    const now = new Date().toISOString();
    const updatedParent: WorkUnitSnapshot = {
      ...parent,
      status: newStatus,
      updatedAt: now,
    };

    const event: WorkUnitEvent = {
      type: 'updated',
      wuId: child.parentId,
      timestamp: now,
      data: updatedParent as unknown as Record<string, unknown>,
    };
    await this.commands.execute({
      type: 'transition', runId: updatedParent.id,
      commit: store => store.commitSnapshot(event, updatedParent),
    });

    // 聚合翻状态同样发 status_changed（列表实时刷新/评审触发消费，与 unclaim 等路径同口径）
    await this.publishStatusChanged(updatedParent);

    logger.info('[WorkUnit] Parent status aggregated', {
      parentId: child.parentId,
      newStatus,
      childCount: siblings.length,
    });
  }

}
