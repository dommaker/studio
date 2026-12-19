/**
 * evolution 模块公共出口（P2-c 立界，scripts/p2c-public-surface.mjs 生成）
 *
 * 跨模块只允许 import 本文件（模块根）；深路径 import 由 eslint local/no-deep-module-import 拦截。
 * 公共面 = 生成时实际被模块外消费的符号；新增跨模块消费时在此补导出。
 */
export {
  evolutionAgentProfilePort,
  registerEvolutionAgentProfilePort,
  resetEvolutionAgentProfilePort,
} from './evolution-agent-profile-port.js';
export type { EvolutionAgentProfilePort } from './evolution-agent-profile-port.js';

export { getConstraintReviewAdapter, submitConstraintUpgradeProposal } from './constraint-adapter.js';
export { registerEvolutionChannelPoster } from './upgrade-note-poster.js';
export type { EvolutionChannelPost, EvolutionChannelPoster } from './upgrade-note-poster.js';
export { getEvolutionService } from './evolution.service.js';
export { formatConstraintStats } from './format-constraint-stats.js';
export { registerEvolutionReviewAdapter } from './review-adapter.js';
