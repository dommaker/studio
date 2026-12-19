/** Channels 域频道配置与消息落盘模型。 */

export interface ChannelData {
  id: string;
  name: string;
  type: string;            // rnd | decision | system
  defaultPath: string | null;
  discordChannelId: string | null;
  discordWebhookUrl: string | null;
  members: string;         // JSON: AgentProfile ID[]
  /**
   * #466: 频道级「阶段→角色」路由表（plan/implement/review → AgentProfile ID）。
   * 未配置（undefined）或某档为空（null）= 该阶段回池涌现；配置了但角色 inactive/被移出频道
   * → 回池涌现 + 频道出声提醒（解析语义见 channels/routing.ts）。
   * defaultPipeline（AC-6.1，name 数组）已吞并迁移进 routing.implement；
   * 启动迁移（原 channels/migrate-routing.ts）已随存量消化退役（B6，2026-09-27）。
   */
  routing?: { plan?: string | null; implement?: string | null; review?: string | null };
  createdAt: string;       // ISO 8601
  updatedAt: string;       // ISO 8601
}

export interface ChannelConfigFilter {
  name?: string;
  type?: string;
  excludeArchived?: boolean;
}

export interface ChannelMessageData {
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

/** 带删除标记的消息（JSONL tombstone）。 */
export interface ChannelMessageRow extends ChannelMessageData {
  deleted?: boolean;
}

export interface QueryOpts {
  workUnitId?: string;
  authorType?: string;
  since?: string;
  before?: string;
  limit?: number;
}

export interface MessagePageOpts {
  before?: string;
  limit?: number;
  includeTotal?: boolean;
}

export interface MessagePage {
  messages: ChannelMessageData[];
  total: number;
  hasMore: boolean;
}

export interface MessageCompactionOptions {
  checkInterval?: number;
  minLines?: number;
  deadRatio?: number;
}

export interface MessageArchiveOptions {
  maxAgeDays?: number;
  now?: () => Date;
}

export interface ChannelMessageStoreOptions {
  messageCompaction?: MessageCompactionOptions;
  messageArchive?: MessageArchiveOptions;
}

/** Messages 归档所需的 WorkUnit 最小锚点；由组合根结构投影注入。 */
export interface WorkUnitArchiveAnchor {
  readonly id: string;
  readonly status: string;
  readonly closedAt?: string | null;
  readonly updatedAt: string;
}

export interface WorkUnitArchiveAnchorReader {
  listArchiveAnchors(): Promise<readonly WorkUnitArchiveAnchor[]>;
}
