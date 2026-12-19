/** WorkUnit 聚合与事件溯源持久化类型（自 file-store-types.ts 机械迁移）。 */

import type { RunApprovalState, RunDeliveryState, RunExecutionState, RunWaitState } from './run-partitions.js';

export type WorkUnitEventType = 'created' | 'claimed' | 'updated' | 'completed' | 'closed' | 'blocked';

export type AssignmentStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'superseded' | 'cancelled';

export interface AssignmentProgress {
  step: number;
  action: string;
  summary: string;
  at: string;
}

export interface AssignmentEvidence {
  level: string;
  verdict: string;
  at: string;
}

/** #714：已呈现 prompt 段的内容 revision；真实 CLI session 身份由所属 Assignment 绑定。 */
export type PresentedContextCursor = Record<string, string>;

/** WU 的一次执行轮次；历史保存在 WU 事件流中，不放进开放 metadata。 */
export interface AssignmentRecord {
  id: string;
  workUnitId: string;
  attempt: number;
  previousAssignmentId: string | null;
  status: AssignmentStatus;
  reason: 'claim' | 'retry' | 'recovery' | 'need-input-reply' | 'session-replacement';
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  waitingAt?: string;
  endedAt?: string;
  provider?: string;
  sessionId?: string;
  cliSessionId?: string;
  /** #714：最后成功呈现的段 revision；仅允许同 cliSessionId 的 linked Assignment 继承。 */
  presentedContext?: PresentedContextCursor;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBaseBranch?: string;
  worktreeBaseRepo?: string;
  lastError?: string;
  tokenCount: number;
  transcriptCount: number;
  /** 仅保留最近若干条进度；总数以 progressTotal 为准（缺省回退 progress.length） */
  progress: AssignmentProgress[];
  progressTotal?: number;
  evidence: AssignmentEvidence[];
}

export interface StepAcProgress {
  ac: string;
  status: 'pending' | 'in_progress' | 'completed';
  note?: string;
}

export interface StepCommandRecord {
  command: string;
  status: 'passed' | 'failed' | 'unknown';
}

export interface StepVerificationRecord {
  status: 'passed' | 'failed';
  commands: string[];
  at: string;
}

/** Agent 可报告的执行详情；id、步号、Assignment 与时间由服务端写入。 */
export interface StepRecordDetails {
  acProgress?: StepAcProgress[];
  modifiedFiles?: string[];
  commands?: StepCommandRecord[];
  verification?: StepVerificationRecord | null;
  decisions?: string[];
  artifacts?: string[];
  nextStep?: string;
  transcriptRefs?: string[];
}

/** #711：一个执行步的结构化工作记录；只能追加，随 WU 事件流持久化。 */
export interface StepRecord extends Required<Omit<StepRecordDetails, 'verification' | 'nextStep'>> {
  id: string;
  workUnitId: string;
  assignmentId: string;
  step: number;
  action: string;
  result: string;
  at: string;
  verification: StepVerificationRecord | null;
  nextStep: string | null;
  /** M5-3：context-overflow 等落盘的滚动摘要（旧 metadata.sessionSummary 的结构化落点，可选 additive）。 */
  sessionSummary?: string;
}

export type MandatePrincipalType = 'Operator' | 'System';

export interface MandatePrincipal {
  id: string;
  type: MandatePrincipalType;
}

export interface MandateSource {
  kind: 'channel' | 'api' | 'derived' | 'system';
  channelId?: string;
  messageId?: string;
  parentWorkUnitId?: string;
}

export interface MandateHistoryEntry {
  revision: number;
  action: 'issued' | 'expanded' | 'reauthorized' | 'revoked';
  actor: MandatePrincipal;
  at: string;
  reason?: string;
}

/** WU 的长期授权事实；随 WU 事件流持久化，不放进开放 metadata。 */
export interface MandateRecord {
  workUnitId: string;
  revision: number;
  policyVersion: '1';
  requestedBy: MandatePrincipal;
  grantedBy: MandatePrincipal;
  grantedAt: string;
  source: MandateSource;
  reqId: string | null;
  pmoId: string | null;
  repositories: Array<{ repo: string; leg: string | null }>;
  deliveryActions: Array<'merge' | 'deliver' | 'mark-delivered'>;
  budget: { tokens: number | null; planSteps: number | null };
  expansionPrincipals: MandatePrincipal[];
  history: MandateHistoryEntry[];
  revokedAt?: string;
  revokedBy?: MandatePrincipal;
  revokeReason?: string;
}

