export const RUN_STATE_SCHEMA_VERSION = 1;

export const RUN_HISTORY_LOGS = ['attempts', 'steps', 'receipts', 'activities'] as const;
export type RunHistoryLog = (typeof RUN_HISTORY_LOGS)[number];

export interface RunHistoryEntry {
  id: string;
}

export interface RunHistoryMap {
  attempts: RunHistoryEntry;
  steps: RunHistoryEntry;
  receipts: RunHistoryEntry;
  /** M1（greenfield 反方改造）：已处理 outbox 活动摘要历史行（ack 时追加，长期保留不按窗口删除）。 */
  activities: RunHistoryEntry;
}

/** 单个历史 JSONL 的已提交字节水位与条数；[0, offset) 为已提交前缀。 */
export interface RunHistoryWatermark {
  offset: number;
  count: number;
}

export type RunHistoryWatermarks = Record<RunHistoryLog, RunHistoryWatermark>;

export type RunHistoryBatch<THistory extends RunHistoryMap = RunHistoryMap> = {
  [K in RunHistoryLog]?: readonly THistory[K][];
};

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
  /** M1 additive 可选：各历史 JSONL 已提交水位；缺省视为全零，未提交尾部不可见。 */
  history?: RunHistoryWatermarks;
}

export interface RunStateDraft<TSnapshot extends RunSnapshotBase> {
  snapshot: TSnapshot;
  outbox?: RunOutboxEntry[];
}

export type RunStateConflictReason = 'already-exists' | 'revision' | 'fencing' | 'history-id';

/** 写路径输入模式：bounded-update = mutator 基于有界当前态（不携带全量历史，history 数组仅含本次新增增量）；full-snapshot = 调用方传入完整业务快照 */
export type RunSnapshotWriteMode = 'bounded-update' | 'full-snapshot';

export interface RunSnapshotSplitContext {
  mode: RunSnapshotWriteMode;
  currentWatermarks: RunHistoryWatermarks;
}

/** 配置 snapshotCodec 时，update/updateWithHistory 的 mutator 收到的有界当前态（无全量历史数组；完整历史请经 read(runId) 读取）。 */
export type BoundedRunSnapshot<TSnapshot extends RunSnapshotBase> = Omit<TSnapshot, 'assignments' | 'stepRecords' | 'effectReceipts'> & {
  assignments?: TSnapshot['assignments'];
  stepRecords?: Array<{ id: string }>;
  effectReceipts?: Array<{ id: string }>;
};

/** 业务完整快照与有界落盘快照的拆分/重组接缝；由领域持久化深模块注入，调用方不直接接触 JSONL。 */
export interface RunStateSnapshotCodec<
  TSnapshot extends RunSnapshotBase,
  THistory extends RunHistoryMap = RunHistoryMap,
> {
  /** 允许同稳定 ID 追加新版本行并在 join 时折叠的日志（如 attempts 的终态取消修正）；其余日志同 ID 异内容抛冲突 */
  versionedLogs?: readonly RunHistoryLog[];
  split(
    current: TSnapshot | null,
    next: TSnapshot,
    context: RunSnapshotSplitContext,
  ): {
    snapshot: TSnapshot;
    history?: RunHistoryBatch<THistory>;
    /** full-snapshot 下编号未递增而假定已提交的历史条目；store 须核验其确在已提交日志中（有改动则追加版本行），杜绝静默丢新 ID */
    assumedCommitted?: RunHistoryBatch<THistory>;
  };
  join(
    persisted: RunState<TSnapshot>,
    history: { [K in RunHistoryLog]: THistory[K][] },
  ): TSnapshot;
}

export interface ReadRunHistoryOptions {
  /** 仅返回命中稳定 ID 的记录（保持日志原始顺序） */
  ids?: readonly string[];
  /** 跳过前 N 条已提交记录 */
  offset?: number;
  /** 最多返回 N 条已提交记录 */
  limit?: number;
}

export class RunStateConflictError extends Error {
  override readonly name = 'RunStateConflictError';
  constructor(
    public readonly runId: string,
    public readonly reason: RunStateConflictReason,
    public readonly expected?: { revision?: number; assignmentId?: string | null; updatedAt?: string; id?: string },
    public readonly actual?: { revision?: number; assignmentId?: string | null; updatedAt?: string; id?: string },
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
