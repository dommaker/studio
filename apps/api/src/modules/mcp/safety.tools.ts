/**
 * MCP Tools — 安全约束
 *
 * T3 拆分：自 tools.ts 原样提取（checkConstraint）。
 * #150 A5：SafetyService/constraintService facade 退役，handler 内直连 @dommaker/harness。
 * 2026-08：checkGuardrail / getSandboxLevel 随 harness 1.2.0 删除
 * InputGuardrail/OutputGuardrail/Sandbox（ADR-0003）而移除。
 * 2026-12 RunFacts 接线：checkConstraint 改经 collectConstraintFacts（source=mcp，
 * createProjectHarness 优先 / 5.1 legacy 归一化兜底）+ 薄政策 Adapter
 * （constraint-policy）：required unknown→review+allowed:false、fail/failed/not_run→
 * deny+false、warning fail→warn（仅 warning fail 时可 allow），附机器可读 nextAction。
 */

import type { RegisteredTool } from './tool-registry.js';
import { sanitizeConstraintContext, downgradeAnnotation } from '../harness/index.js';
import { collectConstraintFacts } from '../harness/index.js';
import { evaluateConstraintPolicy } from '../harness/index.js';

// ─── 安全约束 ───

const checkConstraint: RegisteredTool = {
  name: 'checkConstraint',
  description: '检查操作是否违反安全约束（Iron Laws + Guidelines）',
  inputSchema: {
    type: 'object',
    properties: {
      operation: { type: 'string', description: '要检查的操作描述' },
      context: { type: 'object', description: '操作上下文 (roleId, resource, action 等)' },
      constraintIds: { type: 'array', items: { type: 'string' }, description: '指定检查的约束 ID（可选，不传则全量检查）' },
    },
    required: ['operation'],
  },
  handler: async (input) => {
    if (!input.operation?.trim()) {
      return { error: 'operation is required and must be non-empty', allowed: false };
    }
    // #641：剥离调用方自报的证据标志（has*），依赖项由 harness 降级（5.1 skip /
    // 新 API unknown）——两种口径都不再放行（RunFacts 接线，2026-12）。
    const sanitized = sanitizeConstraintContext({ ...input.context, operation: input.operation });
    try {
      const facts = await collectConstraintFacts(sanitized.context, 'mcp');
      const policy = evaluateConstraintPolicy(facts);
      // 计数口径 = 全部非放行事实：查实违规（fail）+ 无法判定（unknown）+ 工具
      // 故障/未执行（execution failed/not_run）——failed/not_run 必须被准确描述，
      // 不藏在 facts 里（RunFacts 接线收尾修订）
      const violations = facts.items.filter(
        item =>
          item.finding === 'fail' ||
          item.finding === 'unknown' ||
          item.execution === 'failed' ||
          item.execution === 'not_run',
      );
      return {
        operation: input.operation,
        allowed: policy.allowed,
        policyOutcome: policy.outcome,
        nextAction: policy.nextAction,
        violations,
        incomplete: facts.incomplete,
        facts: facts.items,
        ...downgradeAnnotation(sanitized.strippedFlags),
        message: policy.allowed
          ? (policy.outcome === 'warn'
            ? `Constraint check passed with ${policy.reasons.length} warning(s)`
            : 'Constraint check passed')
          : `${violations.length} violation(s)/incomplete item(s) found`,
        checkedAt: new Date().toISOString(),
      };
    } catch {
      return {
        operation: input.operation,
        allowed: false,
        harnessUnavailable: true,
        message: 'Harness unavailable, constraint check not performed',
      };
    }
  },
};

export const safetyTools: RegisteredTool[] = [
  checkConstraint,
];