export type EffectStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'needs_reconciliation';

/** #707：提交后执行的持久副作用意图；随所属 WU 的同一事件提交落盘。 */
export interface EffectRecord {
  id: string;
  workUnitId: string;
  kind: 'review-dispatch' | 'merge' | 'external-reply' | 'knowledge-extraction'
    | 'pmo-review-dispatch' | 'pmo-review-result' | 'knowledge-outcome';
  idempotencyKey: string;
  /** #709：external-reply 等副作用的执行载荷；随意图一起持久化。 */
  payload?: Record<string, unknown>;
  trigger: 'automatic' | 'manual';
  status: EffectStatus;
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt?: string;
  startedAt?: string;
  lastError?: string;
}

/** #707：Effect 的终局或重试回执；恢复核查结果也留在同一 WU 事件流。 */
export interface EffectReceipt {
  id: string;
  effectId: string;
  idempotencyKey: string;
  outcome: 'succeeded' | 'retrying' | 'failed' | 'cancelled';
  at: string;
  attempts: number;
  result?: Record<string, unknown>;
  error?: string;
  recovery?: 'queued-restarted' | 'running-reconciled' | 'revocation';
}

export interface WorkUnitEvent {
  type: WorkUnitEventType;
  wuId: string;
  timestamp: string;       // ISO 8601
  data?: Record<string, unknown>;
}

export interface WorkUnitSnapshot {
  id: string;
  parentId: string | null;
  type: string;
  scope: string;
  assigneeId: string | null;
  status: string;
  failureType: string | null;
  retryCount: number;
  timeoutAt: string | null;
  channelId: string | null;
  projectPath: string | null;
  reqId?: string | null;        // REQ 需求编号（可选 — 旧事件/快照无此字段仍可加载）
  assigneeRoleId?: string | null;  // 角色归属正本（可选 — 旧事件/快照无此字段仍可加载）
  /** M5-1 additive：执行实例归属；claim 后非空，unclaim/release/timeout/requeue 清空 */
  assigneeInstanceId?: string | null;
  metadata: string | null;
  createdAt: string;
  updatedAt: string;
  claimedAt: string | null;
  completedAt: string | null;
  /** #706：长期授权是 WU 的 typed 内部事实；旧事件缺省为无 Mandate。 */
  mandate?: MandateRecord;
  /** #705：执行轮次是 WU 的 typed 内部历史；旧事件缺省为无 Assignment。 */
  currentAssignmentId?: string | null;
  assignments?: AssignmentRecord[];
  /** #711：逐步结构化事实与 Assignment 同事务追加；旧事件缺省为空。 */
  stepRecords?: StepRecord[];
  /** #707：副作用意图与回执随 WU 同一事件流提交；旧事件缺省为空。 */
  effects?: EffectRecord[];
  effectReceipts?: EffectReceipt[];
  /** M4：typed 执行簿记分区；旧 state 缺省时只读回退 metadata，新写只落本分区。 */
  execution?: RunExecutionState;
  /** M4：typed 等待人输入/阻塞事实分区；旧 state 缺省时只读回退 metadata。 */
  wait?: RunWaitState;
  /** M4：typed 评审与分层证据分区；旧 state 缺省时只读回退 metadata。 */
  approval?: RunApprovalState;
  /** M4：typed 合并意图/回执/冲突解决与清理分区；旧 state 缺省时只读回退 metadata。 */
  delivery?: RunDeliveryState;
  /** #327: 关闭时刻（ISO 8601，可选——旧快照无此字段仍可加载）。频道消息归档的计龄锚点：
      仅 status=closed 时有值，reopen（closed→unassigned）清除为 null */
  closedAt?: string | null;
}

export interface WorkUnitFilter {
  id?: string;
  status?: string;
  /** 多状态 OR；与 status/其他字段按 AND 组合。空数组不匹配任何行。 */
  statuses?: readonly string[];
  type?: string;
  assigneeId?: string;
  channelId?: string;
}
