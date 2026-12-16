import type { RunOutboxEntry, RunSummaryIndexCodec } from '@dommaker/studio-shared/run-state';
import type { EffectRecord, WorkUnitEventType, WorkUnitSnapshot } from '../persistence-types.js';
import type { PersistedAttemptSummary, PersistedEffectSummary, PersistedReceiptSummary } from './run-codec.js';

export interface WorkUnitRunActivity {
  revision: number;
  type: WorkUnitEventType;
  timestamp: string;
  assigneeId?: string | null;
  assigneeRoleId?: string | null;
  assigneeInstanceId?: string | null;
  waitingForInput?: boolean;
  waitingReason?: string;
}

/** 列表/恢复/活动流共用的有界摘要：不含 StepRecord、历史 Attempt 或 Receipt 正文。 */
export interface WorkUnitRunSummary {
  snapshot: WorkUnitSnapshot;
  activities: WorkUnitRunActivity[];
  pendingOutbox: RunOutboxEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isWorkUnitRunActivity(value: unknown): value is WorkUnitRunActivity {
  if (!isRecord(value)) return false;
  return typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 1
    && typeof value.type === 'string' && typeof value.timestamp === 'string'
    && Number.isFinite(Date.parse(value.timestamp));
}

export function toWorkUnitRunSummary(state: { revision: number; snapshot: WorkUnitSnapshot; outbox: RunOutboxEntry[] }): WorkUnitRunSummary {
  const s = state.snapshot;
  const mandate = s.mandate?.revokedAt
    ? { revokedAt: s.mandate.revokedAt } as WorkUnitSnapshot['mandate']
    : undefined;
  const effects: EffectRecord[] | undefined = s.effects;
  return {
    snapshot: {
      id: s.id,
      parentId: s.parentId,
      type: s.type,
      scope: s.scope,
      status: s.status,
      assigneeId: s.assigneeId,
      assigneeRoleId: s.assigneeRoleId,
      assigneeInstanceId: s.assigneeInstanceId,
      channelId: s.channelId,
      projectPath: s.projectPath,
      failureType: s.failureType,
      retryCount: s.retryCount,
      timeoutAt: s.timeoutAt,
      reqId: s.reqId,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      claimedAt: s.claimedAt,
      completedAt: s.completedAt,
      closedAt: s.closedAt,
      metadata: s.metadata,
      currentAssignmentId: s.currentAssignmentId,
      ...((s as { attemptSummary?: PersistedAttemptSummary }).attemptSummary
        ? { attemptSummary: (s as { attemptSummary?: PersistedAttemptSummary }).attemptSummary }
        : {}),
      ...((s as { effectSummary?: PersistedEffectSummary }).effectSummary
        ? { effectSummary: (s as { effectSummary?: PersistedEffectSummary }).effectSummary }
        : {}),
      ...((s as { receiptSummary?: PersistedReceiptSummary }).receiptSummary
        ? { receiptSummary: (s as { receiptSummary?: PersistedReceiptSummary }).receiptSummary }
        : {}),
      ...(s.execution ? { execution: s.execution } : {}),
      ...(s.wait ? { wait: s.wait } : {}),
      ...(s.approval ? { approval: s.approval } : {}),
      ...(s.delivery ? { delivery: s.delivery } : {}),
      ...(effects ? { effects } : {}),
      ...(mandate ? { mandate } : {}),
    },
    activities: state.outbox.flatMap(entry => isWorkUnitRunActivity(entry.payload.activity) ? [entry.payload.activity] : []),
    pendingOutbox: state.outbox.filter(entry => !entry.processedAt),
  };
}

export const workUnitSummaryCodec: RunSummaryIndexCodec<WorkUnitSnapshot, WorkUnitRunSummary> = {
  summarize: state => toWorkUnitRunSummary(state),
  parseSummary: value => {
    if (!isRecord(value) || !isRecord(value.snapshot) || typeof value.snapshot.id !== 'string'
      || !Array.isArray(value.activities) || !Array.isArray(value.pendingOutbox)) {
      throw new Error('invalid WorkUnit run summary');
    }
    return value as unknown as WorkUnitRunSummary;
  },
};
