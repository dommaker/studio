/**
 * M4 T10：mcp→pmo 出口缝（pmo-service-port.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * - 注册后 create/list/get 原样委托注入的 pmo projectService 实现
 * - 未注册：throw fail-fast（tool handler 交互面绝不静默成空结果）+ warn-once
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerMcpPmoServicePort,
  mcpPmoServicePort,
} from '../pmo-service-port';
import { logger } from '@dommaker/studio-shared/node';

describe('pmo-service-port（M4 T10 出口缝）', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    registerMcpPmoServicePort(null);
    warn.mockRestore();
  });

  it('注册后 create/list/get 原样委托到注入实现（参数透传）', async () => {
    const port = {
      create: vi.fn().mockResolvedValue({ id: 'PMO-1', pmoNumber: 'PMO-1' }),
      list: vi.fn().mockResolvedValue([{ id: 'PMO-1' }]),
      get: vi.fn().mockResolvedValue({ id: 'PMO-1' }),
    };
    registerMcpPmoServicePort(port);

    await expect(mcpPmoServicePort().create({ title: 'T', description: 'D' })).resolves.toEqual({ id: 'PMO-1', pmoNumber: 'PMO-1' });
    expect(port.create).toHaveBeenCalledWith({ title: 'T', description: 'D' });

    await expect(mcpPmoServicePort().list({ status: 'active', limit: 10 })).resolves.toEqual([{ id: 'PMO-1' }]);
    expect(port.list).toHaveBeenCalledWith({ status: 'active', limit: 10 });

    await expect(mcpPmoServicePort().get('PMO-1')).resolves.toEqual({ id: 'PMO-1' });
    expect(port.get).toHaveBeenCalledWith('PMO-1');
  });

  it('未注册：throw fail-fast + warn-once（二次调用不重复告警）', () => {
    expect(() => mcpPmoServicePort()).toThrow(/McpPmoServicePort 未注册/);
    expect(() => mcpPmoServicePort()).toThrow(/McpPmoServicePort 未注册/);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('McpPmoServicePort 未注册'));
  });
});
