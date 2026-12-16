/** M6：WorkQueue 纯策略层深度口径与写锁内迁移守卫。 */
import { describe, expect, it, vi } from 'vitest';
import type { WorkUnitSnapshot } from '../persistence-types.js';
import {
  assertWorkQueueTransition,
  computeQueueDepth,
  isClaimableQueueSnapshot,
  isRunnableSnapshot,
  WorkQueueFullError,
  WORK_QUEUE_FULL_CODE,
} from '../work-queue-policy.js';

function snapshot(partial: Partial<WorkUnitSnapshot> & { id: string; status: string }): WorkUnitSnapshot {
  return {
    parentId: null,
    type: 'task',
    scope: 'queue policy',
    assigneeId: null,
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: null,
    projectPath: null,
    reqId: 'req-1',
    assigneeRoleId: null,
    metadata: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    claimedAt: null,
    completedAt: null,
    ...partial,
  };
}

describe('work-queue-policy', () => {
  it('runnable 只计数 unassigned/active 且依赖满足；pending/blocked 与未完成依赖排除', () => {
    const items = [
      snapshot({ id: 'a', status: 'unassigned', assigneeRoleId: 'dev' }),
      snapshot({ id: 'b', status: 'active', assigneeRoleId: 'dev' }),
      snapshot({ id: 'c', status: 'pending' }),
      snapshot({ id: 'd', status: 'unassigned', metadata: { blockedBy: ['a'] } }),
      snapshot({ id: 'e', status: 'unassigned', metadata: { blockedBy: ['done'] } }),
      snapshot({ id: 'done', status: 'done' }),
    ];
    expect(computeQueueDepth(items)).toEqual({ runnable: 3, byRole: { dev: 2 } });
    expect(computeQueueDepth(items.filter(item => item.id !== 'e'))).toEqual({ runnable: 2, byRole: { dev: 2 } });
  });

  it('byRole 回退 assigneeId；无角色只计 runnable', () => {
    const items = [
      snapshot({ id: 'role', status: 'unassigned', assigneeRoleId: 'r1', assigneeId: 'ignored' }),
      snapshot({ id: 'legacy', status: 'unassigned', assigneeId: 'r2' }),
      snapshot({ id: 'none', status: 'active' }),
    ];
    expect(computeQueueDepth(items)).toEqual({ runnable: 3, byRole: { r1: 1, r2: 1 } });
  });

  it('isClaimableQueueSnapshot 要求 unassigned 且依赖已了结', () => {
    const statusById = new Map([['done', 'done'], ['open', 'active']]);
    expect(isClaimableQueueSnapshot(snapshot({ id: 'a', status: 'unassigned' }), statusById)).toBe(true);
    expect(isClaimableQueueSnapshot(snapshot({ id: 'a', status: 'pending' }), statusById)).toBe(false);
    expect(isClaimableQueueSnapshot(snapshot({ id: 'a', status: 'unassigned', metadata: { blockedBy: ['done'] } }), statusById)).toBe(true);
    expect(isClaimableQueueSnapshot(snapshot({ id: 'a', status: 'unassigned', metadata: { blockedBy: ['open'] } }), statusById)).toBe(false);
  });

  it('isRunnableSnapshot 用 blockedBy 依赖判定', () => {
    const statusById = new Map([['open', 'in_review']]);
    expect(isRunnableSnapshot(snapshot({ id: 'a', status: 'unassigned', metadata: { blockedBy: ['open'] } }), statusById)).toBe(false);
    expect(isRunnableSnapshot(snapshot({ id: 'a', status: 'active', metadata: { blockedBy: ['open'] } }), statusById)).toBe(false);
    expect(isRunnableSnapshot(snapshot({ id: 'a', status: 'done' }), statusById)).toBe(false);
  });

  it('进入 runnable 超过容量抛 WORK_QUEUE_FULL；claim 不增深度不读全量', async () => {
    const existing = [snapshot({ id: 'a', status: 'active' })];
    const listAll = vi.fn().mockResolvedValue(existing.map(item => ({ snapshot: item })));
    await expect(assertWorkQueueTransition(null, snapshot({ id: 'b', status: 'unassigned' }), listAll, 1))
      .rejects.toMatchObject({ code: WORK_QUEUE_FULL_CODE, depth: 2, capacity: 1 });
    expect(listAll).toHaveBeenCalledTimes(1);

    const claim = vi.fn().mockResolvedValue(existing.map(item => ({ snapshot: item })));
    await assertWorkQueueTransition(existing[0], snapshot({ id: 'a', status: 'active' }), claim, 1);
    await assertWorkQueueTransition(existing[0], snapshot({ id: 'a', status: 'unassigned', metadata: { blockedBy: ['x'] } }), claim, 1);
  });

  it('状态与 blockedBy 均未变时不读全量；释放回 unassigned 满员拒绝', async () => {
    const current = snapshot({ id: 'a', status: 'done', metadata: { blockedBy: ['x', 'y'] } });
    const listAll = vi.fn().mockResolvedValue([
      snapshot({ id: 'b', status: 'unassigned' }),
      snapshot({ id: 'c', status: 'unassigned' }),
    ]);
    await assertWorkQueueTransition(current, snapshot({ id: 'a', status: 'done', metadata: { blockedBy: ['y', 'x'] } }), listAll, 2);
    expect(listAll).not.toHaveBeenCalled();

    const fill = vi.fn().mockResolvedValue([
      { snapshot: snapshot({ id: 'b', status: 'unassigned' }) },
      { snapshot: snapshot({ id: 'c', status: 'unassigned' }) },
      { snapshot: snapshot({ id: 'a', status: 'done' }) },
    ]);
    const err = await assertWorkQueueTransition(
      snapshot({ id: 'a', status: 'done' }),
      snapshot({ id: 'a', status: 'unassigned' }),
      fill,
      2,
    ).catch(error => error);
    expect(err).toBeInstanceOf(WorkQueueFullError);
  });

  it('并发新建/依赖释放后的深度基于替换后集合', async () => {
    const existing = [
      snapshot({ id: 'blocker', status: 'unassigned' }),
      snapshot({ id: 'waiter', status: 'unassigned', metadata: { blockedBy: ['blocker'] } }),
    ];
    const listAll = vi.fn().mockResolvedValue(existing.map(item => ({ snapshot: item })));
    await expect(assertWorkQueueTransition(
      existing[1],
      snapshot({ id: 'waiter', status: 'unassigned', metadata: { blockedBy: ['blocker'] } }),
      listAll,
      2,
    )).resolves.toBeUndefined();
    expect(listAll).not.toHaveBeenCalled();
  });
});
