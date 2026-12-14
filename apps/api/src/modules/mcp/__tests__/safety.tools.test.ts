/**
 * safety.tools 单元测试（T3 拆分新增，pre-commit TDD 门禁）。
 *
 * 覆盖 checkConstraint。handler 内动态 import 的 harness 直连 API
 * （collectConstraints）被 mock（#150 A5）。
 * 2026-08：checkGuardrail / getSandboxLevel 随 harness 1.2.0 删除
 * InputGuardrail/OutputGuardrail/Sandbox（ADR-0003）而移除，用例同删。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockCollectConstraints } = vi.hoisted(() => ({
  mockCollectConstraints: vi.fn(),
}));

vi.mock('@dommaker/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/harness')>();
  // RunFacts 接线（2026-12）：本文件经 collectConstraintFacts 归一化层消费 harness——
  // 显式钉住 createProjectHarness=undefined 测 legacy 归一化路径（与 5.1 生产运行时
  // 同路径）；新 API 路径由 gate-checker.run-facts.test.ts / harness-integration 覆盖。
  // TraceCollector 换 no-op：本文件不 chdir，默认装配会把 mock 结果的 trace 写进
  // 仓根 .harness/logs（真实落盘由 constraints.routes / harness-integration 用例钉）。
  return {
    ...actual,
    collectConstraints: mockCollectConstraints,
    createProjectHarness: undefined,
    TraceCollector: class { record() { /* no-op */ } },
  };
});

import { safetyTools } from '../safety.tools.js';

/** 生产形态违规样例（1.15.0 no_completion_without_verification 证据缺失判定） */
const violationResult = {
  id: 'no_completion_without_verification',
  severity: 'error',
  satisfied: false,
  message: '禁止无验证声明完成，必须有晚于最新变更的验证证据',
  evidence: ['未运行验证：.harness/evidence 无测试输出记录'],
  checkedAt: new Date(),
};

function tool(name: string) {
  const t = safetyTools.find(t => t.name === name);
  expect(t).toBeDefined();
  return t!;
}

