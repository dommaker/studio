/** Requirements caller-owned 频道最小读口；避免 Requirements → Channels 反向边。 */
export interface RequirementChannel {
  defaultPath: string | null;
}

export interface RequirementChannelReadPort {
  get(id: string): Promise<RequirementChannel | null>;
}

let port: RequirementChannelReadPort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerRequirementChannelReadPort(next: RequirementChannelReadPort): void {
  port = next;
}

export function resetRequirementChannelReadPort(): void {
  port = null;
  loader = null;
}

export function registerRequirementChannelReadPortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function requirementChannelReadPort(): Promise<RequirementChannelReadPort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('RequirementChannelReadPort 未注册（bootstrap/channel-sinks 应完成装配）');
  return port;
}
