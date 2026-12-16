/**
 * WorkUnitStore — WorkUnit 域私有运行态 Store（v13 有界 RunStateStore 为物理提交引擎）
 *
 * 正常读写提交 data/workunits/runs/<runId>/{state.json, attempts.jsonl, steps.jsonl, receipts.jsonl}：
 * - 拆分/重组集中在 persistence/run-codec.ts：state.json 只保有界当前态与提交水位，历史正文在 JSONL；
 * - 点查直读并重组目标 Run 的已提交历史；列表读内存索引（跨进程目录代际变化自动重扫）；
 * - 写路径在同一把 workunits/lock 内先 CAS/fencing，再追加 JSONL + fsync，最后原子 rename state.json；
 *   outbox payload 只存有界快照，投递前经 hydrateSnapshot 重组；不再写 events.jsonl / index.json / current/；
 * - v11 读取由 shared 显式迁移 codec 承担；只有测试消费者的旧参照 Store 已随 M2-T2 删除。
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import { readMetricsBegin, emitReadMetric } from '@dommaker/studio-shared/read-metrics';
import {
  assignedInstanceId,
  assignedRoleId,
  allowsClaimBy,
  claimAssignment,
  assignmentMatchesInstance,
  assignmentMatchesRole,
} from './assignment-identity.js';
import {
  RunStateConflictError,
  RunStateStore,
  applyWorkUnitFilter,
  foldVersionedEntries,
  parseWorkUnitIndexContent as parseSharedWorkUnitIndexContent,
  type RunHistoryEntry,
  type RunHistoryWatermarks,
  type RunOutboxEntry,
  type RunState,
} from '@dommaker/studio-shared/run-state';
import { parseWuPmoId } from '@dommaker/studio-shared';
import type { EffectReceipt, WorkUnitEvent, WorkUnitEventType, WorkUnitSnapshot, WorkUnitFilter } from './persistence-types.js';
import { readRunWait } from './run-partitions.js';
import { assertWorkQueueTransition } from './work-queue-policy.js';
import { getWorkQueueMaxDepth } from './work-queue-config.js';
import { joinWorkUnitSnapshot, toPersistedWorkUnitSnapshot, workUnitSnapshotCodec, type WorkUnitHistoryMap } from './persistence/run-codec.js';
import { isWorkUnitRunActivity, workUnitSummaryCodec, type WorkUnitRunActivity, type WorkUnitRunSummary } from './persistence/run-summary.js';
export { FileWorkUnitEventLogReader } from './persistence/event-log-reader.js';
export { joinWorkUnitSnapshot, toPersistedWorkUnitSnapshot, workUnitSnapshotCodec } from './persistence/run-codec.js';
export type { PersistedWorkUnitSnapshot, WorkUnitHistoryMap } from './persistence/run-codec.js';
export { toWorkUnitRunSummary, workUnitSummaryCodec } from './persistence/run-summary.js';
export type { WorkUnitRunActivity, WorkUnitRunSummary } from './persistence/run-summary.js';

/** v12 outbox 已处理活动摘要保留窗口（覆盖 Overview 30d 指标窗口，防压缩丢增量） */
export const WORKUNIT_OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const WORKUNIT_OUTBOX_MAX_PROCESSED = 200;

export interface WorkUnitSummaryFilter {
  type?: string;
  status?: string;
  statuses?: readonly string[];
  /** 角色筛选：assigneeRoleId / assigneeId 任一命中 */
  assigneeId?: string;
  /** M5-1 additive：按执行实例归属筛选 */
  assigneeInstanceId?: string;
  assigneeIds?: readonly string[];
  channelId?: string;
  parentId?: string;
  failureType?: string;
  timedOutBeforeMs?: number;
  attributed?: boolean;
  q?: string;
  sortBy?: 'createdAt' | 'completedAt';
}

