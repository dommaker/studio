/**
 * WorkUnitStore — WorkUnit 域私有运行态 Store（M3 起以 v12 RunStateStore 为物理提交引擎）
 *
 * 正常读写只提交 data/workunits/runs/<runId>/state.json：
 * - 点查直读目标 Run 的 state.json；列表读 RunStateStore 内存索引（跨进程目录代际变化自动重扫）；
 * - 写路径在同一把 workunits/lock 内做单文件原子提交（tmp + fsync + rename + 目录 fsync），
 *   同一提交写入需要可靠投递的 outbox；不再写 events.jsonl / index.json / current/ / manifest.json；
 * - 旧 v11 协议实现保留在 persistence/legacy-v11-store.ts 供迁移与旧恢复测试参照。
 */

import { randomUUID } from 'node:crypto';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import { readMetricsBegin, emitReadMetric } from '@dommaker/studio-shared/read-metrics';
import {
  RunStateConflictError,
  RunStateStore,
  applyWorkUnitFilter,
  parseWorkUnitIndexContent as parseSharedWorkUnitIndexContent,
  type RunOutboxEntry,
  type RunState,
} from '@dommaker/studio-shared/run-state';
import type { WorkUnitEvent, WorkUnitEventType, WorkUnitSnapshot, WorkUnitFilter } from './persistence-types.js';
import { readRunWait } from './run-partitions.js';
export { FileWorkUnitEventLogReader } from './persistence/event-log-reader.js';

/** v12 outbox 已处理活动摘要保留窗口（覆盖 Overview 30d 指标窗口，防压缩丢增量） */
export const WORKUNIT_OUTBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const WORKUNIT_OUTBOX_MAX_PROCESSED = 200;

export interface WorkUnitRunActivity {
  revision: number;
  type: WorkUnitEventType;
  timestamp: string;
  assigneeId?: string | null;
  waitingForInput?: boolean;
  waitingReason?: string;
}

export function workUnitRunStateStoreOptions(ctx: FileStoreCore) {
  return {
    core: ctx,
    outboxProcessedRetentionMs: WORKUNIT_OUTBOX_RETENTION_MS,
    outboxProcessedMaxEntries: WORKUNIT_OUTBOX_MAX_PROCESSED,
    compactProcessedOutbox: (entry: RunOutboxEntry): RunOutboxEntry => entry.payload.activity
      ? { ...entry, payload: { activity: entry.payload.activity } }
      : entry,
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
  runStateStore?: RunStateStore<WorkUnitSnapshot>;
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
    ...(snapshot.assigneeId ? { assigneeId: snapshot.assigneeId } : {}),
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
      snapshot,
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
  readonly runStates: RunStateStore<WorkUnitSnapshot>;
  private readonly leaseFlushIntervalMs: number;
  private lastLeaseFlushAt: number;
  private readonly pendingLeaseRefreshes = new Map<string, PendingLeaseRefresh>();

  constructor(ctx: FileStoreCore, opts?: FileStoreWorkUnitOptions) {
    this.runStates = opts?.runStateStore ?? new RunStateStore<WorkUnitSnapshot>(workUnitRunStateStoreOptions(ctx));
    this.leaseFlushIntervalMs = opts?.leaseFlushIntervalMs ?? LEASE_FLUSH_INTERVAL_MS;
    this.lastLeaseFlushAt = Date.now();
  }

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
    return this.getIndex();
  }

  async reconcileIndex(): Promise<WorkUnitReconcileResult> {
    const states = await this.runStates.scan();
    return {
      consistent: true,
      rebuilt: false,
      eventCount: 0,
      indexCount: states.length,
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
        guard: states => {
          if (!guard(states.map(state => state.snapshot))) throw new WorkUnitSnapshotConflictError(snapshot.id);
        },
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
    opts?: { assigneeRoleId?: string | null; timeoutAt?: string | null; guard?: (snapshot: WorkUnitSnapshot) => void },
  ): Promise<boolean> {
    const updated = await this.runStates.update(wuId, current => {
      const wu = current.snapshot;
      if (wu.status !== 'unassigned') return null;
      opts?.guard?.(wu);
      if (wu.assigneeId && wu.assigneeId !== assigneeId && wu.assigneeId !== (opts?.assigneeRoleId ?? null)) {
        return null;
      }

      const assigneeRoleId = opts?.assigneeRoleId ?? null;
      const timeoutAt = opts?.timeoutAt !== undefined ? opts.timeoutAt : wu.timeoutAt;
      const timestamp = new Date().toISOString();
      const previous = (wu.assignments ?? []).find(a => a.id === wu.currentAssignmentId)
        ?? wu.assignments?.[wu.assignments.length - 1];
      const assignments = (wu.assignments ?? []).map(assignment =>
        ['queued', 'running', 'waiting'].includes(assignment.status)
          ? { ...assignment, status: 'cancelled' as const, updatedAt: timestamp, endedAt: timestamp }
          : assignment
      );
      const assignment = {
        id: randomUUID(),
        workUnitId: wuId,
        attempt: Math.max(0, ...assignments.map(a => a.attempt)) + 1,
        previousAssignmentId: previous?.id ?? null,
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
        ...wu, assigneeId, assigneeRoleId, status: 'active', claimedAt: timestamp, updatedAt: timestamp, timeoutAt,
        currentAssignmentId: assignment.id,
        assignments: [...assignments, assignment],
      };
      return {
        snapshot: next,
        outbox: appendOutbox(current.outbox, wuId, current.revision + 1, 'status_changed', 'claimed', next, wu.status, timestamp),
      };
    });
    return updated !== null;
  }

  async upsertSnapshot(snapshot: WorkUnitSnapshot): Promise<void> {
    await this.runStates.upsert(snapshot, { preserveSnapshotUpdatedAt: true });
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
    }, { preserveSnapshotUpdatedAt: opts?.touchUpdatedAt === false });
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
    if (current.assigneeId !== expectedAssigneeId || current.claimedAt !== expectedClaimedAt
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
          || wu.assigneeId !== pending.assigneeId || wu.claimedAt !== pending.claimedAt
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
    const states = await this.runStates.list();
    const pending: PendingRunOutbox[] = [];
    for (const state of states) {
      for (const entry of state.outbox) {
        if (!entry.processedAt) pending.push({ runId: state.runId, entry });
      }
    }
    return pending.sort((a, b) => a.entry.createdAt.localeCompare(b.entry.createdAt));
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
