/**
 * M6-2 角色公平：进程内共享游标、跨角色 loop 观察实例共享、共同候选最小服务次数门控。
 * 游标只影响候选可见性/调度顺序，不写任何 WU 字段；进程重启游标清零。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileStore } from '@dommaker/studio-shared';
import type { AgentProfileData } from '../../../agents/persistence-types.js';
import {
  registerWorkUnitReadPorts,
  resetWorkUnitReadPorts,
  type WorkUnitSnapshot,
} from '../../../workunit/index.js';
import { LoopObserver } from '../loop-observe.js';
import { RoleFairnessCursor, ROLE_FAIRNESS_TTL_MS, isSharedPoolCandidate } from '../fairness.js';
import { getLoopObservationCoordinator } from '../loop-observation-coordinator.js';
import { registerChannelConfigReadPort, type CoreChannelConfigReadPort } from '../../../../core/channel-config-read-port.js';

const CHANNEL_ID = 'ch-fair';

function role(id: string): AgentProfileData {
  const now = new Date().toISOString();
  return {
    id, name: id, description: null, channels: '[]', status: 'active', provider: null,
    createdAt: now, updatedAt: now,
  };
}

function snapshot(
  id: string,
  createdAtMs: number,
  extra: Partial<WorkUnitSnapshot> = {},
): WorkUnitSnapshot {
  return {
    id, parentId: null, type: 'task', scope: `fair-${id}`, assigneeId: null,
    status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null,
    channelId: CHANNEL_ID, projectPath: null, metadata: null,
    createdAt: new Date(createdAtMs).toISOString(), updatedAt: new Date().toISOString(),
    claimedAt: null, completedAt: null,
    ...extra,
  };
}

describe('M6-2 RoleFairnessCursor（纯内存共享游标）', () => {
  it('最少服务次数门控：认领成功推进 served，服务次数高者让出共同候选；同 served 并列可竞争', () => {
    const cursor = new RoleFairnessCursor();
    cursor.touch('role-a', 1_000, true);
    cursor.touch('role-b', 1_000, true);
    expect(cursor.canServeShared('role-a', 1_000)).toBe(true);
    expect(cursor.canServeShared('role-b', 1_000)).toBe(true);

    cursor.recordServed('role-a', 1_100);
    expect(cursor.snapshot('role-a')).toMatchObject({ served: 1, lastServedAt: 1_100 });
    expect(cursor.canServeShared('role-a', 1_200)).toBe(false);
    expect(cursor.canServeShared('role-b', 1_200)).toBe(true);

    cursor.recordServed('role-b', 1_300);
    expect(cursor.canServeShared('role-a', 1_400)).toBe(true);
    expect(cursor.canServeShared('role-b', 1_400)).toBe(true);
  });

  it('没有共同候选的角色不参与最小值、不卡住其它角色；过期条目按 TTL 清理', () => {
    const cursor = new RoleFairnessCursor();
    cursor.touch('role-designated-only', 1_000, false);
    cursor.touch('role-a', 1_000, true);
    cursor.recordServed('role-a', 1_100);
    expect(cursor.canServeShared('role-a', 1_200)).toBe(true);
    expect(cursor.canServeShared('role-designated-only', 1_200)).toBe(true);

    cursor.touch('role-b', 1_000, true);
    expect(cursor.canServeShared('role-a', 1_200)).toBe(false);
    // role-b 超过 TTL 未观察被清理，不再以 served=0 卡住 role-a。
    expect(cursor.canServeShared('role-a', 1_000 + ROLE_FAIRNESS_TTL_MS + 1)).toBe(true);
  });

  it('共同池判定：角色指派或实例指名均不进共享池', () => {
    expect(isSharedPoolCandidate(snapshot('shared', 1_000))).toBe(true);
    expect(isSharedPoolCandidate(snapshot('by-role', 1_000, { assigneeId: 'role-a', assigneeRoleId: 'role-a' }))).toBe(false);
    expect(isSharedPoolCandidate(snapshot('by-instance', 1_000, { assigneeInstanceId: 'instance-a' }))).toBe(false);
  });
});

describe('M6-2 跨角色 LoopObserver 共享公平', () => {
  let testDir: string;
  let fileStore: FileStore;
  let snapshots: WorkUnitSnapshot[];
  let getIndex: ReturnType<typeof vi.fn>;
  let indexVersion: number;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-fairness-'));
    fileStore = new FileStore(testDir);
    snapshots = [
      snapshot('wu-shared', 1_000),
      snapshot('wu-role-a', 2_000, { assigneeId: 'role-a', assigneeRoleId: 'role-a' }),
      snapshot('wu-role-b', 3_000, { assigneeId: 'role-b', assigneeRoleId: 'role-b' }),
    ];
    indexVersion = 0;
    getIndex = vi.fn(async () => snapshots);
    registerWorkUnitReadPorts({
      observation: { getVersion: () => indexVersion, list: getIndex },
    });
    registerChannelConfigReadPort({ get: vi.fn(), list: vi.fn().mockResolvedValue([]) } as CoreChannelConfigReadPort);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetWorkUnitReadPorts();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function observerFor(roleId: string): LoopObserver {
    return new LoopObserver({
      role: role(roleId), fileStore,
      getInstance: () => null,
      isAlive: () => true,
    });
  }

  it('共同候选跨两角色实例共享游标：各得公平份额；指定角色候选只归该角色', async () => {
    const observerA = observerFor('role-a');
    const observerB = observerFor('role-b');
    const observerC = observerFor('role-c');

    const viewA = await observerA.observe();
    const viewB = await observerB.observe();
    const viewC = await observerC.observe();
    expect(viewA.unassigned.map(w => w.id)).toEqual(['wu-shared', 'wu-role-a']);
    expect(viewB.unassigned.map(w => w.id)).toEqual(['wu-shared', 'wu-role-b']);
    expect(viewC.unassigned.map(w => w.id)).toEqual(['wu-shared']);

    // A 抢到共同候选（真实路径 recordCommonClaimed 由 CAS 成功后触发）
    observerA.recordCommonClaimed();
    await vi.waitFor(async () => {
      expect(await observerA.fairnessSnapshot()).toMatchObject({ served: 1 });
    });
    const viewA2 = await observerA.observe();
    const viewB2 = await observerB.observe();
    const viewC2 = await observerC.observe();
    expect(viewA2.unassigned.map(w => w.id)).toEqual(['wu-role-a']);
    expect(viewB2.unassigned.map(w => w.id)).toEqual(['wu-shared', 'wu-role-b']);
    expect(viewC2.unassigned.map(w => w.id)).toEqual(['wu-shared']);

    // B 也抢到共同候选后，尚未服务的 C 获得优先；A/B 让出共同候选
    observerB.recordCommonClaimed();
    await vi.waitFor(async () => {
      expect(await observerB.fairnessSnapshot()).toMatchObject({ served: 1 });
    });
    const viewA3 = await observerA.observe();
    const viewB3 = await observerB.observe();
    const viewC3 = await observerC.observe();
    expect(viewA3.unassigned.map(w => w.id)).toEqual(['wu-role-a']);
    expect(viewB3.unassigned.map(w => w.id)).toEqual(['wu-role-b']);
    expect(viewC3.unassigned.map(w => w.id)).toEqual(['wu-shared']);

    // C 也服务过一轮后三者并列，下一轮重新都可竞争共同候选
    observerC.recordCommonClaimed();
    await vi.waitFor(async () => {
      expect(await observerC.fairnessSnapshot()).toMatchObject({ served: 1 });
    });
    const viewA4 = await observerA.observe();
    const viewB4 = await observerB.observe();
    expect(viewA4.unassigned.map(w => w.id)).toEqual(['wu-shared', 'wu-role-a']);
    expect(viewB4.unassigned.map(w => w.id)).toEqual(['wu-shared', 'wu-role-b']);
  });

  it('游标不修改 WU 状态/快照字段', async () => {
    const before = JSON.stringify(snapshots);
    const observerA = observerFor('role-a');
    const observerB = observerFor('role-b');
    await observerA.observe();
    await observerB.observe();
    observerA.recordCommonClaimed();
    await observerA.observe();
    expect(JSON.stringify(snapshots)).toBe(before);
  });

  it('重启（新 observation reader/coordinator）游标清零：原领先角色重新可见共同候选', async () => {
    const observerA = observerFor('role-a');
    const observerB = observerFor('role-b');
    await observerA.observe();
    await observerB.observe();
    observerA.recordCommonClaimed();
    await vi.waitFor(async () => {
      expect(await observerA.fairnessSnapshot()).toMatchObject({ served: 1 });
    });
    expect((await observerA.observe()).unassigned.map(w => w.id)).toEqual(['wu-role-a']);

    // 模拟进程重启：新的 reader 对象 → 新 coordinator → 新游标（served 从 0 开始）
    resetWorkUnitReadPorts();
    const freshReader = {
      getVersion: () => indexVersion,
      list: async () => snapshots,
    };
    registerWorkUnitReadPorts({ observation: freshReader });
    const restartedA = observerFor('role-a');
    const restartedB = observerFor('role-b');
    const viewA = await restartedA.observe();
    const viewB = await restartedB.observe();
    expect(viewA.unassigned.map(w => w.id)).toEqual(['wu-shared', 'wu-role-a']);
    expect(viewB.unassigned.map(w => w.id)).toEqual(['wu-shared', 'wu-role-b']);
    const freshCoordinator = getLoopObservationCoordinator(freshReader);
    expect(freshCoordinator.fairnessSnapshot('role-a')).toMatchObject({ served: 0 });
  });
});
