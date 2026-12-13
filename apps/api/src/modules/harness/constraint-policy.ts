/**
 * constraint-policy — 薄政策 Adapter（harness 五轴事实 → 政策决定，纯函数）。
 *
 * 核心只报检查事实（execution/finding/severity）；政策决定（allow/warn/review/deny）
 * 由本 Adapter 按事实与 required 计算（XACML deny-biased 类比：只有全部条件满足才
 * allow——required 项 unknown / failed / not_run 永不自动放行）。
 *
 * MCP 映射口径（架构评估 §6.2 / Q2）：
 * - required unknown → review + allowed:false（没查成 ≠ 违规，但绝不放行）；
 * - required fail / execution failed / not_run → deny + allowed:false；
 * - 非 required（warning 级）fail → warn；仅 warning fail 时 allowed 可为 true；
 * - 机器可读 nextAction（补证据 / 修违规 / 重跑 / 申请 override）。
 *
 * 政策 override（§8.2 / §10.2）：独立审计记录、ruleId+subject 作用域、expiresAt
 * 过期无效；只改变政策放行结论，不改写原始 CheckFact。本文件不造持久化存储——
 * override 的签发/台账留待真实需求（消费方传入现成记录即可）。
 */

import type { CheckFactWire, ReasonCode, RunFactsWire } from './run-facts.js';

export type PolicyOutcome = 'allow' | 'warn' | 'review' | 'deny';

/** 机器可读下一步动作（agent/行动中心消费，不靠人读文案） */
export type NextAction =
  | 'none'
  | 'provide_evidence'
  | 'fix_violations'
  | 'rerun'
  | 'request_override';

export interface PolicyReason {
  ruleId: string;
  outcome: PolicyOutcome;
  reasonCode?: ReasonCode;
  execution: CheckFactWire['execution'];
  finding?: CheckFactWire['finding'];
}

export interface PolicyEvaluation {
  outcome: PolicyOutcome;
  allowed: boolean;
  nextAction: NextAction;
  reasons: PolicyReason[];
}

/** deny-overrides 优先级（XACML Appendix C 同序） */
const OUTCOME_RANK: Record<PolicyOutcome, number> = { deny: 3, review: 2, warn: 1, allow: 0 };

function escalate(current: PolicyOutcome, next: PolicyOutcome): PolicyOutcome {
  return OUTCOME_RANK[next] > OUTCOME_RANK[current] ? next : current;
}

function factNextAction(reason: PolicyReason): NextAction {
  if (reason.outcome === 'deny') {
    return reason.execution === 'failed' || reason.execution === 'not_run'
      ? 'rerun'
      : 'fix_violations';
  }
  if (reason.outcome === 'review') return 'provide_evidence';
  return 'none';
}

const NEXT_ACTION_RANK: Record<NextAction, number> = {
  rerun: 4,
  fix_violations: 3,
  provide_evidence: 2,
  request_override: 1,
  none: 0,
};

/**
 * 单事实政策映射 + 聚合（deny-overrides）。
 *
 * allowed 仅当 outcome ∈ {allow, warn}——即所有 required 项 execution='completed'
 * 且 finding ∈ {pass, not_applicable}，未评估项只允许 not_applicable 存在。
 */
export function evaluateConstraintPolicy(facts: RunFactsWire): PolicyEvaluation {
  let outcome: PolicyOutcome = 'allow';
  let nextAction: NextAction = 'none';
  const reasons: PolicyReason[] = [];

  for (const fact of facts.items) {
    let factOutcome: PolicyOutcome | null = null;
    if (fact.execution === 'failed' || fact.execution === 'not_run') {
      factOutcome = 'deny';
    } else if (fact.finding === 'unknown') {
      factOutcome = fact.required ? 'review' : 'warn';
    } else if (fact.finding === 'fail') {
      factOutcome = fact.required ? 'deny' : 'warn';
    }
    if (!factOutcome) continue;
    const reason: PolicyReason = {
      ruleId: fact.ruleId,
      outcome: factOutcome,
      ...(fact.reasonCode ? { reasonCode: fact.reasonCode } : {}),
      execution: fact.execution,
      ...(fact.finding ? { finding: fact.finding } : {}),
    };
    reasons.push(reason);
    outcome = escalate(outcome, factOutcome);
    const candidate = factNextAction(reason);
    if (NEXT_ACTION_RANK[candidate] > NEXT_ACTION_RANK[nextAction]) nextAction = candidate;
  }

  if (facts.evaluationComplete === false && outcome === 'allow') {
    // 防御不变量：evaluationComplete=false 但聚合未成 review/deny（如 required 项
    // 缺失于 items 之外的情形）——按最保守口径补 review，绝不静默 allow。
    outcome = 'review';
    if (nextAction === 'none') nextAction = 'provide_evidence';
  }

  return {
    outcome,
    allowed: outcome === 'allow' || outcome === 'warn',
    nextAction,
    reasons,
  };
}

