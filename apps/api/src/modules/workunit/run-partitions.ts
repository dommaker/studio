import type { WuAttestations } from '@dommaker/studio-shared';
import type { WorkUnitSnapshot } from './persistence-types.js';
import type { WorkUnitMetadata } from './workunit.types.js';
import { parseWuMetadata } from './wu-metadata.js';

export interface RunTaskState {
  id: string;
  parentId: string | null;
  type: string;
  scope: string;
  status: string;
  assigneeId: string | null;
  assigneeRoleId?: string | null;
  channelId: string | null;
  projectPath: string | null;
  reqId?: string | null;
  title?: string;
  priority?: WorkUnitMetadata['priority'];
  createdBy?: string;
  description?: string;
  constraints?: string;
  context?: WorkUnitMetadata['context'];
  planVersion?: number;
  planReasoning?: string;
  files?: string[];
  blockedBy?: string[];
  ac?: string[];
  workspaceRoot?: string;
  ownershipSource?: string;
  pmoId?: string;
  fogId?: string;
  triggerSource?: string;
  directionPick?: boolean;
  prototype?: boolean;
  inspection?: boolean;
  inspectionScope?: string[];
  fileRefs?: WorkUnitMetadata['fileRefs'];
  collab?: WorkUnitMetadata['collab'];
  excludeAssignee?: string;
  excludeAssignees?: string[];
  unfitRoles?: WorkUnitMetadata['unfitRoles'];
  creationMode?: string;
  sourceMessageId?: string;
  anchorMessageId?: string;
  goalId?: string;
  input?: string;
  output?: string;
  error?: string;
  docUpdateRequest?: WorkUnitMetadata['docUpdateRequest'];
}

export interface RunExecutionState {
  stepCount?: number;
  consecutiveStuck?: number;
  startedAt?: string;
  sessionId?: string;
  cliSessionId?: string;
  sessionCount?: number;
  sessionResumes?: number;
  lastSessionResumed?: boolean;
  progressLog?: WorkUnitMetadata['progressLog'];
  sessionSummary?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBaseBranch?: string;
  worktreeBaseRepo?: string;
  pmoBranch?: string;
  verifyFailCount?: number;
  verifyFailHint?: string;
  diffEmptyCount?: number;
  diffEmptyHint?: string;
  contractArtifactCount?: number;
  contractArtifactHint?: string;
  commitGuardHint?: string;
  childGuardHint?: string;
  processCheckHint?: string;
  _cumulativeTokens?: number;
  tokenBudget?: number;
  planStepAllowance?: number;
  matchedSkills?: string[];
  lastCommitHash?: string;
  noCommitSteps?: number;
  errorType?: string;
  errorDetail?: string;
  errorAt?: string;
  timeoutReleasedAt?: string;
  timeoutReleaseCount?: number;
  manualRelease?: boolean;
  manualReleaseReason?: string;
  staleGuardBlockedAt?: string;
  testWorkUnitGuard?: boolean;
  resumeAfterRetry?: boolean;
  extraRounds?: number;
  freshPrompt?: boolean;
}

export interface RunWaitState {
  waitingForInput?: boolean;
  waitingQuestion?: string;
  waitingSince?: string;
  waitingReminded?: boolean;
  waitingReason?: string;
  pendingReplies?: string[];
  resumeCount?: number;
  blockReason?: string;
  blockedAt?: string;
  ownershipAttempts?: number;
  requirementOverride?: boolean;
  gateReminderTier1At?: string;
  gateReminderTier2At?: string;
  planRulings?: WorkUnitMetadata['planRulings'];
  planDirections?: WorkUnitMetadata['planDirections'];
}

export interface RunApprovalState {
  attestations?: WuAttestations;
  verifyReport?: WorkUnitMetadata['verifyReport'];
  _consecutiveReviewRejections?: number;
  _lastRejectionReason?: string;
  reviewReport?: WorkUnitMetadata['reviewReport'];
  defaultTaskAssigneeId?: string;
  autoConfirmedBy?: string;
  autoConfirmedAt?: string;
  selfReview?: boolean;
  reviewInput?: WorkUnitMetadata['reviewInput'];
  reviewRedispatchAttempts?: number;
}

