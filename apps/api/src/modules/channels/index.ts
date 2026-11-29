/**
 * channels 模块公共出口（P2-c 立界，scripts/p2c-public-surface.mjs 生成）
 *
 * 跨模块只允许 import 本文件（模块根）；深路径 import 由 eslint local/no-deep-module-import 拦截。
 * 公共面 = 生成时实际被模块外消费的符号；新增跨模块消费时在此补导出。
 */
import type { AgentProfileData, ChannelData } from '@dommaker/studio-shared';

export interface ChannelConfigReadPort {
  get(id: string): Promise<ChannelData | null>;
  list(filter?: { name?: string; type?: string; excludeArchived?: boolean }): Promise<ChannelData[]>;
}

/** Channels 创建初始角色所需的 caller-owned 写口；查重和字段构造仍归 ChannelService。 */
export interface ChannelAgentProfileWritePort {
  createProfile(data: AgentProfileData): Promise<void>;
}

export { ensureDefaultChannels } from './channel-init.js';
export { getChannelMessageService, ChannelMessageService, toChannelMessageWire } from './channel-message.service.js';
export type { MessageMeta, MessageRecord } from './channel-message.service.js';
export { ExternalReplyService, getExternalReplyService, recoverExternalReplies } from './external-reply.service.js';
export type { ExternalReplyInput } from './external-reply.service.js';
export { resolveOrNotice, resolveStageRouting, ROUTING_STAGE_LABELS } from './routing.js';
