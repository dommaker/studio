/**
 * harness 模块公共出口（P2-c 立界，scripts/p2c-public-surface.mjs 生成）
 *
 * 跨模块只允许 import 本文件（模块根）；深路径 import 由 eslint local/no-deep-module-import 拦截。
 * 公共面 = 生成时实际被模块外消费的符号；新增跨模块消费时在此补导出。
 */
export { downgradeAnnotation, sanitizeConstraintContext } from './sanitize-context.js';
export {
  collectConstraintFacts,
  normalizeLegacyResult,
  normalizeReport,
  probeHarnessExport,
  summarizeFacts,
  toCheckConstraintsWire,
} from './run-facts.js';
export type {
  CheckConstraintsWire,
  CheckFactWire,
  CollectConstraintFactsOptions,
  ConstraintResultWireItem,
  ExecutionState,
  FactSource,
  FindingKind,
  IncompleteItem,
  ReasonCode,
  RunFactsWire,
  TraceRecorderLike,
} from './run-facts.js';
export {
  applyPolicyOverrides,
  evaluateConstraintPolicy,
} from './constraint-policy.js';
export type {
  NextAction,
  OverrideAuditRecord,
  OverrideResult,
  PolicyEvaluation,
  PolicyOutcome,
  PolicyOverride,
  PolicyReason,
} from './constraint-policy.js';
