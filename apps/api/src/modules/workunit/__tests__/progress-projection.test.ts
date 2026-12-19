import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getWorkUnitStore, initStore } from '../../../core/store.js';
import type { WorkUnitStore } from '../persistence.js';
import { ExecutionJournal } from '../execution-journal.js';
import { WorkUnitMetadataRepository } from '../persistence/metadata-repository.js';
import { parseSnapshotMetadata, projectSnapshotMetadata } from '../run-partitions.js';
import { snapshotToData } from '../workunit-crud.js';
import type { AssignmentRecord, StepRecord, WorkUnitSnapshot } from '../persistence-types.js';
import {
  attemptProgressCount,
  currentSteps,
  hasLegacyProgressLog,
  legacyProgressLogEntries,
  progressLogView,
  publicProgress,
  sessionSummaryView,
} from '../progress-projection.js';
import { buildHandoffSection } from '../../agent-loop/prompt-sections/prompt-section-handoff.js';
import type { WorkUnitMetadata } from '../workunit.types.js';

const NOW = '2026-12-16T00:00:00.000Z';

function assignment(id: string, attempt: number, patch: Partial<AssignmentRecord> = {}): AssignmentRecord {
  return {
    id,
    workUnitId: 'wu-1',
    attempt,
    previousAssignmentId: attempt > 1 ? `a-${attempt - 1}` : null,
    status: 'running',
    reason: attempt > 1 ? 'retry' : 'claim',
    createdAt: NOW,
    updatedAt: NOW,
    tokenCount: 0,
    transcriptCount: 0,
    progress: [],
    evidence: [],
    ...patch,
  };
}

function step(assignmentId: string, stepNo: number, patch: Partial<StepRecord> = {}): StepRecord {
  return {
    id: `step-${assignmentId}-${stepNo}`,
    workUnitId: 'wu-1',
    assignmentId,
    step: stepNo,
    action: 'progress',
    result: `步骤 ${stepNo}`,
    at: NOW,
    acProgress: [],
    modifiedFiles: [],
    commands: [],
    verification: null,
    decisions: [],
    artifacts: [],
    nextStep: null,
    transcriptRefs: [],
    ...patch,
  };
}

function snapshot(overrides: Partial<WorkUnitSnapshot> = {}): WorkUnitSnapshot {
  return {
    id: 'wu-1', parentId: null, type: 'task', scope: '投影测试', assigneeId: null, status: 'active',
    failureType: null, retryCount: 0, timeoutAt: null, channelId: null, projectPath: null,
    metadata: null, createdAt: NOW, updatedAt: NOW, claimedAt: null, completedAt: null,
    ...overrides,
  };
}

