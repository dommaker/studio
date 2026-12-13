/**
 * constraint-views — evolution 约束读取侧的逻辑视图接线（RunFacts 采用，2026-12）。
 *
 * 评估文档 §6.3/§8.9：登记名册（catalog）与可执行策略（executable）是两个视图——
 * - 进化/治理扫描读 catalog（gate/workflow/discipline 全量）：只读 executable 会让
 *   discipline 从进化视野消失；
 * - 规则知识扫描等执行面读 executable（仅 gate 通道）：把登记条目误算为已自动阻断。
 *
 * 运行时探测 readConstraintCatalog / getExecutablePolicy（harness ≥6.0.0 未发布）；
 * 缺新 API（当前 5.1）安全降级 getEffectiveConstraints（其含 discipline 登记条目，
 * catalog 语义等价）。写操作（constraints.yml 追加/改）不在本文件——遵守 #646
 * 所有权裁定，仍由 constraint-adapter 直写应用仓正本 + 复读验证。
 */

import { probeHarnessExport } from '../harness/index.js';

/** 约束视图条目（消费方只依赖这些字段；rule/message 仅 catalog 视图携带） */
export interface ConstraintViewEntry {
  id: string;
  channel: string;
  severity: string;
  rule?: string;
  message?: string;
}

/** catalog 视图全量条目（含 discipline——进化视野不消失；5.1 降级等价口径） */
export async function readConstraintCatalogEntries(repoRoot: string): Promise<ConstraintViewEntry[]> {
  const harness = await import('@dommaker/harness');
  const readConstraintCatalog = probeHarnessExport<
    (target: unknown) => {
      entries: Array<{ id: string; channel?: string; severity: string; rule?: string; message?: string }>;
    }
  >(harness, 'readConstraintCatalog');
  if (typeof readConstraintCatalog === 'function') {
    return readConstraintCatalog(repoRoot).entries.map(e => ({
      id: e.id,
      channel: e.channel ?? 'gate',
      severity: e.severity,
      ...(e.rule !== undefined ? { rule: e.rule } : {}),
      ...(e.message !== undefined ? { message: e.message } : {}),
    }));
  }
  return harness.getEffectiveConstraints(repoRoot).map(c => ({
    id: c.id,
    channel: c.channel ?? 'gate',
    severity: c.severity,
    ...(c.rule !== undefined ? { rule: c.rule } : {}),
    ...(c.message !== undefined ? { message: c.message } : {}),
  }));
}

/** executable 视图（仅 gate 通道可执行策略；5.1 降级按 channel 过滤等价口径） */
export async function readExecutableConstraintEntries(repoRoot: string): Promise<ConstraintViewEntry[]> {
  const harness = await import('@dommaker/harness');
  const getExecutablePolicy = probeHarnessExport<
    (target: unknown) => {
      constraints: Record<string, { id: string; channel?: string; severity: string }>;
    }
  >(harness, 'getExecutablePolicy');
  if (typeof getExecutablePolicy === 'function') {
    return Object.values(getExecutablePolicy(repoRoot).constraints).map(c => ({
      id: c.id,
      channel: c.channel ?? 'gate',
      severity: c.severity,
    }));
  }
  return harness.getEffectiveConstraints(repoRoot)
    .filter(c => (c.channel ?? 'gate') === 'gate')
    .map(c => ({ id: c.id, channel: c.channel ?? 'gate', severity: c.severity }));
}