// ── 政策 override（纯映射 + 审计形状，无持久化）──────────────────

/** 显式政策 override：ruleId+subject 作用域，expiresAt 过期即无效 */
export interface PolicyOverride {
  id: string;
  ruleId: string;
  /** 作用域主体（如 operation/变更单 id）；'*' 通配，空串只匹配未带 subject 的评估 */
  subject: string;
  reason: string;
  issuedBy: string;
  issuedAt: string;
  /** ISO-8601；<= now 即过期无效 */
  expiresAt: string;
}

/** 独立审计记录：override 的每次生效判定都留痕，不改写原始 CheckFact */
export interface OverrideAuditRecord {
  overrideId: string;
  ruleId: string;
  subject: string;
  action: 'applied' | 'expired' | 'no_match';
  originalOutcome: PolicyOutcome;
  finalOutcome: PolicyOutcome;
  decidedAt: string;
  expiresAt: string;
  issuedBy: string;
  reason: string;
}

export interface OverrideResult {
  evaluation: PolicyEvaluation;
  audit: OverrideAuditRecord[];
}

/**
 * 把 override 套用到已算出的政策评估上：命中 ruleId+subject 且未过期的 override
 * 把对应 rule 的 deny/review 贡献按 allow 处理（一次性放行），再重聚合；
 * 原始 facts 一字节不动——返回值只含政策结论与审计记录。
 */
export function applyPolicyOverrides(
  facts: RunFactsWire,
  evaluation: PolicyEvaluation,
  overrides: readonly PolicyOverride[],
  options: { subject?: string; now?: Date } = {},
): OverrideResult {
  const now = options.now ?? new Date();
  const subject = options.subject ?? '';
  const audit: OverrideAuditRecord[] = [];
  const suppressed = new Set<string>();

  for (const override of overrides) {
    const expired = new Date(override.expiresAt).getTime() <= now.getTime();
    const matched =
      !expired &&
      (override.subject === '*' || override.subject === subject) &&
      evaluation.reasons.some(r => r.ruleId === override.ruleId);
    audit.push({
      overrideId: override.id,
      ruleId: override.ruleId,
      subject: override.subject,
      action: expired ? 'expired' : matched ? 'applied' : 'no_match',
      originalOutcome: evaluation.outcome,
      finalOutcome: evaluation.outcome,
      decidedAt: now.toISOString(),
      expiresAt: override.expiresAt,
      issuedBy: override.issuedBy,
      reason: override.reason,
    });
    if (matched) suppressed.add(override.ruleId);
  }

  if (suppressed.size === 0) return { evaluation, audit };

  let outcome: PolicyOutcome = 'allow';
  let nextAction: NextAction = 'none';
  const reasons: PolicyReason[] = [];
  for (const reason of evaluation.reasons) {
    if (suppressed.has(reason.ruleId) && reason.outcome !== 'warn') continue;
    reasons.push(reason);
    outcome = escalate(outcome, reason.outcome);
    const candidate = factNextAction(reason);
    if (NEXT_ACTION_RANK[candidate] > NEXT_ACTION_RANK[nextAction]) nextAction = candidate;
  }
  const finalEvaluation: PolicyEvaluation = {
    outcome,
    allowed: outcome === 'allow' || outcome === 'warn',
    nextAction,
    reasons,
  };
  for (const record of audit) {
    if (record.action === 'applied') record.finalOutcome = finalEvaluation.outcome;
  }
  return { evaluation: finalEvaluation, audit };
}