export function workUnitRunStateStoreOptions(ctx: FileStoreCore) {
  return {
    core: ctx,
    outboxProcessedRetentionMs: WORKUNIT_OUTBOX_RETENTION_MS,
    outboxProcessedMaxEntries: WORKUNIT_OUTBOX_MAX_PROCESSED,
    snapshotCodec: workUnitSnapshotCodec,
    persistentIndex: {
      dir: path.join(ctx.baseDir, 'workunits', 'indexes'),
      runsDir: path.join(ctx.baseDir, 'workunits', 'runs'),
      codec: workUnitSummaryCodec,
    },
    // M1（greenfield 反方改造）：ack 时把已处理条目的紧凑 activity 以稳定 id 追加进
    // activities.jsonl（第四类历史水位），随后该条目移出 state outbox（见数据目录契约 §4）。
    processedActivityFromEntry: (entry: RunOutboxEntry): RunHistoryEntry | null => {
      const activity = entry.payload.activity;
      const snapshotId = (entry.payload.snapshot as { id?: unknown } | undefined)?.id;
      if (!isWorkUnitRunActivity(activity) || typeof snapshotId !== 'string' || snapshotId.length === 0) return null;
      return { id: `activity:${snapshotId}:${activity.revision}`, ...activity };
    },
  };
}

export class WorkUnitSnapshotConflictError extends Error {
  override readonly name = 'WorkUnitSnapshotConflictError';
  constructor(wuId: string) {
    super(`WorkUnit snapshot conflict: ${wuId}`);
  }
}

export const LEASE_FLUSH_INTERVAL_MS = 60_000;

export function parseWorkUnitIndexContent(content: string, sourcePath = 'index.json'): WorkUnitSnapshot[] {
  return parseSharedWorkUnitIndexContent<WorkUnitSnapshot>(content, sourcePath);
}

export function applyFilter(snapshots: WorkUnitSnapshot[], filter?: WorkUnitFilter): WorkUnitSnapshot[] {
  return applyWorkUnitFilter(snapshots, filter);
}

export type WorkUnitCommitNotification = 'created' | 'status_changed';

export interface FileStoreWorkUnitOptions {
  leaseFlushIntervalMs?: number;
  runStateStore?: RunStateStore<WorkUnitSnapshot, WorkUnitHistoryMap>;
  /** M6：测试/装配可注入队列容量上限；缺省走 getWorkQueueMaxDepth()。 */
  workQueueMaxDepth?: number;
}

export interface WorkUnitReconcileResult {
  consistent: boolean;
  rebuilt: boolean;
  eventCount: number;
  indexCount: number;
  missingInIndex: number;
  staleInIndex: number;
  diverged: number;
}

interface PendingLeaseRefresh {
  assigneeId: string;
  claimedAt: string;
  assignmentId?: string;
  timeoutAt: string;
  updatedAt: string;
}

export interface PendingRunOutbox {
  runId: string;
  entry: RunOutboxEntry;
}

function buildRunActivity(
  revision: number,
  type: WorkUnitEventType,
  snapshot: WorkUnitSnapshot,
  at: string,
): WorkUnitRunActivity {
  const wait = readRunWait(snapshot);
  return {
    revision,
    type,
    timestamp: at,
    ...(assignedRoleId(snapshot) ? { assigneeId: assignedRoleId(snapshot), assigneeRoleId: assignedRoleId(snapshot) } : {}),
    ...(assignedInstanceId(snapshot) ? { assigneeInstanceId: assignedInstanceId(snapshot) } : {}),
    ...(wait.waitingForInput === true
      ? {
          waitingForInput: true,
          ...(typeof wait.waitingReason === 'string' ? { waitingReason: wait.waitingReason } : {}),
        }
      : {}),
  };
}

function outboxEntry(
  runId: string,
  revision: number,
  kind: WorkUnitCommitNotification,
  eventType: WorkUnitEventType,
  snapshot: WorkUnitSnapshot,
  previousStatus: string | undefined,
  at: string,
): RunOutboxEntry {
  return {
    id: `outbox:${runId}:${revision}:${kind}`,
    kind: kind === 'created' ? 'workunit.created' : 'workunit.status_changed',
    payload: {
      snapshot: toPersistedWorkUnitSnapshot(snapshot).snapshot,
      ...(previousStatus !== undefined ? { previousStatus } : {}),
      activity: buildRunActivity(revision, eventType, snapshot, at),
    },
    createdAt: at,
  };
}

function appendOutbox(
  current: readonly RunOutboxEntry[],
  runId: string,
  revision: number,
  notify: WorkUnitCommitNotification | false,
  eventType: WorkUnitEventType,
  snapshot: WorkUnitSnapshot,
  previousStatus: string | undefined,
  at: string,
): RunOutboxEntry[] {
  if (!notify) return [...current];
  return [...current, outboxEntry(runId, revision, notify, eventType, snapshot, previousStatus, at)];
}