export interface RunDeliveryState {
  mergeIntent?: WorkUnitMetadata['mergeIntent'];
  mergeReceipt?: WorkUnitMetadata['mergeReceipt'];
  mergeReceiptHistory?: WorkUnitMetadata['mergeReceiptHistory'];
  legacyEvidence?: WorkUnitMetadata['legacyEvidence'];
  legacyRepairOf?: string;
  legacyRepairReason?: string;
  mergedAt?: string;
  mergeCommit?: string;
  mergeCleanedAt?: string;
  mergeConflict?: boolean;
  conflictFiles?: string[];
  mergeResolution?: WorkUnitMetadata['mergeResolution'];
}

export interface RunPartitionMap {
  execution: RunExecutionState;
  wait: RunWaitState;
  approval: RunApprovalState;
  delivery: RunDeliveryState;
}

export type RunPartitionName = keyof RunPartitionMap;

export const EXECUTION_KEYS = [
  'stepCount', 'consecutiveStuck', 'startedAt', 'sessionId', 'cliSessionId', 'sessionCount',
  'sessionResumes', 'lastSessionResumed', 'progressLog', 'sessionSummary', 'worktreePath',
  'worktreeBranch', 'worktreeBaseBranch', 'worktreeBaseRepo', 'pmoBranch', 'verifyFailCount',
  'verifyFailHint', 'diffEmptyCount', 'diffEmptyHint', 'contractArtifactCount', 'contractArtifactHint',
  'commitGuardHint', 'childGuardHint', 'processCheckHint', '_cumulativeTokens', 'tokenBudget',
  'planStepAllowance', 'matchedSkills', 'lastCommitHash', 'noCommitSteps', 'errorType', 'errorDetail',
  'errorAt', 'timeoutReleasedAt', 'timeoutReleaseCount', 'manualRelease', 'manualReleaseReason',
  'staleGuardBlockedAt', 'testWorkUnitGuard', 'resumeAfterRetry', 'extraRounds', 'freshPrompt',
] as const satisfies readonly (keyof RunExecutionState)[];

export const WAIT_KEYS = [
  'waitingForInput', 'waitingQuestion', 'waitingSince', 'waitingReminded', 'waitingReason',
  'pendingReplies', 'resumeCount', 'blockReason', 'blockedAt', 'ownershipAttempts',
  'requirementOverride', 'gateReminderTier1At', 'gateReminderTier2At', 'planRulings', 'planDirections',
] as const satisfies readonly (keyof RunWaitState)[];

export const APPROVAL_KEYS = [
  'attestations', 'verifyReport', '_consecutiveReviewRejections', '_lastRejectionReason',
  'reviewReport', 'defaultTaskAssigneeId', 'autoConfirmedBy', 'autoConfirmedAt', 'selfReview',
  'reviewInput', 'reviewRedispatchAttempts',
] as const satisfies readonly (keyof RunApprovalState)[];

export const DELIVERY_KEYS = [
  'mergeIntent', 'mergeReceipt', 'mergeReceiptHistory', 'legacyEvidence', 'legacyRepairOf',
  'legacyRepairReason', 'mergedAt', 'mergeCommit', 'mergeCleanedAt', 'mergeConflict',
  'conflictFiles', 'mergeResolution',
] as const satisfies readonly (keyof RunDeliveryState)[];

const PARTITION_KEYS: { [K in RunPartitionName]: readonly (keyof RunPartitionMap[K])[] } = {
  execution: EXECUTION_KEYS,
  wait: WAIT_KEYS,
  approval: APPROVAL_KEYS,
  delivery: DELIVERY_KEYS,
};

const OWNED_BY_PARTITION = new Map<string, RunPartitionName>(
  (Object.entries(PARTITION_KEYS) as Array<[RunPartitionName, readonly string[]]>).flatMap(
    ([partition, keys]) => keys.map(key => [key, partition] as const),
  ),
);

