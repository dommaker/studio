export const RUN_STATE_SCHEMA_VERSION = 1;

export interface RunOutboxEntry {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
  attempts?: number;
  processedAt?: string;
}

/** 与 v11 WorkUnitSnapshot 结构对齐的最小输入形状；API 侧可传入更具体的子类型。 */
export interface RunSnapshotBase {
  id: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  currentAssignmentId?: string | null;
  assignments?: readonly { id: string; attempt: number; status: string }[];
  effects?: readonly { id: string; idempotencyKey: string; status: string }[];
  effectReceipts?: readonly { id: string; effectId: string; idempotencyKey: string; outcome: string }[];
}

export interface RunState<TSnapshot extends RunSnapshotBase = RunSnapshotBase> {
  schemaVersion: number;
  runId: string;
  revision: number;
  updatedAt: string;
  snapshot: TSnapshot;
  outbox: RunOutboxEntry[];
}

export interface RunStateDraft<TSnapshot extends RunSnapshotBase> {
  snapshot: TSnapshot;
  outbox?: RunOutboxEntry[];
}

export type RunStateConflictReason = 'already-exists' | 'revision' | 'fencing';

export class RunStateConflictError extends Error {
  override readonly name = 'RunStateConflictError';
  constructor(
    public readonly runId: string,
    public readonly reason: RunStateConflictReason,
    public readonly expected?: { revision?: number; assignmentId?: string | null; updatedAt?: string },
    public readonly actual?: { revision?: number; assignmentId?: string | null; updatedAt?: string },
  ) {
    super(`RunState conflict (${reason}): ${runId}`);
  }
}

export class RunStateValidationError extends Error {
  override readonly name = 'RunStateValidationError';
  constructor(
    public readonly filePath: string,
    detail: string,
  ) {
    super(`RunState validation failed (${filePath}): ${detail}`);
  }
}
