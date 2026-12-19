/**
 * constraint-policy 单元测试（薄政策 Adapter，2026-12）。
 *
 * 验收锚点（架构评估 §6.2/Q2/§11）：
 * - required unknown → review + allowed:false（绝不自动放行）；
 * - required fail / execution failed / not_run → deny + allowed:false；
 * - 仅 warning fail → warn + allowed:true；deny-overrides 组合；
 * - 机器可读 nextAction；
 * - override：ruleId+subject 作用域、expiresAt 过期无效、独立审计记录、不改写原始 facts。
 */
import { describe, it, expect } from 'vitest';
import {
  applyPolicyOverrides,
  evaluateConstraintPolicy,
  type PolicyOverride,
} from '../constraint-policy.js';
import type { CheckFactWire, RunFactsWire } from '../run-facts.js';

let seq = 0;
function factsOf(items: CheckFactWire[]): RunFactsWire {
  seq += 1;
  const evaluationComplete = !items.some(
    i => i.required && (i.execution === 'failed' || i.execution === 'not_run' || i.finding === 'unknown'),
  );
  return {
    schemaVersion: 2,
    runId: `run-${seq}`,
    source: 'mcp',
    policyHash: 'ph',
    executionSuccessful: !items.some(i => i.execution === 'failed'),
    evaluationComplete,
    items,
    incomplete: items
      .filter(i => i.required && (i.execution !== 'completed' || i.finding === 'unknown'))
      .map(i => ({
        ruleId: i.ruleId, required: i.required,
        reasonCode: i.reasonCode ?? 'EvidenceMissing',
        message: 'm', execution: i.execution,
      })),
  };
}

function fact(over: Partial<CheckFactWire>): CheckFactWire {
  return { ruleId: 'r', required: true, execution: 'completed', evidence: [], ...over };
}

describe('evaluateConstraintPolicy', () => {
  it('全部 required completed+pass ⇒ allow + allowed:true + nextAction none', () => {
    const r = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'A', finding: 'pass' }),
      fact({ ruleId: 'B', required: false, finding: 'pass' }),
    ]));
    expect(r).toEqual({ outcome: 'allow', allowed: true, nextAction: 'none', reasons: [] });
  });

  it('required unknown ⇒ review + allowed:false + provide_evidence', () => {
    const r = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'A', finding: 'pass' }),
      fact({ ruleId: 'NC', finding: 'unknown', reasonCode: 'ChangedFilesNotWired' }),
    ]));
    expect(r.outcome).toBe('review');
    expect(r.allowed).toBe(false);
    expect(r.nextAction).toBe('provide_evidence');
    expect(r.reasons).toEqual([
      expect.objectContaining({ ruleId: 'NC', outcome: 'review', reasonCode: 'ChangedFilesNotWired' }),
    ]);
  });

  it('required execution failed / not_run ⇒ deny + rerun（工具故障≠对象违规）', () => {
    const failed = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'A', execution: 'failed', finding: undefined, reasonCode: 'CheckerException' }),
    ]));
    expect(failed).toMatchObject({ outcome: 'deny', allowed: false, nextAction: 'rerun' });
    const notRun = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'A', execution: 'not_run', finding: undefined, reasonCode: 'ReadOnlyPolicy' }),
    ]));
    expect(notRun).toMatchObject({ outcome: 'deny', allowed: false, nextAction: 'rerun' });
  });

  it('required 查实 fail ⇒ deny + fix_violations', () => {
    const r = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'LEAK', finding: 'fail', severity: 'error' }),
    ]));
    expect(r).toMatchObject({ outcome: 'deny', allowed: false, nextAction: 'fix_violations' });
  });

  it('仅 warning fail ⇒ warn + allowed:true（required 全 completed 的文档口径）', () => {
    const r = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'A', finding: 'pass' }),
      fact({ ruleId: 'W', required: false, finding: 'fail', severity: 'warning' }),
    ]));
    expect(r).toMatchObject({ outcome: 'warn', allowed: true, nextAction: 'none' });
  });

  it('deny-overrides：warn + review ⇒ review；review + deny ⇒ deny', () => {
    const wr = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'W', required: false, finding: 'fail' }),
      fact({ ruleId: 'NC', finding: 'unknown' }),
    ]));
    expect(wr.outcome).toBe('review');
    const rd = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'NC', finding: 'unknown' }),
      fact({ ruleId: 'LEAK', finding: 'fail' }),
    ]));
    expect(rd.outcome).toBe('deny');
    expect(rd.allowed).toBe(false);
  });

  it('not_applicable（约定未采用）不参与政策判定', () => {
    const r = evaluateConstraintPolicy(factsOf([
      fact({ ruleId: 'A', finding: 'not_applicable', reasonCode: 'ConventionAbsent' }),
    ]));
    expect(r).toMatchObject({ outcome: 'allow', allowed: true });
  });

  it('evaluationComplete=false 但无对应 reason 的防御缺口 ⇒ 补 review 不静默 allow', () => {
    const f = factsOf([fact({ ruleId: 'A', finding: 'pass' })]);
    f.evaluationComplete = false; // 模拟消费方口径分叉
    const r = evaluateConstraintPolicy(f);
    expect(r.allowed).toBe(false);
    expect(r.outcome === 'review' || r.outcome === 'deny').toBe(true);
  });
});

