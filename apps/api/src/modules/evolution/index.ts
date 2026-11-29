/**
 * evolution 模块公共出口（P2-c 立界，scripts/p2c-public-surface.mjs 生成）
 *
 * 跨模块只允许 import 本文件（模块根）；深路径 import 由 eslint local/no-deep-module-import 拦截。
 * 公共面 = 生成时实际被模块外消费的符号；新增跨模块消费时在此补导出。
 */
/** Evolution 只要求 persona 语义，不开放通用 AgentProfile 物理写口。 */
export interface EvolutionAgentProfilePort {
  /** null = profile 不存在；空对象 = 存在但无 persona，保留目标校验与回滚语义。 */
  getPersona(id: string): Promise<{ persona?: string } | null>;
  setPersona(id: string, persona: string | undefined): Promise<void>;
}

export { getConstraintReviewAdapter, submitConstraintUpgradeProposal } from './constraint-adapter.js';
export { getEvolutionService } from './evolution.service.js';
export { formatConstraintStats } from './format-constraint-stats.js';
export { registerEvolutionReviewAdapter } from './review-adapter.js';
