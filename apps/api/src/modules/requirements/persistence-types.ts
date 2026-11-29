// Requirement（REQ 需求编号体系, vision §5.3）
// Requirement 是 WorkUnit 的父实体：一个需求 = 一组 WorkUnit。
// 编号 REQ-<递增序号> 在频道首次 @mention 派发时自动分配，也可手动创建。

export type RequirementStatus = 'open' | 'in-progress' | 'done' | 'archived';

export interface RequirementData {
  id: string;                 // REQ-<zero-padded seq>，如 REQ-0042
  seq: number;                // 递增序号（flock 原子分配）
  title: string;
  status: RequirementStatus;
  channelId?: string | null;  // 来源频道（可选 — 手动创建可无）
  createdAt: string;          // ISO 8601
  createdBy: string;          // 创建来源：mention | convert | manual | api
  docs?: string[];            // 关联文档（需求文档 / SDD 路径）
  description?: string;
}

export interface RequirementFilter {
  status?: string;
  channelId?: string;
}

/**
 * REQ 需求编号格式化（vision §5.3）：seq → `REQ-<zero-padded>`（至少 4 位）。
 * formatRequirementId(42) === 'REQ-0042'
 */
export function formatRequirementId(seq: number): string {
  return `REQ-${String(seq).padStart(4, '0')}`;
}
