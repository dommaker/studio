/**
 * M6-2 认领错误码契约（经 LoopClaim/AgentLoop 门面）与单角色多 loop 并发单赢家。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { getChannelConfigStore, getChannelMessageStore, initStore } from '../../../core/store.js';
import { getWorkQueue, type WorkQueue, type WorkQueueClaimFailCode } from '../../workunit/index.js';
import type { RuntimeInstanceRow } from '../agent-loop.types.js';
import { AgentLoop } from '../agent-loop.js';
import { LoopObserver } from '../loop/loop-observe.js';
import { LoopClaim } from '../loop/loop-claim.js';
import { LoopLifecycle } from '../loop/loop-lifecycle.js';
import { StepRunner } from '../loop/loop-step.js';

const mockRole = {
  id: 'role-m62',
  name: 'm62-agent',
  description: 'M6-2 queue error agent',
  channels: '[]',
  status: 'active',
  provider: 'claude',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

describe('M6-2 认领失败码：WORK_QUEUE_FULL/ASSIGNEE_MISMATCH/VERSION_CONFLICT/ALREADY_CLAIMED/NOT_CLAIMABLE', () => {
  let testDir: string;
  let fileStore: FileStore;
  let wuService: WorkUnitService;
  let channelId: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-queue-errors-'));
    fileStore = initStore(testDir);
    wuService = new WorkUnitService(fileStore);
    channelId = `ch-m62-${Date.now()}`;
    await getChannelConfigStore().create({
      id: channelId, name: '#m62-test', type: 'rnd',
      defaultPath: null, discordChannelId: null, discordWebhookUrl: null,
      members: '["role-m62","role-m62-a","role-m62-b"]',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function loopWithQueue(queue: Pick<WorkQueue, 'claim'>, instanceId = 'instance-m62'): AgentLoop {
    return new AgentLoop(mockRole, fileStore, {
      instance: {
        id: instanceId, roleId: mockRole.id, sessionId: null, status: 'idle',
        currentWorkUnitId: null, startedAt: new Date().toISOString(), terminatedAt: null,
        lastHeartbeat: null, metadata: null,
      },
      workQueue: queue,
    });
  }

  it.each([
    'WORK_QUEUE_FULL',
    'ASSIGNEE_MISMATCH',
    'VERSION_CONFLICT',
    'ALREADY_CLAIMED',
    'NOT_CLAIMABLE',
  ] as WorkQueueClaimFailCode[])('注入 %s：返回该码、不公告、WU 仍 unassigned', async code => {
    const wu = await wuService.create({ scope: `queue-error-${code}`, channelId, type: 'task', status: 'unassigned' });
    const queue = { claim: vi.fn(async () => ({ ok: false as const, code, message: `mock ${code}` })) };
    const loop = loopWithQueue(queue as unknown as Pick<WorkQueue, 'claim'>);

    const outcome = await loop.claimAndAnnounceResult(wu);

    expect(outcome).toMatchObject({ ok: false, code });
    expect(queue.claim).toHaveBeenCalledTimes(1);
    expect((await wuService.getById(wu.id))!.status).toBe('unassigned');
    expect(await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id })).toHaveLength(0);
  });

  it('单角色多个 loop 并发认领同一共同候选：store CAS 单赢家，仅一次公告', async () => {
    const wu = await wuService.create({ scope: 'single-winner', channelId, type: 'task', status: 'unassigned' });
    // 显式走默认门面（getWorkQueue），不注入 mock queue。
    const loopAReal = new AgentLoop(mockRole, fileStore, {
      instance: {
        id: 'instance-m62-a', roleId: mockRole.id, sessionId: null, status: 'idle',
        currentWorkUnitId: null, startedAt: new Date().toISOString(), terminatedAt: null,
        lastHeartbeat: null, metadata: null,
      },
    });
    const loopBReal = new AgentLoop(mockRole, fileStore, {
      instance: {
        id: 'instance-m62-b', roleId: mockRole.id, sessionId: null, status: 'idle',
        currentWorkUnitId: null, startedAt: new Date().toISOString(), terminatedAt: null,
        lastHeartbeat: null, metadata: null,
      },
    });
    const outcomes = await Promise.all([
      loopAReal.claimAndAnnounceResult(wu),
      loopBReal.claimAndAnnounceResult(wu),
    ]);

    expect(outcomes.filter(o => o.ok)).toHaveLength(1);
    expect(outcomes.filter(o => !o.ok)).toHaveLength(1);
    const after = (await wuService.getById(wu.id))!;
    expect(after.status).toBe('active');
    expect(after.assigneeRoleId).toBe(mockRole.id);
    expect(['instance-m62-a', 'instance-m62-b']).toContain(after.assigneeInstanceId);
    const msgs = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe('『m62-agent』已认领任务，开始执行');
  });

  it('迟到 Attempt：释放后旧快照 claim 得 VERSION_CONFLICT，新实例成功，重复 claim 幂等 ALREADY_CLAIMED', async () => {
    const wu = await wuService.create({ scope: 'late-attempt', channelId, type: 'task', status: 'unassigned' });
    const queue = getWorkQueue();
    const staleUpdatedAt = wu.updatedAt.toISOString();

    const first = await queue.claim({
      workUnitId: wu.id, instanceId: 'instance-old', roleId: mockRole.id, expectedUpdatedAt: staleUpdatedAt,
    });
    expect(first.ok).toBe(true);
    await wuService.unclaim(wu.id);

    const late = await queue.claim({
      workUnitId: wu.id, instanceId: 'instance-old', roleId: mockRole.id, expectedUpdatedAt: staleUpdatedAt,
    });
    expect(late).toMatchObject({ ok: false, code: 'VERSION_CONFLICT' });

    const fresh = await queue.claim({ workUnitId: wu.id, instanceId: 'instance-new', roleId: mockRole.id });
    expect(fresh.ok).toBe(true);
    const duplicate = await queue.claim({ workUnitId: wu.id, instanceId: 'instance-new', roleId: mockRole.id });
    expect(duplicate).toMatchObject({ ok: false, code: 'ALREADY_CLAIMED' });
    const after = (await wuService.getById(wu.id))!;
    expect(after.status).toBe('active');
    expect(after.assigneeInstanceId).toBe('instance-new');
  });

  it('故障隔离：角色 A 认领链路失败不影响角色 B 认领，也不释放 B 的 active WU', async () => {
    const roleA = { ...mockRole, id: 'role-m62-a', name: 'm62-agent-a' };
    const roleB = { ...mockRole, id: 'role-m62-b', name: 'm62-agent-b' };
    const instanceA: RuntimeInstanceRow = {
      id: 'instance-m62-a', roleId: roleA.id, sessionId: null, status: 'idle',
      currentWorkUnitId: null, startedAt: new Date().toISOString(), terminatedAt: null,
      lastHeartbeat: null, metadata: null,
    };
    const instanceB: RuntimeInstanceRow = {
      id: 'instance-m62-b', roleId: roleB.id, sessionId: null, status: 'idle',
      currentWorkUnitId: null, startedAt: new Date().toISOString(), terminatedAt: null,
      lastHeartbeat: null, metadata: null,
    };
    const failingQueue = { claim: vi.fn(async () => { throw new Error('provider A unavailable'); }) };
    const loopA = new AgentLoop(roleA, fileStore, {
      instance: instanceA,
      workQueue: failingQueue as unknown as Pick<WorkQueue, 'claim'>,
    });
    const loopB = new AgentLoop(roleB, fileStore, { instance: instanceB });

    const wu1 = await wuService.create({ scope: 'isolation-1', channelId, type: 'task', status: 'unassigned' });
    const [outA, outB] = await Promise.all([
      loopA.claimAndAnnounceResult(wu1),
      loopB.claimAndAnnounceResult(wu1),
    ]);

    expect(outA.ok).toBe(false);
    expect(outB).toMatchObject({ ok: true });
    expect((await wuService.getById(wu1.id))).toMatchObject({
      status: 'active', assigneeRoleId: roleB.id, assigneeInstanceId: 'instance-m62-b',
    });

    const wu2 = await wuService.create({ scope: 'isolation-2', channelId, type: 'task', status: 'unassigned' });
    expect((await loopB.claimAndAnnounceResult(wu2)).ok).toBe(true);
    // 角色 A 失败后，角色 B 的 active WU 不被释放或改写。
    expect((await wuService.getById(wu1.id))).toMatchObject({
      status: 'active', assigneeRoleId: roleB.id, assigneeInstanceId: 'instance-m62-b',
    });
  });
});

describe('M6-2 runLoop 错误处理：FULL 退避不重试/不刷屏，VERSION_CONFLICT 下轮重取', () => {
  let testDir: string;
  let fileStore: FileStore;
  let instance: RuntimeInstanceRow;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-queue-runloop-'));
    fileStore = new FileStore(testDir);
    instance = {
      id: 'instance-runloop', roleId: mockRole.id, sessionId: null, status: 'idle',
      currentWorkUnitId: null, startedAt: new Date().toISOString(), terminatedAt: null,
      lastHeartbeat: null, metadata: null,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  const candidate = {
    id: 'wu-runloop', parentId: null, type: 'task', scope: 'runloop', assigneeId: null,
    status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null,
    channelId: null, projectPath: null, reqId: null, metadata: null,
    createdAt: new Date(), updatedAt: new Date(), claimedAt: null, completedAt: null,
  };

  it('WORK_QUEUE_FULL：认领一次即退避 15s（idleSleep），不执行 step、不公告、不循环重试', async () => {
    vi.spyOn(LoopLifecycle.prototype, 'isAlive').mockReturnValueOnce(true).mockReturnValue(false);
    vi.spyOn(LoopObserver.prototype, 'observe').mockResolvedValue({
      myActive: [], unassigned: [candidate as never], newReplies: [],
    });
    const fitSpy = vi.spyOn(LoopClaim.prototype, 'ensureClaimFit').mockResolvedValue(true);
    const claimSpy = vi.spyOn(LoopClaim.prototype, 'claimAndAnnounceResult').mockResolvedValue({ ok: false, code: 'WORK_QUEUE_FULL' });
    const idleSpy = vi.spyOn(LoopObserver.prototype, 'idleSleep').mockResolvedValue(undefined);
    const invalidateSpy = vi.spyOn(LoopObserver.prototype, 'invalidateObservation').mockReturnValue(undefined);
    const stepSpy = vi.spyOn(StepRunner.prototype, 'agentStep');
    const loop = new AgentLoop(mockRole, fileStore, { instance });

    await loop.runLoop();

    expect(fitSpy).toHaveBeenCalledTimes(1);
    expect(claimSpy).toHaveBeenCalledTimes(1);
    expect(idleSpy).toHaveBeenCalledWith(15_000);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(stepSpy).not.toHaveBeenCalled();
  });

  it('ASSIGNEE_MISMATCH：认领失败后失效观察并跳过，不重试同一轮', async () => {
    vi.useFakeTimers();
    vi.spyOn(LoopLifecycle.prototype, 'isAlive').mockReturnValueOnce(true).mockReturnValue(false);
    vi.spyOn(LoopObserver.prototype, 'observe').mockResolvedValue({
      myActive: [], unassigned: [candidate as never], newReplies: [],
    });
    vi.spyOn(LoopClaim.prototype, 'ensureClaimFit').mockResolvedValue(true);
    const claimSpy = vi.spyOn(LoopClaim.prototype, 'claimAndAnnounceResult').mockResolvedValue({ ok: false, code: 'ASSIGNEE_MISMATCH' });
    vi.spyOn(LoopObserver.prototype, 'idleSleep').mockResolvedValue(undefined);
    const invalidateSpy = vi.spyOn(LoopObserver.prototype, 'invalidateObservation').mockReturnValue(undefined);
    const stepSpy = vi.spyOn(StepRunner.prototype, 'agentStep');
    const loop = new AgentLoop(mockRole, fileStore, { instance });

    const running = loop.runLoop();
    await vi.runAllTimersAsync();
    await running;

    expect(claimSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(stepSpy).not.toHaveBeenCalled();
  });

  it('VERSION_CONFLICT：失效观察，下一轮重新 observe 取新候选', async () => {
    vi.useFakeTimers();
    const observeSpy = vi.spyOn(LoopObserver.prototype, 'observe')
      .mockResolvedValueOnce({ myActive: [], unassigned: [candidate as never], newReplies: [] })
      .mockResolvedValueOnce({ myActive: [], unassigned: [], newReplies: [] });
    vi.spyOn(LoopLifecycle.prototype, 'isAlive')
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    vi.spyOn(LoopClaim.prototype, 'ensureClaimFit').mockResolvedValue(true);
    const claimSpy = vi.spyOn(LoopClaim.prototype, 'claimAndAnnounceResult').mockResolvedValue({ ok: false, code: 'VERSION_CONFLICT' });
    const idleSpy = vi.spyOn(LoopObserver.prototype, 'idleSleep').mockResolvedValue(undefined);
    const invalidateSpy = vi.spyOn(LoopObserver.prototype, 'invalidateObservation').mockReturnValue(undefined);
    const loop = new AgentLoop(mockRole, fileStore, { instance });

    const running = loop.runLoop();
    await vi.runAllTimersAsync();
    await running;

    expect(observeSpy).toHaveBeenCalledTimes(2);
    expect(claimSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(idleSpy).toHaveBeenCalledWith(15_000);
  });
});
