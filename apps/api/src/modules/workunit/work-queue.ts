/**
 * M6：逻辑 WorkQueue 门面（计划 2026-12-greenfield-opposition-remediation.md 第 61 行）。
 *
 * 一个逻辑队列：统一容量、认领、深度与错误契约。角色只影响候选过滤与调度，
 * 不再拥有独立权威队列；持久事实只有 RunState / WorkUnit current 投影。
 *
 * 依赖方向：本文件属于 WorkUnit 域，不 import agent-loop / pmo / channels / agents；
 * 跨域能力（角色解析、频道成员）经注入端口，默认实现懒加载 workunit-ports。
 *
 * 职责边界（本项）：
 * - queueDepth：统一深度口径（runnable = unassigned/active 且依赖满足；pending 人闸不占）。
 * - claimableView：稳定排序（unassigned 最老优先，id 兜底）的候选视图，供 AgentLoop 观察与
 *   后续公平游标包装；角色只做候选过滤（分配身份 allowsClaimBy/assignmentMatchesRole 口径）。
 * - claim：包装 store CAS 认领，统一结果码。
 * - admitRun / withRunAdmission：容量校验入口；真正的“计数 + 写入”同一临界区在
 *   WorkUnitStore 的 RunState guardTransition（work-queue-policy.assertWorkQueueTransition），
 *   本门面的 admitRun 是只读预检/供上层提前反馈，不作为并发正确性依据。
 */
import { isStaleClaimSleep } from '@dommaker/studio-shared';
import { getWorkUnitStore } from '../../core/store.js';
import type { WorkUnitStore } from './persistence.js';
import type { WorkUnitSnapshot } from './persistence-types.js';
import {
  allowsClaimBy,
  assignmentMatchesRole,
  hasDesignatedRole,
} from './assignment-identity.js';
import { buildStatusById, hasUnfinishedDeps } from './wu-dependencies.js';
import { getWorkQueueMaxDepth } from './work-queue-config.js';
import {
  WORK_QUEUE_FULL_CODE,
  WorkQueueFullError,
  assertWorkQueueTransition,
  computeQueueDepth,
  isRunnableSnapshot,
} from './work-queue-policy.js';
import { workUnitPort } from './workunit-ports.js';
import { WorkUnitSnapshotConflictError } from './persistence.js';

export { WORK_QUEUE_FULL_CODE, WorkQueueFullError };
export type { WorkUnitSnapshot };

/** 逻辑队列只读存储端口：队列认领写入走语义端口 `claim`，不直接触碰物理 store。 */
export interface WorkQueueStorePort {
  querySummaries(
    filter?: Record<string, unknown>,
    page?: { page: number; limit: number },
  ): Promise<{ items: WorkUnitSnapshot[]; total: number }>;
  getIndex(filter?: { id?: string }): Promise<WorkUnitSnapshot[]>;
}

/** 队列认领语义端口：默认由 workunit-crud 的命名命令 claimForQueue 实现。 */
export type WorkQueueClaimExecutor = (input: WorkQueueClaimInput) => Promise<WorkQueueClaimResult>;

export interface WorkQueueReaderPort {
  list(): Promise<WorkUnitSnapshot[]>;
}

export interface WorkQueuePorts {
  store: WorkQueueStorePort;
  /** 全量快照读口；缺省复用 store.querySummaries()。 */
  reader?: WorkQueueReaderPort;
  /** 实例 → 所属角色（AgentState.roleId）；调用方未显式给 roleId 时用于过滤。 */
  resolveInstanceRole?: (instanceId: string) => Promise<string | null>;
  /** 频道成员（角色 id 列表）；null 表示频道不存在/未装配，按开放处理。可同步返回（调度视图免微任务）。 */
  channelMembers?: (channelId: string) => readonly string[] | null | Promise<readonly string[] | null>;
  /** 认领语义执行器；缺省懒加载 WorkUnitService.claimForQueue（仅生产默认门面/兼容旧构造）。 */
  claim?: WorkQueueClaimExecutor;
}

export interface WorkQueueDepth {
  runnable: number;
  byRole: Record<string, number>;
  capacity: number;
}

export interface WorkQueueDepthFilter {
  roleId?: string;
  channelId?: string;
}

export interface WorkQueueClaimableViewInput {
  roleId?: string;
  instanceId?: string;
  limit?: number;
  channelId?: string;
}

