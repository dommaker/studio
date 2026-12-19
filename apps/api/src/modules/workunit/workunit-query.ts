/**
 * WorkUnit 查询派生层 —— WorkUnitQueryService（#672 自 workunit.service.ts 拆分，纯代码移动）。
 *
 * 本层：只读查询与派生——getById / list（多维过滤 + 分页）/ lastDoneByAssignee（#387 批量聚合）。
 * 写路径不在本层：CRUD/Claim 在 workunit-crud.ts，状态机迁移在 workunit-lifecycle.ts，
 * 评审验收在 workunit-review.ts；ARCH-05 起四类用例经构造注入组合，无继承。
 */

import type { FileStore } from '@dommaker/studio-shared';
import type { WorkUnitStore } from './persistence.js';
import type { WorkUnitSnapshot } from './persistence-types.js';
import { snapshotToData, type WorkUnitData } from './workunit-crud.js';
import { assignmentMatchesInstance, assignmentMatchesRole } from './assignment-identity.js';
import { workUnitPort } from './workunit-ports.js';
import { getStore, getWorkUnitStore } from '../../core/store.js';

export interface WorkUnitQuery {
  getById(id: string): Promise<WorkUnitData | null>;
  list(options?: WorkUnitListOptions): Promise<{ data: WorkUnitData[]; total: number }>;
  lastDoneByAssignee(assigneeIds: readonly string[]): Promise<Record<string, WorkUnitData | null>>;
}

export interface WorkUnitListOptions {
  type?: string;
  status?: string;
  assigneeId?: string;
  /** M5-1 additive：按执行实例归属筛选 */
  assigneeInstanceId?: string;
  channelId?: string;
  parentId?: string;
  failureType?: string;
  timedOutBefore?: Date;
  attributed?: boolean;
  projectId?: string;
  q?: string;
  page?: number;
  limit?: number;
}

export class WorkUnitQueryService implements WorkUnitQuery {
  constructor(
    private readonly fileStore: FileStore = getStore(),
    private readonly workUnitStore: WorkUnitStore = getWorkUnitStore(),
  ) {}

  /**
   * Get a WorkUnit by id. Returns null if not found.
   */
  async getById(id: string): Promise<WorkUnitData | null> {
    const found = (await this.workUnitStore.getIndex({ id }))[0];
    return found ? snapshotToData(found) : null;
  }

  /**
   * List WorkUnits with optional filters and pagination.
   */
  async list(options?: WorkUnitListOptions): Promise<{ data: WorkUnitData[]; total: number }> {
    const { type, status, assigneeId, assigneeInstanceId, channelId, parentId, failureType, timedOutBefore, attributed, projectId, q, page = 1, limit = 20 } = options ?? {};

    // M3：过滤/排序/分页下推到持久摘要索引；仅 projectId 需经 project-read 端口在摘要子集上归并后再分页。
    const { items: matched, total: preProjectTotal } = await this.workUnitStore.querySummaries({
      type,
      status,
      assigneeId,
      assigneeInstanceId,
      channelId,
      parentId,
      failureType,
      timedOutBeforeMs: timedOutBefore?.getTime(),
      attributed,
      q,
      sortBy: 'createdAt',
    }, projectId ? undefined : { page, limit });

    let total = preProjectTotal;
    let pageSnapshots = matched;
    if (projectId) {
      // ARCH-02：归属口径仍由 PMO 实现提供，WorkUnit 只经 project-read 端口消费。
      const projected = await (await workUnitPort('projectRead')).selectProjectSnapshots(projectId, this.fileStore, matched);
      projected.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() || a.id.localeCompare(b.id));
      total = projected.length;
      const start = (page - 1) * limit;
      pageSnapshots = projected.slice(start, start + limit);
    }

    // 只对最终页 Run 重组已提交历史，保持公开 WorkUnitData 响应形状不变
    const data = await Promise.all(pageSnapshots.map(async snapshot =>
      snapshotToData(await this.workUnitStore.hydrateSnapshot(snapshot, { preferPersisted: true }))));
    return { data, total };
  }

  /**
   * #387 批量聚合：每 assignee 最近一条完成 WU（done/completed，按 completedAt ?? updatedAt
   * 降序取首条；无完成记录 → null）。一次索引读取替掉 roster 空闲卡逐实例
   * GET /workunits?assigneeId= 的 N+1。口径注：全量扫描，不沿用前端 limit=20 先截后滤
   * （那会漏掉 20 条之外更早的完成单）。
   */
  async lastDoneByAssignee(assigneeIds: readonly string[]): Promise<Record<string, WorkUnitData | null>> {
    const { items } = await this.workUnitStore.querySummaries({
      statuses: ['done', 'completed'],
      assigneeIds,
      sortBy: 'completedAt',
    });
    const lastByAssignee = new Map<string, WorkUnitSnapshot>();
    for (const s of items) {
      const key = assigneeIds.find(id => assignmentMatchesRole(s, id) || assignmentMatchesInstance(s, id));
      if (!key) continue;
      if (!lastByAssignee.has(key)) lastByAssignee.set(key, s);
    }
    const result: Record<string, WorkUnitData | null> = {};
    for (const id of assigneeIds) {
      const found = lastByAssignee.get(id);
      result[id] = found ? snapshotToData(await this.workUnitStore.hydrateSnapshot(found, { preferPersisted: true })) : null;
    }
    return result;
  }
}