export class WorkUnitStore {
  readonly runStates: RunStateStore<WorkUnitSnapshot, WorkUnitHistoryMap>;
  private readonly leaseFlushIntervalMs: number;
  private lastLeaseFlushAt: number;
  private readonly pendingLeaseRefreshes = new Map<string, PendingLeaseRefresh>();
  private readonly workQueueMaxDepth?: number;

  constructor(ctx: FileStoreCore, opts?: FileStoreWorkUnitOptions) {
    this.runStates = opts?.runStateStore ?? new RunStateStore<WorkUnitSnapshot, WorkUnitHistoryMap>(workUnitRunStateStoreOptions(ctx));
    this.leaseFlushIntervalMs = opts?.leaseFlushIntervalMs ?? LEASE_FLUSH_INTERVAL_MS;
    this.workQueueMaxDepth = opts?.workQueueMaxDepth;
    this.lastLeaseFlushAt = Date.now();
  }

  /**
   * M6：RunState 写锁内的迁移守卫（计数 + 写入同一临界区，防并发超卖）。
   * 口径见 work-queue-policy.ts；只对“从非占位进入 runnable”的写入计数，
   * 已有 unassigned/active 的更新/claim 直接放行。
   */
  private queueGuardTransition() {
    return async (
      current: WorkUnitSnapshot | null,
      next: WorkUnitSnapshot,
      listAll: () => Promise<readonly { snapshot: WorkUnitSnapshot }[]>,
    ): Promise<void> => {
      // 写锁内走持久摘要索引（O(1) stat + 内存遍历），避免每次状态/依赖变化或 create 全量裸读所有 state.json。
      const readAll = this.runStates.hasPersistentIndex
        ? async () => {
          const entries = await this.runStates.listGuardSummaryEntries<WorkUnitRunSummary>();
          return entries.map(entry => ({ snapshot: (entry.summary as WorkUnitRunSummary).snapshot }));
        }
        : listAll;
      await assertWorkQueueTransition(current, next, readAll, this.workQueueMaxDepth ?? getWorkQueueMaxDepth());
    };
  }

  /** 点查与无 id 列表均重组完整已提交历史（迁移对账/存量冷调用兼容）；热路径列表请用 listCurrentSnapshots/listBoundedSnapshots/querySummaries。 */
  async getIndex(filter?: WorkUnitFilter): Promise<WorkUnitSnapshot[]> {
    const t = readMetricsBegin();
    const t0 = t?.() ?? 0;
    if (filter?.id) {
      const state = await this.runStates.read(filter.id);
      const matched = state ? applyFilter([state.snapshot], filter) : [];
      if (t) emitReadMetric({
        file: this.runStates.statePath(filter.id), op: 'readJson',
        cacheHit: false, statMs: 0, readParseMs: t() - t0, cloneMs: 0,
      });
      return matched;
    }
    const states = await this.runStates.list();
    const t1 = t?.() ?? 0;
    const matched = applyFilter(states.map(state => state.snapshot), filter);
    if (t) emitReadMetric({
      file: `${this.runStates.runsDir}/index`, op: 'readIndexForQuery',
      cacheHit: true, statMs: 0, readParseMs: t1 - t0, cloneMs: t() - t1,
    });
    return matched;
  }

  getIndexVersion(): number {
    return this.runStates.getVersion();
  }

  async listCurrentSnapshots(): Promise<WorkUnitSnapshot[]> {
    return this.listBoundedSnapshots();
  }

  /** 全量扫描只读有界落盘快照（保留完整 Mandate/内联轮次/Effect 卡，不读 JSONL 历史），供观测与启动恢复等内部任务使用。 */
  async listBoundedSnapshots(filter?: WorkUnitFilter): Promise<WorkUnitSnapshot[]> {
    if (filter?.id) {
      const state = await this.runStates.readPersistedSnapshot(filter.id);
      return state ? applyFilter([state.snapshot], filter) : [];
    }
    const states = await this.runStates.listBounded();
    return applyFilter(states.map(state => state.snapshot), filter);
  }

