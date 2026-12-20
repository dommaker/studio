// Evolution（E1 约束进化, vision §6 / docs/plans/2026-07-flywheel-repair.md §4）
//
// 约束进化提案：signals（traces/模式挖掘）→ 提案 → 人在频道/API 审核 → 生效。
// 存储复制 Requirement 模式：`~/.studio/data/evolution/EP-0042.json` + flock 序号。

export type EvolutionTargetType = 'iron-law' | 'guideline' | 'prompt-template' | 'role-preset';
/** stale：pending/approved 超期未审（TTL，#602 D2）惰性转 stale，不再阻塞同目标新提案 */
export type EvolutionProposalStatus = 'pending' | 'approved' | 'rejected' | 'applied' | 'stale';

export interface EvolutionMetricSnapshot {
  sampleCount: number;
  failureCount: number;
  failureRate: number;
}

/** 生效后观察与裁决记录；备份位置只用于本提案的恢复，不是第二份配置真源。 */
export interface EvolutionObservation {
  targetPath: string;
  backupPath: string | null;
  targetRevision: string;
  beforeContentHash: string | null;
  afterContentHash: string;
  startedAt: string;
  endsAt: string;
  windowHours: number;
  beforeMetrics: EvolutionMetricSnapshot;
  afterMetrics?: EvolutionMetricSnapshot;
  decision?: 'keep' | 'rollback';
  decidedAt?: string;
  decisionReason?: string;
  restoredAt?: string;
  /** rollback 裁决已产生但恢复失败（如目标第三方漂移）时保留错误，不阻断其他提案。 */
  rollbackError?: string;
  knowledgeEntryIds?: string[];
  profileSnapshots?: Array<{ id: string; persona?: string }>;
}

export interface EvolutionProposalData {
  id: string;                 // EP-<zero-padded seq>，如 EP-0042
  seq: number;                // 递增序号（flock 原子分配）
  targetType: EvolutionTargetType;
  /** 显式选择的生效仓库；历史提案缺失时禁止生效，不回退进程工作目录。 */
  targetRepo?: string;
  targetId: string;           // 约束 id | prompt templateId | role 名（.agents/roles/<name>.yaml）
  /** role-preset 默认只改未来 profile 使用的预设；只有显式点名并经审批才更新既有档案。 */
  targetProfileIds?: string[];
  action: 'add' | 'amend';    // add=新增条目（或 shadow 覆盖内置约束）；amend=修改既有条目
  /** 仅 iron-law/guideline：变更种类，收敛到 config.yml 装得下的唯二动作（M3.2，
   *  docs/plans/2026-09-flywheel-e1-remediation.md）——retire=退役（enabled:false +
   *  retired 墓碑 + 知识条目，走 harness constraints retire）；disable=临时停用
   *  （enabled:false 无墓碑）。message/exception/new-entry 无生效落点已删除（harness
   *  1.10.0 ADR-0029 关停文本注入层、ADR-0005 删例外机制），存量历史提案落笔前拒绝。 */
  constraintChange?: 'retire' | 'disable';
  currentText: string;        // 当前文本（add 时可为空串）
  proposedText: string;       // 提案文本（message/模板/persona 全量替换内容）
  rationale: string;          // 理由（含预期效果）
  evidence: {                 // 证据（事件计数/样例）
    windowHours: number;
    eventCounts: Record<string, number>;
    samples?: string[];
  };
  status: EvolutionProposalStatus;
  // 历史数据可能含 'harness-autoEvolve'（0.17.0 已删除 autoEvolve，ADR-0001 决策 8），
  // 该值仅为兼容存量记录保留，新提案不再产生此 source。
  source: string;             // 'harness-autoEvolve' | 'heuristic:prompt-failure' | 'heuristic:role-failure'
  createdAt: string;          // ISO 8601
  decidedBy?: string | null;  // 'channel' | 'api:<user>' 等
  decidedAt?: string | null;
  appliedAt?: string | null;
  observation?: EvolutionObservation;
  rejectReason?: string | null;
  staledAt?: string | null;   // 超期未审转 stale 的时间（#602 D2）
}

export interface EvolutionProposalFilter {
  status?: string;
  targetType?: string;
}

/**
 * E1 约束进化提案编号格式化（vision §6）：seq → `EP-<zero-padded>`（至少 4 位）。
 * formatEvolutionId(42) === 'EP-0042'
 */
export function formatEvolutionId(seq: number): string {
  return `EP-${String(seq).padStart(4, '0')}`;
}
