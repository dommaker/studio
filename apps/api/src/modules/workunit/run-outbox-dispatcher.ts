import { eventBus } from '@dommaker/studio-shared';
import { logger } from '@dommaker/studio-shared/node';
import { getWorkUnitStore } from '../../core/store.js';
import type { RunHistoryWatermarks } from '@dommaker/studio-shared/run-state';
import type { WorkUnitStore } from './persistence.js';
import { getRunCommandHandler } from './run-command-handler.js';
import type { WorkUnitSnapshot } from './persistence-types.js';
import { snapshotToData } from './workunit-crud.js';
import { projectSnapshotMetadata } from './run-partitions.js';
import { buildStatusById, parseBlockedBy, resolveClaimable } from './wu-dependencies.js';

const inFlight = new Map<string, Promise<void>>();

async function resolveEntryClaimable(snapshot: WorkUnitSnapshot, store: WorkUnitStore): Promise<boolean> {
  if (snapshot.status !== 'unassigned') return false;
  if (parseBlockedBy(projectSnapshotMetadata(snapshot)).length === 0) return true;
  return resolveClaimable(snapshot, buildStatusById((await store.querySummaries()).items));
}

/** 提交后锁外投递：EventBus/SSE 只做即时唤醒；投递成功后经命令队列 ack 并压缩已处理记录。 */
export function dispatchRunOutbox(runId: string, store: WorkUnitStore = getWorkUnitStore()): Promise<void> {
  const key = `${store.runStates.runsDir}:${runId}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const task = deliverRunOutbox(runId, store).finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

async function deliverRunOutbox(runId: string, store: WorkUnitStore): Promise<void> {
  for (let round = 0; round < 3; round++) {
    const state = await store.runStates.read(runId);
    const pending = state?.outbox.filter(entry => !entry.processedAt) ?? [];
    if (!state || pending.length === 0) return;
    const deliveredIds: string[] = [];
    for (const entry of pending) {
      const boundedSnapshot = entry.payload.snapshot as WorkUnitSnapshot | undefined;
      if ((entry.kind === 'workunit.created' || entry.kind === 'workunit.status_changed')
        && boundedSnapshot && boundedSnapshot.id === runId) {
        // 新条目按提交时记录的历史水位重组，迟到投递不混入后续步骤；无水位旧条目回退当前已提交水位
        const historyWatermarks = entry.payload.history as RunHistoryWatermarks | undefined;
        const snapshot = await store.hydrateSnapshot(boundedSnapshot, historyWatermarks ? { historyWatermarks } : undefined);
        const claimable = await resolveEntryClaimable(snapshot, store);
        eventBus.publish(entry.kind, {
          workunit: { ...snapshotToData(snapshot), claimable },
          ...(entry.kind === 'workunit.status_changed' && typeof entry.payload.previousStatus === 'string'
            ? { previousStatus: entry.payload.previousStatus }
            : {}),
        });
      } else if (entry.kind !== 'workunit.created' && entry.kind !== 'workunit.status_changed') {
        logger.warn('[WorkUnit] Unknown run outbox kind; marking processed', { runId, entryId: entry.id, kind: entry.kind });
      }
      deliveredIds.push(entry.id);
    }
    // 每轮投递完成后一次批量 ack：崩溃窗口仍按至少一次语义重投未 ack 条目，避免逐条全量重写 state.json 的 O(N²) 写放大
    if (deliveredIds.length > 0) {
      await getRunCommandHandler(store).execute({
        type: 'recovery',
        runId,
        commit: current => current.ackOutbox(runId, deliveredIds),
      });
    }
  }
}

/** 启动恢复：扫描 Run 当前态并续投未处理 outbox，已完成副作用由 Effect/Receipt 稳定键去重。 */
export async function dispatchAllPendingOutbox(store: WorkUnitStore = getWorkUnitStore()): Promise<number> {
  const pending = await store.listPendingOutbox();
  const runIds = [...new Set(pending.map(item => item.runId))];
  for (const runId of runIds) {
    await dispatchRunOutbox(runId, store);
  }
  return runIds.length;
}