export const DOMAIN_METADATA_WRITE_FORBIDDEN = 'DOMAIN_METADATA_WRITE_FORBIDDEN';

/** 开放 metadata 写入口试图写领域状态键时抛出；无论对象字面量、变量、类型断言或别名均 fail-closed。 */
export class WorkUnitDomainMetadataWriteError extends Error {
  readonly code = DOMAIN_METADATA_WRITE_FORBIDDEN;
  constructor(
    readonly entryPoint: 'update' | 'updateMetadata',
    readonly keys: readonly string[],
  ) {
    super(
      `Open metadata ${entryPoint} cannot write domain state keys (${keys.join(', ')}); ` +
      'use named semantic commands (WaitingGate / ExecutionJournal / WorkUnitReviewService / EffectService / DerivationLedger)',
    );
    this.name = 'WorkUnitDomainMetadataWriteError';
  }
}

export function findDomainMetadataKeys(patch: Record<string, unknown>): string[] {
  return Object.keys(patch).filter(key => OWNED_BY_PARTITION.has(key));
}

export function assertNoDomainMetadataKeys(
  patch: Record<string, unknown>,
  entryPoint: 'update' | 'updateMetadata',
): void {
  const keys = findDomainMetadataKeys(patch);
  if (keys.length > 0) throw new WorkUnitDomainMetadataWriteError(entryPoint, keys);
}

function compact<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry;
  }
  return out as T;
}

function pickOwned<K extends RunPartitionName>(
  partition: K,
  source: Record<string, unknown>,
): RunPartitionMap[K] {
  const picked: Record<string, unknown> = {};
  for (const key of PARTITION_KEYS[partition] as readonly string[]) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return compact(picked) as RunPartitionMap[K];
}

function readPartition<K extends RunPartitionName>(snapshot: WorkUnitSnapshot, partition: K): RunPartitionMap[K] {
  const legacy = pickOwned(partition, parseWuMetadata(snapshot.metadata));
  return { ...legacy, ...(snapshot[partition] ?? {}) };
}

export const readRunExecution = (snapshot: WorkUnitSnapshot): RunExecutionState => readPartition(snapshot, 'execution');
export const readRunWait = (snapshot: WorkUnitSnapshot): RunWaitState => readPartition(snapshot, 'wait');
export const readRunApproval = (snapshot: WorkUnitSnapshot): RunApprovalState => readPartition(snapshot, 'approval');
export const readRunDelivery = (snapshot: WorkUnitSnapshot): RunDeliveryState => readPartition(snapshot, 'delivery');

/**
 * 分析域展示事实（opportunities/analysisTasks/analysisTaskDetails/analysisFog/analysisDestination/
 * specTasks/decisionSuggestion）只活在 legacy metadata，无 typed 分区——本读口按白名单键容错拾取，
 * 坏 JSON/空 metadata 回退空对象（与 readPartition 口径一致，不抛出）。
 */
export interface RunAnalysisState {
  opportunities?: WorkUnitMetadata['opportunities'];
  analysisTasks?: string[];
  analysisTaskDetails?: WorkUnitMetadata['analysisTaskDetails'];
  analysisFog?: string[];
  analysisDestination?: string;
  specTasks?: WorkUnitMetadata['specTasks'];
  decisionSuggestion?: string;
}

const ANALYSIS_KEYS = [
  'opportunities', 'analysisTasks', 'analysisTaskDetails', 'analysisFog',
  'analysisDestination', 'specTasks', 'decisionSuggestion',
] as const satisfies readonly (keyof RunAnalysisState)[];

export function readRunAnalysis(snapshot: WorkUnitSnapshot): RunAnalysisState {
  const meta = parseWuMetadata(snapshot.metadata);
  const picked: Record<string, unknown> = {};
  for (const key of ANALYSIS_KEYS) {
    if (meta[key] !== undefined) picked[key] = meta[key];
  }
  return compact(picked) as RunAnalysisState;
}

