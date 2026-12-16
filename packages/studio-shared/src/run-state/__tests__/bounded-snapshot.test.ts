import { describe, expect, it } from 'vitest';
import { emptyRunHistoryWatermarks } from '../run-state-codec';
import {
  COMPLETED_EFFECT_CARD_LIMIT,
  CURRENT_ATTEMPT_PROGRESS_LIMIT,
  foldVersionedEntries,
  joinBoundedSnapshot,
  splitBoundedSnapshot,
  type BoundedSnapshotExtras,
} from '../bounded-snapshot';
import { RunStateValidationError, type RunSnapshotBase } from '../types';

const NOW = '2026-12-15T00:00:00.000Z';

type Snapshot = RunSnapshotBase & {
  stepRecords?: Array<{ id: string; summary: string; assignmentId?: string; action?: string }>;
  attemptSummary?: BoundedSnapshotExtras['attemptSummary'];
  effectSummary?: BoundedSnapshotExtras['effectSummary'];
  receiptSummary?: BoundedSnapshotExtras['receiptSummary'];
};

function attempt(id: string, num: number, status: string, extra: Record<string, unknown> = {}) {
  return { id, attempt: num, status, tokenCount: 0, transcriptCount: 0, progress: [], evidence: [], ...extra };
}

function fullSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    id: 'run-1',
    status: 'active',
    createdAt: NOW,
    updatedAt: NOW,
    currentAssignmentId: 'att-3',
    assignments: [
      attempt('att-1', 1, 'succeeded', { tokenCount: 40, progress: [{ step: 1 }], progressTotal: 1, evidence: [{ level: 'l1' }] }),
      attempt('att-2', 2, 'superseded', { tokenCount: 60, progress: [{ step: 2 }], progressTotal: 1, evidence: [] }),
      attempt('att-3', 3, 'running', {
        progress: Array.from({ length: 8 }, (_, i) => ({ step: i + 3 })),
      }),
    ],
    stepRecords: [{ id: 'step-1', summary: 'one' }, { id: 'step-2', summary: 'two' }],
    effects: [
      { id: 'eff-1', idempotencyKey: 'k1', status: 'succeeded' },
      { id: 'eff-2', idempotencyKey: 'k2', status: 'queued' },
    ],
    effectReceipts: [
      { id: 'rcpt-1', effectId: 'eff-1', idempotencyKey: 'k1', outcome: 'succeeded', recovery: 'queued-restarted', result: { duplicatePrevented: true } },
      { id: 'rcpt-2', effectId: 'eff-1', idempotencyKey: 'k1', outcome: 'retrying' },
    ],
    ...overrides,
  };
}

