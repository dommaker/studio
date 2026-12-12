/**
 * channels 模块公共出口（P2-c 立界，scripts/p2c-public-surface.mjs 生成）
 *
 * 跨模块只允许 import 本文件（模块根）；深路径 import 由 eslint local/no-deep-module-import 拦截。
 * 公共面 = 生成时实际被模块外消费的符号；新增跨模块消费时在此补导出。
 */
export {
  channelConfigReadPort,
  registerChannelConfigReadPort,
  resetChannelConfigReadPort,
} from './channel-config-read-port.js';
export type { ChannelConfigReadPort } from './channel-config-read-port.js';
export type {
  ChannelConfigFilter,
  ChannelData,
  ChannelMessageData,
  ChannelMessageRow,
  QueryOpts,
  MessagePageOpts,
  MessagePage,
  MessageCompactionOptions,
  MessageArchiveOptions,
  WorkUnitArchiveAnchor,
  WorkUnitArchiveAnchorReader,
} from './persistence-types.js';

export {
  channelMessageReadPort,
  registerChannelMessageReadPort,
  resetChannelMessageReadPort,
} from './channel-message-read-port.js';
export type { ChannelMessageReadPort, ChannelMessageSourceHead } from './channel-message-read-port.js';

export {
  channelAgentProfileWritePort,
  registerChannelAgentProfileWritePort,
  resetChannelAgentProfileWritePort,
} from './channel-agent-profile-write-port.js';
export type { ChannelAgentProfileWritePort } from './channel-agent-profile-write-port.js';

export { ensureDefaultChannels } from './channel-init.js';
export {
  channelPmoProjectReadPort,
  registerChannelPmoProjectReadPort,
} from './pmo-project-read-port.js';
export type { ChannelPmoProjectReadPort } from './pmo-project-read-port.js';
export { getChannelMessageService, ChannelMessageService, toChannelMessageWire } from './channel-message.service.js';
export type { MessageMeta, MessageRecord } from './channel-message.service.js';
export { ExternalReplyService, getExternalReplyService, recoverExternalReplies } from './external-reply.service.js';
export type { ExternalReplyInput } from './external-reply.service.js';
export { resolveOrNotice, resolveStageRouting, ROUTING_STAGE_LABELS } from './routing.js';
