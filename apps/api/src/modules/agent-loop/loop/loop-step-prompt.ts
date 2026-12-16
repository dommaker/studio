import { resolveStudioEventsFile } from '@dommaker/studio-shared';
import { progressLogView, workUnitSnapshotReader, type ProgressLogEntry, type WorkUnitData, type WorkUnitMetadata } from '../../workunit/index.js';
import {
  composeStepPrompt,
  type ComposedStepPrompt,
  type PromptComposerDeps,
} from '../prompt-composer.js';
import type { Target } from '../agent-loop.types.js';
import type { StepDeps } from './loop-deps.js';

export interface StepPromptInput {
  target: Target;
  wu: WorkUnitData;
  metadata: WorkUnitMetadata;
  resumeSessionId: string | null;
  metadataUpdates: Partial<WorkUnitMetadata>;
}

export interface StepPromptResolution {
  composed: ComposedStepPrompt;
  composeDeps: PromptComposerDeps;
  /** M5-3：本步使用的公开进度视图（StepRecord 投影），供执行期重试摘要复用。 */
  progressLog: readonly ProgressLogEntry[];
}

/** 组装本步 prompt/注入上下文，并汇总 matchedSkills 与 hint 消费增量。 */
export async function composeAgentStepPrompt(
  input: StepPromptInput,
  deps: StepDeps,
): Promise<StepPromptResolution> {
  const { target, wu, metadata, resumeSessionId, metadataUpdates } = input;
  // prompt 组装与上下文注入（hint 读取/注入/消费清除、skill > persona > roster > knowledge
  // 共用分段软定额注入）已抽到 ./prompt-composer.js（2026-08 工单 05）——agentStep 只保留编排。
  // #95: 续用判定在 worktree 解析后、prompt 组装前完成 —— isNewSession（续用不命中）决定
  // 是否注入「前序进展」段与回放 waitingQuestion。
  const composeDeps = {
    role: deps.role, acceptedTypes: deps.acceptedTypes, fileStore: deps.fileStore,
    resolveEventsFile: resolveStudioEventsFile,
  };
  // M5-3：prompt 进度只读 StepRecord 投影（旧数据由投影内只读回退），不再消费 metadata.progressLog。
  // #714：游标属于真实 CLI session，而非 Assignment id；新 linked Assignment 只在同号时继承上一棒。
  const snapshot = (await (await workUnitSnapshotReader()).list({ id: wu.id }).catch(() => []))[0];
  const progressLog = snapshot ? progressLogView(snapshot) : [];
  const assignments = snapshot?.assignments ?? [];
  const current = assignments.find(a => a.id === snapshot?.currentAssignmentId);
  const previous = assignments.find(a => a.id === current?.previousAssignmentId);
  const cursorOwner = current?.presentedContext ? current : previous;
  const presentedCursor = cursorOwner?.cliSessionId === resumeSessionId
    ? cursorOwner.presentedContext
    : undefined;
  const composed = await composeStepPrompt(
    {
      wu, metadata, newReplies: target.newReplies?.map(r => r.content),
      isNewSession: !resumeSessionId, presentedCursor, progressLog,
    },
    composeDeps,
  );
  const { skillMatched } = composed;
  if (skillMatched.length > 0) {
    // 决策 7: step 时匹配名单落盘 metadata.matchedSkills（随 recordResult 原子写入，
    // 供 skill-demotion 成功率与被无视率度量——替代原 claim 时 fire-and-forget 落盘，消竞态）
    metadataUpdates.matchedSkills = skillMatched;
  }
  // 已消费 hint（pendingReplies/commitGuardHint/verifyFailHint/childGuardHint/processCheckHint）的清除增量
  // （undefined 在 JSON 序列化时丢弃，清除避免后续步骤重复注入）
  Object.assign(metadataUpdates, composed.consumedHintUpdates);
  return { composed, composeDeps, progressLog };
}
