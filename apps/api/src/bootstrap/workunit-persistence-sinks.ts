/** WorkUnit persistence provider-owned 窄口装配；不向消费方暴露物理 store。 */
import { getWorkUnitEventLogReader, getWorkUnitStore } from '../core/store.js';
import {
  getRunCommandHandler,
  markStaleWorkUnitClaim,
  registerWorkUnitReadPorts,
} from '../modules/workunit/index.js';

export function registerWorkUnitPersistencePorts(): void {
  const store = getWorkUnitStore();
  registerWorkUnitReadPorts({
    snapshots: {
      list: filter => store.getIndex(filter),
      listCurrent: () => store.listCurrentSnapshots(),
      listSummaries: async filter => (await store.querySummaries(filter)).items,
    },
    observation: {
      getVersion: () => store.getIndexVersion(),
      list: () => store.listBoundedSnapshots(),
    },
    events: getWorkUnitEventLogReader(),
    lease: {
      refresh: (wuId, expectedAssigneeId, expectedClaimedAt, timeoutAt, expectedAssignmentId) =>
        getRunCommandHandler(store).execute({
          type: 'claim', runId: wuId,
          commit: current => current.refreshWorkUnitLease(
            wuId, expectedAssigneeId, expectedClaimedAt, timeoutAt, expectedAssignmentId,
          ),
        }),
    },
    maintenance: { markStaleClaim: markStaleWorkUnitClaim },
  });
}
