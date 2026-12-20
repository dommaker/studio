/** Ops caller-owned 实例清理口；实现由 bootstrap 装配 Agents。 */
export interface AgentStateCleanupPort {
  deleteState(agentId: string): Promise<void>;
}

let port: AgentStateCleanupPort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerAgentStateCleanupPort(next: AgentStateCleanupPort): void {
  port = next;
}

export function resetAgentStateCleanupPort(): void {
  port = null;
  loader = null;
}

export function registerAgentStateCleanupPortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function agentStateCleanupPort(): Promise<AgentStateCleanupPort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('AgentStateCleanupPort 未注册（bootstrap/agent-sinks 应完成装配）');
  return port;
}
