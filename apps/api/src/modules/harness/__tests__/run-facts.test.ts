/**
 * run-facts 单元测试（RunFacts 接线，2026-12）。
 *
 * 覆盖归一化层不变量（架构评估 §6.2/§11 验收）：
 * - legacy 5.1 结果归一化：skip 项绝不 satisfied:true（unknown），not_applicable 只给约定未采用；
 * - incomplete 非空 ⇒ evaluationComplete=false；
 * - wire 双模型不矛盾：incomplete 非空 ⇒ passed=false；unknown 项在旧桶以 satisfied:false 投影；
 * - 新 API 报告归一化：evaluationComplete/incomplete 本地重算（单一口径）。
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeLegacyResult,
  normalizeReport,
  summarizeFacts,
  toCheckConstraintsWire,
  type CheckFactWire,
} from '../run-facts.js';

function legacyItem(over: Record<string, unknown>) {
  return { id: 'r1', severity: 'error', satisfied: false, message: 'm', evidence: [], checkedAt: new Date(), ...over };
}

describe('normalizeLegacyResult（5.1 降级归一化）', () => {
  it('通过项 → completed/pass；error 桶 required=true，warning 桶 required=false', () => {
    const facts = normalizeLegacyResult({
      passed: true,
      errors: [legacyItem({ id: 'E', satisfied: true })],
      warnings: [legacyItem({ id: 'W', severity: 'warning', satisfied: true })],
      warningCount: 0,
    }, 'http');
    expect(facts.items).toEqual([
      expect.objectContaining({ ruleId: 'E', required: true, execution: 'completed', finding: 'pass' }),
      expect.objectContaining({ ruleId: 'W', required: false, execution: 'completed', finding: 'pass' }),
    ]);
    expect(facts.evaluationComplete).toBe(true);
    expect(facts.incomplete).toEqual([]);
    expect(facts.schemaVersion).toBe(2);
    expect(facts.source).toBe('http');
  });

  it('skip（未接线文案）→ unknown + ChangedFilesNotWired，进 incomplete——绝不 satisfied:true 假绿', () => {
    const facts = normalizeLegacyResult({
      passed: true, // 旧口径假绿输入
      errors: [legacyItem({ id: 'NC', satisfied: true, skipped: true, message: '变更清单未接线，本次未评估' })],
      warnings: [],
      warningCount: 0,
    }, 'mcp');
    expect(facts.items[0]).toEqual(expect.objectContaining({
      ruleId: 'NC', finding: 'unknown', reasonCode: 'ChangedFilesNotWired',
    }));
    expect(facts.evaluationComplete).toBe(false);
    expect(facts.incomplete).toEqual([
      expect.objectContaining({ ruleId: 'NC', required: true, reasonCode: 'ChangedFilesNotWired' }),
    ]);
  });

  it('skip（约定未采用文案）→ not_applicable，不进 incomplete', () => {
    const facts = normalizeLegacyResult({
      passed: true,
      errors: [legacyItem({ id: 'CONV', satisfied: true, skipped: true, message: '项目未采用该约定，不适用' })],
      warnings: [],
      warningCount: 0,
    }, 'http');
    expect(facts.items[0]).toEqual(expect.objectContaining({
      finding: 'not_applicable', reasonCode: 'ConventionAbsent',
    }));
    expect(facts.evaluationComplete).toBe(true);
    expect(facts.incomplete).toEqual([]);
  });

  it('skip（read-only/未执行文案）→ execution=not_run + ReadOnlyPolicy，finding 缺省（不是 completed+unknown）', () => {
    const facts = normalizeLegacyResult({
      passed: true,
      errors: [legacyItem({ id: 'RO', satisfied: true, skipped: true, message: '只读模式未执行' })],
      warnings: [],
      warningCount: 0,
    }, 'http');
    // 合法组合：execution='not_run' ⇒ finding 必须缺省——检查没跑，不存在判定轴
    expect(facts.items[0]).not.toHaveProperty('finding');
    expect(facts.items[0]).toEqual(expect.objectContaining({
      ruleId: 'RO', reasonCode: 'ReadOnlyPolicy', execution: 'not_run',
    }));
    expect(facts.evaluationComplete).toBe(false);
    expect(facts.incomplete).toEqual([
      expect.objectContaining({ ruleId: 'RO', reasonCode: 'ReadOnlyPolicy', execution: 'not_run' }),
    ]);
  });

  it('合法组合断言：not_run 无判定轴；completed 必有 finding（unknown/not_applicable/pass/fail）', () => {
    const mk = (id: string, message: string) => normalizeLegacyResult({
      passed: true,
      errors: [legacyItem({ id, satisfied: true, skipped: true, message })],
      warnings: [],
      warningCount: 0,
    }, 'http').items[0];
    // not_run 组：finding 缺省（无判定轴）
    const ro = mk('RO', 'read-only 模式未执行');
    expect(ro).toMatchObject({ execution: 'not_run', reasonCode: 'ReadOnlyPolicy' });
    expect(ro).not.toHaveProperty('finding');
    // completed 组：判定轴必在（「没查成」= unknown，「约定未采用」= not_applicable）
    expect(mk('NC', '变更清单未接线，本次未评估')).toMatchObject({ execution: 'completed', finding: 'unknown' });
    expect(mk('CONV', '项目未采用该约定')).toMatchObject({ execution: 'completed', finding: 'not_applicable' });
  });

  it('查实违规 → fail + severity（error 桶 error 级，warning 桶 warning 级）', () => {
    const facts = normalizeLegacyResult({
      passed: false,
      errors: [legacyItem({ id: 'E' })],
      warnings: [legacyItem({ id: 'W', severity: 'warning' })],
      warningCount: 1,
    }, 'library');
    expect(facts.items[0]).toEqual(expect.objectContaining({ finding: 'fail', severity: 'error' }));
    expect(facts.items[1]).toEqual(expect.objectContaining({ finding: 'fail', severity: 'warning' }));
    expect(facts.evaluationComplete).toBe(true); // 已知 fail 不影响 evaluationComplete
  });
});

describe('summarizeFacts 单一口径', () => {
  it('required failed / not_run / unknown ⇒ evaluationComplete=false', () => {
    const mk = (over: Partial<CheckFactWire>): CheckFactWire => ({
      ruleId: 'x', required: true, execution: 'completed', evidence: [], ...over,
    });
    expect(summarizeFacts([mk({ finding: 'fail' })]).evaluationComplete).toBe(true);
    expect(summarizeFacts([mk({ execution: 'failed' })]).evaluationComplete).toBe(false);
    expect(summarizeFacts([mk({ execution: 'not_run', finding: undefined })]).evaluationComplete).toBe(false);
    expect(summarizeFacts([mk({ finding: 'unknown' })]).evaluationComplete).toBe(false);
    expect(summarizeFacts([mk({ execution: 'failed' })]).executionSuccessful).toBe(false);
    // 非 required 的 unknown 不影响
    expect(summarizeFacts([mk({ required: false, finding: 'unknown' })]).evaluationComplete).toBe(true);
  });
});

describe('normalizeReport（新 API RunFactReport）', () => {
  it('incomplete/evaluationComplete 本地重算，runId/policyHash 原样透出', () => {
    const report = {
      schemaVersion: 2 as const,
      runId: 'run-1',
      source: 'cli' as const,
      policyHash: 'ph-1',
      executionSuccessful: true,
      evaluationComplete: true, // 核心若漏算，本地重算必须兜住
      items: [
        { ruleId: 'A', required: true, execution: 'completed' as const, finding: 'pass' as const, evidence: [] },
        { ruleId: 'B', required: true, execution: 'completed' as const, finding: 'unknown' as const, reasonCode: 'EvidenceMissing' as const, evidence: ['e'] },
      ],
    };
    const facts = normalizeReport(report, 'http');
    expect(facts.evaluationComplete).toBe(false);
    expect(facts.incomplete.map(i => i.ruleId)).toEqual(['B']);
    expect(facts.runId).toBe('run-1');
    expect(facts.policyHash).toBe('ph-1');
  });
});

describe('toCheckConstraintsWire（wire 双模型不矛盾）', () => {
  it('incomplete 非空 ⇒ passed=false；unknown 项绝不 satisfied:true', () => {
    const facts = normalizeLegacyResult({
      passed: true,
      errors: [legacyItem({ id: 'NC', satisfied: true, skipped: true, message: '变更清单未接线，本次未评估' })],
      warnings: [],
      warningCount: 0,
    }, 'http');
    const wire = toCheckConstraintsWire(facts);
    expect(wire.passed).toBe(false);
    expect(wire.evaluationComplete).toBe(false);
    expect(wire.incomplete.length).toBeGreaterThan(0);
    // 旧桶里没有任何 satisfied:true 的 unknown 投影
    const nc = wire.errors.find(e => e.id === 'NC');
    expect(nc).toMatchObject({ satisfied: false, skipped: true });
    // 新模型一致
    expect(wire.facts.find(f => f.ruleId === 'NC')).toMatchObject({ finding: 'unknown' });
  });

  it('全通过 ⇒ passed=true，pass 项以 satisfied:true 进旧桶（真通过才绿）', () => {
    const facts = normalizeLegacyResult({
      passed: true,
      errors: [legacyItem({ id: 'E', satisfied: true, message: 'ok' })],
      warnings: [],
      warningCount: 0,
    }, 'http');
    const wire = toCheckConstraintsWire(facts);
    expect(wire.passed).toBe(true);
    expect(wire.errors[0]).toMatchObject({ satisfied: true });
    expect(wire.incomplete).toEqual([]);
  });

  it('not_applicable 项 satisfied:true+skipped:true 进桶（约定未采用是合法的不阻断 skip）', () => {
    const facts = normalizeLegacyResult({
      passed: true,
      errors: [legacyItem({ id: 'CONV', satisfied: true, skipped: true, message: '项目未采用该约定' })],
      warnings: [],
      warningCount: 0,
    }, 'http');
    const wire = toCheckConstraintsWire(facts);
    expect(wire.passed).toBe(true);
    expect(wire.errors.find(e => e.id === 'CONV')).toMatchObject({ satisfied: true, skipped: true });
  });

  it('已知 required fail ⇒ passed=false 且 evaluationComplete 保持 true（查实违规≠未评估）', () => {
    const facts = normalizeLegacyResult({
      passed: false,
      errors: [legacyItem({ id: 'LEAK' })],
      warnings: [],
      warningCount: 0,
    }, 'http');
    const wire = toCheckConstraintsWire(facts);
    expect(wire.passed).toBe(false);
    expect(wire.evaluationComplete).toBe(true);
    expect(wire.incomplete).toEqual([]);
  });

  it('execution=failed（required）→ satisfied:false+skipped:true+reasonCode 进 error 桶；新模型 facts 不被旧投影篡改', () => {
    const report = {
      schemaVersion: 2 as const,
      runId: 'run-f',
      source: 'http' as const,
      policyHash: 'ph',
      executionSuccessful: false,
      evaluationComplete: false,
      items: [
        { ruleId: 'DOWN', required: true, execution: 'failed' as const, finding: undefined, reasonCode: 'CheckerException' as const, evidence: ['checker 崩溃'] },
      ],
    };
    const wire = toCheckConstraintsWire(normalizeReport(report, 'http'));
    // 旧模型：绝不 satisfied:true
    expect(wire.errors).toEqual([
      expect.objectContaining({
        id: 'DOWN', satisfied: false, skipped: true, reasonCode: 'CheckerException',
      }),
    ]);
    expect(wire.warnings).toEqual([]);
    expect(wire.passed).toBe(false);
    expect(wire.executionSuccessful).toBe(false);
    // 双模型一致：facts 仍报原始 execution=failed（旧投影不回写事实层）
    expect(wire.facts[0]).toMatchObject({ ruleId: 'DOWN', execution: 'failed', reasonCode: 'CheckerException' });
    expect(wire.incomplete).toEqual([
      expect.objectContaining({ ruleId: 'DOWN', execution: 'failed', reasonCode: 'CheckerException' }),
    ]);
  });

  it('execution=not_run（非 required）→ satisfied:false+skipped:true+reasonCode 进 warning 桶（绝不 satisfied:true）', () => {
    const report = {
      schemaVersion: 2 as const,
      runId: 'run-nr',
      source: 'mcp' as const,
      policyHash: 'ph',
      executionSuccessful: true,
      evaluationComplete: true, // 非 required 的 not_run 不影响评估完整性
      items: [
        { ruleId: 'A', required: true, execution: 'completed' as const, finding: 'pass' as const, evidence: [] },
        { ruleId: 'RO', required: false, execution: 'not_run' as const, finding: undefined, reasonCode: 'ReadOnlyPolicy' as const, evidence: [] },
      ],
    };
    const wire = toCheckConstraintsWire(normalizeReport(report, 'mcp'));
    const ro = wire.warnings.find(w => w.id === 'RO');
    expect(ro).toMatchObject({ satisfied: false, skipped: true, reasonCode: 'ReadOnlyPolicy' });
    expect(ro).not.toMatchObject({ satisfied: true });
    // 进 warning 桶（非 required），passed 不被非 required 的 not_run 拉低；
    // errors 桶只有 required 的真 pass 项（无 not_run 投影混入）
    expect(wire.errors.map(e => e.id)).toEqual(['A']);
    expect(wire.errors.find(e => e.skipped)).toBeUndefined();
    expect(wire.warningCount).toBe(1);
    expect(wire.passed).toBe(true);
    // 新模型 facts 保持 execution=not_run
    expect(wire.facts.find(f => f.ruleId === 'RO')).toMatchObject({ execution: 'not_run' });
    expect(wire.incomplete).toEqual([]);
  });

  it('execution=not_run 缺 reasonCode → 旧投影兜底 ReadOnlyPolicy；execution=failed 缺 reasonCode → 兜底 CheckerException', () => {
    const mk = (execution: 'not_run' | 'failed') => ({
      schemaVersion: 2 as const,
      runId: `run-${execution}`,
      source: 'cli' as const,
      policyHash: 'ph',
      executionSuccessful: execution !== 'failed',
      evaluationComplete: false,
      items: [
        { ruleId: 'X', required: true, execution, finding: undefined, evidence: [] },
      ],
    });
    expect(toCheckConstraintsWire(normalizeReport(mk('not_run'), 'cli')).errors[0])
      .toMatchObject({ satisfied: false, skipped: true, reasonCode: 'ReadOnlyPolicy' });
    expect(toCheckConstraintsWire(normalizeReport(mk('failed'), 'cli')).errors[0])
      .toMatchObject({ satisfied: false, skipped: true, reasonCode: 'CheckerException' });
  });

  it('legacy 5.1 归一化的 not_run 项（ReadOnlyPolicy）经 wire 投影仍 satisfied:false+skipped:true', () => {
    const facts = normalizeLegacyResult({
      passed: true,
      errors: [legacyItem({ id: 'RO', satisfied: true, skipped: true, message: '只读模式未执行' })],
      warnings: [],
      warningCount: 0,
    }, 'http');
    const wire = toCheckConstraintsWire(facts);
    expect(wire.passed).toBe(false);
    expect(wire.errors.find(e => e.id === 'RO')).toMatchObject({
      satisfied: false, skipped: true, reasonCode: 'ReadOnlyPolicy',
    });
  });
});