export type WorkQueueClaimFailCode =
  | 'NOT_CLAIMABLE'
  | 'ALREADY_CLAIMED'
  | 'WORK_QUEUE_FULL'
  | 'ASSIGNEE_MISMATCH'
  | 'VERSION_CONFLICT';

export type WorkQueueClaimResult =
  | { ok: true; wu: WorkUnitSnapshot }
  | { ok: false; code: WorkQueueClaimFailCode; message?: string };

export interface WorkQueueClaimInput {
  workUnitId: string;
  instanceId: string;
  roleId: string;
  expectedUpdatedAt?: string;
}

/** 容错解析 metadata.excludeAssignee / excludeAssignees（与 AgentLoop 观察排除名单同口径）。 */
export function parseWorkQueueExcludeAssignees(metadata: unknown): string[] {
  try {
    const m = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
    const record = m as { excludeAssignee?: unknown; excludeAssignees?: unknown } | null;
    const single = typeof record?.excludeAssignee === 'string' && record.excludeAssignee
      ? [record.excludeAssignee] : [];
    const multiple = Array.isArray(record?.excludeAssignees)
      ? record.excludeAssignees.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : [];
    return [...new Set([...single, ...multiple])];
  } catch {
    return [];
  }
}

/** 容错解析 metadata.unfitRoles（与 AgentLoop claim-fitness 同口径）。 */
export function isRoleUnfitForQueue(metadata: unknown, roleId: string): boolean {
  try {
    const m = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
    const rows = (m as { unfitRoles?: unknown } | null)?.unfitRoles;
    if (!Array.isArray(rows)) return false;
    return rows.some(entry =>
      entry !== null && typeof entry === 'object' && typeof (entry as { roleId?: unknown }).roleId === 'string'
      && (entry as { roleId: string }).roleId === roleId);
  } catch {
    return false;
  }
}

function parseMembers(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null;
  } catch {
    return null;
  }
}

function compareOldestFirst(a: WorkUnitSnapshot, b: WorkUnitSnapshot): number {
  const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (timeDiff !== 0 && Number.isFinite(timeDiff)) return timeDiff;
  return a.id.localeCompare(b.id);
}

export class WorkQueue {
  constructor(private readonly ports: WorkQueuePorts) {}

  private async listAll(): Promise<WorkUnitSnapshot[]> {
    if (this.ports.reader) return this.ports.reader.list();
    return (await this.ports.store.querySummaries()).items;
  }

  private async resolveRole(input: { roleId?: string; instanceId?: string }): Promise<string | null> {
    if (input.roleId) return input.roleId;
    if (input.instanceId && this.ports.resolveInstanceRole) {
      return this.ports.resolveInstanceRole(input.instanceId);
    }
    return null;
  }

  private async channelPlayerRoleIds(channelId: string | null | undefined): Promise<readonly string[] | null> {
    if (!channelId || !this.ports.channelMembers) return null;
    const raw = this.ports.channelMembers(channelId);
    if (raw !== null && typeof (raw as Promise<unknown>).then === 'function') {
      return raw as Promise<readonly string[] | null>;
    }
    return raw as readonly string[] | null;
  }

  /**
   * 统一深度：runnable = status ∈ {unassigned, active} 且依赖满足；pending 人闸不占。
   * filter 先按角色/频道缩小子集，依赖判定仍基于全量 WU 状态（跨范围 blockedBy 有效）。
   */
  async queueDepth(filter: WorkQueueDepthFilter = {}): Promise<WorkQueueDepth> {
    const all = await this.listAll();
    const statusById = buildStatusById(all);
    const scoped = all.filter(snapshot => {
      if (filter.channelId && snapshot.channelId !== filter.channelId) return false;
      if (filter.roleId && !assignmentMatchesRole(snapshot, filter.roleId)) return false;
      return true;
    });
    let runnable = 0;
    const byRole: Record<string, number> = {};
    for (const snapshot of scoped) {
      if (!isRunnableSnapshot(snapshot, statusById)) continue;
      runnable += 1;
      const roleId = snapshot.assigneeRoleId || snapshot.assigneeId || null;
      if (roleId) byRole[roleId] = (byRole[roleId] ?? 0) + 1;
    }
    return { runnable, byRole, capacity: getWorkQueueMaxDepth() };
  }

