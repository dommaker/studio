import { eventBus } from '@dommaker/studio-shared';
import { logger } from '@dommaker/studio-shared/node';
import { getWorkUnitStore } from '../../core/store.js';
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
  return resolveClaimable(snapshot, buildStatusById(await store.getIndex()));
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
    for (const entry of pending) {
      const snapshot = entry.payload.snapshot as WorkUnitSnapshot | undefined;
      if ((entry.kind === 'workunit.created' || entry.kind === 'workunit.status_changed')
        && snapshot && snapshot.id === runId) {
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
      await getRunCommandHandler(store).execute({
        type: 'recovery',
        runId,
        commit: current => current.ackOutbox(runId, [entry.id]),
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