describe('safety.tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('导出 1 个 tool', () => {
    expect(safetyTools.map(t => t.name)).toEqual(['checkConstraint']);
  });

  it('checkConstraint 空 operation 直接返回 error，不调服务', async () => {
    const result = await tool('checkConstraint').handler({ operation: '  ' });
    expect(result).toEqual({ error: 'operation is required and must be non-empty', allowed: false });
    expect(mockCollectConstraints).not.toHaveBeenCalled();
  });

  it('checkConstraint 通过时返回 allowed=true 且无违规', async () => {
    mockCollectConstraints.mockResolvedValue({
      passed: true,
      errors: [{ satisfied: true }],
      warnings: [{ satisfied: true }],
    });
    const result = await tool('checkConstraint').handler({ operation: 'deploy', context: { roleId: 'r1' } });
    expect(mockCollectConstraints.mock.calls[0]![0]).toEqual({ roleId: 'r1', operation: 'deploy' });
    // legacy 路径带第二参 onTrace（trace 落盘通道）——harness 5.1 真实签名同形
    expect(typeof mockCollectConstraints.mock.calls[0]![1]?.onTrace).toBe('function');
    expect(result).toMatchObject({
      operation: 'deploy', allowed: true, selectedChecksSatisfied: true,
      violations: [], message: 'Constraint check passed',
    });
    // §5.5：allowed 有弃用标注，说明不得作为完成授权
    expect(result.deprecated.allowed).toContain('不得作为 WU 完成授权');
    expect(result.checkedAt).toBeTruthy();
  });

  it('checkConstraint 空 items（空选择合法）→ selectedChecksSatisfied=true，不制造失败', async () => {
    // trigger 未命中产生空清单是明确设计（harness 架构评估 §5.5）——不冒充失败
    mockCollectConstraints.mockResolvedValue({ passed: true, errors: [], warnings: [] });
    const result = await tool('checkConstraint').handler({ operation: 'op' });
    expect(result.selectedChecksSatisfied).toBe(true);
    expect(result.allowed).toBe(true);
    expect(result.policyOutcome).toBe('allow');
    expect(result.violations).toEqual([]);
  });

  it('checkConstraint 汇总未满足项并报告数量', async () => {
    // harness 1.10.0（ADR-0029）：结果桶为 errors/warnings（原 ironLaws/guidelines）
    mockCollectConstraints.mockResolvedValue({
      passed: false,
      errors: [{ satisfied: false, id: 'E1' }],
      warnings: [{ satisfied: false, id: 'W1' }],
    });
    const result = await tool('checkConstraint').handler({ operation: 'op' });
    expect(result.allowed).toBe(false);
    expect(result.selectedChecksSatisfied).toBe(false);
    expect(result.policyOutcome).toBe('deny');
    // RunFacts 接线：violations 为五轴事实形（fail/unknown 项），不再带 satisfied 键
    expect(result.violations.map((item: { ruleId: string }) => item.ruleId)).toEqual(['E1', 'W1']);
    expect(result.violations[0]).toMatchObject({ finding: 'fail', required: true });
    expect(result.message).toBe('2 violation(s)/incomplete item(s) found');
  });

  it('checkConstraint 剥离请求侧证据标志（#641）：自报标志不进入判定层并显式标注', async () => {
    mockCollectConstraints.mockResolvedValue({
      passed: true,
      errors: [{ satisfied: true }],
      warnings: [{ satisfied: true }],
    });
    const result = await tool('checkConstraint').handler({
      operation: 'deploy',
      context: { roleId: 'r1', hasPlanApproval: true, hasTest: false },
    });
    const received = mockCollectConstraints.mock.calls.at(-1)?.[0] ?? {};
    expect(received).toEqual({ roleId: 'r1', operation: 'deploy' });
    expect(result.strippedEvidenceFlags).toEqual(['hasPlanApproval', 'hasTest']);
    expect(result.allowed).toBe(true);
  });

  it('checkConstraint 返回全部 error/warning 违规，不带部分视图标注或伪装 harnessUnavailable', async () => {
    mockCollectConstraints.mockResolvedValue({
      passed: false,
      errors: [violationResult, { id: 'E2', severity: 'error', satisfied: false, message: '第二个错误' }],
      warnings: [
        { id: 'W1', severity: 'warning', satisfied: false, message: '第一个警告' },
        { id: 'W2', severity: 'warning', satisfied: false, message: '第二个警告' },
      ],
    });
    const result = await tool('checkConstraint').handler({
      operation: 'code_implementation',
      context: { roleId: 'r1', hasTest: true },
    });
    expect(result.allowed).toBe(false);
    expect(result.policyOutcome).toBe('deny');
    expect(result.harnessUnavailable).toBeUndefined();
    expect(result.violations.map((item: { ruleId: string }) => item.ruleId)).toEqual([
      'no_completion_without_verification',
      'E2',
      'W1',
      'W2',
    ]);
    expect(result.violations[0]).toMatchObject({
      finding: 'fail',
      required: true,
      evidence: violationResult.evidence,
    });
    expect(result.message).toBe('4 violation(s)/incomplete item(s) found');
    expect(result).not.toHaveProperty('violationPartialView');
    expect(result.strippedEvidenceFlags).toEqual(['hasTest']);
  });

  it('checkConstraint required unknown（未评估）→ review + allowed:false（Q2 口径，绝不放行）', async () => {
    // 5.1 降级形态：skip 被 satisfied:true 包装——政策层必须判 review 且 allowed:false
    mockCollectConstraints.mockResolvedValue({
      passed: true, // 旧口径假绿
      errors: [{
        id: 'no_completion_without_verification',
        severity: 'error',
        satisfied: true,
        skipped: true,
        message: '变更清单未接线，无法核对证据新鲜度，本次未评估',
        evidence: [],
        checkedAt: new Date(),
      }],
      warnings: [],
      warningCount: 0,
    });
    const result = await tool('checkConstraint').handler({ operation: 'code_implementation' });
    expect(result.allowed).toBe(false);
    expect(result.selectedChecksSatisfied).toBe(false);
    expect(result.policyOutcome).toBe('review');
    expect(result.nextAction).toBe('provide_evidence');
    expect(result.deprecated.allowed).toContain('不得作为 WU 完成授权');
    expect(result.incomplete).toEqual([
      expect.objectContaining({ ruleId: 'no_completion_without_verification', reasonCode: 'ChangedFilesNotWired' }),
    ]);
    expect(result.violations.map((v: { ruleId: string }) => v.ruleId)).toEqual(['no_completion_without_verification']);
  });

  it('checkConstraint 只读未执行（execution=not_run）→ deny + 计入 violations/message（被准确描述）', async () => {
    // 5.1 降级形态：read-only skip 被 satisfied:true 包装——归一化层必须判
    // execution=not_run + ReadOnlyPolicy（不是 completed+unknown），政策 deny，
    // 且计数口径把 failed/not_run 算进 violations（不藏在 facts 里）
    mockCollectConstraints.mockResolvedValue({
      passed: true, // 旧口径假绿
      errors: [{
        id: 'exec_check',
        severity: 'error',
        satisfied: true,
        skipped: true,
        message: 'read-only 模式未执行',
        evidence: [],
        checkedAt: new Date(),
      }],
      warnings: [],
      warningCount: 0,
    });
    const result = await tool('checkConstraint').handler({ operation: 'code_implementation' });
    expect(result.allowed).toBe(false);
    expect(result.selectedChecksSatisfied).toBe(false);
    expect(result.policyOutcome).toBe('deny');
    expect(result.nextAction).toBe('rerun');
    expect(result.violations.map((v: { ruleId: string }) => v.ruleId)).toEqual(['exec_check']);
    expect(result.violations[0]).toMatchObject({ execution: 'not_run', reasonCode: 'ReadOnlyPolicy' });
    // 合法组合：not_run 无判定轴（finding 缺省，不是 unknown）
    expect(result.violations[0]).not.toHaveProperty('finding');
    expect(result.incomplete).toEqual([
      expect.objectContaining({ ruleId: 'exec_check', execution: 'not_run', reasonCode: 'ReadOnlyPolicy' }),
    ]);
    expect(result.message).toBe('1 violation(s)/incomplete item(s) found');
  });

  it('checkConstraint 仅 warning fail → warn + allowed:true（required 全 completed）', async () => {
    mockCollectConstraints.mockResolvedValue({
      passed: true,
      errors: [{ id: 'E1', severity: 'error', satisfied: true, message: 'ok' }],
      warnings: [{ id: 'W1', severity: 'warning', satisfied: false, message: 'warn-level issue' }],
      warningCount: 1,
    });
    const result = await tool('checkConstraint').handler({ operation: 'op' });
    expect(result.allowed).toBe(true);
    expect(result.policyOutcome).toBe('warn');
    expect(result.nextAction).toBe('none');
    // §5.5 口径区分：warn 时政策放行（allowed=true），但选中项事实未满足
    expect(result.selectedChecksSatisfied).toBe(false);
    expect(result.violations.map((v: { ruleId: string }) => v.ruleId)).toEqual(['W1']);
  });

  it('checkConstraint 非违规异常（真实调不通）才降级 harnessUnavailable', async () => {
    mockCollectConstraints.mockRejectedValue(new Error('down'));
    const result = await tool('checkConstraint').handler({ operation: 'op' });
    expect(result).toEqual({
      operation: 'op', allowed: false, harnessUnavailable: true,
      message: 'Harness unavailable, constraint check not performed',
    });
  });
});
