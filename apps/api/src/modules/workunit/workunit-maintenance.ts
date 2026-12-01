/** WorkUnit 维护语义命令；调用方不接触 metadata repository 或通用 mutator。 */
import { getWorkUnitStore } from '../../core/store.js';
import { WorkUnitMetadataRepository } from './persistence/metadata-repository.js';
import type { WorkUnitSnapshot } from './persistence-types.js';

export function markStaleWorkUnitClaim(
  wuId: string,
  expectedUpdatedAt: string,
): Promise<WorkUnitSnapshot | null> {
  return new WorkUnitMetadataRepository(getWorkUnitStore()).markStaleClaim(wuId, expectedUpdatedAt);
}
