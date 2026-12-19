/** AgentLoop caller-owned RuntimeState 写口；bootstrap 注入 Agents 实现。 */
import type { RuntimeStateData } from '../agents/index.js';

export interface AgentStateWritePort {
  createState(agentId: string, data: RuntimeStateData): Promise<void>;
  updateState(agentId: string, patch: Partial<RuntimeStateData>): Promise<void>;
}

let port: AgentStateWritePort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerAgentStateWritePort(next: AgentStateWritePort): void {
  port = next;
}

export function resetAgentStateWritePort(): void {
  port = null;
  loader = null;
}

export function registerAgentStateWritePortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function agentStateWritePort(): Promise<AgentStateWritePort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('AgentStateWritePort 未注册（bootstrap/agent-sinks 应完成装配）');
  return port;
}
