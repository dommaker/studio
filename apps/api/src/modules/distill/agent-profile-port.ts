/** Distill caller-owned 系统角色维护口；实现由 bootstrap 装配 Agents。 */
export interface DistillAgentProfilePort {
  ensureStudioProfile(): Promise<{ id: string }>;
}

let port: DistillAgentProfilePort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerDistillAgentProfilePort(next: DistillAgentProfilePort): void {
  port = next;
}

export function resetDistillAgentProfilePort(): void {
  port = null;
  loader = null;
}

export function registerDistillAgentProfilePortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function distillAgentProfilePort(): Promise<DistillAgentProfilePort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('DistillAgentProfilePort 未注册（bootstrap/agent-sinks 应完成装配）');
  return port;
}
