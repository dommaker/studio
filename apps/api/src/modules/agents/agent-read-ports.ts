/** Agents provider-owned 窄读口与目录维护口；实现只由 bootstrap 装配。 */
import type { AgentProfileData, RuntimeStateData } from './persistence-types.js';

export interface AgentProfileReadPort {
  get(id: string): Promise<AgentProfileData | null>;
  list(filter?: { status?: string }): Promise<AgentProfileData[]>;
}

export interface AgentStateReadPort {
  get(id: string): Promise<RuntimeStateData | null>;
  list(): Promise<RuntimeStateData[]>;
}

export interface AgentDirectoryMaintenancePort {
  sweepEmptyAgentDirs(): Promise<{ removed: number }>;
}

/** Agents caller-owned 频道局部结构；禁止反向 import Channels。 */
export interface AgentChannelConfig {
  id: string;
  members: string;
  routing?: { plan?: string | null; implement?: string | null; review?: string | null };
}

export interface AgentChannelReadPort {
  get(id: string): Promise<AgentChannelConfig | null>;
  list(): Promise<AgentChannelConfig[]>;
}

export interface AgentChannelWritePort {
  updateChannel(id: string, patch: Partial<AgentChannelConfig>): Promise<void>;
}

export interface AgentReadPorts {
  profile: AgentProfileReadPort;
  state: AgentStateReadPort;
  directoryMaintenance: AgentDirectoryMaintenancePort;
  channel: AgentChannelReadPort & AgentChannelWritePort;
}

const ports: Partial<AgentReadPorts> = {};
type Loader = () => Promise<void>;
let loader: Loader | null = null;

export function registerAgentReadPorts(next: Partial<AgentReadPorts>): void {
  Object.assign(ports, next);
}

export function resetAgentReadPorts(): void {
  for (const key of Object.keys(ports) as Array<keyof AgentReadPorts>) delete ports[key];
  loader = null;
}

/** 测试专用轻量组合加载；生产未装配必须 fail-fast。 */
export function registerAgentReadPortLoader(next: Loader | null): void {
  loader = next;
}

async function getPort<K extends keyof AgentReadPorts>(name: K): Promise<AgentReadPorts[K]> {
  if (!ports[name] && loader) await loader();
  const port = ports[name];
  if (!port) throw new Error(`Agent ${name} port 未注册（bootstrap/channel-sinks 或 agent-sinks 应完成装配）`);
  return port;
}

export function agentProfileReadPort(): Promise<AgentProfileReadPort> {
  return getPort('profile');
}

export function agentStateReadPort(): Promise<AgentStateReadPort> {
  return getPort('state');
}

export function agentDirectoryMaintenancePort(): Promise<AgentDirectoryMaintenancePort> {
  return getPort('directoryMaintenance');
}

export function agentChannelPort(): Promise<AgentReadPorts['channel']> {
  return getPort('channel');
}
