/**
 * MCP Tools — 安全约束
 *
 * T3 拆分：自 tools.ts 原样提取（checkConstraint）。
 * #150 A5：SafetyService/constraintService facade 退役，handler 内直连 @dommaker/harness。
 * 2026-08：checkGuardrail / getSandboxLevel 随 harness 1.2.0 删除
 * InputGuardrail/OutputGuardrail/Sandbox（ADR-0003）而移除。
 * 2026-12 RunFacts 接线（Phase 0b）：checkConstraint 改经 collectConstraintFacts（source=mcp；
 * harness 6.x 直采事实报告 + v2 trace，<6 legacy 结果归一化 + v1 trace，>6 抛错待复核）+ 薄政策 Adapter
 * （constraint-policy）：required unknown→review+allowed:false、fail/failed/not_run→
 * deny+false、warning fail→warn（仅 warning fail 时可 allow），附机器可读 nextAction。
 * 2026-12 §5.5 收窄（harness 架构评估 2026-12-12-rewrite-architecture-and-studio-impact.md
 * Phase 1）：MCP 仅为声明范围内通用事实查询，不承担完成授权。新增
 * selectedChecksSatisfied（选中检查的事实满足口径，与 policy.allowed 的政策口径
 * 区分——warn 时 policy.allowed 可为 true 而 selectedChecksSatisfied 为 false）；
 * 旧 allowed 保留但弃用标注，完成路径禁止消费（仓内完成链本就不经 MCP，
 * 见 agent-loop completion-gates / wu-verification 直连受控验证）。
 */

import type { RegisteredTool } from './tool-registry.js';
import { sanitizeConstraintContext, downgradeAnnotation } from '../harness/index.js';
import { collectConstraintFacts } from '../harness/index.js';
import { evaluateConstraintPolicy } from '../harness/index.js';

// ─── 安全约束 ───

const checkConstraint: RegisteredTool = {
  name: 'checkConstraint',
  description: '检查操作是否违反安全约束（声明范围内通用事实查询）。allowed 已弃用，不得作为 WU 完成授权；看 selectedChecksSatisfied / facts / policyOutcome',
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
      // §5.5：选中检查的事实满足口径——只看事实，不含政策判断。
      // = 选中项中没有任何 fail/unknown/execution failed/not_run；空选择合法
      // （trigger 未命中产生空清单是明确设计），空 items ⇒ true，不制造失败。
      // 与 policy.allowed 的区分：warning fail 时 policy.allowed 可为 true（warn 放行），
      // 但该项事实未满足，selectedChecksSatisfied=false。
      const selectedChecksSatisfied = violations.length === 0;
      return {
        operation: input.operation,
        /**
         * @deprecated 2026-12 §5.5：仅为外部消费者兼容保留，语义不变（政策放行结论）。
         * 仅表示「在调用方声明的范围内，本次选中的检查经政策评估放行」，
         * 不得作为 WU 完成授权/完成许可证——完成授权只走有真实业务上下文的
         * 专用路径（agent-loop completion-gates / wu-verification 受控验证结果）。
         * 新消费方请使用 selectedChecksSatisfied + facts + policyOutcome。
         */
        allowed: policy.allowed,
        policyOutcome: policy.outcome,
        nextAction: policy.nextAction,
        selectedChecksSatisfied,
        deprecated: {
          allowed: 'allowed 已弃用：不得作为 WU 完成授权；新消费方使用 selectedChecksSatisfied。',
        },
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
