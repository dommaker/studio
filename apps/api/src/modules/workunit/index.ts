/**
 * workunit 模块公共出口（P2-c 立界，scripts/p2c-public-surface.mjs 生成）
 *
 * 跨模块只允许 import 本文件（模块根）；深路径 import 由 eslint local/no-deep-module-import 拦截。
 * 公共面 = 生成时实际被模块外消费的符号；新增跨模块消费时在此补导出。
 */
export { buildAssigneeProfileResolver } from './assignee-resolver.js';
export type { AssigneeProfileResolver } from './assignee-resolver.js';
export { buildDeadLetterNotice, summarizeBlockReason, withBlockedCta } from './blocked-cta.js';
export { claimWorkUnitAndAnnounce } from './claim-announce.js';
export { checkDelegation, effectiveParentCollab, MAX_DELEGATIONS_PER_PARENT, readCollab, resolveMaxDepth, TREE_TOKEN_BUDGET } from './delegation-gate.js';
export type { CollabMeta } from './delegation-gate.js';
export { DerivationLedger } from './derivation-ledger.js';
export { renderDocUpdateRequestMessage, requestDocUpdate } from './doc-update-request.js';
export type { DocUpdateFinding, DocUpdateRequestResult } from './doc-update-request.js';
export { ExecutionJournal } from './execution-journal.js';
export type { ExecutionAction, ExecutionStepResult, RecordStepResultInput, StepBookkeeping } from './execution-journal.js';
export { EffectService } from './effects.js';
export type { EffectHandlerContext, EffectProjection, EffectRecoveryResult } from './effects.js';
export { scanGateEscalationReminders } from './gate-escalation.js';
export { initInReviewInbox } from './in-review-inbox.js';
export { migrateLegacyWorkUnits } from './legacy-migration.js';
export { assertMandateActive, assertMandateAllows, issueMandate } from './mandate.js';
export { loadRecoveryPacket } from './recovery.js';
export type { RecoveryPacket, RecoveryRepositoryState } from './recovery.js';
export { MAX_TIMEOUT_RELEASES, pidStartMatchesInstance, scanTimedOutWorkUnits } from './timeout-release.js';
export { noteTokenLedgerWritten, resolveTokenLedgerFile } from './token-ledger.js';
export { TraceLink } from './trace-link.js';
export {
  assertValidTriggerMetadataPatch,
  toTriggerMetadataPatch,
  TRIGGER_EXTENSIONS_METADATA_KEY,
  TRIGGER_METADATA_PATCH_INVALID,
  TRIGGER_METADATA_PROVENANCE_KEYS,
  TriggerExtensionsLedger,
  TriggerMetadataPatchError,
} from './trigger-extensions.js';
export type { TriggerMetadataPatch } from './trigger-extensions.js';
export { WaitingGate } from './waiting-gate.js';
export type { WaitingGateCommand } from './waiting-gate.js';
export { resumeWaitingWorkUnit, scanWaitingForInputReminders } from './waiting-input.js';
export { snapshotToData, toApprovalSummary, toDeliverySummary, toTaskSummary, toWorkUnitWire } from './workunit-crud.js';
export type { CreateWorkUnitInput, UpdateWorkUnitInput, WorkUnitApprovalSummary, WorkUnitData, WorkUnitDeliverySummary, WorkUnitTaskSummary } from './workunit-crud.js';
export {
  assertNoDomainMetadataKeys,
  DOMAIN_METADATA_WRITE_FORBIDDEN,
  findDomainMetadataKeys,
  hasRunPartitions,
  parseSnapshotMetadata,
  projectSnapshotMetadata,
  readRunApproval,
  readRunDelivery,
  readRunExecution,
  readRunTask,
  readRunWait,
  WorkUnitDomainMetadataWriteError,
} from './run-partitions.js';
export type {
  RunApprovalState,
  RunDeliveryState,
  RunExecutionState,
  RunPartitionMap,
  RunPartitionName,
  RunTaskState,
  RunWaitState,
} from './run-partitions.js';
export { recoverWorktreeMerges } from './merge-on-review-pass.js';
export { getRunCommandHandler } from './run-command-handler.js';
export type { RunCommand, RunCommandHandler, RunCommandType } from './run-command-handler.js';
export { WorkUnitService } from './workunit-review.js';
export { ANALYSIS_TASKS_MAX, DECISION_SPEC_TYPES, hasCompleteMergeReceipt, hasUnsettledMergeEffect, INSPECTION_OPPORTUNITIES_MAX, isAcceptedMergeReceipt, MANUAL_GATE_TYPES, PLAN_STEP_LIMIT, WU_LEASE_TTL_MS } from './workunit.types.js';
export type { DocUpdateDocument, DocUpdateIssue, DocUpdateRequestMetadata, UnfitRoleEntry, WorkUnitMetadata } from './workunit.types.js';
export { buildStatusById, hasUnfinishedDeps } from './wu-dependencies.js';
export { postWuSystemMessage } from './wu-messenger.js';
export { registerWorkUnitPorts, resetWorkUnitPorts, workUnitPort } from './workunit-ports.js';
export { resolveWuRequiredChecks } from './wu-required-checks.js';
export type { WorkUnitAgentProfileReadPort, WorkUnitAgentStateReadPort, WorkUnitChannelConfigPort } from './workunit-ports.js';
export { clearSessionBookkeeping, mergedWuView, parseWuMetadata, parseWuTitle } from './wu-metadata.js';
export { WorkUnitSnapshotConflictError } from './persistence.js';
export { markStaleWorkUnitClaim } from './workunit-maintenance.js';
export type {
  AssignmentEvidence,
  AssignmentProgress,
  AssignmentRecord,
  AssignmentStatus,
  EffectReceipt,
  EffectRecord,
  EffectStatus,
  MandateHistoryEntry,
  MandatePrincipal,
  MandatePrincipalType,
  MandateRecord,
  MandateSource,
  PresentedContextCursor,
  StepAcProgress,
  StepCommandRecord,
  StepRecord,
  StepRecordDetails,
  StepVerificationRecord,
  WorkUnitEvent,
  WorkUnitEventType,
  WorkUnitFilter,
  WorkUnitSnapshot,
} from './persistence-types.js';
export {
  registerWorkUnitReadPortLoader,
  registerWorkUnitReadPorts,
  resetWorkUnitReadPorts,
  workUnitEventLogReader,
  workUnitLeasePort,
  workUnitMaintenancePort,
  workUnitObservationReader,
  workUnitSnapshotReader,
} from './workunit-read-ports.js';
export type {
  WorkUnitCommittedEventDelta,
  WorkUnitEventLogPosition,
  WorkUnitEventLogReader,
  WorkUnitLeasePort,
  WorkUnitMaintenancePort,
  WorkUnitObservationReader,
  WorkUnitReadPorts,
  WorkUnitSnapshotReader,
} from './workunit-read-ports.js';
