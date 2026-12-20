/**
 * audit-logs→agent-auditor 出口缝（M4 T8，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 audit-logs→agent-auditor 模块边。
 *
 * 依赖倒置：AuditorProposalSourcePort 接口与注册口在调用方（audit-logs 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）注入 agent-auditor 的 getAuditorReviewAdapter；
 * audit-logs 不再 import agent-auditor（proposal-source 自助注册兜底里原函数内动态 import
 * 随之退役）。其余四域兜底（skills/knowledge/memory/evolution）不在本票范围，保持原样。
 *
 * 未注册语义：warn 一次 + 跳过——缺失 kind 仍由 proposal-source 的 missing-kind warn 留痕
 * （不静默缺源），读面跳过该 kind。
 */
import { logger } from '../../utils/logger.js';

export interface AuditorProposalSourcePort {
  /** 触发 agent-auditor review adapter 自助注册（bootstrap 注入 getAuditorReviewAdapter） */
  ensureRegistered(): void;
}

let port: AuditorProposalSourcePort | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerAuditorProposalSourcePort(next: AuditorProposalSourcePort | null): void {
  port = next;
  warned = false;
}

/** proposal-source 自助注册兜底调用入口；未注册 → warn 一次 + 跳过 */
export function ensureAuditorAdapterRegistered(): void {
  if (!port) {
    if (!warned) {
      warned = true;
      logger.warn('[audit-logs] AuditorProposalSourcePort 未注册（bootstrap 装配期应注入 agent-auditor getAuditorReviewAdapter），auditor kind 跳过自助注册');
    }
    return;
  }
  port.ensureRegistered();
}
