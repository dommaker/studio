/**
 * Channel config 已注册窄读口的进程级持有者。
 * 放在 core 以免 consumer → Channels barrel → consumer 的模块图回边；数据形状为调用方结构投影，
 * canonical ChannelData 仍归 modules/channels/persistence-types.ts。
 */
export interface ChannelConfigReadData {
  id: string;
  name: string;
  type: string;
  defaultPath: string | null;
  discordChannelId: string | null;
  discordWebhookUrl: string | null;
  members: string;
  routing?: { plan?: string | null; implement?: string | null; review?: string | null };
  createdAt: string;
  updatedAt: string;
}

export interface CoreChannelConfigReadPort {
  get(id: string): Promise<ChannelConfigReadData | null>;
  list(filter?: { name?: string; type?: string; excludeArchived?: boolean }): Promise<ChannelConfigReadData[]>;
}

let port: CoreChannelConfigReadPort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerChannelConfigReadPort(next: CoreChannelConfigReadPort): void {
  port = next;
}

export function resetChannelConfigReadPort(): void {
  port = null;
  loader = null;
}

/** 测试专用轻量组合加载；生产未装配必须 fail-fast。 */
export function registerChannelConfigReadPortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function channelConfigReadPort(): Promise<CoreChannelConfigReadPort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('ChannelConfigReadPort 未注册（bootstrap/channel-sinks 应完成装配）');
  return port;
}