export function readRunTask(snapshot: WorkUnitSnapshot): RunTaskState {
  const meta = parseWuMetadata(snapshot.metadata);
  const staticFields: Partial<RunTaskState> = {};
  for (const key of [
    'title', 'priority', 'createdBy', 'description', 'constraints', 'context', 'planVersion',
    'planReasoning', 'files', 'blockedBy', 'ac', 'workspaceRoot', 'ownershipSource', 'pmoId',
    'fogId', 'triggerSource', 'directionPick', 'prototype', 'inspection', 'inspectionScope', 'fileRefs',
    'collab', 'excludeAssignee', 'excludeAssignees', 'unfitRoles', 'creationMode', 'sourceMessageId',
    'anchorMessageId', 'goalId', 'input', 'output', 'error', 'docUpdateRequest',
  ] as const) {
    if (meta[key] !== undefined) (staticFields as Record<string, unknown>)[key] = meta[key];
  }
  return {
    ...staticFields,
    id: snapshot.id,
    parentId: snapshot.parentId,
    type: snapshot.type,
    scope: snapshot.scope,
    status: snapshot.status,
    assigneeId: snapshot.assigneeId,
    assigneeRoleId: snapshot.assigneeRoleId,
    channelId: snapshot.channelId,
    projectPath: snapshot.projectPath,
    reqId: snapshot.reqId,
  };
}

export function hasRunPartitions(snapshot: WorkUnitSnapshot): boolean {
  return Boolean(snapshot.execution || snapshot.wait || snapshot.approval || snapshot.delivery);
}

export interface RunMetadataSource {
  metadata: string | null;
  execution?: unknown;
  wait?: unknown;
  approval?: unknown;
  delivery?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** WorkUnitData.execution 是 Assignment 摘要；WorkUnitSnapshot.execution 才是执行簿记分区。 */
function asExecutionPartition(value: unknown): RunExecutionState | undefined {
  if (!isPlainRecord(value) || 'totals' in value || 'assignments' in value) return undefined;
  return value as RunExecutionState;
}

/** 将 typed 分区与剩余 legacy 静态/业务域 metadata 组合成公开 metadata JSON（wire 兼容适配器）。 */
export function projectSnapshotMetadata(snapshot: RunMetadataSource): string | null {
  const execution = asExecutionPartition(snapshot.execution);
  const wait = isPlainRecord(snapshot.wait) ? snapshot.wait as RunWaitState : undefined;
  const approval = isPlainRecord(snapshot.approval) ? snapshot.approval as RunApprovalState : undefined;
  const delivery = isPlainRecord(snapshot.delivery) ? snapshot.delivery as RunDeliveryState : undefined;
  if (!execution && !wait && !approval && !delivery) {
    return snapshot.metadata;
  }
  return JSON.stringify({
    ...parseWuMetadata(snapshot.metadata),
    ...compact(execution ?? {}),
    ...compact(wait ?? {}),
    ...compact(approval ?? {}),
    ...compact(delivery ?? {}),
  });
}

export function parseSnapshotMetadata(snapshot: RunMetadataSource): WorkUnitMetadata {
  return parseWuMetadata(projectSnapshotMetadata(snapshot));
}

function serializeRemainingMetadata(
  originalRaw: string | null,
  source: Record<string, unknown>,
  activePartitions: Partial<RunPartitionMap>,
): string | null {
  const remaining: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !OWNED_BY_PARTITION.has(key)) remaining[key] = value;
  }
  if (Object.keys(remaining).length === 0 && Object.values(activePartitions).every(part => part === undefined)) {
    return originalRaw === null ? null : '{}';
  }
  return JSON.stringify(remaining);
}

