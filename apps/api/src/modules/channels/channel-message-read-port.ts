/** Channels provider-owned Messages 窄读口；不含写方法、物理路径或 WorkUnit store。 */
import type {
  ChannelMessageData,
  MessagePage,
  MessagePageOpts,
  QueryOpts,
} from './persistence-types.js';

export interface ChannelMessageSourceHead {
  dev: number;
  ino: number;
  size: number;
}

export interface ChannelMessageReadPort {
  getChannelVersion(channelId: string): Promise<{ lastMessageId: string | null }>;
  getMessagesSince(channelId: string, messageId: string | null): Promise<ChannelMessageData[]>;
  readMessagesTail(
    channelId: string,
    opts: { limit: number; match?: (message: ChannelMessageData) => boolean },
  ): Promise<{ messages: ChannelMessageData[]; exhausted: boolean }>;
  readChannelMessagesDelta(
    channelId: string,
    fromOffset: number,
    opts: { boundarySinceMs: number },
  ): Promise<{
    messages: ChannelMessageData[];
    newOffset: number;
    endOffset: number;
    valid: boolean;
    touchedIds?: string[];
  }>;
  readSourceHead(channelId: string): Promise<ChannelMessageSourceHead | null>;
  listMessageChannelIds(): Promise<string[]>;
  queryMessages(channelId: string, opts?: QueryOpts): Promise<ChannelMessageData[]>;
  queryMessagesPage(channelId: string, opts?: MessagePageOpts): Promise<MessagePage>;
  queryAllMessages(filter?: {
    workUnitIds?: string[];
    workUnitId?: string;
    authorType?: string;
    agentName?: string;
    agentNames?: string[];
    channelIds?: string[];
  }): Promise<ChannelMessageData[]>;
  getMessageById(
    messageId: string,
    channelId?: string,
  ): Promise<{ channelId: string; message: ChannelMessageData } | null>;
}

export {
  channelMessageReadPort,
  registerChannelMessageReadPort,
  registerChannelMessageReadPortLoader,
  resetChannelMessageReadPort,
} from '../../core/channel-message-read-port.js';
