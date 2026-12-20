/**
 * PERF-03：AgentLoop 调度专用单观察协调器。
 * 同一 WorkUnitObservationReader 下，一个 index version 只读/fold/排序一次；角色只取自己的过滤视图。
 * M6-2：候选过滤/排序统一委托 WorkQueue.claimableView（单一队列口径，协调器不再私有复制过滤）；
 * 共同候选的可见性由进程内共享 RoleFairnessCursor 按最少服务次数门控，游标不落盘。
 * claimable 唤醒显式失效，15 秒兜底到期后由首个 observer 刷新，其余共享 single-flight。
 * 本缓存不是跨周期循环的通用“系统状态快照”，不服务 AgentLoop 调度以外的消费者。
 */
import { parseChannels } from '../../../core/persistence/string-array-codec.js';
import type { AgentProfileData } from '../../agents/index.js';
import {
  assignedInstanceId,
  assignedRoleId,
  assignmentMatchesInstance,
  createWorkQueue,
  snapshotToData,
  type WorkQueue,
  type WorkQueueReaderPort,
  type WorkUnitSnapshot,
  type WorkQueueStorePort,
} from '../../workunit/index.js';
import type { WorkUnitData } from '../../workunit/index.js';
import { RoleFairnessCursor, isSharedPoolCandidate } from './fairness.js';

const FALLBACK_REFRESH_MS = 15_000;

interface SharedObservation {
  readonly newestFirst: readonly WorkUnitSnapshot[];
  /** 只读队列门面：viewFor 只调用 filterClaimableView，不提供写路径。 */
  readonly queue: WorkQueue;
  /** 本轮 WorkQueue.claimableView() 的基础候选（unassigned/去陈旧/依赖满足/稳定排序，已一次 fold）。 */
  readonly claimableBase: readonly WorkUnitSnapshot[];
  readonly activeBoundaryMs: number;
}

interface CachedObservation {
  readonly indexVersion: number;
  readonly loadedAt: number;
  readonly observation: SharedObservation;
}

export interface RoleWorkUnitObservation {
  readonly myActive: WorkUnitData[];
  readonly unassigned: WorkUnitData[];
}

function toWorkUnitData(s: WorkUnitSnapshot): WorkUnitData {
  return {
    id: s.id, parentId: s.parentId, type: s.type, scope: s.scope,
    assigneeId: assignedRoleId(s), assigneeRoleId: assignedRoleId(s), assigneeInstanceId: assignedInstanceId(s),
    status: s.status, failureType: s.failureType,
    retryCount: s.retryCount, timeoutAt: s.timeoutAt ? new Date(s.timeoutAt) : null,
    channelId: s.channelId, projectPath: s.projectPath, metadata: s.metadata,
    createdAt: new Date(s.createdAt), updatedAt: new Date(s.updatedAt),
    claimedAt: s.claimedAt ? new Date(s.claimedAt) : null,
    completedAt: s.completedAt ? new Date(s.completedAt) : null,
  };
}

/** 只读队列的 store 占位：claimableView 只走 reader/channelMembers，任何写/全量查询调用都立即失败。 */
const READ_ONLY_QUEUE_STORE: WorkQueueStorePort = {
  querySummaries: async () => {
    throw new Error('LoopObservationCoordinator queue is read-only');
  },
  getIndex: async () => {
    throw new Error('LoopObservationCoordinator queue is read-only');
  },
};

const readOnlyClaim = async (): Promise<never> => {
  throw new Error('LoopObservationCoordinator queue is read-only');
};

export class LoopObservationCoordinator {
  private cache: CachedObservation | null = null;
  private inFlight: {
    readonly promise: Promise<SharedObservation>;
    readonly indexVersion: number;
    readonly invalidationVersion: number;
  } | null = null;
  private refreshRequested = false;
  private invalidationVersion = 0;
  private readonly fairness = new RoleFairnessCursor();

  constructor(private readonly reader: {
    getVersion(): number;
    list(): Promise<WorkUnitSnapshot[]>;
  }) {}

  /** claimable 事件只负责放行与失效；归属/可见性仍由角色视图裁决。 */
  invalidate(): void {
    this.refreshRequested = true;
    this.invalidationVersion += 1;
  }

  /** 共同候选认领 CAS 成功：推进该角色公平计数（失败不调用）。 */
  recordCommonClaimed(roleId: string): void {
    this.fairness.recordServed(roleId);
  }

  /** 测试/诊断：当前进程内公平游标。 */
  fairnessSnapshot(roleId: string) {
    return this.fairness.snapshot(roleId);
  }

