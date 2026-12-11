/**
 * WorkUnit provider-owned 跨域窄读口与语义 lease/maintenance 口。
 * 实现由 bootstrap 装配；物理 store、事件路径和通用 mutator 不跨域。
 */
import type { WorkUnitEvent, WorkUnitFilter, WorkUnitSnapshot } from './persistence-types.js';

export interface WorkUnitSnapshotReader {
  list(filter?: WorkUnitFilter): Promise<WorkUnitSnapshot[]>;
  listCurrent(): Promise<WorkUnitSnapshot[]>;
}

export interface WorkUnitObservationReader {
  getVersion(): number;
  list(): Promise<WorkUnitSnapshot[]>;
}

export interface WorkUnitEventLogPosition {
  /** legacy events.jsonl 提交 head（纯 v12 数据根为 0） */
  dev: number;
  ino: number;
  offset: number;
  /** v12 各 Run 已消费的活动摘要 revision 游标（runId -> 已读到的 state revision） */
  v12?: Record<string, number>;
}

export interface WorkUnitCommittedEventDelta {
  head: WorkUnitEventLogPosition | null;
  events: WorkUnitEvent[];
  /** 代际变化或截断时，调用方应丢弃既有投影后重放本 delta。 */
  reset: boolean;
}

export interface WorkUnitEventLogReader {
  /** 原 events 路径的 SHA-256；不含物理路径，用于兼容既有 projection 文件 key。 */
  readonly sourceId: string;
  readCommitted(previous: WorkUnitEventLogPosition | null): Promise<WorkUnitCommittedEventDelta>;
  /** 在原 events.jsonl.overview.lock 内串行化派生投影，不暴露锁路径。 */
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
