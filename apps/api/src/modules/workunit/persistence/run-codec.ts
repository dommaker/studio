import {
  COMPLETED_EFFECT_CARD_LIMIT,
  emptyRunHistoryWatermarks,
  joinBoundedSnapshot,
  splitBoundedSnapshot,
  type BoundedAttemptSummary,
  type BoundedEffectSummary,
  type BoundedReceiptSummary,
  type BoundedSnapshotExtras,
  type RunHistoryMap,
  type RunSnapshotSplitContext,
  type RunState,
  type RunStateSnapshotCodec,
} from '@dommaker/studio-shared/run-state';
import type {
  AssignmentRecord,
  EffectReceipt,
  StepRecord,
  WorkUnitSnapshot,
} from '../persistence-types.js';

export { COMPLETED_EFFECT_CARD_LIMIT };

export interface WorkUnitHistoryMap extends RunHistoryMap {
  attempts: AssignmentRecord;
  steps: StepRecord;
  receipts: EffectReceipt;
}

export type PersistedAttemptSummary = BoundedAttemptSummary;
export type PersistedEffectSummary = BoundedEffectSummary;
export type PersistedReceiptSummary = BoundedReceiptSummary;

/** v13 落盘快照：只内联当前 Attempt、有界摘要与未完结/近期终态 Effect 幂等卡；历史正文只在 JSONL。 */
export type PersistedWorkUnitSnapshot = WorkUnitSnapshot & BoundedSnapshotExtras;

export function toPersistedWorkUnitSnapshot(
  snapshot: WorkUnitSnapshot,
  context: RunSnapshotSplitContext = { mode: 'full-snapshot', currentWatermarks: emptyRunHistoryWatermarks() },
  previousSnapshot?: WorkUnitSnapshot | null,
): {
  snapshot: PersistedWorkUnitSnapshot;
  history: { attempts: AssignmentRecord[]; steps: StepRecord[]; receipts: EffectReceipt[] };
  assumedCommitted?: { attempts: AssignmentRecord[] };
} {
  return splitBoundedSnapshot(snapshot, context, previousSnapshot) as unknown as {
    snapshot: PersistedWorkUnitSnapshot;
    history: { attempts: AssignmentRecord[]; steps: StepRecord[]; receipts: EffectReceipt[] };
    assumedCommitted?: { attempts: AssignmentRecord[] };
  };
}

export function joinWorkUnitSnapshot(
  persisted: WorkUnitSnapshot,
  history: { attempts: AssignmentRecord[]; steps: StepRecord[]; receipts: EffectReceipt[] },
): WorkUnitSnapshot {
  return joinBoundedSnapshot(persisted as PersistedWorkUnitSnapshot, history) as WorkUnitSnapshot;
}

export const workUnitSnapshotCodec: RunStateSnapshotCodec<WorkUnitSnapshot, WorkUnitHistoryMap> = {
  versionedLogs: ['attempts'],
  split(current, next, context) {
    return toPersistedWorkUnitSnapshot(next, context, current);
  },
  join(persisted: RunState<WorkUnitSnapshot>, history) {
    return joinWorkUnitSnapshot(persisted.snapshot, history);
  },
};
