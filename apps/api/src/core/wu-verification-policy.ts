import { logger } from '@dommaker/studio-shared/node';
import type { HostCheckName } from './host-execution-policy.js';
import { CODE_WORKTREE_TYPES, DEFAULT_REQUIRED_CHECKS, type VerifyUnavailable } from './wu-verification.js';

export const HOST_CHECK_NAMES: readonly HostCheckName[] = ['test', 'typecheck', 'lint'];

export interface VerificationPolicyDeclaration {
  checks?: HostCheckName[];
  byType?: Record<string, HostCheckName[]>;
}

export type VerificationReconciliationStatus = 'passed' | 'not_run' | 'unavailable' | 'failed';

export interface VerificationReconciliation {
  status: VerificationReconciliationStatus;
  required: HostCheckName[];
  ran: HostCheckName[];
  missing: HostCheckName[];
  unavailable: HostCheckName[];
  failed?: { command: HostCheckName; tail: string };
  reason?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHostCheckName(value: unknown): value is HostCheckName {
  return (HOST_CHECK_NAMES as readonly unknown[]).includes(value);
}

function sanitizeChecks(value: unknown, field: string): HostCheckName[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.length > 0 && value.every(isHostCheckName)) {
    return [...new Set(value)];
  }
  logger.warn('[WuVerificationPolicy] invalid verificationPolicy check list; falling back to default checks', {
    field, value,
  });
  return undefined;
}

/** 代码 WU 默认要求 test/typecheck/lint；项目 checks 子集与项目 byType（WU 类型）覆盖。仅接受非空检查名数组，空/坏声明告警并回退默认三项。 */
export function resolveRequiredChecks(
  wu: { type: string },
  projectPolicy?: unknown,
): HostCheckName[] {
  if (!CODE_WORKTREE_TYPES.has(wu.type)) return [];
  if (projectPolicy === undefined || projectPolicy === null) return [...DEFAULT_REQUIRED_CHECKS];
  if (!isPlainRecord(projectPolicy)) {
    logger.warn('[WuVerificationPolicy] verificationPolicy must be an object; falling back to default checks', {
      value: projectPolicy,
    });
    return [...DEFAULT_REQUIRED_CHECKS];
  }
  const checks = sanitizeChecks(projectPolicy.checks, 'checks');
  const byType: Record<string, HostCheckName[]> = {};
  if (projectPolicy.byType !== undefined) {
    if (isPlainRecord(projectPolicy.byType)) {
      for (const [wuType, raw] of Object.entries(projectPolicy.byType)) {
        const sanitized = sanitizeChecks(raw, `byType.${wuType}`);
        if (sanitized) byType[wuType] = sanitized;
      }
    } else {
      logger.warn('[WuVerificationPolicy] verificationPolicy.byType must be an object; ignoring byType', {
        value: projectPolicy.byType,
      });
    }
  }
  return [...(byType[wu.type] ?? checks ?? DEFAULT_REQUIRED_CHECKS)];
}

export function reconcileWuVerification(input: {
  required: readonly HostCheckName[];
  ran?: readonly string[];
  missing?: readonly HostCheckName[];
  unavailable?: VerifyUnavailable | null;
  failure?: { command: HostCheckName; tail: string } | null;
}): VerificationReconciliation {
  const required = [...input.required];
  const ran = (input.ran ?? []).filter(isHostCheckName);
  const hasRun = (check: HostCheckName) => ran.includes(check);

  if (input.unavailable) {
    const blocked = new Set(input.unavailable.checks);
    return {
      status: 'unavailable',
      required,
      ran,
      missing: required.filter(check => !hasRun(check) && !blocked.has(check)),
      unavailable: required.filter(check => !hasRun(check) && blocked.has(check)),
      reason: input.unavailable.reason,
    };
  }
  if (input.failure) {
    return {
      status: 'failed',
      required,
      ran,
      missing: required.filter(check => !hasRun(check) && check !== input.failure!.command),
      unavailable: [],
      failed: input.failure,
    };
  }
  const missing = required.filter(check => !hasRun(check));
  return {
    status: missing.length > 0 ? 'not_run' : 'passed',
    required,
    ran,
    missing,
    unavailable: [],
  };
}

export function describeVerificationGap(result: VerificationReconciliation): string {
  if (result.status === 'failed' && result.failed) {
    return `失败命令: ${result.failed.command}\n输出尾部:\n${result.failed.tail}`;
  }
  if (result.status === 'unavailable') {
    const lines = [
      `不可用检查: ${result.unavailable.join('、') || result.required.join('、')}`,
      `原因: ${result.reason ?? '配置或执行环境不可用'}`,
    ];
    if (result.missing.length > 0) lines.push(`缺脚本/未执行检查: ${result.missing.join('、')}`);
    return lines.join('\n');
  }
  return `缺脚本/未执行检查: ${result.missing.join('、')}（请在 package.json scripts 中启用或调整项目验证政策）`;
}
