/**
 * run-facts 单元测试（RunFacts 接线，2026-12）。
 *
 * 覆盖归一化层不变量（架构评估 §6.2/§11 验收）：
 * - legacy 5.1 结果归一化：skip 项绝不 satisfied:true（unknown），not_applicable 只给约定未采用；
 * - incomplete 非空 ⇒ evaluationComplete=false；
 * - wire 双模型不矛盾：incomplete 非空 ⇒ passed=false；unknown 项在旧桶以 satisfied:false 投影；
 * - failed/not_run 等执行事实在旧模型投影中绝不伪装通过。
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  collectConstraintFacts,
  normalizeLegacyResult,
  setHarnessRuntimeForTesting,
  setHarnessRuntimeResolverForTesting,
  summarizeFacts,
  toCheckConstraintsWire,
  type CheckFactWire,
  type RunFactsWire,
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
    const facts: RunFactsWire = {
      schemaVersion: 2,
      runId: 'run-f',
      source: 'http',
      policyHash: 'ph',
      executionSuccessful: false,
      evaluationComplete: false,
      items: [
        { ruleId: 'DOWN', required: true, execution: 'failed', reasonCode: 'CheckerException', evidence: ['checker 崩溃'] },
      ],
      incomplete: [
        { ruleId: 'DOWN', required: true, execution: 'failed', reasonCode: 'CheckerException', message: 'checker 崩溃' },
      ],
    };
    const wire = toCheckConstraintsWire(facts);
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
    const facts: RunFactsWire = {
      schemaVersion: 2,
      runId: 'run-nr',
      source: 'mcp',
      policyHash: 'ph',
      executionSuccessful: true,
      evaluationComplete: true, // 非 required 的 not_run 不影响评估完整性
      items: [
        { ruleId: 'A', required: true, execution: 'completed', finding: 'pass', evidence: [] },
        { ruleId: 'RO', required: false, execution: 'not_run', reasonCode: 'ReadOnlyPolicy', evidence: [] },
      ],
      incomplete: [],
    };
    const wire = toCheckConstraintsWire(facts);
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
    const mk = (execution: 'not_run' | 'failed'): RunFactsWire => ({
      schemaVersion: 2,
      runId: `run-${execution}`,
      source: 'cli',
      policyHash: 'ph',
      executionSuccessful: execution !== 'failed',
      evaluationComplete: false,
      items: [
        { ruleId: 'X', required: true, execution, evidence: [] },
      ],
      incomplete: [
        {
          ruleId: 'X', required: true, execution, message: '检查未完成',
          reasonCode: execution === 'not_run' ? 'ReadOnlyPolicy' : 'CheckerException',
        },
      ],
    });
    expect(toCheckConstraintsWire(mk('not_run')).errors[0])
      .toMatchObject({ satisfied: false, skipped: true, reasonCode: 'ReadOnlyPolicy' });
    expect(toCheckConstraintsWire(mk('failed')).errors[0])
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

describe('collectConstraintFacts（Phase 0b：>=6 新路径直通 + <6 版本闸门 fallback）', () => {
  afterEach(() => {
    setHarnessRuntimeForTesting(null);
  });

  function reportOf(items: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) {
    return {
      schemaVersion: 2 as const,
      runId: 'harness-run-1',
      source: 'http' as const,
      policyHash: 'hash-6',
      executionSuccessful: true,
      evaluationComplete: true,
      items,
      ...over,
    };
  }

  function stubModule(over: Record<string, unknown> = {}) {
    return {
      collectConstraintFacts: vi.fn(),
      collectConstraints: vi.fn(async (_ctx: unknown, opts?: { onTrace?: (r: unknown) => void }) => {
        const item = { id: 'L', severity: 'error', satisfied: true, message: 'ok', evidence: [], checkedAt: new Date() };
        opts?.onTrace?.(item);
        return { passed: true, errors: [item], warnings: [], warningCount: 0 };
      }),
      TraceCollector: class {
        record = vi.fn();
        constructor(public config?: { projectPath?: string }) {}
      },
      ...over,
    };
  }

  it('6.0.0：直接调用 harness.collectConstraintFacts(context, { source, traceRecorder })，不走 legacy 归一化', async () => {
    const recorder = { record: vi.fn() };
    const mod = stubModule({
      collectConstraintFacts: vi.fn(async () => reportOf([
        { ruleId: 'A', required: true, execution: 'completed', finding: 'pass', evidence: [] },
      ])),
    });
    setHarnessRuntimeForTesting({ version: '6.0.0', module: mod });

    const ctx = { operation: 'code_implementation', projectPath: '/tmp/proj' };
    const facts = await collectConstraintFacts(ctx, 'http', { traceRecorder: recorder });

    expect(mod.collectConstraintFacts).toHaveBeenCalledTimes(1);
    expect(mod.collectConstraintFacts).toHaveBeenCalledWith(ctx, { source: 'http', traceRecorder: recorder });
    expect(mod.collectConstraints).not.toHaveBeenCalled();
    expect(facts).toEqual({
      schemaVersion: 2,
      runId: 'harness-run-1',
      source: 'http',
      policyHash: 'hash-6',
      executionSuccessful: true,
      evaluationComplete: true,
      items: [{ ruleId: 'A', required: true, execution: 'completed', finding: 'pass', evidence: [] }],
      incomplete: [],
    });
  });

  it('新路径 executionSuccessful / evaluationComplete 直接采信报告，不由 summarizeFacts 重算', async () => {
    const mod = stubModule({
      collectConstraintFacts: vi.fn(async () => reportOf(
        [{ ruleId: 'U', required: true, execution: 'completed', finding: 'unknown', reasonCode: 'EvidenceMissing', message: '缺证据', evidence: [] }],
        { executionSuccessful: false, evaluationComplete: true, policyHash: 'real-hash' },
      )),
    });
    setHarnessRuntimeForTesting({ version: '6.2.0', module: mod });
    const facts = await collectConstraintFacts({ operation: 'op' }, 'mcp', { traceRecorder: null });
    expect(facts.executionSuccessful).toBe(false);
    expect(facts.evaluationComplete).toBe(true);
    expect(facts.policyHash).toBe('real-hash');
    // incomplete 仍由结构化事实投影（required + unknown）
    expect(facts.incomplete).toEqual([
      { ruleId: 'U', required: true, execution: 'completed', reasonCode: 'EvidenceMissing', message: '缺证据' },
    ]);
  });

  it('新路径 message / reasonCode 原样透传，绝不按文案正则猜语义', async () => {
    // message 含「未接线」但 harness 给的是 ConventionAbsent/not_applicable——新路径必须信报告
    const mod = stubModule({
      collectConstraintFacts: vi.fn(async () => reportOf([
        {
          ruleId: 'CONV', required: true, execution: 'completed', finding: 'not_applicable',
          reasonCode: 'ConventionAbsent', message: '变更清单未接线但本规则约定未采用', evidence: [],
        },
      ])),
    });
    setHarnessRuntimeForTesting({ version: '6.0.0', module: mod });
    const facts = await collectConstraintFacts({ operation: 'op' }, 'http', { traceRecorder: null });
    expect(facts.items[0]).toMatchObject({
      finding: 'not_applicable', reasonCode: 'ConventionAbsent',
      message: '变更清单未接线但本规则约定未采用',
    });
    expect(facts.evaluationComplete).toBe(true);
    const wire = toCheckConstraintsWire(facts);
    expect(wire.passed).toBe(true);
    expect(wire.errors[0]).toMatchObject({
      satisfied: true, skipped: true, reasonCode: 'ConventionAbsent',
      message: '变更清单未接线但本规则约定未采用',
    });
  });

  it('新路径真实故障不吞、不降级到 collectConstraints', async () => {
    const boom = new Error('checker exploded');
    const mod = stubModule({ collectConstraintFacts: vi.fn(async () => { throw boom; }) });
    setHarnessRuntimeForTesting({ version: '6.0.0', module: mod });
    await expect(collectConstraintFacts({ operation: 'op' }, 'http', { traceRecorder: null })).rejects.toBe(boom);
    expect(mod.collectConstraints).not.toHaveBeenCalled();
  });

  it('版本 >=6 但包根缺 collectConstraintFacts → 抛包损坏错误，绝不 fallback', async () => {
    const mod = stubModule();
    delete (mod as Partial<typeof mod>).collectConstraintFacts;
    setHarnessRuntimeForTesting({ version: '6.0.0', module: mod });
    await expect(collectConstraintFacts({ operation: 'op' }, 'http', { traceRecorder: null }))
      .rejects.toThrow(/collectConstraintFacts.*missing|missing.*collectConstraintFacts/i);
    expect(mod.collectConstraints).not.toHaveBeenCalled();
  });

  it('稳定版 <6（即使意外带有 collectConstraintFacts）仍走 legacy collectConstraints + normalizeLegacyResult', async () => {
    const mod = stubModule({
      collectConstraintFacts: vi.fn(async () => { throw new Error('should not be called on <6'); }),
    });
    setHarnessRuntimeForTesting({ version: '5.1.0', module: mod });
    const recorder = { record: vi.fn() };
    const facts = await collectConstraintFacts({ operation: 'op' }, 'mcp', { traceRecorder: recorder });
    expect(mod.collectConstraints).toHaveBeenCalledTimes(1);
    expect(mod.collectConstraintFacts).not.toHaveBeenCalled();
    expect(facts.policyHash).toBe('legacy-5.1');
    expect(facts.items[0]).toMatchObject({ ruleId: 'L', finding: 'pass' });
    expect(recorder.record).toHaveBeenCalledTimes(1);
  });

  it('稳定版 >6（如 7.0.0）超出声明范围 >=5.1.0 <7 → 明确抛错需复核适配，不走新路径也不降级', async () => {
    for (const version of ['7.0.0', '7.2.1+build.1']) {
      const mod = stubModule({ collectConstraintFacts: vi.fn(async () => reportOf([])) });
      setHarnessRuntimeForTesting({ version, module: mod });
      await expect(collectConstraintFacts({ operation: 'op' }, 'http', { traceRecorder: null }))
        .rejects.toThrow(/exceeds supported range.*review adapter compatibility/i);
      expect(mod.collectConstraintFacts).not.toHaveBeenCalled();
      expect(mod.collectConstraints).not.toHaveBeenCalled();
    }
  });

  it('prerelease 与畸形版本明确拒绝，不静默比较或降级', async () => {
    for (const version of ['6.0.0-beta.1', '7.0.0-rc.1', '6.0', 'v6.0.0', 'latest']) {
      const mod = stubModule({ collectConstraintFacts: vi.fn(async () => reportOf([])) });
      setHarnessRuntimeForTesting({ version, module: mod });
      await expect(collectConstraintFacts({ operation: 'op' }, 'http', { traceRecorder: null }))
        .rejects.toThrow(/Unsupported @dommaker\/harness version/);
      expect(mod.collectConstraints).not.toHaveBeenCalled();
    }
  });

  it('带 build metadata 的稳定版 6.0.0+build.1 走新路径；进程内缓存模块解析结果', async () => {
    const mod = stubModule({ collectConstraintFacts: vi.fn(async () => reportOf([])) });
    const resolveModule = vi.fn(async () => ({ version: '6.0.0+build.1', module: mod }));
    setHarnessRuntimeForTesting(null);
    setHarnessRuntimeResolverForTesting(resolveModule);
    try {
      await collectConstraintFacts({ operation: 'op' }, 'http', { traceRecorder: null });
      await collectConstraintFacts({ operation: 'op' }, 'mcp', { traceRecorder: null });
      expect(resolveModule).toHaveBeenCalledTimes(1);
    } finally {
      setHarnessRuntimeResolverForTesting(null);
    }
  });

  it('缺省 traceRecorder 按 context.projectPath 走 per-root 缓存（同根同实例、异根隔离）；null 传 undefined', async () => {
    const seen: Array<unknown> = [];
    const mod = stubModule({
      collectConstraintFacts: vi.fn(async (_ctx: unknown, opts: { traceRecorder?: unknown }) => {
        seen.push(opts.traceRecorder);
        return reportOf([]);
      }),
    });
    setHarnessRuntimeForTesting({ version: '6.0.0', module: mod });
    const rootA = `/tmp/run-facts-a-${process.pid}`;
    const rootB = `/tmp/run-facts-b-${process.pid}`;
    await collectConstraintFacts({ operation: 'op', projectPath: rootA }, 'http');
    await collectConstraintFacts({ operation: 'op', projectPath: `${rootA}/` }, 'http');
    await collectConstraintFacts({ operation: 'op', projectPath: rootB }, 'mcp');
    await collectConstraintFacts({ operation: 'op', projectPath: rootA }, 'http', { traceRecorder: null });
    expect(seen[0]).toBeDefined();
    expect(seen[1]).toBe(seen[0]);
    expect(seen[2]).toBeDefined();
    expect(seen[2]).not.toBe(seen[0]);
    expect(seen[3]).toBeUndefined();
  });
});