describe('M5-3 progress-projection 唯一派生口', () => {
  it('多 Attempt 的 StepRecord 互不串扰，缺省只返回当前 Attempt', () => {
    const s = snapshot({
      assignments: [assignment('a-1', 1), assignment('a-2', 2)],
      currentAssignmentId: 'a-2',
      stepRecords: [
        step('a-1', 1, { result: '旧轮次步骤' }),
        step('a-2', 2, { result: '当前轮次步骤' }),
      ],
    });
    expect(currentSteps(s).map(r => r.result)).toEqual(['当前轮次步骤']);
    expect(currentSteps(s, 'a-1').map(r => r.result)).toEqual(['旧轮次步骤']);
    expect(attemptProgressCount(s)).toBe(1);
    expect(attemptProgressCount(s, 'a-1')).toBe(1);
  });

  it('当前 Attempt 的 progressLog 只取自身 StepRecord 尾部，summary 截断 200、limit=0 为空', () => {
    const s = snapshot({
      assignments: [assignment('a-1', 1), assignment('a-2', 2)],
      currentAssignmentId: 'a-2',
      stepRecords: [
        step('a-1', 1, { result: '旧轮次不进' }),
        step('a-2', 2, { action: 'failed', result: '失败不进' }),
        step('a-2', 3, { action: 'complete', result: '二'.repeat(250) }),
        step('a-2', 4, { result: '三' }),
      ],
    });
    const log = progressLogView(s, 5);
    expect(log).toHaveLength(2);
    expect(log[0].summary).toHaveLength(200);
    expect(log[1]).toMatchObject({ step: 4, action: 'progress', summary: '三' });
    expect(progressLogView(s, 0)).toEqual([]);
    expect(progressLogView(s, 1)).toHaveLength(1);
  });

  it('当前 Attempt 摘要只取自己的 StepRecord，不串旧 Attempt；有 StepRecord 时忽略旧 metadata', () => {
    const s = snapshot({
      assignments: [assignment('a-1', 1), assignment('a-2', 2)],
      currentAssignmentId: 'a-2',
      metadata: JSON.stringify({
        sessionSummary: '旧摘要',
        progressLog: [{ step: 9, action: 'progress', summary: '旧进展' }],
      }),
      stepRecords: [
        step('a-1', 1, { sessionSummary: '旧 Attempt 摘要' }),
        step('a-2', 2, { result: '当前步骤' }),
      ],
    });
    expect(sessionSummaryView(s)).toBeUndefined();
    expect(progressLogView(s).map(entry => entry.summary)).toEqual(['当前步骤']);
    expect(publicProgress(s).legacyProgressLogPresent).toBe(true);
    expect(publicProgress(s).progressLog).toHaveLength(1);
  });

  it('旧 WU 无 StepRecord 时只读回退 metadata/execution 与 Assignment.progress', () => {
    const legacy = snapshot({
      assignments: [assignment('legacy-assignment:wu-1:1', 1, {
        progress: [{ step: 1, action: 'progress', summary: '完成数据层', at: NOW }],
        progressTotal: 4,
      })],
      currentAssignmentId: 'legacy-assignment:wu-1:1',
      metadata: JSON.stringify({
        progressLog: [{ step: 1, action: 'progress', summary: '完成数据层', at: NOW }],
        sessionSummary: '旧滚动摘要',
      }),
    });
    expect(currentSteps(legacy)).toEqual([]);
    expect(progressLogView(legacy)).toEqual([
      { step: 1, action: 'progress', summary: '完成数据层', at: NOW },
    ]);
    expect(sessionSummaryView(legacy)).toBe('旧滚动摘要');
    expect(attemptProgressCount(legacy)).toBe(4);
    expect(publicProgress(legacy)).toMatchObject({
      progressTotal: 4,
      sessionSummary: '旧滚动摘要',
      legacyProgressLogPresent: true,
    });
  });

  it('legacy execution 分区优先于 metadata，畸形条目被过滤，limit=0 为空', () => {
    const s = snapshot({
      metadata: JSON.stringify({ progressLog: [{ step: 1, action: 'progress', summary: 'meta' }] }),
      execution: {
        progressLog: [{ step: 2, action: 'progress', summary: 'exec' }, null, 'bad'],
        sessionSummary: 'exec 摘要',
      },
    });
    expect(hasLegacyProgressLog(s)).toBe(true);
    expect(legacyProgressLogEntries(s)).toEqual([{ step: 2, action: 'progress', summary: 'exec' }]);
    expect(legacyProgressLogEntries(s, 0)).toEqual([]);
    expect(progressLogView(s)).toEqual([{ step: 2, action: 'progress', summary: 'exec' }]);
    expect(sessionSummaryView(s)).toBe('exec 摘要');
  });

  it('完全无 Attempt 上下文的旧快照把全部 StepRecord 视为单轮次', () => {
    const s = snapshot({ stepRecords: [step('legacy-1', 1, { result: '一步' })] });
    expect(currentSteps(s).map(r => r.result)).toEqual(['一步']);
    expect(progressLogView(s).map(entry => entry.summary)).toEqual(['一步']);
  });

  it('有 Attempt 上下文但 currentAssignmentId 悬空时 fail-closed，且不回退旧摘要', () => {
    const s = snapshot({
      assignments: [assignment('a-1', 1)],
      currentAssignmentId: 'missing',
      metadata: JSON.stringify({ sessionSummary: '旧摘要', progressLog: [{ step: 1, summary: '旧进展' }] }),
      stepRecords: [step('a-1', 1)],
    });
    expect(currentSteps(s)).toEqual([]);
    expect(progressLogView(s)).toEqual([]);
    expect(sessionSummaryView(s)).toBeUndefined();
    expect(publicProgress(s).sessionSummary).toBeUndefined();
  });

  it('prompt handoff 只消费投影 progressLog，不读旧 metadata 副本', () => {
    const metadata = {
      stepCount: 1,
      progressLog: [{ step: 1, action: 'progress', summary: '旧 metadata 进展' }],
      sessionSummary: '旧 metadata 摘要',
    } as WorkUnitMetadata;
    const fromLegacyOnly = buildHandoffSection(metadata, true, 2000, null, undefined, []);
    expect(fromLegacyOnly.section).not.toContain('旧 metadata 进展');
    const derived = [{ step: 1, action: 'progress', summary: 'StepRecord 进展' }];
    const fromProjection = buildHandoffSection(metadata, true, 2000, null, undefined, derived);
    expect(fromProjection.section).toContain('StepRecord 进展');
  });

  it('公开 metadata 投影输出派生 progressLog/sessionSummary，形状保持兼容', () => {
    const s = snapshot({
      assignments: [assignment('a-1', 1)],
      currentAssignmentId: 'a-1',
      stepRecords: [step('a-1', 1, { result: 'x'.repeat(210), sessionSummary: '新滚动摘要' })],
    });
    const projected = parseSnapshotMetadata(s);
    expect(projected.sessionSummary).toBe('新滚动摘要');
    expect(projected.progressLog).toEqual([
      { step: 1, action: 'progress', summary: 'x'.repeat(200), at: NOW },
    ]);
    const raw = JSON.parse(projectSnapshotMetadata(s) ?? '{}') as Record<string, unknown>;
    expect(raw.progressLog).toHaveLength(1);
    expect(raw.sessionSummary).toBe('新滚动摘要');
  });
});

