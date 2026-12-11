import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExecutionResult } from '@dommaker/studio-agent';
import { initStore, resetStoreForTesting } from '../../../core/store.js';
import { ExecutionJournal, EffectService, WorkUnitService, workUnitSnapshotReader } from '../../workunit/index.js';
import { appendTranscriptStep, finalizeTranscriptAssignment, transcriptPath } from '../../transcripts/index.js';
import { buildStepLearningSource, recordStepLearning } from '../execution-learning.js';
import { knowledgeExtractionIdempotencyKey } from '../knowledge-extraction-effects.js';

const { mockExtractFromConversation, mockReconcileCompleted } = vi.hoisted(() => ({
  mockExtractFromConversation: vi.fn().mockResolvedValue(undefined),
  mockReconcileCompleted: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../knowledge-service.js', () => ({
  knowledgePorts: { produce: { extractFromConversation: mockExtractFromConversation } },
}));

vi.mock('../knowledge-outcome-effects.js', () => ({
  getKnowledgeOutcomeEffects: () => ({ reconcileCompleted: mockReconcileCompleted }),
}));

describe('M4 知识域步学习处理器（recordStepLearning）', () => {
  let tmpDir: string;
  let fileStore: ReturnType<typeof initStore>;
  let service: WorkUnitService;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-step-learning-'));
    fileStore = initStore(tmpDir);
    service = new WorkUnitService(fileStore);
  });

  afterEach(() => {
    resetStoreForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('从已提交快照派生 outcome 与 evidence，经通用 Effect envelope 落库并保留稳定幂等键', async () => {
    const wu = await service.create({ scope: '实现登录', type: 'task', status: 'active', projectPath: '/repo/a' });
    const journal = new ExecutionJournal();
    const started = await journal.beginStep({ wu, provider: 'claude', sessionId: 'sess-1' });
    const assignmentId = started!.currentAssignmentId!;
    const recorded = await journal.recordStepResult({
      wu,
      metadata: {},
      action: 'complete',
      result: {
        action: 'complete', summary: '完成', assignmentId,
        stepRecord: { verification: { status: 'passed', commands: ['pnpm test'], at: new Date().toISOString() } },
      },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    const { evidence, verification } = buildStepLearningSource(recorded!, assignmentId, 'role-coder');
    expect(verification).toBe('passed');
    expect(evidence).toMatchObject({ workUnitId: wu.id, assignmentId, repo: '/repo/a', scope: { kind: 'repo', id: '/repo/a' } });

    const track = { recordOutcome: vi.fn().mockResolvedValue(undefined) };
    const produce = { extractFromExecution: vi.fn().mockResolvedValue(undefined) };
    await recordStepLearning({
      snapshot: recorded!,
      roleId: 'role-coder',
      action: 'complete',
      assignmentId,
      executionResult: { success: true, outputText: 'diff text', totalDurationMs: 120 } as ExecutionResult,
      consumedKnowledge: ['k-1'],
      learningConversation: [{ role: 'assistant', content: '完成' }],
    }, { produce, track, fileStore });

    expect(track.recordOutcome).toHaveBeenCalledWith(expect.objectContaining({
      workUnitId: wu.id, assignmentId, stepRecordId: evidence.stepRecordId,
      verification: 'passed', final: true, success: true, consumedKnowledge: ['k-1'],
    }));
    expect(produce.extractFromExecution).toHaveBeenCalledWith(expect.objectContaining({
      task: '实现登录', diff: 'diff text', duration: 120,
      learning: expect.objectContaining({ extractionVersion: 'execution-1', outcome: { execution: 'succeeded', verification: 'passed', delivery: 'unmerged' } }),
    }));

    const snapshot = (await (await workUnitSnapshotReader()).list({ id: wu.id }))[0];
    const effect = snapshot.effects?.find(item => item.kind === 'knowledge-extraction');
    expect(effect?.idempotencyKey).toBe(knowledgeExtractionIdempotencyKey(wu.id, assignmentId));
    expect(effect?.payload?.learning).toMatchObject({ workUnitId: wu.id, assignmentId, extractionVersion: 'conversation-1' });

    // 恢复时重复触发同一幂等键不产生第二条 Effect
    await recordStepLearning({
      snapshot: recorded!,
      roleId: 'role-coder',
      action: 'complete',
      assignmentId,
      learningConversation: [{ role: 'assistant', content: '完成' }],
    }, { produce, track, fileStore });
    const after = (await (await workUnitSnapshotReader()).list({ id: wu.id }))[0];
    expect(after.effects?.filter(item => item.kind === 'knowledge-extraction')).toHaveLength(1);
  });

  it('守卫驳回/未跑验证时不把失败标成成功，存储异常不阻断完成主链', async () => {
    const wu = await service.create({ scope: '验证失败', type: 'analysis', status: 'active' });
    const journal = new ExecutionJournal();
    const started = await journal.beginStep({ wu, provider: 'claude' });
    const assignmentId = started!.currentAssignmentId!;
    const recorded = await journal.recordStepResult({
      wu, metadata: {}, action: 'need_input',
      result: { action: 'need_input', summary: '验证失败', assignmentId },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 1, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    const track = { recordOutcome: vi.fn().mockRejectedValue(new Error('kb down')) };
    const produce = { extractFromExecution: vi.fn().mockRejectedValue(new Error('kb down')) };
    await expect(recordStepLearning({
      snapshot: recorded!, roleId: 'role-coder', action: 'need_input', assignmentId,
      executionResult: { success: true, outputText: 'out', totalDurationMs: 10 } as ExecutionResult,
    }, { produce, track, fileStore })).resolves.toBeUndefined();
    expect(track.recordOutcome).toHaveBeenCalledWith(expect.objectContaining({ success: true, verification: 'not-run' }));

    const withFailedVerification = {
      ...recorded!,
      stepRecords: [{
        id: 'sr-failed', workUnitId: wu.id, assignmentId: assignmentId!, step: 2, action: 'complete',
        result: '验证失败', at: new Date().toISOString(), acProgress: [], modifiedFiles: [], commands: [],
        verification: { status: 'failed' as const, commands: ['pnpm test'], at: new Date().toISOString() },
        decisions: [], artifacts: [], nextStep: null, transcriptRefs: [],
      }],
    };
    track.recordOutcome.mockClear();
    await recordStepLearning({
      snapshot: withFailedVerification, roleId: 'role-coder', action: 'complete', assignmentId,
      executionResult: { success: true, outputText: 'out', totalDurationMs: 10 } as ExecutionResult,
    }, { produce, track, fileStore });
    expect(track.recordOutcome).toHaveBeenCalledWith(expect.objectContaining({ success: false, verification: 'failed' }));
  });
});