  /** M3 列表下推：在持久摘要索引上完成过滤、排序与分页（不逐 Run stat、不读 JSONL）。 */
  async querySummaries(
    filter: WorkUnitSummaryFilter = {},
    page?: { page: number; limit: number },
  ): Promise<{ items: WorkUnitSnapshot[]; total: number }> {
    const matches = (s: WorkUnitSnapshot): boolean => {
      if (filter.type && s.type !== filter.type) return false;
      if (filter.status && s.status !== filter.status) return false;
      if (filter.statuses && !filter.statuses.includes(s.status)) return false;
      if (filter.assigneeId && !assignmentMatchesRole(s, filter.assigneeId)) return false;
      if (filter.assigneeInstanceId && !assignmentMatchesInstance(s, filter.assigneeInstanceId)) return false;
      if (filter.assigneeIds && !filter.assigneeIds.some(id => assignmentMatchesRole(s, id) || assignmentMatchesInstance(s, id))) return false;
      if (filter.channelId && s.channelId !== filter.channelId) return false;
      if (filter.parentId && s.parentId !== filter.parentId) return false;
      if (filter.failureType && s.failureType !== filter.failureType) return false;
      if (filter.timedOutBeforeMs !== undefined && !(s.timeoutAt && Date.parse(s.timeoutAt) <= filter.timedOutBeforeMs)) return false;
      if (filter.attributed !== undefined && (!!s.reqId || parseWuPmoId(s.metadata) !== null) !== filter.attributed) return false;
      if (filter.q && !s.scope.toLowerCase().includes(filter.q.toLowerCase())) return false;
      return true;
    };
    const compare = (a: WorkUnitSnapshot, b: WorkUnitSnapshot): number => {
      const diff = filter.sortBy === 'completedAt'
        ? Date.parse(b.completedAt ?? b.updatedAt) - Date.parse(a.completedAt ?? a.updatedAt)
        : Date.parse(b.createdAt) - Date.parse(a.createdAt);
      return diff || a.id.localeCompare(b.id);
    };
    if (this.runStates.hasPersistentIndex) {
      // M2：索引上单遍过滤 + 排序感知分页，不物化全部 Run 摘要数组、不深克隆快照
      const { items, total } = await this.runStates.queryIndexedSummaries<WorkUnitRunSummary>({
        filter: entry => matches(entry.summary.snapshot),
        compare: (a, b) => compare(a.summary.snapshot, b.summary.snapshot),
        ...(page ? { offset: (page.page - 1) * page.limit, limit: page.limit } : {}),
      });
      return { items: items.map(entry => entry.summary.snapshot), total };
    }
    const rows: WorkUnitSnapshot[] = (await this.runStates.listBounded()).map(state => state.snapshot).filter(matches);
    rows.sort(compare);
    const paged = page ? rows.slice((page.page - 1) * page.limit, page.page * page.limit) : rows;
    return { items: paged, total: rows.length };
  }

  /** 将有界快照与已提交历史重组；查询页传 preferPersisted 以权威当前态补齐内联轮次，outbox 传 historyWatermarks 还原事件时刻水位。 */
  async hydrateSnapshot(
    snapshot: WorkUnitSnapshot,
    opts?: { preferPersisted?: boolean; historyWatermarks?: RunHistoryWatermarks },
  ): Promise<WorkUnitSnapshot> {
    const base = opts?.preferPersisted
      ? ((await this.runStates.readPersistedSnapshot(snapshot.id))?.snapshot ?? snapshot)
      : snapshot;
    const history = opts?.historyWatermarks
      ? await this.runStates.readHistoryAt(snapshot.id, opts.historyWatermarks)
      : await this.runStates.readHistory(snapshot.id);
    return joinWorkUnitSnapshot(base, history);
  }

  async reconcileIndex(): Promise<WorkUnitReconcileResult> {
    const states = await this.runStates.scan();
    const indexCount = this.runStates.hasPersistentIndex
      ? await this.runStates.countIndexedSummaries()
      : states.length;
    return {
      consistent: true,
      rebuilt: false,
      eventCount: 0,
      indexCount,
      missingInIndex: 0,
      staleInIndex: 0,
      diverged: 0,
    };
  }

  async rebuildIndex(filter?: WorkUnitFilter): Promise<WorkUnitSnapshot[]> {
    await this.runStates.scan();
    return this.getIndex(filter);
  }