describe('M5-3 ExecutionJournal StepRecord 唯一正本', () => {
  let tmpDir: string;
  let store: WorkUnitStore;
  let repository: WorkUnitMetadataRepository;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-projection-'));
    initStore(tmpDir);
    store = getWorkUnitStore();
    repository = new WorkUnitMetadataRepository(store);
  });

  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  async function createWuWithAttempts(): Promise<WorkUnitSnapshot> {
    const current = snapshot({
      assignments: [assignment('a-1', 1), assignment('a-2', 2)],
      currentAssignmentId: 'a-1',
    });
    await store.commitSnapshot({
      type: 'created', wuId: current.id, timestamp: NOW, data: current as unknown as Record<string, unknown>,
    }, current);
    return current;
  }

  function input(wu: WorkUnitSnapshot, assignmentId: string, summary: string, sessionSummary?: string) {
    return {
      wu: snapshotToData(wu),
      metadata: {},
      action: 'progress' as const,
      result: {
        action: 'progress' as const,
        assignmentId,
        summary,
        ...(sessionSummary !== undefined ? { sessionSummary } : {}),
        metadataUpdates: {
          progressLog: [{ step: 99, action: 'progress', summary: '不应写入旧副本' }],
          sessionSummary: '不应写入旧副本',
        },
      },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    };
  }

  it('只追加 StepRecord 并按计数派生 progressTotal，不写 metadata 旧键与 Assignment.progress', async () => {
    const created = await createWuWithAttempts();
    const journal = new ExecutionJournal(repository);
    const updated = await journal.recordStepResult(input(created, 'a-1', '第一步', '新摘要'));
    expect(updated).not.toBeNull();
    expect(updated!.stepRecords).toHaveLength(1);
    expect(updated!.stepRecords![0]).toMatchObject({
      assignmentId: 'a-1', step: 1, action: 'progress', result: '第一步', sessionSummary: '新摘要',
    });
    const a1 = updated!.assignments!.find(a => a.id === 'a-1')!;
    expect(a1.progress).toEqual([]);
    expect(a1.progressTotal).toBeUndefined();
    expect(publicProgress(updated!).progressTotal).toBe(1);
    const rawMeta = JSON.parse(updated!.metadata ?? '{}') as Record<string, unknown>;
    expect(rawMeta.progressLog).toBeUndefined();
    expect(rawMeta.sessionSummary).toBeUndefined();
    expect(parseSnapshotMetadata(updated!).progressLog).toEqual([
      { step: 1, action: 'progress', summary: '第一步', at: expect.any(String) },
    ]);
    expect(parseSnapshotMetadata(updated!).sessionSummary).toBe('新摘要');
  });

  it('迟到 Attempt 不能追加到当前 Attempt', async () => {
    const created = await createWuWithAttempts();
    const journal = new ExecutionJournal(repository);
    await journal.recordStepResult(input(created, 'a-1', '旧轮次第一步'));
    // 有界写窗口只内联当前 Attempt，切换 Attempt 需把新轮次一并带入快照（生产 claim 同路径）。
    await repository.mutateSnapshot(created.id, current => ({
      ...current,
      assignments: [...(current.assignments ?? []).filter(a => a.id !== 'a-2'), assignment('a-2', 2)],
      currentAssignmentId: 'a-2',
    }));
    const [before] = await store.getIndex({ id: created.id });

    const late = await journal.recordStepResult(input(snapshotToData(before), 'a-1', '迟到步骤'));
    expect(late).toBeNull();
    const [after] = await store.getIndex({ id: created.id });
    expect(after.stepRecords).toHaveLength(1);
    expect(after.stepRecords![0].result).toBe('旧轮次第一步');

    const fresh = await journal.recordStepResult(input(snapshotToData(after), 'a-2', '新轮次步骤'));
    expect(fresh).not.toBeNull();
    expect(currentSteps(fresh!, 'a-1').map(r => r.result)).toEqual(['旧轮次第一步']);
    expect(currentSteps(fresh!, 'a-2').map(r => r.result)).toEqual(['新轮次步骤']);
  });
});
