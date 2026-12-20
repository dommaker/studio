import { withAttestation } from '@dommaker/studio-shared';
import { currentWorktree, resolveWuRequiredChecks, type WorkUnitData, type WorkUnitMetadata, type WorkUnitSnapshot } from '../../workunit/index.js';
import { CODE_WORKTREE_TYPES, runWuVerification } from '../wu-verification.js';
import { reconcileWuVerification } from '../../../core/wu-verification-policy.js';
import { prepareRecordBookkeeping } from '../result-bookkeeping.js';
import { rejectStaleL1Verification, type CompletionGuardNotices } from '../completion-gates.js';
import type { StepResult } from '../agent-loop.types.js';
import type { ResultRecorderDeps } from './loop-deps.js';
import { logger } from '@dommaker/studio-shared/node';
import { reconcileTranscriptAssignments } from '../../transcripts/index.js';

/** 步骤数上限：超限强制 in_review 交人工。review WU 单独放宽——
 *  评审职责是读不是写，无提交守卫豁免后正常 ≤5 步收口；阈值仅是防死循环的安全阀 */
const STEP_LIMIT = 15;
const REVIEW_STEP_LIMIT = 30;

/** 步骤安全阀上限（recordResult 强制收口用）。#471：plan 返回 null——其步数额度守卫
 *  在 agentStep 前置（PLAN_STEP_LIMIT，挂 blocked 转人续期），不走强制收口 in_review */
function stepSafetyLimit(wuType: string): number | null {
  if (wuType === 'review') return REVIEW_STEP_LIMIT;
  if (wuType === 'plan') return null;
  return STEP_LIMIT;
}

export interface ResultPersistenceInput {
  wu: WorkUnitData;
  metadata: WorkUnitMetadata;
  action: StepResult['action'];
  result: StepResult;
  guardUpdates: Partial<WorkUnitMetadata>;
  freshnessUpdates: Partial<WorkUnitMetadata>;
  notices: CompletionGuardNotices;
}

export interface ResultPersistence {
  recorded: boolean;
  stepCount: number;
  consecutiveStuck: number;
  blockReasonUpdates: Partial<WorkUnitMetadata>;
  stepLimit: number | null;
  snapshot: WorkUnitSnapshot | null;
}

/** 簿记推导、F6-c 强制收口补验与单次原子写。 */
export async function persistResultBookkeeping(
  input: ResultPersistenceInput,
  deps: ResultRecorderDeps,
): Promise<ResultPersistence> {
  const { wu, metadata, action, result, guardUpdates, freshnessUpdates, notices } = input;
  const wuId = wu.id;
  // 纯簿记推导留在 AgentLoop；锁内合并归 WorkUnit ExecutionJournal。
  // guardUpdates 仍按引用传入，下方 F6-c 的追加 mutate 会在语义命令取锁后展开。
  const bookkeeping = prepareRecordBookkeeping({
    wu, metadata, action, result, guardUpdates, freshnessUpdates,
    notices: {
      verifyBlocked: notices.verifyBlocked,
      diffEmptyBlocked: notices.diffEmptyBlocked,
      contractArtifactBlocked: notices.contractArtifactBlocked,
    },
  });
  const { stepCount, consecutiveStuck, blockReasonUpdates } = bookkeeping;

  // F6-c（断点 1）：步骤超限强制收口前补跑 L1 —— 与 COMPLETE 守卫同一验证政策对账；
  // 完整通过才写 verifyReport + l1 approved，否则清除旧 verifyReport 并落 l1 rejected（仍进 in_review 交人工）。
  const stepLimit = stepSafetyLimit(wu.type);
  const forceClosing = stepLimit !== null && stepCount > stepLimit;
  const worktreePath = currentWorktree(metadata).worktreePath;
  if (forceClosing && !notices.verifyGuardRan
    && CODE_WORKTREE_TYPES.has(wu.type)
    && worktreePath) {
    const requiredChecks = await resolveWuRequiredChecks(wu, deps.fileStore);
    const outcome = await runWuVerification(wu, metadata, worktreePath, { requiredChecks });
    const reconciliation = reconcileWuVerification({ required: requiredChecks, ...outcome });
    if (reconciliation.status === 'passed') {
      guardUpdates.verifyReport = {
        commands: outcome.ran,
        source: outcome.source,
        passedAt: new Date().toISOString(),
      };
      guardUpdates.attestations = withAttestation(metadata.attestations, 'l1', {
        verdict: 'approved',
        by: deps.role.id,
        at: new Date().toISOString(),
        kind: 'verify',
        summary: outcome.ran.join('；').slice(0, 300),
      });
      logger.info(`[AgentLoop] Force-close verify: all passed for ${wuId}`, { commands: outcome.ran, source: outcome.source });
    } else {
      guardUpdates.verifyReport = undefined;
      guardUpdates.attestations = rejectStaleL1Verification(metadata.attestations, deps.role.id, reconciliation);
      logger.info(`[AgentLoop] Force-close verify: l1 rejected for ${wuId} (${reconciliation.status})`);
    }
  }

  const recorded = await deps.executionJournal.recordStepResult({
    wu, metadata, action, result, guardUpdates, freshnessUpdates, bookkeeping,
  });
  if (recorded) {
    // 必须先通过 Assignment fencing 再补 terminal；完成事件在本函数返回后才发布。
    // 对账写失败保留未完成段，消费者启动/读取时会按同一快照重试。
    try {
      await reconcileTranscriptAssignments(recorded);
    } catch (err) {
      logger.warn('[AgentLoop] transcript reconcile failed (non-blocking)', { workUnitId: wuId, error: String(err) });
    }
  }
  return { recorded: Boolean(recorded), stepCount, consecutiveStuck, blockReasonUpdates, stepLimit, snapshot: recorded };
}