  /** 模拟进程重启：游标清零（生产重启由新 coordinator/新进程自然重建）。 */
  resetFairness(): void {
    this.fairness.reset();
  }

  async observe(): Promise<SharedObservation> {
    const indexVersion = this.reader.getVersion();
    const invalidationVersion = this.invalidationVersion;
    const current = this.inFlight;
    // 只共享仍属于当前版本的加载。加载中失效后，事件唤醒的调用必须立即改挂新加载，
    // 不能先拿旧视图白醒一轮；旧调用自身仍可完成，但不得回写覆盖新 cache。
    if (current
      && current.indexVersion === indexVersion
      && current.invalidationVersion === invalidationVersion) {
      return current.promise;
    }
    if (this.cache
      && !this.refreshRequested
      && this.cache.indexVersion === indexVersion
      && Date.now() - this.cache.loadedAt < FALLBACK_REFRESH_MS) {
      return this.cache.observation;
    }

    this.refreshRequested = false;
    const loading = this.load();
    const flight = { promise: loading, indexVersion, invalidationVersion };
    this.inFlight = flight;
    try {
      const observation = await loading;
      if (this.inFlight === flight) {
        this.cache = { indexVersion, loadedAt: Date.now(), observation };
      }
      return observation;
    } finally {
      if (this.inFlight === flight) this.inFlight = null;
    }
  }

  async viewFor(shared: SharedObservation, role: AgentProfileData, instanceId: string | undefined): Promise<RoleWorkUnitObservation> {
    const myActive = shared.newestFirst
      .filter(s => instanceId ? assignmentMatchesInstance(s, instanceId) : true)
      .slice(0, 20)
      .map(snapshotToData)
      .filter(wu => wu.status === 'active' || wu.status === 'blocked');

    const now = Date.now();
    const candidates = await shared.queue.filterClaimableView(shared.claimableBase, { roleId: role.id, instanceId });
    // 只有过滤后仍能看见共同候选的角色才参与最少服务次数配额：
    // 频道不匹配/被排除/无共同候选的角色不更新有效标记，避免自己拿不到候选却卡住其它角色。
    const hasSharedCandidate = candidates.some(isSharedPoolCandidate);
    this.fairness.touch(role.id, now, hasSharedCandidate);
    const canServeShared = this.fairness.canServeShared(role.id, now);
    const unassigned = candidates
      .filter(s => canServeShared || !isSharedPoolCandidate(s))
      .slice(0, 5)
      .map(toWorkUnitData);
    return { myActive, unassigned };
  }

  private async load(): Promise<SharedObservation> {
    const allSnapshots = await this.reader.list();
    const channelMembers = new Map<string, readonly string[]>();
    try {
      const channels = await (await (await import('../../../core/channel-config-read-port.js')).channelConfigReadPort()).list();
      for (const ch of channels) channelMembers.set(ch.id, parseChannels(ch.members));
    } catch { /* map miss 放行不裁决，与既有 loadChannelMembers 容错一致 */ }

    let activeBoundaryMs = Number.POSITIVE_INFINITY;
    for (const s of allSnapshots) {
      if (s.status !== 'active' && s.status !== 'blocked') continue;
      const updatedAtMs = new Date(s.updatedAt).getTime();
      if (updatedAtMs < activeBoundaryMs) activeBoundaryMs = updatedAtMs;
    }
    const newestFirst = [...allSnapshots]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    // 候选集合/过滤/稳定排序唯一来源：WorkQueue.claimableView。
    // reader 固定在本轮已读快照上，viewFor 不重复访问 observation reader；频道成员来自同一轮 map。
    const reader: WorkQueueReaderPort = { list: async () => allSnapshots };
    const queue = createWorkQueue({
      store: READ_ONLY_QUEUE_STORE,
      claim: readOnlyClaim,
      reader,
      channelMembers: channelId => channelMembers.get(channelId) ?? null,
    });
    const claimableBase = await queue.claimableView();
    return { newestFirst, queue, claimableBase, activeBoundaryMs };
  }
}

const coordinators = new WeakMap<object, LoopObservationCoordinator>();

export function getLoopObservationCoordinator(reader: { getVersion(): number; list(): Promise<WorkUnitSnapshot[]> }): LoopObservationCoordinator {
  let coordinator = coordinators.get(reader);
  if (!coordinator) {
    coordinator = new LoopObservationCoordinator(reader);
    coordinators.set(reader, coordinator);
  }
  return coordinator;
}
