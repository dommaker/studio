/**
 * role-memory→agent-loop 出口缝（M4 T4，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 role-memory→agent-loop 模块边。
 *
 * 依赖倒置：RoleMemoryTokenBudgetPort 接口与注册口在调用方（role-memory 本模块），
 * bootstrap/module-sinks.ts 装配期注入 agent-loop daily-token-budget 三函数；
 * role-memory 不再 import agent-loop（原 isBudgetExhausted 函数内动态 import 躲循环
 * 的临时招随之退役）。
 *
 * 未注册语义：warn 一次 + 按「守卫关闭」处理（guardEnabled=false → 不熔断）——
 * 每日 token 预算熔断是防御性守卫，装配缺失不应阻断记忆提取主链路（fail-open）。
 */
import { logger } from '@dommaker/studio-shared/node';

export interface RoleMemoryTokenBudgetPort {
  guardEnabled(): boolean;
  resolveDailyBudget(): number;
  getDailyUsage(opts: { eventsFile: string; now?: number }): Promise<{ usedTokens: number }>;
}

let port: RoleMemoryTokenBudgetPort | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerRoleMemoryTokenBudgetPort(next: RoleMemoryTokenBudgetPort | null): void {
  port = next;
  warned = false;
}

/** 未注册时的 fail-open 空实现：守卫关闭 → isBudgetExhausted 恒 false */
const DISABLED: RoleMemoryTokenBudgetPort = {
  guardEnabled: () => false,
  resolveDailyBudget: () => 0,
  getDailyUsage: async () => ({ usedTokens: 0 }),
};

export function roleMemoryTokenBudgetPort(): RoleMemoryTokenBudgetPort {
  if (!port) {
    if (!warned) {
      warned = true;
      logger.warn('[role-memory] RoleMemoryTokenBudgetPort 未注册（bootstrap 装配期应注入 agent-loop daily-token-budget），预算守卫按关闭处理（fail-open）');
    }
    return DISABLED;
  }
  return port;
}
