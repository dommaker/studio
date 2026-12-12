/**
 * pmo.tools 单元测试（T3 拆分新增，pre-commit TDD 门禁）。
 *
 * 覆盖 createProject / listProjects / getProjectStatus 三个 tool 的
 * schema 与 handler（M4 T10 起 projectService 经 caller-owned 出口缝装配注入，
 * 原动态 import 躲循环临时招退役）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockCreate = vi.fn();
const mockList = vi.fn();
const mockGet = vi.fn();

import { pmoTools } from '../pmo.tools.js';
import { registerMcpPmoServicePort } from '../pmo-service-port.js';

function tool(name: string) {
  const t = pmoTools.find(t => t.name === name);
  expect(t).toBeDefined();
  return t!;
}

describe('pmo.tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerMcpPmoServicePort({ create: mockCreate, list: mockList, get: mockGet });
  });

  afterEach(() => {
    registerMcpPmoServicePort(null);
  });

  it('导出 3 个 tool，注册顺序不变', () => {
    expect(pmoTools.map(t => t.name)).toEqual(['createProject', 'listProjects', 'getProjectStatus']);
  });

  it('createProject 调用 projectService.create 并返回 { projectId, pmoNumber }', async () => {
    mockCreate.mockResolvedValue({ id: 'p1', pmoNumber: 'PMO-001' });
    const result = await tool('createProject').handler({
      title: 'T', description: 'D', requirement: 'R',
    });
    expect(mockCreate).toHaveBeenCalledWith({ title: 'T', description: 'D', requirement: 'R' });
    expect(result).toEqual({ projectId: 'p1', pmoNumber: 'PMO-001' });
    expect(tool('createProject').inputSchema.required).toEqual(['title']);
  });

  it('listProjects 默认 limit=50 并返回 total', async () => {
    mockList.mockResolvedValue([{ id: 'p1' }, { id: 'p2' }]);
    const result = await tool('listProjects').handler({});
    expect(mockList).toHaveBeenCalledWith({ status: undefined, limit: 50 });
    expect(result).toEqual({ projects: [{ id: 'p1' }, { id: 'p2' }], total: 2 });
  });

  it('listProjects 透传 status/limit', async () => {
    mockList.mockResolvedValue([]);
    await tool('listProjects').handler({ status: 'active', limit: 5 });
    expect(mockList).toHaveBeenCalledWith({ status: 'active', limit: 5 });
  });

  it('getProjectStatus 返回项目；不存在时抛 Project not found', async () => {
    mockGet.mockResolvedValue({ id: 'p1', status: 'active' });
    expect(await tool('getProjectStatus').handler({ projectId: 'p1' })).toEqual({ id: 'p1', status: 'active' });

    mockGet.mockResolvedValue(null);
    await expect(tool('getProjectStatus').handler({ projectId: 'x' })).rejects.toThrow('Project not found');
    expect(tool('getProjectStatus').inputSchema.required).toEqual(['projectId']);
  });

  it('M4 T10：port 未注册 → 三个 tool 均抛装配缺失错误（fail-fast，不静默）', async () => {
    registerMcpPmoServicePort(null);
    const msg = /McpPmoServicePort 未注册/;

    await expect(tool('createProject').handler({ title: 'T' })).rejects.toThrow(msg);
    await expect(tool('listProjects').handler({})).rejects.toThrow(msg);
    await expect(tool('getProjectStatus').handler({ projectId: 'p1' })).rejects.toThrow(msg);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