  /**
   * 可认领候选视图：
   * - only unassigned + 无未完成依赖；
   * - 指派了角色（hasDesignatedRole）的 WU 只归该角色（assignmentMatchesRole）；
   * - 频道成员限制与 excludeAssignee/Assignees、unfitRoles 排除；
   * - 稳定排序 unassigned 最老优先（createdAt asc, id asc），便于公平层以游标/切片包装。
   */
  async claimableView(input: WorkQueueClaimableViewInput = {}): Promise<WorkUnitSnapshot[]> {
    const all = await this.listAll();
    const statusById = buildStatusById(all);
    const now = Date.now();
    const oldest = all
      .filter(snapshot => snapshot.status === 'unassigned')
      // #221 认领陈旧守卫（72h）随候选视图统一在队列层；observe 不再重复过滤。
      .filter(snapshot => !isStaleClaimSleep(snapshot.updatedAt, now))
      .filter(snapshot => !hasUnfinishedDeps(snapshot.metadata, statusById))
      .filter(snapshot => !input.channelId || snapshot.channelId === input.channelId)
      .sort(compareOldestFirst);
    return this.filterClaimableView(oldest, input);
  }

  /**
   * 对已取出的基础候选（claimableView 的 unassigned/去陈旧/依赖满足/排序结果）按角色与实例过滤。
   * 观察协调器一次读/fold/排序后复用本方法，避免每角色重复构建状态索引/排序；过滤口径唯一在队列层。
   */
  async filterClaimableView(
    candidates: readonly WorkUnitSnapshot[],
    input: WorkQueueClaimableViewInput = {},
  ): Promise<WorkUnitSnapshot[]> {
    const roleId = await this.resolveRole(input);
    const result: WorkUnitSnapshot[] = [];
    const channelMembersByChannel = new Map<string, readonly string[] | null>();
    const membersFor = async (channelId: string | null): Promise<readonly string[] | null> => {
      if (!channelId) return null;
      if (channelMembersByChannel.has(channelId)) return channelMembersByChannel.get(channelId) ?? null;
      const members = await this.channelPlayerRoleIds(channelId);
      channelMembersByChannel.set(channelId, members);
      return members;
    };
    for (const snapshot of candidates) {
      if (roleId) {
        if (hasDesignatedRole(snapshot)) {
          if (!assignmentMatchesRole(snapshot, roleId)) continue;
        } else {
          // 无指定角色的开放候选：频道有成员时必须在成员列表内（频道不存在/端口未装配/空成员按开放处理）。
          const members = await membersFor(snapshot.channelId);
          if (members !== null && !members.includes(roleId)) continue;
        }
        const excluded = parseWorkQueueExcludeAssignees(snapshot.metadata);
        if (excluded.includes(roleId)) continue;
        if (isRoleUnfitForQueue(snapshot.metadata, roleId)) continue;
      }
      // 排除名单既有 profile/实例口径（metadata.excludeAssignee=实例 id），也有按角色排除的旧数据。
      if (input.instanceId && parseWorkQueueExcludeAssignees(snapshot.metadata).includes(input.instanceId)) continue;
      // allowsClaimBy：若输入带 instanceId，确保指名身份也允许该认领方（防旧数据实例/角色歧义）。
      if (input.instanceId && hasDesignatedRole(snapshot)
        && !allowsClaimBy(snapshot, { claimantId: input.instanceId, roleId })) {
        continue;
      }
      result.push(snapshot);
      if (input.limit !== undefined && result.length >= input.limit) break;
    }
    return result;
  }

