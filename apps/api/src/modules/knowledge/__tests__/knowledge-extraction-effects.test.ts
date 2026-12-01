import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileStore } from '@dommaker/studio-shared';
import { ExecutionJournal, WorkUnitService, workUnitSnapshotReader } from '../../workunit/index.js';
import { initStore } from '../../../core/store.js';
import { appendTranscriptStep, finalizeTranscriptAssignment, transcriptPath } from '../../transcripts/index.js';

const { mockExtractFromConversation, mockReconcileCompleted } = vi.hoisted(() => ({
  mockExtractFromConversation: vi.fn().mockResolvedValue(undefined),
  mockReconcileCompleted: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../knowledge-service', () => ({
  knowledgePorts: { produce: { extractFromConversation: mockExtractFromConversation } },
}));

vi.mock('../knowledge-outcome-effects', () => ({
  getKnowledgeOutcomeEffects: () => ({ reconcileCompleted: mockReconcileCompleted }),
}));

import { KnowledgeExtractionEffects, knowledgeExtractionIdempotencyKey } from '../knowledge-extraction-effects';

describe('KnowledgeExtractionEffects', () => {
  let testDir: string;
  let fileStore: FileStore;
  let workUnits: WorkUnitService;

  beforeEach(() => {
    vi.clearAllMocks();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-extraction-effects-'));
    fileStore = initStore(testDir);
    workUnits = new WorkUnitService();
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('启动补扫为已完成 WU 的未消费 committed transcript 补建 Effect', async () => {
    const wu = await workUnits.create({ scope: '总结可靠恢复', type: 'task', status: 'done' });
    const journal = new ExecutionJournal();
    const started = await journal.beginStep({ wu, provider: 'test' });
    const assignmentId = started!.currentAssignmentId!;
    await journal.recordStepResult({
      wu,
      metadata: {},
      action: 'complete',
      result: {
        action: 'complete', summary: 'done', assignmentId, transcriptRecorded: true,
        stepRecord: { verification: null },
      },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await appendTranscriptStep({
      workUnitId: wu.id, assignmentId, step: 1, action: 'complete', rawOutput: '完整执行原文',
    });
    await finalizeTranscriptAssignment({ workUnitId: wu.id, assignmentId, status: 'succeeded' });

    const service = new KnowledgeExtractionEffects(fileStore);
    await service.recoverPending();
    await service.waitForSettled();

    expect(mockExtractFromConversation).toHaveBeenCalledWith([
      { role: 'assistant', content: '完整执行原文' },
    ], expect.objectContaining({ workUnitId: wu.id, assignmentId }));
    const snapshot = (await (await workUnitSnapshotReader()).list({ id: wu.id }))[0];
    expect(snapshot?.effects?.find(effect => effect.idempotencyKey === knowledgeExtractionIdempotencyKey(wu.id, assignmentId))?.status).toBe('succeeded');
    expect(mockReconcileCompleted).toHaveBeenCalled();
    fs.rmSync(transcriptPath(wu.id), { force: true });
  });

  it('临时模型失败落 retry-after，随后自动重试成功并写 succeeded Receipt', async () => {
    const wu = await workUnits.create({ scope: '重试提取', type: 'task', status: 'done' });
    await appendTranscriptStep({ workUnitId: wu.id, assignmentId: 'assignment-retry', step: 1, rawOutput: '失败恢复原文' });
    await finalizeTranscriptAssignment({ workUnitId: wu.id, assignmentId: 'assignment-retry', status: 'succeeded' });
    mockExtractFromConversation.mockRejectedValueOnce(new Error('temporary model failure'));
    // 30ms 的重试窗口小于 waitFor 轮询间隔（竞态：快机器上直接跳到 succeeded）。
    // 取 500ms 保证 retry-after 中间态可稳定观测，且显式放宽两段 waitFor 超时
    const service = new KnowledgeExtractionEffects(fileStore, { retryDelayMs: 500 });

    await service.trigger(wu.id, 'assignment-retry', { workUnitId: wu.id, assignmentId: 'assignment-retry' });
    await vi.waitFor(async () => {
      const snapshot = (await (await workUnitSnapshotReader()).list({ id: wu.id }))[0];
      const effect = snapshot?.effects?.find(item => item.kind === 'knowledge-extraction');
      expect(effect).toMatchObject({ status: 'queued', attempts: 1, nextAttemptAt: expect.any(String) });
    }, { timeout: 5000, interval: 20 });
    await vi.waitFor(async () => {
      const snapshot = (await (await workUnitSnapshotReader()).list({ id: wu.id }))[0];
      expect(snapshot?.effects?.find(item => item.kind === 'knowledge-extraction')?.status).toBe('succeeded');
    }, { timeout: 5000, interval: 20 });

    const snapshot = (await (await workUnitSnapshotReader()).list({ id: wu.id }))[0];
    const effect = snapshot?.effects?.find(item => item.kind === 'knowledge-extraction');
    expect(effect?.attempts).toBe(2);
    expect(mockExtractFromConversation).toHaveBeenCalledTimes(2);
    expect(snapshot?.effectReceipts?.map(receipt => receipt.outcome)).toEqual(expect.arrayContaining(['retrying', 'succeeded']));
    fs.rmSync(transcriptPath(wu.id), { force: true });
  });
});