/** 写入指定 typed 分区：分区成为该领域字段唯一真源，legacy metadata 中同名键被清除。 */
export function writeRunPartition<K extends RunPartitionName>(
  snapshot: WorkUnitSnapshot,
  partition: K,
  next: RunPartitionMap[K],
): WorkUnitSnapshot {
  const source = parseWuMetadata(snapshot.metadata);
  const compacted = compact(next);
  const active: Partial<RunPartitionMap> = {
    execution: snapshot.execution,
    wait: snapshot.wait,
    approval: snapshot.approval,
    delivery: snapshot.delivery,
    [partition]: compacted,
  };
  return {
    ...snapshot,
    [partition]: compacted,
    metadata: serializeRemainingMetadata(snapshot.metadata, source, active),
  };
}

/**
 * 将一次 metadata 变更拆入对应 typed 分区（undefined = 清除该键），未归类的静态/业务域字段留在 legacy metadata。
 * 用于兼容旧 full-metadata 调用方，同时保证新领域状态落在 typed 分区。
 */
export function applyMetadataToSnapshot(snapshot: WorkUnitSnapshot, patch: Record<string, unknown>): WorkUnitSnapshot {
  const source = parseWuMetadata(snapshot.metadata);
  const partitions: Partial<RunPartitionMap> = {};
  const updates: Partial<Record<RunPartitionName, Record<string, unknown>>> = {};
  let hasPartitionUpdate = false;

  for (const [key, value] of Object.entries(patch)) {
    const partition = OWNED_BY_PARTITION.get(key);
    if (!partition) {
      if (value === undefined) delete source[key];
      else source[key] = value;
      continue;
    }
    hasPartitionUpdate = true;
    const bucket = updates[partition] ?? (updates[partition] = { ...readPartition(snapshot, partition) });
    if (value === undefined) delete bucket[key];
    else bucket[key] = value;
  }

  for (const partition of ['execution', 'wait', 'approval', 'delivery'] as const) {
    const next = updates[partition]
      ? compact(updates[partition])
      : snapshot[partition];
    if (next) partitions[partition] = next;
  }

  const metadata = hasPartitionUpdate
    ? serializeRemainingMetadata(snapshot.metadata, source, partitions)
    : JSON.stringify(source);

  return {
    ...snapshot,
    ...(partitions.execution ? { execution: partitions.execution } : {}),
    ...(partitions.wait ? { wait: partitions.wait } : {}),
    ...(partitions.approval ? { approval: partitions.approval } : {}),
    ...(partitions.delivery ? { delivery: partitions.delivery } : {}),
    metadata,
  };
}

/** 非领域 legacy metadata 整体替换（update）：保留既有 typed 分区不变。 */
export function replaceLegacyMetadataOnSnapshot(
  snapshot: WorkUnitSnapshot,
  fullMetadata: Record<string, unknown>,
): WorkUnitSnapshot {
  const legacy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fullMetadata)) {
    if (value !== undefined && !OWNED_BY_PARTITION.has(key)) legacy[key] = value;
  }
  return {
    ...snapshot,
    metadata: Object.keys(legacy).length === 0
      ? (snapshot.metadata === null ? null : '{}')
      : JSON.stringify(legacy),
  };
}

/** 域内迁移尾部整体替换语义（persistSnapshot）：fullMetadata 中缺席的领域键从对应分区一并清除。 */
export function replaceMetadataOnSnapshot(snapshot: WorkUnitSnapshot, fullMetadata: Record<string, unknown>): WorkUnitSnapshot {
  const partitions: Partial<RunPartitionMap> = {};
  for (const partition of ['execution', 'wait', 'approval', 'delivery'] as const) {
    const next = pickOwned(partition, fullMetadata);
    if (Object.keys(next).length > 0) partitions[partition] = next;
  }
  const legacy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fullMetadata)) {
    if (value !== undefined && !OWNED_BY_PARTITION.has(key)) legacy[key] = value;
  }
  return {
    ...snapshot,
    execution: partitions.execution,
    wait: partitions.wait,
    approval: partitions.approval,
    delivery: partitions.delivery,
    metadata: serializeRemainingMetadata(snapshot.metadata, legacy, partitions),
  };
}