  /**
   * 队列认领：预检候选过滤（角色归属/频道成员/陈旧/排除名单/依赖），
   * 经注入语义端口执行（默认 WorkUnitService.claimForQueue：mandate/file 冲突/assignment/租约/status_changed）。
   * 单赢家由 store 锁保证；重复 claim 返回 ALREADY_CLAIMED（不重复建 Assignment）。
   */
  async claim(input: WorkQueueClaimInput): Promise<WorkQueueClaimResult> {
    const { workUnitId, instanceId, roleId, expectedUpdatedAt } = input;
    const current = (await this.ports.store.getIndex({ id: workUnitId }))[0];
    if (!current) return { ok: false, code: 'NOT_CLAIMABLE', message: `WorkUnit ${workUnitId} not found` };
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
      return { ok: false, code: 'VERSION_CONFLICT', message: 'WorkUnit updatedAt changed' };
    }
    if (current.status !== 'unassigned') {
      return {
        ok: false,
        code: current.status === 'active' ? 'ALREADY_CLAIMED' : 'NOT_CLAIMABLE',
        message: `WorkUnit ${workUnitId} status is ${current.status}`,
      };
    }
    if (!allowsClaimBy(current, { claimantId: instanceId, roleId })) {
      return { ok: false, code: 'ASSIGNEE_MISMATCH', message: 'WorkUnit is designated to another role' };
    }
    const excluded = parseWorkQueueExcludeAssignees(current.metadata);
    if (excluded.includes(roleId) || excluded.includes(instanceId) || isRoleUnfitForQueue(current.metadata, roleId)) {
      return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit excludes this claimant' };
    }
    // 频道成员限制：与 claimableView 同口径（仅无指定角色的开放候选受频道成员约束）。
    if (!hasDesignatedRole(current)) {
      const members = await this.channelPlayerRoleIds(current.channelId);
      if (members !== null && !members.includes(roleId)) {
        return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit channel excludes this role' };
      }
    }
    if (isStaleClaimSleep(current.updatedAt, Date.now())) {
      return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit is stale' };
    }
    const statusById = buildStatusById(await this.listAll());
    if (hasUnfinishedDeps(current.metadata, statusById)) {
      return { ok: false, code: 'NOT_CLAIMABLE', message: 'WorkUnit has unfinished dependencies' };
    }

    const executor = this.ports.claim ?? createLazyClaimExecutor(this.ports.store as unknown as WorkUnitStore);
    let result: WorkQueueClaimResult;
    try {
      result = await executor({
        workUnitId, instanceId, roleId,
        ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
      });
    } catch (error) {
      if (error instanceof WorkQueueFullError) {
        return { ok: false, code: 'WORK_QUEUE_FULL', message: error.message };
      }
      if (error instanceof WorkUnitSnapshotConflictError) {
        return { ok: false, code: 'VERSION_CONFLICT', message: error.message };
      }
      throw error;
    }
    return result;
  }

  /**
   * 只读容量预检（供上层提前反馈/测试）；并发正确性由 WorkUnitStore 写锁内
   * guardTransition 保证，调用本方法后再写仍可能被事务内守卫再次判定。
   */
  async admitRun(
    current: WorkUnitSnapshot | null,
    next: WorkUnitSnapshot,
    capacity = getWorkQueueMaxDepth(),
  ): Promise<void> {
    await assertWorkQueueTransition(current, next, async () =>
      (await this.listAll()).map(snapshot => ({ snapshot })),
    capacity);
  }

  /**
   * 预检 + 执行写入的便捷包装：write 必须走 WorkUnitStore 的写入原语
   * （createSnapshotGuarded/commitSnapshot/mutateSnapshot/claimWorkUnit 等，
   * 均已在 RunState 锁内接入 guardTransition），本包装不单独加锁。
   */
  async withRunAdmission<T>(
    current: WorkUnitSnapshot | null,
    next: WorkUnitSnapshot,
    write: () => Promise<T>,
  ): Promise<T> {
    await this.admitRun(current, next);
    return write();
  }
}

/** 懒加载 WorkUnitService 的认领执行器（避免 WorkQueue ↔ workunit-review 循环 import）。 */
function createLazyClaimExecutor(store: WorkUnitStore): WorkQueueClaimExecutor {
  return async input => {
    const { WorkUnitService } = await import('./workunit-review.js');
    const service = new WorkUnitService(undefined, undefined, store);
    const result = await service.claimForQueue(input);
    return result.ok ? { ok: true, wu: result.workUnit } : result;
  };
}

/** 构造可注入门面（测试/上层显式装配）。 */
export function createWorkQueue(ports: WorkQueuePorts): WorkQueue {
  return new WorkQueue(ports);
}

/**
 * 生产默认装配：store 为 WorkUnitStore，reader 走 querySummaries 全量摘要，
 * 角色/频道端口懒加载 workunit-ports（只读，不产生写）；claim 懒加载 WorkUnitService。
 */
export function getWorkQueue(store: WorkUnitStore = getWorkUnitStore()): WorkQueue {
  return new WorkQueue({
    store: store as unknown as WorkQueueStorePort,
    claim: createLazyClaimExecutor(store),
    resolveInstanceRole: async instanceId => {
      const states = await workUnitPort('agentStates');
      const state = await states.get(instanceId);
      return state?.roleId ?? null;
    },
    channelMembers: async channelId => {
      const channels = await workUnitPort('channel');
      const channel = await channels.get(channelId);
      return parseMembers(channel?.members);
    },
  });
}

export { computeQueueDepth };