  async commitSnapshot(
    event: WorkUnitEvent,
    snapshot: WorkUnitSnapshot,
    opts?: {
      expectedUpdatedAt?: string;
      expectedAssignmentId?: string;
      notify?: WorkUnitCommitNotification | false;
    },
  ): Promise<void> {
    try {
      await this.runStates.upsert(snapshot, {
        expectedUpdatedAt: opts?.expectedUpdatedAt,
        expectedAssignmentId: opts?.expectedAssignmentId,
        preserveSnapshotUpdatedAt: true,
        guardTransition: this.queueGuardTransition(),
        buildOutbox: (current, nextRevision) => {
          if (!current) {
            return appendOutbox([], snapshot.id, 1, opts?.notify ?? 'created', 'created', snapshot, undefined, event.timestamp);
          }
          const notify = opts?.notify !== undefined
            ? opts.notify
            : current.snapshot.status !== snapshot.status ? 'status_changed' : false;
          return appendOutbox(current.outbox, snapshot.id, nextRevision, notify, event.type, snapshot, current.snapshot.status, event.timestamp);
        },
      });
    } catch (error) {
      if (error instanceof RunStateConflictError) throw new WorkUnitSnapshotConflictError(snapshot.id);
      throw error;
    }
  }

  async commitRemoval(_event: WorkUnitEvent, id: string): Promise<void> {
    await this.runStates.remove(id);
  }

  async createSnapshotGuarded(
    snapshot: WorkUnitSnapshot,
    guard: (snapshots: WorkUnitSnapshot[]) => boolean,
  ): Promise<boolean> {
    try {
      await this.runStates.create(snapshot, {
        outbox: [outboxEntry(snapshot.id, 1, 'created', 'created', snapshot, undefined, snapshot.createdAt)],
        guardTransition: this.queueGuardTransition(),
        ...(this.runStates.hasPersistentIndex
          ? {
            guardSummaries: (entries: Iterable<{ summary: unknown }>) => {
              const snapshots: WorkUnitSnapshot[] = [];
              for (const entry of entries) snapshots.push((entry.summary as WorkUnitRunSummary).snapshot);
              if (!guard(snapshots)) throw new WorkUnitSnapshotConflictError(snapshot.id);
            },
          }
          : {
            guard: (states: ReadonlyArray<{ snapshot: WorkUnitSnapshot }>) => {
              if (!guard(states.map(state => state.snapshot))) throw new WorkUnitSnapshotConflictError(snapshot.id);
            },
          }),
      });
      return true;
    } catch (error) {
      if (error instanceof WorkUnitSnapshotConflictError || (error instanceof RunStateConflictError && error.reason === 'already-exists')) {
        return false;
      }
      throw error;
    }
  }

