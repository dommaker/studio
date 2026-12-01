/**
 * Channels provider-owned Messages 只读口的进程级持有者。
 * 放在 core 以免 consumer → Channels barrel → consumer 回边；数据形状为调用方结构投影。
 */
export interface CoreChannelMessageData {
  id: string;
  channelId: string;
  workUnitId: string | null;
  authorType: string;
  agentName: string | null;
  content: string;
  replyToId: string | null;
  meta: string;
  createdAt: string;
}

export interface CoreChannelMessageSourceHead {
  dev: number;
  ino: number;
  size: number;
}

export interface CoreChannelMessageDelta {
  messages: CoreChannelMessageData[];
  newOffset: number;
  endOffset: number;
  valid: boolean;
  touchedIds?: string[];
}

export interface CoreChannelMessageReadPort {
  getChannelVersion(channelId: string): Promise<{ lastMessageId: string | null }>;
  getMessagesSince(channelId: string, messageId: string | null): Promise<CoreChannelMessageData[]>;
  readMessagesTail(
    channelId: string,
    opts: { limit: number; match?: (message: CoreChannelMessageData) => boolean },
  ): Promise<{ messages: CoreChannelMessageData[]; exhausted: boolean }>;
  readChannelMessagesDelta(
    channelId: string,
    fromOffset: number,
    opts: { boundarySinceMs: number },
  ): Promise<CoreChannelMessageDelta>;
  readSourceHead(channelId: string): Promise<CoreChannelMessageSourceHead | null>;
  listMessageChannelIds(): Promise<string[]>;
  queryMessages(
    channelId: string,
    opts?: { workUnitId?: string; authorType?: string; since?: string; before?: string; limit?: number },
  ): Promise<CoreChannelMessageData[]>;
  queryMessagesPage(
    channelId: string,
    opts?: { before?: string; limit?: number; includeTotal?: boolean },
  ): Promise<{ messages: CoreChannelMessageData[]; total: number; hasMore: boolean }>;
  queryAllMessages(filter?: {
    workUnitIds?: string[];
    workUnitId?: string;
    authorType?: string;
    agentName?: string;
    agentNames?: string[];
    channelIds?: string[];
  }): Promise<CoreChannelMessageData[]>;
  getMessageById(
    messageId: string,
    channelId?: string,
  ): Promise<{ channelId: string; message: CoreChannelMessageData } | null>;
}

let port: CoreChannelMessageReadPort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerChannelMessageReadPort(next: CoreChannelMessageReadPort): void {
  port = next;
}

export function resetChannelMessageReadPort(): void {
  port = null;
  loader = null;
}

/** 测试专用轻量组合加载；生产未装配必须 fail-fast。 */
export function registerChannelMessageReadPortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function channelMessageReadPort(): Promise<CoreChannelMessageReadPort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('ChannelMessageReadPort 未注册（bootstrap/channel-sinks 应完成装配）');
  return port;
}