describe('applyPolicyOverrides（纯映射 + 审计形状）', () => {
  const override = (over: Partial<PolicyOverride>): PolicyOverride => ({
    id: 'ov-1',
    ruleId: 'NC',
    subject: 'op:deploy',
    reason: '人审批准豁免（模拟）',
    issuedBy: 'tester',
    issuedAt: '2026-12-13T00:00:00.000Z',
    expiresAt: '2026-12-14T00:00:00.000Z',
    ...over,
  });
  const NOW = new Date('2026-12-13T12:00:00.000Z');

  it('命中 ruleId+subject 且未过期 ⇒ 该 rule 贡献被豁免，重聚合后 allowed，审计记录 applied', () => {
    const facts = factsOf([
      fact({ ruleId: 'A', finding: 'pass' }),
      fact({ ruleId: 'NC', finding: 'unknown', reasonCode: 'ChangedFilesNotWired' }),
    ]);
    const base = evaluateConstraintPolicy(facts);
    expect(base.allowed).toBe(false);
    const { evaluation, audit } = applyPolicyOverrides(
      facts, base, [override({})], { subject: 'op:deploy', now: NOW },
    );
    expect(evaluation.allowed).toBe(true);
    expect(evaluation.outcome).toBe('allow');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      overrideId: 'ov-1', ruleId: 'NC', action: 'applied',
      originalOutcome: 'review', finalOutcome: 'allow',
    });
    // 不改写原始事实
    expect(facts.items.find(i => i.ruleId === 'NC')).toMatchObject({ finding: 'unknown' });
  });

  it('subject 不匹配 ⇒ no_match，评估不变', () => {
    const facts = factsOf([fact({ ruleId: 'NC', finding: 'unknown' })]);
    const base = evaluateConstraintPolicy(facts);
    const { evaluation, audit } = applyPolicyOverrides(
      facts, base, [override({})], { subject: 'op:other', now: NOW },
    );
    expect(evaluation).toBe(base);
    expect(audit[0].action).toBe('no_match');
  });

  it('expiresAt 过期 ⇒ expired，评估不变（过期无效）', () => {
    const facts = factsOf([fact({ ruleId: 'NC', finding: 'unknown' })]);
    const base = evaluateConstraintPolicy(facts);
    const { evaluation, audit } = applyPolicyOverrides(
      facts, base,
      [override({ expiresAt: '2026-12-13T11:59:59.000Z' })],
      { subject: 'op:deploy', now: NOW },
    );
    expect(evaluation).toBe(base);
    expect(audit[0].action).toBe('expired');
  });

  it('override 只豁免目标 rule：同 run 其他 deny 仍生效（deny 单调）', () => {
    const facts = factsOf([
      fact({ ruleId: 'NC', finding: 'unknown' }),
      fact({ ruleId: 'LEAK', finding: 'fail', severity: 'error' }),
    ]);
    const base = evaluateConstraintPolicy(facts);
    expect(base.outcome).toBe('deny');
    const { evaluation } = applyPolicyOverrides(
      facts, base, [override({})], { subject: 'op:deploy', now: NOW },
    );
    expect(evaluation.outcome).toBe('deny');
    expect(evaluation.allowed).toBe(false);
    expect(evaluation.reasons.map(r => r.ruleId)).toEqual(['LEAK']);
  });
});
