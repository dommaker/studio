/**
 * M6：逻辑 WorkQueue 门面测试（真实 FileStore + 真实 RunState 写锁）。
 *
 * 覆盖：
 * - 多角色共享候选 / 指定角色候选隔离 / pending 人闸不占 / 依赖未完成排除 / 排除名单；
 * - 并发 claim 单赢家、重复 claim 幂等（不重复建 Assignment）、错角色拒绝；
 * - 容量上限：create 与 pending→unassigned 被拒并抛 WorkQueueFullError；claim/active 更新不误拒；
 * - 并发 create 不超卖；重启后深度/候选恢复一致；standby 只读门面零写入。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initStore, getWorkUnitStore } from '../../../core/store.js';
import { WorkUnitService } from '../workunit-review.js';
import type { CreateWorkUnitInput } from '../workunit-crud.js';
import {
  createWorkQueue,
  getWorkQueue,
  WorkQueueFullError,
  type WorkQueueStorePort,
} from '../work-queue.js';
import { setWorkQueueMaxDepth } from '../work-queue-config.js';
import { registerWorkUnitPorts } from '../workunit-ports.js';
import { WU_LEASE_TTL_MS } from '../workunit.types.js';
import { eventBus } from '@dommaker/studio-shared';

let tmpDir: string;
let service: WorkUnitService;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-work-queue-test-'));
  const fileStore = initStore(tmpDir);
  service = new WorkUnitService(fileStore);
  setWorkQueueMaxDepth(undefined);
});

afterEach(() => {
  setWorkQueueMaxDepth(undefined);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function createWu(input: Partial<CreateWorkUnitInput> = {}) {
  return service.create({
    type: 'task',
    scope: 'work queue test',
    status: 'unassigned',
    ...input,
  });
}

function queue() {
  return getWorkQueue(getWorkUnitStore());
}

function ids(rows: Array<{ id: string }>): string[] {
  return rows.map(row => row.id).sort();
}

describe('M6 WorkQueue：深度与候选契约', () => {
  it('pending 人闸不占深度；unassigned/active 且依赖满足才计入；按角色分组', async () => {
    const dep = await createWu({ scope: 'dep', assigneeRoleId: 'role-a' });
    const waiting = await createWu({ scope: 'waiting', assigneeRoleId: 'role-b', metadata: { blockedBy: [dep.id] } });
    await createWu({ scope: 'pending-default', type: 'task', status: undefined });
    const active = await createWu({ scope: 'active', assigneeRoleId: 'role-a' });
    const claim = await queue().claim({ workUnitId: active.id, instanceId: 'inst-a', roleId: 'role-a' });
    expect(claim.ok).toBe(true);

    const depth = await queue().queueDepth();
    expect(depth.runnable).toBe(2); // dep(unassigned) + active(active)；waiting 依赖未满足、pending 人闸不计
    expect(depth.byRole).toEqual({ 'role-a': 2 });
    expect(depth.capacity).toBe(10000);

    // 依赖了结后 waiting 才可变 runnable
    await service.transitionStatus(dep.id, 'closed');
    const afterDep = await queue().queueDepth();
    expect(afterDep.runnable).toBe(2); // dep 离开 runnable，waiting 新进入：总槽位不变
    expect(afterDep.byRole).toEqual({ 'role-a': 1, 'role-b': 1 });
  });

  it('多角色共享开放候选；指定角色候选只归该角色；排除名单/频道/依赖过滤生效', async () => {
    const open = await createWu({ scope: 'open' });
    const roleA = await createWu({ scope: 'role-a', assigneeRoleId: 'role-a' });
    const roleB = await createWu({ scope: 'role-b', assigneeRoleId: 'role-b' });
    const excludedA = await createWu({
      scope: 'excluded-a', metadata: { excludeAssignee: 'role-a' },
    });
    const unfitB = await createWu({
      scope: 'unfit-b', metadata: { unfitRoles: [{ roleId: 'role-b', reason: 'test' }] },
    });
    const pending = await createWu({ scope: 'pending', status: undefined });
    const blocked = await createWu({
      scope: 'blocked', metadata: { blockedBy: [open.id] },
    });

    const asA = ids(await queue().claimableView({ roleId: 'role-a' }));
    expect(asA).toEqual(ids([open, roleA, unfitB])); // excludedA 对 role-a 剔除；roleB 指定角色只归 role-b；unfitB 只对 role-b 不适任（对 role-a 仍是开放候选）；blocked 未满足；pending 不出现
    expect(asA).toContain(open.id);
    expect(asA).toContain(roleA.id);
    expect(asA).toContain(unfitB.id);
    expect(asA).not.toContain(roleB.id);
    expect(asA).not.toContain(excludedA.id);
    expect(asA).not.toContain(pending.id);
    expect(asA).not.toContain(blocked.id);

    const asB = ids(await queue().claimableView({ roleId: 'role-b' }));
    expect(asB).toContain(open.id);
    expect(asB).toContain(roleB.id);
    expect(asB).toContain(excludedA.id);
    expect(asB).not.toContain(roleA.id);
    expect(asB).not.toContain(unfitB.id);

    // limit 截断 + 稳定排序（unassigned 最老优先，id 兜底）
    const limited = await queue().claimableView({ roleId: 'role-a', limit: 2 });
    expect(limited).toHaveLength(2);
    for (let i = 1; i < limited.length; i += 1) {
      const prev = limited[i - 1]!;
      const next = limited[i]!;
      const byTime = Date.parse(prev.createdAt) - Date.parse(next.createdAt);
      expect(byTime < 0 || (byTime === 0 && prev.id.localeCompare(next.id) <= 0)).toBe(true);
    }

    // 指定频道：只返回该频道候选
    const otherChannel = await createWu({ scope: 'other-channel', channelId: 'ch-1' });
    const channelView = await queue().claimableView({ roleId: 'role-a', channelId: 'ch-1' });
    expect(channelView.map(row => row.id)).toEqual([otherChannel.id]);
  });
});

describe('M6 WorkQueue：claim 结果契约与并发', () => {
  it('claim 成功写角色/实例归属；重复 claim 幂等返回 ALREADY_CLAIMED 且不新建 Assignment', async () => {
    const wu = await createWu({ assigneeRoleId: 'role-a' });
    const first = await queue().claim({ workUnitId: wu.id, instanceId: 'inst-1', roleId: 'role-a' });
    expect(first).toMatchObject({ ok: true });
    if (!first.ok) throw new Error(first.message);
    expect(first.wu.status).toBe('active');
    expect(first.wu.assigneeRoleId).toBe('role-a');
    expect(first.wu.assigneeInstanceId).toBe('inst-1');
    const assignmentCount = first.wu.assignments?.length ?? 0;
    expect(assignmentCount).toBe(1);

    const second = await queue().claim({ workUnitId: wu.id, instanceId: 'inst-1', roleId: 'role-a' });
    expect(second).toMatchObject({ ok: false, code: 'ALREADY_CLAIMED' });

    const latest = (await getWorkUnitStore().getIndex({ id: wu.id }))[0]!;
    expect(latest.status).toBe('active');
    expect(latest.assignments?.length ?? 0).toBe(assignmentCount);
    expect(latest.currentAssignmentId).toBe(first.wu.currentAssignmentId);
  });

  it('错角色/错实例返回 ASSIGNEE_MISMATCH；不存在/非 unassigned 返回 NOT_CLAIMABLE；expectedUpdatedAt 失配返回 VERSION_CONFLICT', async () => {
    const wu = await createWu({ assigneeRoleId: 'role-a' });
    expect(await queue().claim({ workUnitId: wu.id, instanceId: 'inst-1', roleId: 'role-b' }))
      .toMatchObject({ ok: false, code: 'ASSIGNEE_MISMATCH' });
    expect(await queue().claim({ workUnitId: 'missing-id', instanceId: 'inst-1', roleId: 'role-a' }))
      .toMatchObject({ ok: false, code: 'NOT_CLAIMABLE' });
    expect(await queue().claim({
      workUnitId: wu.id, instanceId: 'inst-1', roleId: 'role-a', expectedUpdatedAt: '1999-01-01T00:00:00.000Z',
    })).toMatchObject({ ok: false, code: 'VERSION_CONFLICT' });
    const pending = await createWu({ scope: 'pending', status: 'pending' });
    expect(await queue().claim({ workUnitId: pending.id, instanceId: 'inst-1', roleId: 'role-a' }))
      .toMatchObject({ ok: false, code: 'NOT_CLAIMABLE' });
  });

  it('并发 claim 只成功一次，其余返回 ALREADY_CLAIMED/NOT_CLAIMABLE，不重复建 Assignment', async () => {
    const wu = await createWu({ scope: 'race-open' });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        queue().claim({ workUnitId: wu.id, instanceId: `inst-${i}`, roleId: 'role-a' })),
    );
    const winners = results.filter(result => result.ok);
    expect(winners).toHaveLength(1);
    for (const result of results.filter(row => !row.ok)) {
      expect(['ALREADY_CLAIMED', 'NOT_CLAIMABLE']).toContain(result.code);
    }
    const latest = (await getWorkUnitStore().getIndex({ id: wu.id }))[0]!;
    expect(latest.status).toBe('active');
    expect(latest.assignments?.length ?? 0).toBe(1);
  });
});

describe('M6 WorkQueue：容量上限与同一临界区', () => {
  it('满员时 create 被拒 WORK_QUEUE_FULL；pending 人闸不占；claim/active 更新不误拒', async () => {
    setWorkQueueMaxDepth(1);
    const first = await createWu({ scope: 'first' });
    await expect(createWu({ scope: 'second' }))
      .rejects.toMatchObject({ name: 'WorkQueueFullError', code: 'WORK_QUEUE_FULL' });
    await expect(createWu({ scope: 'third' }))
      .rejects.toBeInstanceOf(WorkQueueFullError);

    // pending 人闸不占槽位，满员下仍可建 pending
    const pending = await createWu({ scope: 'pending-full', status: 'pending' });
    expect(pending.status).toBe('pending');

    // 已有 unassigned 的更新/认领不受容量影响
    const claimed = await queue().claim({ workUnitId: first.id, instanceId: 'inst-1', roleId: 'role-a' });
    expect(claimed.ok).toBe(true);
    const updated = await service.update(first.id, { scope: 'first-updated' });
    expect(updated.scope).toBe('first-updated');

    // pending→unassigned 是新进入 runnable，满员拒绝
    await expect(service.transitionStatus(pending.id, 'unassigned'))
      .rejects.toBeInstanceOf(WorkQueueFullError);
  });

  it('并发 create 不超卖（容量 1 只成功 1 条，其余 WORK_QUEUE_FULL）', async () => {
    setWorkQueueMaxDepth(1);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => createWu({ scope: `concurrent-${i}` })),
    );
    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    for (const result of rejected) {
      if (result.status !== 'rejected') continue;
      expect(result.reason).toMatchObject({ code: 'WORK_QUEUE_FULL' });
    }
    const depth = await queue().queueDepth();
    expect(depth.runnable).toBe(1);
    expect(depth.capacity).toBe(1);
  });
});

describe('M6 WorkQueue：重启恢复与 standby 只读', () => {
  it('重启后深度与候选一致、不丢 WU、不重复 claim', async () => {
    const open = await createWu({ scope: 'open' });
    const roleA = await createWu({ scope: 'role-a', assigneeRoleId: 'role-a' });
    const claimed = await queue().claim({ workUnitId: roleA.id, instanceId: 'inst-a', roleId: 'role-a' });
    expect(claimed.ok).toBe(true);
    const beforeDepth = await queue().queueDepth();
    const beforeView = ids(await queue().claimableView({ roleId: 'role-a' }));

    // 模拟重启：同一数据根重新初始化 RunState/WorkUnit 索引，全部状态从 current 投影重建
    const fileStore = initStore(tmpDir);
    service = new WorkUnitService(fileStore);
    const afterDepth = await queue().queueDepth();
    const afterView = ids(await queue().claimableView({ roleId: 'role-a' }));
    expect(afterDepth).toEqual(beforeDepth);
    expect(afterView).toEqual(beforeView);
    expect(afterView).toContain(open.id);
    expect(afterView).not.toContain(roleA.id); // 已 active 不在 candidate

    const all = await getWorkUnitStore().getIndex();
    expect(all.map(row => row.id).sort()).toEqual([open.id, roleA.id].sort());
    const latest = all.find(row => row.id === roleA.id)!;
    expect(latest.status).toBe('active');
    expect(latest.assignments?.length ?? 0).toBe(1);
    const repeat = await queue().claim({ workUnitId: roleA.id, instanceId: 'inst-a', roleId: 'role-a' });
    expect(repeat).toMatchObject({ ok: false, code: 'ALREADY_CLAIMED' });
  });

  it('standby 只读门面（queueDepth/claimableView）不触发任何写操作', async () => {
    await createWu({ scope: 'readonly-open' });
    await createWu({ scope: 'readonly-role', assigneeRoleId: 'role-a' });
    const backing = getWorkUnitStore();
    const readOnlyStore: WorkQueueStorePort = {
      querySummaries: (filter, page) => backing.querySummaries(filter as never, page),
      getIndex: filter => backing.getIndex(filter),
    };
    let claimCalls = 0;
    const readOnlyQueue = createWorkQueue({
      store: readOnlyStore,
      claim: async () => {
        claimCalls += 1;
        throw new Error('standby must not claim');
      },
    });
    const depth = await readOnlyQueue.queueDepth();
    const view = await readOnlyQueue.claimableView({ roleId: 'role-a' });
    expect(depth.runnable).toBe(2);
    expect(view).toHaveLength(2); // 开放候选 + 指派 role-a 的候选
    expect(claimCalls).toBe(0);
  });

  it('频道成员限制：开放候选按 id 直接 claim，频道外角色被拒；指定角色不受频道成员影响', async () => {
    registerWorkUnitPorts({
      channel: {
        get: async (id: string) => (id === 'ch-x'
          ? { id: 'ch-x', name: 'ch-x', members: JSON.stringify(['role-in']), createdAt: '', updatedAt: '' }
          : id === 'ch-empty'
            ? { id: 'ch-empty', name: 'ch-empty', members: JSON.stringify([]), createdAt: '', updatedAt: '' }
            : null),
        list: async () => [],
      },
    } as never);
    const open = await createWu({ scope: 'open-channel', channelId: 'ch-x' });
    expect(await queue().claim({ workUnitId: open.id, instanceId: 'inst-out', roleId: 'role-out' }))
      .toMatchObject({ ok: false, code: 'NOT_CLAIMABLE' });
    const claimed = await queue().claim({ workUnitId: open.id, instanceId: 'inst-in', roleId: 'role-in' });
    expect(claimed.ok).toBe(true);

    const designated = await createWu({
      scope: 'designated-channel', channelId: 'ch-x', assigneeRoleId: 'role-out',
    });
    expect(await queue().claim({ workUnitId: designated.id, instanceId: 'inst-out', roleId: 'role-out' }))
      .toMatchObject({ ok: true });

    // 成员显式为空数组（频道存在但无人）按严格口径不可见（区别于频道配置缺失的开放放行）。
    const emptyMembers = await createWu({ scope: 'empty-members', channelId: 'ch-empty' });
    expect((await queue().claimableView({ roleId: 'role-in' })).map(row => row.id)).not.toContain(emptyMembers.id);
    expect(await queue().claim({ workUnitId: emptyMembers.id, instanceId: 'inst-in', roleId: 'role-in' }))
      .toMatchObject({ ok: false, code: 'NOT_CLAIMABLE' });
  });

  it('队列 claim 走完整语义路径：mandate/file conflict 校验、status_changed 发布与 5min 租约', async () => {
    const published: Array<{ workunit?: { id?: string } }> = [];
    const handler = (payload: unknown) => published.push(payload as { workunit?: { id?: string } });
    eventBus.subscribe('workunit.status_changed', handler);
    try {
      const active = await createWu({ assigneeRoleId: 'role-a', metadata: { files: ['shared.ts'] } });
      const claimed = await queue().claim({ workUnitId: active.id, instanceId: 'inst-1', roleId: 'role-a' });
      expect(claimed.ok).toBe(true);
      if (!claimed.ok) throw new Error(claimed.message);
      expect(new Date(claimed.wu.timeoutAt!).getTime()).toBeGreaterThan(Date.now() + WU_LEASE_TTL_MS - 5000);
      expect(published.some(event => event.workunit?.id === active.id)).toBe(true);

      const conflict = await createWu({ assigneeRoleId: 'role-a', metadata: { files: ['shared.ts'] } });
      await expect(queue().claim({ workUnitId: conflict.id, instanceId: 'inst-1', roleId: 'role-a' }))
        .rejects.toThrow(/File conflict with WorkUnit\(s\):/);

      const noMandate = await createWu({ scope: 'no-mandate', assigneeRoleId: 'role-a' });
      await getWorkUnitStore().mutateSnapshot(noMandate.id, snapshot => { const { mandate: _drop, ...rest } = snapshot; return rest; });
      await expect(queue().claim({ workUnitId: noMandate.id, instanceId: 'inst-1', roleId: 'role-a' }))
        .rejects.toThrow(/Mandate authorization required/);
    } finally {
      eventBus.unsubscribe('workunit.status_changed', handler);
    }
  });

  it('陈旧超过 72h 的 WorkUnit 按 id 直接 claim 被拒（NOT_CLAIMABLE）', async () => {
    const stale = await createWu({ scope: 'stale' });
    const old = new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString();
    await getWorkUnitStore().runStates.update(stale.id, current => ({
      snapshot: { ...current.snapshot, updatedAt: old },
    }), { preserveSnapshotUpdatedAt: true });
    expect(await queue().claim({ workUnitId: stale.id, instanceId: 'inst-1', roleId: 'role-a' }))
      .toMatchObject({ ok: false, code: 'NOT_CLAIMABLE' });
  });
});

describe('M6 WorkQueue：有效快照深度守卫', () => {
  it('非占位 WU 转终态解锁多个 blockedBy 使深度增加超过容量时被拒', async () => {
    setWorkQueueMaxDepth(1);
    const gate = await createWu({ scope: 'gate', status: 'pending' });
    const blockedA = await createWu({ scope: 'blocked-a', metadata: { blockedBy: [gate.id] } });
    const blockedB = await createWu({ scope: 'blocked-b', metadata: { blockedBy: [gate.id] } });
    expect((await queue().queueDepth()).runnable).toBe(0);
    await expect(service.transitionStatus(gate.id, 'closed'))
      .rejects.toBeInstanceOf(WorkQueueFullError);
    // gate 仍非终态，两个依赖 WU 仍不可运行
    expect((await getWorkUnitStore().getIndex({ id: gate.id }))[0]?.status).toBe('pending');
    expect(blockedA.id).toBeTruthy();
    expect(blockedB.id).toBeTruthy();
  });

  it('unassigned 上修改 blockedBy 使其新进 runnable 时也做容量校验', async () => {
    setWorkQueueMaxDepth(1);
    const dep = await createWu({ scope: 'dep-pending', status: 'pending' });
    const waiting = await createWu({ scope: 'waiting-dep', metadata: { blockedBy: [dep.id] } });
    await createWu({ scope: 'filler' });
    expect((await queue().queueDepth()).runnable).toBe(1);
    await expect(getWorkUnitStore().mutateSnapshot(waiting.id, current => ({
      ...current,
      metadata: JSON.stringify({ ...(current.metadata ? JSON.parse(current.metadata) : {}), blockedBy: [] }),
    }))).rejects.toBeInstanceOf(WorkQueueFullError);
    // 降低深度的写入仍放行：满容量下 filler 转终态不触发 WorkQueueFullError
    const fillerId = (await queue().claimableView({ roleId: 'role-a' })).find(row => row.scope === 'filler')?.id;
    expect(fillerId).toBeTruthy();
    const closed = await service.transitionStatus(fillerId!, 'closed');
    expect(closed.status).toBe('closed');
  });
});
