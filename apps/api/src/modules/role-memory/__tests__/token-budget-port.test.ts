/**
 * M4 T4：role-memory→agent-loop 出口缝（token-budget-port.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * - 注册后 guardEnabled/resolveDailyBudget/getDailyUsage 原样委托注入实现
 * - 未注册：fail-open——按「守卫关闭」处理（guardEnabled=false → 不熔断）+ warn-once
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerRoleMemoryTokenBudgetPort,
  roleMemoryTokenBudgetPort,
} from '../token-budget-port';
import { logger } from '@dommaker/studio-shared/node';

describe('token-budget-port（M4 T4 出口缝）', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    registerRoleMemoryTokenBudgetPort(null);
    warn.mockRestore();
  });

  it('注册后三函数原样委托到注入实现（参数透传）', async () => {
    const port = {
      guardEnabled: vi.fn().mockReturnValue(true),
      resolveDailyBudget: vi.fn().mockReturnValue(1000),
      getDailyUsage: vi.fn().mockResolvedValue({ usedTokens: 600 }),
    };
    registerRoleMemoryTokenBudgetPort(port);

    expect(roleMemoryTokenBudgetPort().guardEnabled()).toBe(true);
    expect(port.guardEnabled).toHaveBeenCalledTimes(1);
    expect(roleMemoryTokenBudgetPort().resolveDailyBudget()).toBe(1000);
    expect(port.resolveDailyBudget).toHaveBeenCalledTimes(1);
    await expect(roleMemoryTokenBudgetPort().getDailyUsage({ eventsFile: '/tmp/e.jsonl', now: 42 }))
      .resolves.toEqual({ usedTokens: 600 });
    expect(port.getDailyUsage).toHaveBeenCalledWith({ eventsFile: '/tmp/e.jsonl', now: 42 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('未注册：fail-open 空实现（守卫关闭/预算 0/用量 0）+ warn-once', async () => {
    const port = roleMemoryTokenBudgetPort();
    expect(port.guardEnabled()).toBe(false);
    expect(port.resolveDailyBudget()).toBe(0);
    await expect(port.getDailyUsage({ eventsFile: '/tmp/e.jsonl' })).resolves.toEqual({ usedTokens: 0 });

    roleMemoryTokenBudgetPort();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('RoleMemoryTokenBudgetPort 未注册'));
  });
});
