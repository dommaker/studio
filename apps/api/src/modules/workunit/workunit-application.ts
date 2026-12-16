import type { FileStore } from '@dommaker/studio-shared';
import { getWorkUnitStore } from '../../core/store.js';
import type { WorkUnitStore } from './persistence.js';
import { treeTokenReportSchema, type TreeTokenReport } from '@dommaker/studio-contract';
import type { WorkUnitData } from './workunit-crud.js';
import type { WorkUnitMetadata } from './workunit.types.js';
import type { WorkUnitListOptions, WorkUnitQuery } from './workunit-query.js';
import { ConfirmPayloadError } from './confirm-payload.js';
import { buildStatusById } from './wu-dependencies.js';
import { isClaimableQueueSnapshot } from './work-queue-policy.js';
import { parseWuMetadata } from './wu-metadata.js';
import {
  workUnitPort,
  type WorkUnitReadPort,
  type WorkUnitReviewPort,
} from './workunit-ports.js';

export type WorkUnitApplicationErrorCode =
  | 'NOT_FOUND'
  | 'NOT_BLOCKED'
  | 'NO_PENDING_RULING'
  | 'INVALID_RULING'
  | 'NO_CHANNEL'
  | 'INVALID_INPUT';

export class WorkUnitApplicationError extends Error {
  constructor(readonly code: WorkUnitApplicationErrorCode, message: string) {
    super(message);
    this.name = 'WorkUnitApplicationError';
  }
}

export interface WorkUnitApplicationDeps {
  service: Pick<WorkUnitQuery, 'getById' | 'list'>;
  fileStore: FileStore;
  workUnitStore?: Pick<WorkUnitStore, 'querySummaries'>;
  read?: WorkUnitReadPort;
  review?: WorkUnitReviewPort;
}

export async function getRequiredWorkUnit(id: string, service: Pick<WorkUnitQuery, 'getById'>): Promise<WorkUnitData> {
  const wu = await service.getById(id);
  if (!wu) throw new WorkUnitApplicationError('NOT_FOUND', `WorkUnit ${id} not found`);
  return wu;
}

/** plan 确认的 PMO 腿域校验；路由只负责调用与既有 400 映射。 */
export async function validatePlanConfirmation(
  workUnit: WorkUnitData,
  tasks: NonNullable<WorkUnitMetadata['analysisTaskDetails']>,
  deps: Pick<WorkUnitApplicationDeps, 'review'> = {},
): Promise<void> {
  const review = deps.review ?? await workUnitPort('review');
  try {
    await review.validatePlanConfirm(workUnit, tasks);
  } catch (error) {
    if (review.isPlanTaskLegError(error)) throw new ConfirmPayloadError((error as Error).message);
    throw error;
  }
}

export async function listClaimableWorkUnits(
  options: WorkUnitListOptions,
  deps: WorkUnitApplicationDeps,
): Promise<{ data: Array<WorkUnitData & { claimable: boolean }>; total: number }> {
  const result = await deps.service.list(options);
  // 仅当本页含 unassigned 行才读 index 做依赖判定；其余行 claimable 恒 false。
  const statusById = result.data.some(w => w.status === 'unassigned')
    ? buildStatusById((await (deps.workUnitStore ?? getWorkUnitStore()).querySummaries()).items)
    : new Map<string, string>();
  return {
    // M6：claimable 标记内部走统一 WorkQueue 口径（与 work-queue.claimableView 同源），响应形状不变。
    data: result.data.map(w => ({ ...w, claimable: isClaimableQueueSnapshot(w, statusById) })),
    total: result.total,
  };
}

export async function getWorkUnitTreeTokens(id: string, deps: WorkUnitApplicationDeps): Promise<TreeTokenReport> {
  const wu = await getRequiredWorkUnit(id, deps.service);
  const meta = parseWuMetadata(wu.metadata);
  const rootId = meta.collab?.rootId ?? wu.id;
  const read = deps.read ?? await workUnitPort('read');
  const parsed = treeTokenReportSchema.safeParse(await read.aggregateTreeTokens(rootId, deps.fileStore));
  if (!parsed.success) throw new Error('Invalid tree token report from WorkUnit read port');
  return parsed.data;
}