  async claimWorkUnit(
    wuId: string,
    assigneeId: string,
    opts?: {
      assignment?: { assigneeId: string | null; assigneeRoleId: string | null; assigneeInstanceId: string | null };
      assigneeRoleId?: string | null;
      assigneeInstanceId?: string | null;
      timeoutAt?: string | null;
      expectedUpdatedAt?: string;
      guard?: (snapshot: WorkUnitSnapshot) => void;
    },
  ): Promise<boolean> {
    const claimOpts = opts;
    if (!claimOpts) {
      throw new Error('store.claimWorkUnit requires an explicit assignment or assigneeRoleId/assigneeInstanceId');
    }
    if (!claimOpts.assignment && claimOpts.assigneeRoleId === undefined && claimOpts.assigneeInstanceId === undefined) {
      throw new Error('store.claimWorkUnit requires an explicit assignment or assigneeRoleId/assigneeInstanceId');
    }
    let cancelledStaleBatch: import('./persistence-types.js').AssignmentRecord[] = [];
    const updated = await this.runStates.updateWithHistory(wuId, async current => {
      const wu = current.snapshot;
      if (wu.status !== 'unassigned') return null;
      if (opts?.expectedUpdatedAt !== undefined && wu.updatedAt !== opts.expectedUpdatedAt) {
        throw new WorkUnitSnapshotConflictError(wuId);
      }
      opts?.guard?.(wu);
      if (!allowsClaimBy(wu, { claimantId: assigneeId, roleId: opts?.assignment?.assigneeRoleId ?? opts?.assigneeRoleId ?? null })) {
        return null;
      }

      // M5-1/v15：角色归属写 assigneeId/assigneeRoleId，实例归属写 assigneeInstanceId；
      // 不接受无显式归属选项的旧调用（禁止再把实例 id 写进 assigneeId）。
      const identity = claimOpts.assignment
        ?? claimAssignment({
          roleId: claimOpts.assigneeRoleId ?? null,
          instanceId: claimOpts.assigneeInstanceId !== undefined
            ? claimOpts.assigneeInstanceId
            : (claimOpts.assigneeRoleId !== undefined ? assigneeId : null),
        });
      const timeoutAt = opts?.timeoutAt !== undefined ? opts.timeoutAt : wu.timeoutAt;
      const timestamp = new Date().toISOString();
      // 认领换新轮次时（低频操作）在锁内先折叠版本行，再将遗留非终态旧轮次的取消版本经显式 history 批次追加
      const historical = foldVersionedEntries(await this.runStates.readHistoryLog(wuId, 'attempts'));
      cancelledStaleBatch = historical
        .filter(a => ['queued', 'running', 'waiting'].includes(a.status))
        .map(a => ({ ...a, status: 'cancelled' as const, updatedAt: timestamp, endedAt: timestamp }));
      const previous = (wu.assignments ?? []).find(a => a.id === wu.currentAssignmentId)
        ?? (historical.length > 0 ? historical[historical.length - 1] : wu.assignments?.[wu.assignments.length - 1]);
      const inlineAssignments = (wu.assignments ?? []).map(assignment =>
        ['queued', 'running', 'waiting'].includes(assignment.status)
          ? { ...assignment, status: 'cancelled' as const, updatedAt: timestamp, endedAt: timestamp }
          : assignment
      );
      const summary = (wu as import('./persistence/run-codec.js').PersistedWorkUnitSnapshot).attemptSummary;
      const assignment = {
        id: randomUUID(),
        workUnitId: wuId,
        attempt: Math.max(
          summary?.maxAttempt ?? 0,
          ...historical.map(a => a.attempt),
          ...inlineAssignments.map(a => a.attempt),
        ) + 1,
        previousAssignmentId: previous?.id ?? summary?.lastAssignmentId ?? null,
        status: 'queued' as const,
        reason: previous?.status === 'running' ? 'recovery' as const : previous ? 'retry' as const : 'claim' as const,
        createdAt: timestamp,
        updatedAt: timestamp,
        tokenCount: 0,
        transcriptCount: 0,
        progress: [],
        evidence: [],
      };
      const next: WorkUnitSnapshot = {
        ...wu, ...identity, status: 'active', claimedAt: timestamp, updatedAt: timestamp, timeoutAt,
        currentAssignmentId: assignment.id,
        assignments: [...inlineAssignments, assignment],
      };
      return {
        snapshot: next,
        outbox: appendOutbox(current.outbox, wuId, current.revision + 1, 'status_changed', 'claimed', next, wu.status, timestamp),
      };
    }, {
      history: () => cancelledStaleBatch.length > 0 ? { attempts: cancelledStaleBatch } : undefined,
      guardTransition: this.queueGuardTransition(),
    });
    return updated !== null;
  }

  async upsertSnapshot(snapshot: WorkUnitSnapshot): Promise<void> {
    await this.runStates.upsert(snapshot, {
      preserveSnapshotUpdatedAt: true,
      guardTransition: this.queueGuardTransition(),
    });
  }

  async removeSnapshot(id: string): Promise<void> {
    await this.runStates.remove(id);
  }

  async mutateSnapshot(
    wuId: string,
    mutator: (current: WorkUnitSnapshot) => WorkUnitSnapshot | null,
    opts?: { touchUpdatedAt?: boolean },
  ): Promise<WorkUnitSnapshot | null> {
    const isoNow = new Date().toISOString();
    const updated = await this.runStates.update(wuId, current => {
      const mutated = mutator(current.snapshot);
      if (!mutated) return null;
      return {
        snapshot: {
          ...mutated,
          updatedAt: opts?.touchUpdatedAt === false ? current.snapshot.updatedAt : isoNow,
        },
      };
    }, {
      preserveSnapshotUpdatedAt: opts?.touchUpdatedAt === false,
      guardTransition: this.queueGuardTransition(),
    });
    return updated?.snapshot ?? null;
  }

