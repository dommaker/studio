/**
 * ChannelMessageStore — Channels 消息 persistence 组合壳。
 * core/query/archive 共享同一 FileStoreCore；仅经 core/store 组合根获取，不进模块 barrel。
 */

import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import { MessagesCoreStore } from './message-core.js';
import { MessagesQueryStore } from './message-query.js';
import { MessagesArchiveStore } from './message-archive.js';
import type {
  ChannelMessageData,
  ChannelMessageStoreOptions,
  QueryOpts,
  MessagePageOpts,
  MessagePage,
  WorkUnitArchiveAnchorReader,
} from '../persistence-types.js';

export class ChannelMessageStore {
  private readonly core: MessagesCoreStore;
  private readonly query: MessagesQueryStore;
  private readonly archive: MessagesArchiveStore;

  constructor(ctx: FileStoreCore, workunit: WorkUnitArchiveAnchorReader, opts?: ChannelMessageStoreOptions) {
    this.core = new MessagesCoreStore(ctx, opts);
    this.query = new MessagesQueryStore(ctx, this.core);
    this.archive = new MessagesArchiveStore(ctx, this.core, this.query, workunit);
  }

  // ─── core：写路径 ───

  appendMessage(channelId: string, msg: ChannelMessageData): Promise<void> {
    return this.core.appendMessage(channelId, msg);
  }

  softDeleteMessage(channelId: string, messageId: string): Promise<void> {
    return this.core.softDeleteMessage(channelId, messageId);
  }

  // ─── query：查询面 ───

  getChannelVersion(channelId: string): Promise<{ lastMessageId: string | null }> {
    return this.query.getChannelVersion(channelId);
  }

  getMessagesSince(channelId: string, messageId: string | null): Promise<ChannelMessageData[]> {
    return this.query.getMessagesSince(channelId, messageId);
  }

  readMessagesTail(
    channelId: string,
    opts: { limit: number; match?: (m: ChannelMessageData) => boolean },
  ): Promise<{ messages: ChannelMessageData[]; exhausted: boolean }> {
    return this.query.readMessagesTail(channelId, opts);
  }

  readChannelMessagesDelta(
    channelId: string,
    fromOffset: number,
    opts: { boundarySinceMs: number },
  ): Promise<{ messages: ChannelMessageData[]; newOffset: number; endOffset: number; valid: boolean; touchedIds?: string[] }> {
    return this.query.readChannelMessagesDelta(channelId, fromOffset, opts);
  }

  readSourceHead(channelId: string): Promise<{ dev: number; ino: number; size: number } | null> {
    return this.query.readSourceHead(channelId);
  }

  listMessageChannelIds(): Promise<string[]> {
    return this.query.listMessageChannelIds();
  }

  queryMessages(channelId: string, opts?: QueryOpts): Promise<ChannelMessageData[]> {
    return this.query.queryMessages(channelId, opts);
  }

  queryMessagesPage(channelId: string, opts?: MessagePageOpts): Promise<MessagePage> {
    return this.query.queryMessagesPage(channelId, opts);
  }

  queryAllMessages(filter?: { workUnitIds?: string[]; workUnitId?: string; authorType?: string; agentName?: string; agentNames?: string[]; channelIds?: string[] }): Promise<ChannelMessageData[]> {
    return this.query.queryAllMessages(filter);
  }

  getMessageById(messageId: string, channelId?: string): Promise<{ channelId: string; message: ChannelMessageData } | null> {
    return this.query.getMessageById(messageId, channelId);
  }

  // ─── archive：冷热归档/解冻 ───

  archiveChannelMessages(): Promise<{ archivedMessages: number }> {
    return this.archive.archiveChannelMessages();
  }

  thawWorkUnitMessages(workUnitId: string): Promise<{ thawedMessages: number }> {
    return this.archive.thawWorkUnitMessages(workUnitId);
  }
}
