// ChannelMessage Service — centralized message creation + event publishing
import { eventBus, FileStore } from '@dommaker/studio-shared';
import { v4 as uuidv4 } from 'uuid';
// #665（ADR 2026-08-24 落地）：channel.message_* SSE 负载与 studio-contract 同源——
// 字段集取自契约 payload 类型；message 在进程内是 MessageRecord（createdAt: Date），
// wire 上 JSON 序列化为 ISO string 后 = 契约 ChannelMessage（wire parity 见契约 __tests__）。
import type { ChannelMessage, SseEventPayloadMap } from '@dommaker/studio-contract';
import { getChannelConfigStore, getChannelMessageStore } from '../../core/store.js';
import { createLazyService } from '../../utils/services.js';
import type { ChannelConfigStore, ChannelMessageStore } from './persistence.js';
import type { ChannelMessageData } from './persistence-types.js';

type SseChannelEventType = 'channel.message_sent' | 'channel.message_updated';
type SseChannelData<K extends SseChannelEventType> =
  Omit<SseEventPayloadMap[K], 'message'> & { message: MessageRecord };


export interface MessageMeta {
  status?: string;
  goalId?: string;
  requirementsDocId?: string;
  cardType?: string;
  cardData?: Record<string, unknown>;
  crossChannelRef?: string;
  atHuman?: boolean;
  /** 2026-07 PMO-flow UX：里程碑消息归属 PMO 项目 id（NotificationBell 跳转 PMO 详情用；解析不到则不携带） */
  pmoId?: string;
  risks?: string[];
  /** #267（决策 #250 D3）结构化选项卡：NEED_INPUT 内嵌回复区的点选选项。
   * 点选即把 value（缺省 label）作为 replyTo 回复发送，走现有 resumeWaitingWorkUnit 通道，后端零改动 */
  options?: { label: string; description?: string; value?: string }[];
  /** #267（决策 #250 D3）预留多选钩子（v1 恒单选；未来开多选只改发射端字段 + 前端 checkbox 语义） */
  multiSelect?: boolean;
  /** #281（决策 #249 §2）：@文件引用结构化载体——repo = 工程绝对路径（与 PMO gitRepos 条目
   * 同形），path = git ls-files 原样相对路径，无行范围。路由层校验后只含有效引用 */
  files?: { repo: string; path: string }[];
  [key: string]: unknown;
}

export interface AgentMessageOptions {
  replyToId?: string;
  meta?: MessageMeta;
  workUnitId?: string; // AS-025 §5.16: 讨论空间关联
  /** #709：持久 Effect 在提交前固定消息 id，供恢复核查去重。 */
  messageId?: string;
}

export interface MessageRecord {
  id: string;
  channelId: string;
  workUnitId: string | null;
  authorType: string;
  agentName: string | null;
  content: string;
  replyToId: string | null;
  meta: MessageMeta;
  createdAt: Date;
}

/** MessageRecord → REST wire：meta 保持对象，createdAt 归一为 ISO 串。 */
export function toChannelMessageWire(message: MessageRecord): ChannelMessage {
  return { ...message, createdAt: message.createdAt.toISOString() };
}

/** 将 persistence 的字符串时间转为 Date，解析 meta JSON。 */
export function shapeMessageData(data: ChannelMessageData): MessageRecord {
  return {
    id: data.id,
    channelId: data.channelId,
    workUnitId: data.workUnitId ?? null,
    authorType: data.authorType,
    agentName: data.agentName ?? null,
    content: data.content,
    replyToId: data.replyToId ?? null,
    meta: typeof data.meta === 'string' ? JSON.parse(data.meta) : (data.meta ?? {}),
    createdAt: new Date(data.createdAt),
  };
}

export class ChannelMessageService {
  private messageStore: ChannelMessageStore;
  private configStore: ChannelConfigStore;

  constructor(_fileStore?: FileStore, configStore?: ChannelConfigStore, messageStore?: ChannelMessageStore) {
    this.messageStore = messageStore ?? getChannelMessageStore();
    this.configStore = configStore ?? getChannelConfigStore();
  }

  /** 历史名称保留；测试用同 core 替换 Messages 与 Channel config persistence，不再替换旧 FileStore。 */
  setFileStore(_fs: FileStore, configStore?: ChannelConfigStore, messageStore?: ChannelMessageStore): void {
    if (configStore) this.configStore = configStore;
    if (messageStore) this.messageStore = messageStore;
  }

  /** B2: 发布 SSE 事件到 events channel（供前端 EventSource 消费） */
  private publishSSE<K extends SseChannelEventType>(eventType: K, data: SseChannelData<K>) {
    // #324：直发 eventBus（同步 void，订阅侧各自 try/catch 兜底）
    eventBus.publish('events', {
      event_type: eventType,
      event_id: uuidv4(),
      timestamp: new Date().toISOString(),
      data,
    });
  }

