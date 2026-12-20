import type { FileStore } from '@dommaker/studio-shared';
import { logger } from '@dommaker/studio-shared/node';
import type { ExecutionResult } from '@dommaker/studio-agent';
import { currentWorktree, parseSnapshotMetadata, type WorkUnitSnapshot } from '../workunit/index.js';
import { CODE_WORKTREE_TYPES } from '../../core/wu-verification.js';
import { getStore } from '../../core/store.js';
import { getErrorMessage } from '../../utils/errors.js';
import { knowledgeService, type KnowledgeService } from './knowledge-service.js';
import { getKnowledgeExtractionEffects } from './knowledge-extraction-effects.js';
import type { LearningMetadata, LearningOutcome } from './learning-metadata.js';

export interface StepLearningInput {
  snapshot: WorkUnitSnapshot;
  roleId: string;
  action: string;
  assignmentId?: string;
  executionResult?: ExecutionResult;
  consumedKnowledge?: string[];
  learningConversation?: { role: string; content: string }[];
}

export interface StepLearningDeps {
  produce?: Pick<KnowledgeService, 'extractFromExecution'>;
  track?: Pick<KnowledgeService, 'recordOutcome'>;
  fileStore?: FileStore;
}

export interface StepLearningSource {
  evidence: Omit<LearningMetadata, 'extractionVersion' | 'revision' | 'outcome'>;
  verification: 'passed' | 'failed' | 'not-run';
}

/** 从已提交 Run 快照派生通用学习来源（Assignment/StepRecord/repo/commit/transcript/evidence/scope）。 */
export function buildStepLearningSource(
  snapshot: WorkUnitSnapshot,
  assignmentId: string | undefined,
  fallbackRoleId: string,
): StepLearningSource {
  const metadata = parseSnapshotMetadata(snapshot);
  const stepRecord = assignmentId
    ? [...(snapshot.stepRecords ?? [])].reverse().find(record => record.assignmentId === assignmentId)
    : undefined;
  const repo = currentWorktree(snapshot).worktreeBaseRepo ?? metadata.workspaceRoot ?? snapshot.projectPath ?? undefined;
  const scope = repo ? { kind: 'repo' as const, id: repo }
    : metadata.pmoId ? { kind: 'project' as const, id: metadata.pmoId }
      : { kind: 'role' as const, id: fallbackRoleId };
  return {
    evidence: {
      workUnitId: snapshot.id,
      assignmentId,
      stepRecordId: stepRecord?.id,
      repo,
      commit: metadata.mergeCommit ?? metadata.lastCommitHash,
      transcriptRefs: stepRecord?.transcriptRefs ?? [],
      evidenceRefs: stepRecord?.artifacts ?? [],
      scope,
    },
    verification: stepRecord?.verification?.status ?? 'not-run',
  };
}

/**
 * 知识域步学习处理器：在最终 action 与 StepRecord 持久化后组装 outcome / 执行提取 / 会话提取 Effect。
 * Run 侧只持有通用 Effect envelope（kind + 稳定幂等键 + 不透明 payload），具体学习结构归本模块。
 */
export async function recordStepLearning(
  input: StepLearningInput,
  deps: StepLearningDeps = {},
): Promise<void> {
  const { snapshot, action, assignmentId, executionResult, consumedKnowledge = [], learningConversation } = input;
  if (!executionResult && !(action === 'complete' && learningConversation)) return;

  const produce = deps.produce ?? knowledgeService;
  const track = deps.track ?? knowledgeService;
  const { evidence, verification } = buildStepLearningSource(snapshot, assignmentId, input.roleId);
  const outcome: LearningOutcome = {
    execution: executionResult?.success === false ? 'failed' : 'succeeded',
    verification,
    delivery: CODE_WORKTREE_TYPES.has(snapshot.type) ? 'unmerged' : 'not-required',
  };

  if (executionResult) {
    void track.recordOutcome({
      executionId: snapshot.id,
      workUnitId: snapshot.id,
      assignmentId,
      stepRecordId: evidence.stepRecordId,
      verification,
      final: true,
      agentType: 'claude',
      consumedKnowledge,
      success: executionResult.success && verification !== 'failed',
      details: executionResult.outputText ?? '',
      timestamp: new Date().toISOString(),
    }).catch(err => logger.warn(`[Knowledge] recordOutcome failed: ${getErrorMessage(err)}`));
    void produce.extractFromExecution({
      task: snapshot.scope ?? '',
      diff: executionResult.outputText ?? '',
      success: executionResult.success,
      duration: executionResult.totalDurationMs ?? 0,
      agentType: 'claude',
      consumedKnowledge,
      learning: { ...evidence, extractionVersion: 'execution-1', revision: 1, outcome },
    }).catch(err => logger.warn(`[Knowledge] extractFromExecution failed: ${getErrorMessage(err)}`));
  }

  if (action === 'complete' && learningConversation && assignmentId) {
    try {
      await getKnowledgeExtractionEffects(deps.fileStore ?? getStore()).trigger(snapshot.id, assignmentId, {
        ...evidence,
        extractionVersion: 'conversation-1',
        revision: 1,
        outcome,
      });
    } catch (err) {
      // 完成主链不被提取存储故障阻断；启动补扫会从未消费 transcript 重建意图。
      logger.warn(`[Knowledge] knowledge extraction effect enqueue failed: ${getErrorMessage(err)}`);
    }
  }
}