describe('bounded-snapshot 纯拆分/重组', () => {
  it('full-snapshot 只内联当前轮次并截断 progress；重复提交同一完整快照零历史重追加', () => {
    const zero = emptyRunHistoryWatermarks();
    const first = splitBoundedSnapshot(fullSnapshot(), { mode: 'full-snapshot', currentWatermarks: zero });

    expect(first.snapshot.assignments?.map(a => a.id)).toEqual(['att-3']);
    const inline = first.snapshot.assignments![0] as { progress: unknown[]; progressTotal: number };
    expect(inline.progress).toHaveLength(CURRENT_ATTEMPT_PROGRESS_LIMIT);
    expect(inline.progressTotal).toBe(8);
    expect(first.snapshot.stepRecords ?? []).toEqual([]);
    expect(first.snapshot.effectReceipts ?? []).toEqual([]);
    expect(first.history.attempts.map(a => a.id)).toEqual(['att-1', 'att-2']);
    expect(first.history.steps.map(s => s.id)).toEqual(['step-1', 'step-2']);
    expect(first.history.receipts.map(r => r.id)).toEqual(['rcpt-1', 'rcpt-2']);
    expect(first.snapshot.attemptSummary?.totals).toEqual({ tokenCount: 100, transcriptCount: 0, progressCount: 10, evidenceCount: 1 });

    const watermarks = {
      attempts: { offset: 100, count: 2 },
      steps: { offset: 80, count: 2 },
      receipts: { offset: 90, count: 2 },
    };
    const again = splitBoundedSnapshot(fullSnapshot(), { mode: 'full-snapshot', currentWatermarks: watermarks }, first.snapshot);
    expect(again.history).toEqual({ attempts: [], steps: [], receipts: [] });
    expect(again.assumedCommitted?.attempts.map(a => a.id)).toEqual(['att-1', 'att-2']);
    expect(again.snapshot.attemptSummary).toEqual(first.snapshot.attemptSummary);
    expect(again.snapshot.effectSummary).toEqual(first.snapshot.effectSummary);
    expect(again.snapshot.receiptSummary).toEqual(first.snapshot.receiptSummary);
  });

  it('full-snapshot 拒绝重复 ID、切换轮次时漏带退休内联轮次，以及未完结 Effect 超限时保留近期终态卡', () => {
    const base = fullSnapshot();
    expect(() => splitBoundedSnapshot({ ...base, assignments: [...base.assignments!, base.assignments![0]] }, {
      mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks(),
    })).toThrow(RunStateValidationError);

    const prevBounded = splitBoundedSnapshot(base, { mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks() }).snapshot;
    expect(() => splitBoundedSnapshot({ ...base, currentAssignmentId: 'att-4', assignments: [attempt('att-4', 4, 'running')] }, {
      mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks(),
    }, prevBounded)).toThrow(/retiring inline attempt missing/);

    const effects = Array.from({ length: COMPLETED_EFFECT_CARD_LIMIT + 5 }, (_, i) => ({
      id: `eff-${i}`, idempotencyKey: `k-${i}`, status: i === 0 ? 'queued' : 'succeeded',
    }));
    const bounded = splitBoundedSnapshot(fullSnapshot({ effects }), {
      mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks(),
    }).snapshot;
    expect(bounded.effects).toHaveLength(COMPLETED_EFFECT_CARD_LIMIT + 1);
    expect(bounded.effects?.[0].id).toBe('eff-0');
    expect(bounded.effectSummary).toEqual({ total: COMPLETED_EFFECT_CARD_LIMIT + 5, byStatus: { succeeded: COMPLETED_EFFECT_CARD_LIMIT + 4, queued: 1 } });
  });

  it('bounded-update 只归档刚离开内联槽位的上一轮次；退休最终值、增量 receipts 与同批重复 ID 计数准确', () => {
    const initial = splitBoundedSnapshot(fullSnapshot(), { mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks() });
    const prev = initial.snapshot as Snapshot;
    const watermarks = {
      attempts: { offset: 100, count: 2 },
      steps: { offset: 80, count: 2 },
      receipts: { offset: 90, count: 2 },
    };
    const next: Snapshot = {
      ...prev,
      currentAssignmentId: 'att-4',
      assignments: [
        attempt('att-3', 3, 'succeeded', { tokenCount: 150, progress: [{ step: 9 }, { step: 10 }], progressTotal: 10, evidence: [{ level: 'l1' }, { level: 'l2' }] }),
        attempt('att-4', 4, 'running'),
      ],
      stepRecords: [{ id: 'step-3', summary: 'three' }],
      effects: [
        { id: 'eff-1', idempotencyKey: 'k1', status: 'succeeded' },
        { id: 'eff-2', idempotencyKey: 'k2', status: 'succeeded' },
      ],
      effectReceipts: [
        { id: 'rcpt-3', effectId: 'eff-2', idempotencyKey: 'k2', outcome: 'retrying', result: { duplicatePrevented: true } },
        { id: 'rcpt-3', effectId: 'eff-2', idempotencyKey: 'k2', outcome: 'retrying', result: { duplicatePrevented: true } },
        { id: 'rcpt-4', effectId: 'eff-2', idempotencyKey: 'k2', outcome: 'succeeded', recovery: 'running-reconciled' },
      ],
    };

    const split = splitBoundedSnapshot(next, { mode: 'bounded-update', currentWatermarks: watermarks }, prev);
    expect(split.history.attempts.map(a => a.id)).toEqual(['att-3']);
    expect(split.history.steps.map(s => s.id)).toEqual(['step-3']);
    expect(split.history.receipts.map(r => r.id)).toEqual(['rcpt-3', 'rcpt-3', 'rcpt-4']);
    expect(split.snapshot.attemptSummary).toEqual({
      count: 4,
      maxAttempt: 4,
      lastAssignmentId: 'att-4',
      totals: { tokenCount: 250, transcriptCount: 0, progressCount: 12, evidenceCount: 3 },
    });
    expect(split.snapshot.effectSummary).toEqual({ total: 2, byStatus: { succeeded: 2 } });
    expect(split.snapshot.receiptSummary).toEqual({
      byOutcome: { succeeded: 2, retrying: 2 },
      recoveryChecks: 2,
      duplicatesPrevented: 2,
    });

    const replay = splitBoundedSnapshot(next, { mode: 'bounded-update', currentWatermarks: watermarks }, prev);
    expect(replay.snapshot).toEqual(split.snapshot);
  });

  it('full-snapshot progressCount 按 StepRecord 的 assignmentId 派生，无 StepRecord 的 Attempt 才回退旧字段', () => {
    const snapshot = fullSnapshot({
      currentAssignmentId: 'att-2',
      assignments: [
        attempt('att-1', 1, 'succeeded', { progress: [{ step: 1 }, { step: 2 }], progressTotal: 5 }),
        attempt('att-2', 2, 'running', { progress: [{ step: 3 }], progressTotal: 4 }),
        attempt('att-3', 3, 'superseded', { progress: [], progressTotal: 3 }),
      ],
      stepRecords: [
        { id: 's1', summary: 'a1-progress', assignmentId: 'att-1', action: 'progress' },
        { id: 's2', summary: 'a1-complete', assignmentId: 'att-1', action: 'complete' },
        { id: 's3', summary: 'a1-failed', assignmentId: 'att-1', action: 'failed' },
        { id: 's4', summary: 'a2-progress', assignmentId: 'att-2', action: 'progress' },
        { id: 's5', summary: 'a2-progress', assignmentId: 'att-2', action: 'progress' },
      ],
    });
    const split = splitBoundedSnapshot(snapshot, {
      mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks(),
    });
    // att-1：有 StepRecord（1 progress + 1 complete，忽略 failed 与旧 progressTotal 5）= 2
    // att-2：有 StepRecord（2 progress，忽略旧 progressTotal 4）= 2
    // att-3：无 StepRecord，回退旧 progressTotal = 3
    expect(split.snapshot.attemptSummary?.totals.progressCount).toBe(7);
  });

  it('full-snapshot progressCount：旧 v12 StepRecord 全部不带 action 时回退 legacy progressTotal/progress', () => {
    const snapshot = fullSnapshot({
      currentAssignmentId: 'att-1',
      assignments: [
        attempt('att-1', 1, 'running', { progress: [{ step: 1 }, { step: 2 }], progressTotal: 7 }),
      ],
      stepRecords: [
        { id: 's1', summary: 'r1', assignmentId: 'att-1' },
        { id: 's2', summary: 'r2', assignmentId: 'att-1' },
      ],
    });
    const split = splitBoundedSnapshot(snapshot, {
      mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks(),
    });
    expect(split.snapshot.attemptSummary?.totals.progressCount).toBe(7);
  });

  it('bounded-update progressCount：legacy 首次写入被 StepRecord 替换，多 Attempt 增量不串，退休轮次保留计数', () => {
    const watermarks = { attempts: { offset: 0, count: 0 }, steps: { offset: 0, count: 0 }, receipts: { offset: 0, count: 0 } };
    const initial = splitBoundedSnapshot(fullSnapshot({
      currentAssignmentId: 'att-1',
      assignments: [attempt('att-1', 1, 'running', { progress: [{ step: 1 }, { step: 2 }], progressTotal: 2 })],
      stepRecords: [],
    }), { mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks() });
    const prev0 = initial.snapshot as Snapshot;
    expect(prev0.attemptSummary?.totals.progressCount).toBe(2);

    // 第一次写 StepRecord：journal 同步清空该 Attempt 的 legacy progress/progressTotal，旧计数被 StepRecord 计数替换。
    const next1: Snapshot = {
      ...prev0,
      assignments: [attempt('att-1', 1, 'running')],
      stepRecords: [{ id: 's1', summary: 'one', assignmentId: 'att-1', action: 'progress' }],
    };
    const split1 = splitBoundedSnapshot(next1, { mode: 'bounded-update', currentWatermarks: watermarks }, prev0);
    expect(split1.snapshot.attemptSummary?.totals.progressCount).toBe(1);

    // 同一 Attempt 再追加一步：在上次累计上 +1，不重复计入旧值。
    const prev1 = split1.snapshot as Snapshot;
    const next2: Snapshot = {
      ...prev1,
      assignments: [attempt('att-1', 1, 'running')],
      stepRecords: [{ id: 's2', summary: 'two', assignmentId: 'att-1', action: 'progress' }],
    };
    const split2 = splitBoundedSnapshot(next2, { mode: 'bounded-update', currentWatermarks: watermarks }, prev1);
    expect(split2.snapshot.attemptSummary?.totals.progressCount).toBe(2);

    // 换新 Attempt：退休 att-1 的既有计数保留，新 att-2 的 complete StepRecord +1。
    const prev2 = split2.snapshot as Snapshot;
    const next3: Snapshot = {
      ...prev2,
      currentAssignmentId: 'att-2',
      assignments: [attempt('att-1', 1, 'succeeded'), attempt('att-2', 2, 'running')],
      stepRecords: [{ id: 's3', summary: 'done', assignmentId: 'att-2', action: 'complete' }],
    };
    const split3 = splitBoundedSnapshot(next3, { mode: 'bounded-update', currentWatermarks: watermarks }, prev2);
    expect(split3.snapshot.attemptSummary?.totals.progressCount).toBe(3);

    // 再退休 att-2：att-2 已有 StepRecord，退休不丢失；新 att-3 的 progress +1。
    const prev3 = split3.snapshot as Snapshot;
    const next4: Snapshot = {
      ...prev3,
      currentAssignmentId: 'att-3',
      assignments: [attempt('att-2', 2, 'succeeded'), attempt('att-3', 3, 'running')],
      stepRecords: [{ id: 's4', summary: 'three', assignmentId: 'att-3', action: 'progress' }],
    };
    const split4 = splitBoundedSnapshot(next4, { mode: 'bounded-update', currentWatermarks: watermarks }, prev3);
    expect(split4.snapshot.attemptSummary?.totals.progressCount).toBe(4);
  });

  it('foldVersionedEntries 同 ID 取末版且保留首现顺序；joinBoundedSnapshot 内联覆盖历史并剥离内部摘要', () => {
    const v1 = { id: 'a1', attempt: 1, status: 'running' };
    const v2 = { id: 'a1', attempt: 1, status: 'cancelled' };
    const b1 = { id: 'b1', attempt: 2, status: 'succeeded' };
    const folded = foldVersionedEntries([v1, b1, v2]);
    expect(folded.map(entry => [entry.id, entry.status])).toEqual([['a1', 'cancelled'], ['b1', 'succeeded']]);

    const bounded = splitBoundedSnapshot(fullSnapshot(), { mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks() }).snapshot;
    const joined = joinBoundedSnapshot(bounded, {
      attempts: [attempt('att-3', 3, 'cancelled'), ...folded],
      steps: [{ id: 'step-1', summary: 'one' }],
      receipts: [{ id: 'rcpt-1', effectId: 'eff-1', outcome: 'succeeded' }],
    });
    expect(joined.assignments?.map(a => [a.id, a.status])).toEqual([
      ['a1', 'cancelled'], ['b1', 'succeeded'], ['att-3', 'running'],
    ]);
    expect(joined.stepRecords).toEqual([{ id: 'step-1', summary: 'one' }]);
    expect(joined.effectReceipts).toHaveLength(1);
    expect(joined).not.toHaveProperty('attemptSummary');
    expect(joined).not.toHaveProperty('effectSummary');
    expect(joined).not.toHaveProperty('receiptSummary');
  });
});
