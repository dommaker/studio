/**
 * constraint-views — evolution 约束读取侧的逻辑视图接线。
 *
 * - catalog：登记名册全量（gate/workflow/discipline），供进化与治理扫描。
 * - executable：仅 gate 通道的可执行策略，避免把登记条目误算为自动阻断。
 *
 * 当前支持 @dommaker/harness 5.1，两个视图统一从 getEffectiveConstraints 派生。
 * 写操作仍归 constraint-adapter，不在本文件。
 */

/** 约束视图条目（消费方只依赖这些字段；rule/message 仅 catalog 视图携带） */
export interface ConstraintViewEntry {
  id: string;
  channel: string;
  severity: string;
  rule?: string;
  message?: string;
}

/** catalog 视图全量条目（含 discipline——进化视野不消失） */
export async function readConstraintCatalogEntries(repoRoot: string): Promise<ConstraintViewEntry[]> {
  const harness = await import('@dommaker/harness');
  return harness.getEffectiveConstraints(repoRoot).map(c => ({
    id: c.id,
    channel: c.channel ?? 'gate',
    severity: c.severity,
    ...(c.rule !== undefined ? { rule: c.rule } : {}),
    ...(c.message !== undefined ? { message: c.message } : {}),
  }));
}

/** executable 视图（仅 gate 通道可执行策略） */
export async function readExecutableConstraintEntries(repoRoot: string): Promise<ConstraintViewEntry[]> {
  const harness = await import('@dommaker/harness');
  return harness.getEffectiveConstraints(repoRoot)
    .filter(c => (c.channel ?? 'gate') === 'gate')
    .map(c => ({ id: c.id, channel: c.channel ?? 'gate', severity: c.severity }));
}
