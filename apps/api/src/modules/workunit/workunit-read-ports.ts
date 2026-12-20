/**
 * WorkUnit provider-owned 跨域窄读口与语义 lease/maintenance 口。
 * 实现由 bootstrap 装配；物理 store、事件路径和通用 mutator 不跨域。
 */
import type { WorkUnitEvent, WorkUnitFilter, WorkUnitSnapshot } from './persistence-types.js';

export interface WorkUnitSnapshotReader {
  list(filter?: WorkUnitFilter): Promise<WorkUnitSnapshot[]>;
  listCurrent(): Promise<WorkUnitSnapshot[]>;
  /** 热路径列表：只读持久摘要索引的当前快照，不重组历史。 */
  listSummaries?(filter?: WorkUnitFilter): Promise<WorkUnitSnapshot[]>;
}

export interface WorkUnitObservationReader {
  getVersion(): number;
  list(): Promise<WorkUnitSnapshot[]>;
}

export interface WorkUnitEventLogPosition {
  /** legacy events.jsonl 代际三元组（M6 起读口退役，恒为 0；旧投影文件里的存量值被忽略） */
  dev: number;
  ino: number;
  offset: number;
  /** v12 各 Run 已消费的活动摘要代际游标（runId -> 读到的 state revision + updatedAt +
   *  已投递的最大 activity revision（greenfield M1 新增；缺省视为需整 Run 重读，旧投影文件随
   *  格式 v5 一次性失效重建）+ 业务快照创建时刻 createdAt（M1 新增代际锚：同 id 重建的新代际
   *  revision 可能与旧游标交错，createdAt 变化即回绕））。updatedAt 参与代际判定：同 revision 而
   *  updatedAt 变化 = state 被同 revision 数的别代版本替换（整单重建/备份还原），读口据此 reset
   *  全量重放一次。 */
  v12?: Record<string, { revision: number; updatedAt: string; activities?: number; createdAt?: string }>;
}

export interface WorkUnitCommittedEventDelta {
  head: WorkUnitEventLogPosition | null;
  events: WorkUnitEvent[];
  /** v12 语义：仅 Run 代际回绕（state 被别代版本替换）时为 true，此时 events 为全量重放
   *  （所有 Run 的完整已提交 activities 历史），调用方丢弃既有投影整窗重建一次；Run 整批删除
   *  不触发 reset（游标自动丢弃）。正常增量恒为 false。 */
  reset: boolean;
}

export interface WorkUnitEventLogReader {
  /** 原 events 路径的 SHA-256；不含物理路径，用于兼容既有 projection 文件 key。 */
  readonly sourceId: string;
  /** M6 起只读 v12 已提交活动（greenfield M1 起读 activities.jsonl 历史，按 revision/activities
   *  游标增量；v11 events.jsonl 不参与正常请求路径）。 */
  readCommitted(previous: WorkUnitEventLogPosition | null): Promise<WorkUnitCommittedEventDelta>;
  /** 在 overview 投影锁（沿用原 events.jsonl.overview.lock 路径）内串行化派生投影，不暴露锁路径。 */
  withProjectionLock<T>(fn: () => Promise<T>): Promise<T>;
}

export interface WorkUnitLeasePort {
  refresh(
    wuId: string,
    expectedAssigneeId: string,
    expectedClaimedAt: string,
    timeoutAt: Date,
    expectedAssignmentId?: string,
  ): Promise<'ok' | 'lost' | 'missing'>;
}

export interface WorkUnitMaintenancePort {
  markStaleClaim(wuId: string, expectedUpdatedAt: string): Promise<WorkUnitSnapshot | null>;
}

export interface WorkUnitReadPorts {
  snapshots: WorkUnitSnapshotReader;
  observation: WorkUnitObservationReader;
  events: WorkUnitEventLogReader;
  lease: WorkUnitLeasePort;
  maintenance: WorkUnitMaintenancePort;
}

const ports: Partial<WorkUnitReadPorts> = {};
type PortName = keyof WorkUnitReadPorts;
type Loader = (name: PortName) => Promise<void>;
let loader: Loader | null = null;

export function registerWorkUnitReadPorts(next: Partial<WorkUnitReadPorts>): void {
  Object.assign(ports, next);
}

/** 测试专用轻量组合加载；生产不注册 loader，组合根缺失必须 fail-fast。 */
export function registerWorkUnitReadPortLoader(next: Loader | null): void {
  loader = next;
}

export function resetWorkUnitReadPorts(): void {
  for (const key of Object.keys(ports) as PortName[]) delete ports[key];
  loader = null;
}

async function port<K extends PortName>(name: K): Promise<WorkUnitReadPorts[K]> {
  if (!ports[name] && loader) await loader(name);
  const value = ports[name];
  if (!value) throw new Error(`WorkUnit ${name} port 未注册（bootstrap/module-sinks 应完成装配）`);
  return value;
}

export function workUnitSnapshotReader(): Promise<WorkUnitSnapshotReader> {
  return port('snapshots');
}

export function workUnitObservationReader(): Promise<WorkUnitObservationReader> {
  return port('observation');
}

export function workUnitEventLogReader(): Promise<WorkUnitEventLogReader> {
  return port('events');
}

export function workUnitLeasePort(): Promise<WorkUnitLeasePort> {
  return port('lease');
}

export function workUnitMaintenancePort(): Promise<WorkUnitMaintenancePort> {
  return port('maintenance');
}
