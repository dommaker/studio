/** Evolution 只要求 persona 语义，不开放通用 AgentProfile 物理写口。 */
export interface EvolutionAgentProfilePort {
  /** null = profile 不存在；空对象 = 存在但无 persona，保留目标校验与回滚语义。 */
  getPersona(id: string): Promise<{ persona?: string } | null>;
  setPersona(id: string, persona: string | undefined): Promise<void>;
}

let port: EvolutionAgentProfilePort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerEvolutionAgentProfilePort(next: EvolutionAgentProfilePort): void {
  port = next;
}

export function resetEvolutionAgentProfilePort(): void {
  port = null;
  loader = null;
}

export function registerEvolutionAgentProfilePortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function evolutionAgentProfilePort(): Promise<EvolutionAgentProfilePort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('EvolutionAgentProfilePort 未注册（bootstrap/agent-sinks 应完成装配）');
  return port;
}
