/**
 * M6：逻辑 WorkQueue 的纯策略层（零 IO，可被 store 写锁内回调与测试直接复用）。
 *
 * 深度口径（单一权威，写进 data-directory-contract）：
 * - runnable = status ∈ {unassigned, active} 且依赖满足（blockedBy 全 done/closed）；
 * - 排除 pending（人工确认人闸，不占槽位）、blocked / in_review / done / closed 等；
 * - claim（unassigned→active）不改变占用；unclaim / requeue / 超时释放回 unassigned 不新增占用；
 * - 新进入 runnable 的写入（create 目标 unassigned、pending→unassigned、closed→unassigned、
 *   blocked/ waiting/ in_review 等释放回 unassigned 或 active）在 RunState 写锁内校验容量，
 *   满员抛 WorkQueueFullError（code WORK_QUEUE_FULL），不静默丢弃。
 * - 已有 unassigned / active 的更新、patch、claim 不受容量影响（仍由 store CAS 保证单赢家）。
 */
import type { WorkUnitSnapshot } from './persistence-types.js';
import { buildStatusById, hasUnfinishedDeps, parseBlockedBy } from './wu-dependencies.js';

export const WORK_QUEUE_FULL_CODE = 'WORK_QUEUE_FULL' as const;

/** 满员拒绝：稳定 code WORK_QUEUE_FULL，由 API/loop 边界映射为 HTTP 409。 */
export class WorkQueueFullError extends Error {
  readonly code = WORK_QUEUE_FULL_CODE;
  readonly depth: number;
  readonly capacity: number;

  constructor(depth: number, capacity: number, detail?: string) {
    super(
      `${WORK_QUEUE_FULL_CODE}: runnable work queue is full (${depth}/${capacity})${detail ? `; ${detail}` : ''}`,
    );
    this.name = 'WorkQueueFullError';
    this.depth = depth;
    this.capacity = capacity;
  }
}

/** 占位状态集合：只有进入这两个状态且依赖满足才计入 runnable 深度。 */
export function isQueueOccupancyStatus(status: string): boolean {
  return status === 'unassigned' || status === 'active';
}

/** 可认领（claimable 标记/队列候选共同口径）：unassigned 且依赖已了结。 */
export function isClaimableQueueSnapshot(
  snapshot: Pick<WorkUnitSnapshot, 'status' | 'metadata'>,
  statusById: ReadonlyMap<string, string>,
): boolean {
  return snapshot.status === 'unassigned' && !hasUnfinishedDeps(snapshot.metadata, statusById);
}

/** 单个 WU 是否 runnable（依赖满足才是可运行；pending 人闸不占）。 */
export function isRunnableSnapshot(
  snapshot: Pick<WorkUnitSnapshot, 'id' | 'status' | 'metadata'>,
  statusById: ReadonlyMap<string, string>,
): boolean {
  if (!isQueueOccupancyStatus(snapshot.status)) return false;
  return !hasUnfinishedDeps(snapshot.metadata, statusById);
}

/**
 * 计算 runnable 深度。byRole 按角色归属（assigneeRoleId，缺省回退 assigneeId，与
 * assignment-identity.assignedRoleId 同口径）；无角色的项记为 'unassigned' 角色键？
 * 不：未指定角色不计入 byRole，只计入 runnable，避免伪造角色 key。
 */
export function computeQueueDepth(
  snapshots: readonly Pick<WorkUnitSnapshot, 'id' | 'status' | 'metadata' | 'assigneeRoleId' | 'assigneeId'>[],
): { runnable: number; byRole: Record<string, number> } {
  const statusById = buildStatusById(snapshots);
  let runnable = 0;
  const byRole: Record<string, number> = {};
  for (const snapshot of snapshots) {
    if (!isRunnableSnapshot(snapshot, statusById)) continue;
    runnable += 1;
    const roleId = snapshot.assigneeRoleId || snapshot.assigneeId || null;
    if (roleId) byRole[roleId] = (byRole[roleId] ?? 0) + 1;
  }
  return { runnable, byRole };
}

function sameBlockedBy(a: Pick<WorkUnitSnapshot, 'metadata'>, b: Pick<WorkUnitSnapshot, 'metadata'>): boolean {
  const left = parseBlockedBy(a.metadata);
  const right = parseBlockedBy(b.metadata);
  if (left.length !== right.length) return false;
  const ls = [...left].sort();
  const rs = [...right].sort();
  return ls.every((id, index) => id === rs[index]);
}

function runnableDepth(snapshots: readonly WorkUnitSnapshot[]): number {
  const statusById = buildStatusById(snapshots);
  let depth = 0;
  for (const snapshot of snapshots) {
    if (isRunnableSnapshot(snapshot, statusById)) depth += 1;
  }
  return depth;
}

/**
 * 迁移守卫（在 RunState 写锁内调用，见 RunStateStore.guardTransition）：
 * 用替换后的有效快照集计算写入前后 runnable 深度，仅当深度增加且超过 capacity 时拒绝。
 * 已有 unassigned/active 的更新与 claim、以及降低/不增深度的写入（含解锁 blockedBy 但
 * 同时离开占位的 done 等）放行。listAll 延迟调用，只有可能改变深度时才读全部已提交 state。
 */
export async function assertWorkQueueTransition(
  current: WorkUnitSnapshot | null,
  next: WorkUnitSnapshot,
  listAll: () => Promise<readonly { snapshot: WorkUnitSnapshot }[]>,
  capacity: number,
): Promise<void> {
  // 状态与 blockedBy 都未变：槽位与依赖判定不变，深度必不变。
  if (current && current.status === next.status && sameBlockedBy(current, next)) return;
  const states = await listAll();
  const snapshots = states.map(state => state.snapshot);
  const before = snapshots.filter(snapshot => snapshot.id !== next.id);
  if (current) before.push(current);
  // 用 next 替换同一 id（更新），或追加新快照（create）。
  const after = before.some(snapshot => snapshot.id === next.id)
    ? before.map(snapshot => snapshot.id === next.id ? next : snapshot)
    : [...before, next];
  const beforeDepth = runnableDepth(before);
  const afterDepth = runnableDepth(after);
  if (afterDepth > beforeDepth && afterDepth > capacity) {
    throw new WorkQueueFullError(afterDepth, capacity, `workUnit=${next.id} status=${next.status}`);
  }
}