  async createHumanMessage(
    channelId: string,
    content: string,
    replyToId?: string,
    workUnitId?: string,
    meta?: MessageMeta,
  ): Promise<MessageRecord> {
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Content cannot be empty');

    const now = new Date().toISOString();
    const msg: ChannelMessageData = {
      id: uuidv4(),
      channelId,
      authorType: 'human',
      agentName: null,
      content: trimmed,
      replyToId: replyToId || null,
      meta: meta && Object.keys(meta).length > 0 ? JSON.stringify(meta) : '{}',
      workUnitId: workUnitId || null,
      createdAt: now,
    };
    await this.messageStore.appendMessage(channelId, msg);

    const shaped = shapeMessageData(msg);
    eventBus.publish('channel.message_sent', { channelId, message: shaped });
    this.publishSSE('channel.message_sent', { channelId, message: shaped });

    // T-1.4: Wire preference observer — update active hours
    import('../knowledge/index.js').then(({ preferenceObserver }) => {
      preferenceObserver.updateActiveHours([{ createdAt: new Date(now) }]).catch(() => {});
    }).catch(() => {});

    return shaped;
  }

  async createAgentMessage(
    channelId: string,
    agentName: string,
    content: string,
    options?: AgentMessageOptions,
  ): Promise<MessageRecord> {
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Content cannot be empty');
    if (!agentName) throw new Error('agentName is required');

    const now = new Date().toISOString();
    const msg: ChannelMessageData = {
      id: options?.messageId ?? uuidv4(),
      channelId,
      authorType: 'agent',
      agentName,
      content: trimmed,
      replyToId: options?.replyToId || null,
      meta: options?.meta ? JSON.stringify(options.meta) : '{}',
      workUnitId: options?.workUnitId || null,
      createdAt: now,
    };
    await this.messageStore.appendMessage(channelId, msg);

    const shaped = shapeMessageData(msg);
    eventBus.publish('channel.message_sent', { channelId, message: shaped });
    this.publishSSE('channel.message_sent', { channelId, message: shaped });

    // T-1.4: Wire preference observer — update response style
    import('../knowledge/index.js').then(({ preferenceObserver }) => {
      preferenceObserver.updateResponseStyle([{ content: trimmed }]).catch(() => {});
    }).catch(() => {});

    return shaped;
  }

  async updateMessageMeta(
    messageId: string,
    meta: MessageMeta,
    channelId?: string,
  ): Promise<MessageRecord> {
    const found = await this.messageStore.getMessageById(messageId, channelId);
    if (!found) throw new Error(`Message ${messageId} not found`);

    const existingMeta = typeof found.message.meta === 'string' ? JSON.parse(found.message.meta) : found.message.meta;
    const merged = { ...(typeof existingMeta === 'object' && existingMeta !== null ? existingMeta : {}), ...meta };

    // #317：createdAt = 诞生时刻，更新不 bump（保住「消息恒按 createdAt 升序」不变式）
    const updated: ChannelMessageData = {
      ...found.message,
      meta: JSON.stringify(merged),
    };
    await this.messageStore.appendMessage(found.channelId, updated);

    const shaped = shapeMessageData(updated);
    // #742：eventBus 与 SSE 同形，只发落库后的全量 shaped message 本体。
    eventBus.publish('channel.message_updated', {
      channelId: found.channelId,
      messageId,
      message: shaped,
    });
    this.publishSSE('channel.message_updated', { channelId: found.channelId, messageId, message: shaped });
    return shaped;
  }

  async updateMessage(
    messageId: string,
    updates: { content?: string; meta?: MessageMeta },
    channelId?: string,
  ): Promise<MessageRecord> {
    const found = await this.messageStore.getMessageById(messageId, channelId);
    if (!found) throw new Error(`Message ${messageId} not found`);

    const patched: ChannelMessageData = { ...found.message };
    if (updates.content !== undefined) patched.content = updates.content.trim();
    if (updates.meta !== undefined) {
      const existingMeta = typeof found.message.meta === 'string' ? JSON.parse(found.message.meta) : found.message.meta;
      const merged = { ...(typeof existingMeta === 'object' && existingMeta !== null ? existingMeta : {}), ...updates.meta };
      patched.meta = JSON.stringify(merged);
    }
    // #317：createdAt 不可变（同 updateMessageMeta）
    await this.messageStore.appendMessage(found.channelId, patched);

    const shaped = shapeMessageData(patched);
    // #742：content trim 与 meta merge 后的真值只由全量 message 承载。
    eventBus.publish('channel.message_updated', {
      channelId: found.channelId,
      messageId,
      message: shaped,
    });
    this.publishSSE('channel.message_updated', {
      channelId: found.channelId, messageId,
      message: shaped,
    });
    return shaped;
  }

