/**
 * M4 T8：audit-logs→agent-auditor 出口缝（auditor-source-port.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md M4 第八票）：
 * - 注册后 ensureRegistered 原样委托（proposal-source 自助注册兜底单点消费）
 * - 未注册：warn 一次 + 跳过（缺失 kind 仍由 proposal-source 的 missing-kind warn 留痕）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerAuditorProposalSourcePort, ensureAuditorAdapterRegistered } from '../auditor-source-port';
import { logger } from '@dommaker/studio-shared/node';

describe('auditor-source-port（M4 T8 出口缝）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    registerAuditorProposalSourcePort(null);
  });

  it('注册后 ensureRegistered 原样委托到注入实现', () => {
    const ensureRegistered = vi.fn();
    registerAuditorProposalSourcePort({ ensureRegistered });

    ensureAuditorAdapterRegistered();
    ensureAuditorAdapterRegistered();

    expect(ensureRegistered).toHaveBeenCalledTimes(2);
  });

  it('未注册：warn 一次 + 跳过（不抛）', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(() => ensureAuditorAdapterRegistered()).not.toThrow();
    expect(() => ensureAuditorAdapterRegistered()).not.toThrow();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('AuditorProposalSourcePort 未注册'));
    warn.mockRestore();
  });
});