  async updateMetadata(
    wuId: string,
    mutator: (current: Record<string, unknown>) => Record<string, unknown>,
    opts?: { touchUpdatedAt?: boolean },
  ): Promise<WorkUnitSnapshot | null> {
    return this.mutateSnapshot(wuId, current => ({
      ...current,
      metadata: JSON.stringify(mutator(parseMetadataTolerant(current.metadata))),
    }), opts);
  }

  async refreshWorkUnitLease(
    wuId: string,
    expectedAssigneeId: string,
    expectedClaimedAt: string,
    timeoutAt: Date,
    expectedAssignmentId?: string,
  ): Promise<'ok' | 'lost' | 'missing'> {
    const current = (await this.getIndex({ id: wuId }))[0];
    if (!current) return 'missing';
    if (!assignmentMatchesInstance(current, expectedAssigneeId) || current.claimedAt !== expectedClaimedAt
      || (expectedAssignmentId !== undefined && current.currentAssignmentId !== expectedAssignmentId)) {
      this.pendingLeaseRefreshes.delete(wuId);
      return 'lost';
    }

    this.pendingLeaseRefreshes.set(wuId, {
      assigneeId: expectedAssigneeId,
      claimedAt: expectedClaimedAt,
      assignmentId: expectedAssignmentId,
      timeoutAt: timeoutAt.toISOString(),
      updatedAt: new Date().toISOString(),
    });

    if (Date.now() - this.lastLeaseFlushAt >= this.leaseFlushIntervalMs) {
      await this.flushWorkUnitLeases();
    }
    return 'ok';
  }

  async flushWorkUnitLeases(): Promise<{ flushed: number; dropped: number }> {
    if (this.pendingLeaseRefreshes.size === 0) {
      this.lastLeaseFlushAt = Date.now();
      return { flushed: 0, dropped: 0 };
    }
    let flushed = 0;
    let dropped = 0;
    for (const [wuId, pending] of this.pendingLeaseRefreshes) {
      const updated = await this.runStates.update(wuId, current => {
        const wu = current.snapshot;
        if (wu.status !== 'active'
          || !assignmentMatchesInstance(wu, pending.assigneeId) || wu.claimedAt !== pending.claimedAt
          || (pending.assignmentId !== undefined && wu.currentAssignmentId !== pending.assignmentId)) {
          return null;
        }
        return { snapshot: { ...wu, timeoutAt: pending.timeoutAt, updatedAt: pending.updatedAt } };
      });
      this.pendingLeaseRefreshes.delete(wuId);
      if (updated) flushed++;
      else dropped++;
    }
    this.lastLeaseFlushAt = Date.now();
    return { flushed, dropped };
  }

  async listPendingOutbox(): Promise<PendingRunOutbox[]> {
    const pending: PendingRunOutbox[] = [];
    if (this.runStates.hasPersistentIndex) {
      for await (const entry of this.runStates.iterateIndexedSummaries<WorkUnitRunSummary>()) {
        for (const item of entry.summary.pendingOutbox) pending.push({ runId: entry.runId, entry: item });
      }
    } else {
      for (const state of await this.runStates.listBounded()) {
        for (const item of state.outbox) {
          if (!item.processedAt) pending.push({ runId: state.runId, entry: item });
        }
      }
    }
    return pending.sort((a, b) => a.entry.createdAt.localeCompare(b.entry.createdAt));
  }

  /** 终态幂等卡淘汰后的兜底去重：按幂等键查该 Run 已提交 Receipt（不读未提交尾部）。 */
  async findCommittedEffectReceipt(workUnitId: string, idempotencyKey: string): Promise<EffectReceipt | undefined> {
    const receipts = await this.runStates.readHistoryLog(workUnitId, 'receipts');
    return [...receipts].reverse().find(receipt =>
      receipt.idempotencyKey === idempotencyKey
      && (receipt.outcome === 'succeeded' || receipt.outcome === 'failed' || receipt.outcome === 'cancelled'));
  }

  async ackOutbox(runId: string, ids: readonly string[]): Promise<void> {
    await this.runStates.ackOutbox(runId, ids);
  }
}

function parseMetadataTolerant(metadata: string | null): Record<string, unknown> {
  if (!metadata) return {};
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

export type { RunState };
