/** Ops caller-owned 默认频道写口；实现由 bootstrap 装配 Channels persistence。 */
export interface DefaultChannelData {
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

export interface DefaultChannelWritePort {
  createChannel(data: DefaultChannelData): Promise<void>;
}

let port: DefaultChannelWritePort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerDefaultChannelWritePort(next: DefaultChannelWritePort): void {
  port = next;
}

export function resetDefaultChannelWritePort(): void {
  port = null;
  loader = null;
}

export function registerDefaultChannelWritePortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function defaultChannelWritePort(): Promise<DefaultChannelWritePort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('DefaultChannelWritePort 未注册（bootstrap/channel-sinks 应完成装配）');
  return port;
}