  /**
   * #333：关联 WorkUnit 的统一更新路径（createFromMessage / convert-to-task 共用）。
   * 与 updateMessageMeta 同口径：append 新版（createdAt 不变，#317/#332）→
   * eventBus + SSE 双发 channel.message_updated，负载挂全量 shaped message 本体。
   * #524 P1-1（#514 定案）：channelId 必填——调用方均已知频道，按频道直查，
   * 不再全频道扫描反查（6.1ms cold → 亚毫秒）。
   */
  async linkWorkUnit(messageId: string, workUnitId: string, channelId: string): Promise<MessageRecord> {
    const found = await this.messageStore.getMessageById(messageId, channelId);
    if (!found) throw new Error(`Message ${messageId} not found`);

    const updated: ChannelMessageData = { ...found.message, workUnitId };
    await this.messageStore.appendMessage(found.channelId, updated);

    const shaped = shapeMessageData(updated);
    // #742：关联结果只由全量 message.workUnitId 承载。
    eventBus.publish('channel.message_updated', {
      channelId: found.channelId,
      messageId,
      message: shaped,
    });
    this.publishSSE('channel.message_updated', {
      channelId: found.channelId, messageId, message: shaped,
    });
    return shaped;
  }

  /**
   * AS-025 §5.16: List messages in a discussion space (grouped by workUnitId).
   * Returns messages ordered by createdAt ascending (chronological).
   * #524 P1-1 同构（#529 收口）：channelId 指定时按频道直查，免全频道扇出
   * （原实现耗时随频道数 × 各频道热层行数线性变差）。
   * #576（B5 遗留收口）：对齐「取最新 N 条」语义并下推 limit（实取 limit+1 判是否还有
   * 更旧消息），带过滤查询命中 file-store 谓词倒扫快径，扫描行数不随热文件全长增长。
   * 有意识的语义变更（票内 AC 许可并在此记录）：原「取最旧 N 条 + 精确 total」→
   * 现「取最新 N 条 + total 下界口径」——匹配数 ≤ limit 时 total 精确；超过 limit 时
   * total = limit+1 表「至少 limit+1 条」（精确总数需全扫，与有界扫描不可兼得；
   * 路由 hasMore = data.length < total 两种情形下均正确）。before（createdAt 严格 <）
   * 随 limit 一同下推，组合语义 = before 之前最新 N 条（倒序翻页）。
   */
  async listByWorkUnitId(
    workUnitId: string,
    options?: { channelId?: string; before?: Date; limit?: number },
  ): Promise<{ data: MessageRecord[]; total: number }> {
    const limit = options?.limit ?? 50;
    const before = options?.before ? options.before.toISOString() : undefined;
    // limit+1：多取一条判「还有更旧消息」；limit<=0 = 全量（旧语义保留，不下推）
    const pageLimit = limit > 0 ? limit + 1 : undefined;

    let matched: ChannelMessageData[];
    if (options?.channelId) {
      // #529：归属频道直查。channelId = WU 一等列 wu.channelId（写侧讨论消息
      // 全部锚定它：POST /:id/messages、wu-messenger、派单 linkWorkUnit）。
      matched = await this.messageStore.queryMessages(options.channelId, { workUnitId, before, limit: pageLimit });
    } else {
      // fallback（根因）：无 channelId 的 WU（legacy/手工单）——写侧 POST /:id/messages
      // 对这类 WU 落第一个 #研发 频道，讨论消息可能散在任一频道，只能保留扇出。
      // 每频道各取最新 pageLimit 条再归并截断：全局最新 N ⊆ 各频道最新 N 之并，不丢。
      matched = [];
      const allChannels = await this.configStore.list();
      // 各频道并行点查（结果随后按 createdAt 归并排序，并发不序不影响语义）
      const perChannel = await Promise.all(
        allChannels.map(ch => this.messageStore.queryMessages(ch.id, { workUnitId, before, limit: pageLimit })),
      );
      for (const msgs of perChannel) {
        matched = matched.concat(msgs);
      }
      matched.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      if (pageLimit !== undefined && matched.length > pageLimit) {
        matched = matched.slice(-pageLimit);
      }
    }

    if (pageLimit !== undefined && matched.length > limit) {
      // 还有更旧消息：data = 最新 limit 条；total = limit+1 下界（精确总数未计算）
      return {
        data: matched.slice(-limit).map(m => shapeMessageData(m)),
        total: pageLimit,
      };
    }
    return {
      data: matched.map(m => shapeMessageData(m)),
      total: matched.length,
    };
  }

  async createCardMessage(
    channelId: string,
    agentName: string,
    content: string,
    cardType: string,
    cardMeta: Record<string, unknown>,
    replyToId?: string,
  ): Promise<MessageRecord> {
    return this.createAgentMessage(channelId, agentName, content, {
      replyToId,
      meta: { cardType, cardData: cardMeta, status: 'ready' },
    });
  }
}

// apps/api 侧遵守 core/store「禁 import 期捕获」纪律，createLazyService 首次
// 调用时才构造（构造内 getStore()），与 audit-logs/notifications 同款形态。
export const getChannelMessageService = createLazyService(() => new ChannelMessageService());
