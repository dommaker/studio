/** Triggers caller-owned 角色投影；本模块不得 import Agents。 */
export interface TriggerAgentProfile {
  id: string;
  name: string;
  status: string;
}

export interface TriggerAgentProfileReadPort {
  list(): Promise<TriggerAgentProfile[]>;
}

let port: TriggerAgentProfileReadPort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerTriggerAgentProfileReadPort(next: TriggerAgentProfileReadPort): void {
  port = next;
}

export function resetTriggerAgentProfileReadPort(): void {
  port = null;
  loader = null;
}

export function registerTriggerAgentProfileReadPortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function triggerAgentProfileReadPort(): Promise<TriggerAgentProfileReadPort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('TriggerAgentProfileReadPort 未注册（bootstrap/agent-sinks 应完成装配）');
  return port;
}
