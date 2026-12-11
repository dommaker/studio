import { getWorkUnitStore } from '../../core/store.js';
import { WorkUnitMetadataRepository } from './persistence/metadata-repository.js';
import type { WorkUnitSnapshot } from './persistence-types.js';
import type { InspectionOpportunity } from './workunit.types.js';

export type ReconciliationAttemptField = 'analysisRespawnAttempts' | 'reviewRedispatchAttempts';

/** PMO 派生哨兵、业务域提取标记与对账计数的窄写口。 */
export class DerivationLedger {
  constructor(
    private readonly repository: WorkUnitMetadataRepository = new WorkUnitMetadataRepository(getWorkUnitStore(), 'derivation'),
  ) {}

  claim(wuId: string, stamp: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutate(wuId, latest =>
      (latest.analysisTasksSpawnedAt || latest.analysisTasksSpawned)
        ? latest
        : { ...latest, analysisTasksSpawnedAt: stamp, analysisTasksSpawned: [] as string[] });
  }

  mark(wuId: string, childId: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutate(wuId, latest => {
      const list = Array.isArray(latest.analysisTasksSpawned) ? latest.analysisTasksSpawned as string[] : [];
      if (list.includes(childId)) return latest;
      return { ...latest, analysisTasksSpawned: [...list, childId] };
    });
  }

  markAutoConfirmed(wuId: string, at: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutatePartition(wuId, 'approval', current => ({
      ...current,
      autoConfirmedBy: 'trigger-inspection-no-gate',
      autoConfirmedAt: at,
    }), { commandType: 'derivation' });
  }

  markAutoClosed(wuId: string, at: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutate(wuId, latest => ({
      ...latest,
      autoClosedBy: 'trigger-pending-expiry',
      autoClosedAt: at,
    }), { commandType: 'derivation' });
  }

  markMemoryExtracted(wuId: string, at: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutate(wuId, latest =>
      latest.memoryExtractedAt ? latest : { ...latest, memoryExtractedAt: at }, { commandType: 'derivation' });
  }

  markMapOpened(wuId: string, at: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutate(wuId, latest =>
      latest.mapOpenedAt ? latest : { ...latest, mapOpenedAt: at }, { commandType: 'derivation' });
  }

  markSpecTasksSpawned(wuId: string, at: string): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutate(wuId, latest =>
      latest.specTasksSpawnedAt ? latest : { ...latest, specTasksSpawnedAt: at }, { commandType: 'derivation' });
  }

  resolveOpportunity(
    wuId: string,
    oppId: string,
    patch: Partial<InspectionOpportunity>,
  ): Promise<WorkUnitSnapshot | null> {
    return this.repository.mutate(wuId, latest => {
      const opportunities = Array.isArray(latest.opportunities) ? latest.opportunities as InspectionOpportunity[] : [];
      return {
        ...latest,
        opportunities: opportunities.map(item => item.id === oppId ? { ...item, ...patch } : item),
      };
    }, { commandType: 'derivation' });
  }

  recordReconciliationAttempt(
    wuId: string,
    field: ReconciliationAttemptField,
    attempts: number | null,
  ): Promise<WorkUnitSnapshot | null> {
    if (field === 'reviewRedispatchAttempts') {
      return this.repository.mutatePartition(wuId, 'approval', current => {
        const next = { ...current };
        if (attempts === null) delete next.reviewRedispatchAttempts;
        else next.reviewRedispatchAttempts = attempts;
        return next;
      }, { commandType: 'derivation' });
    }
    return this.repository.mutate(wuId, latest => {
      const next = { ...latest };
      if (attempts === null) delete next[field];
      else next[field] = attempts;
      return next;
    }, { commandType: 'derivation' });
  }
}
