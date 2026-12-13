/**
 * constraint-views 单元测试（RunFacts 接线，2026-12）。
 *
 * 双视图语义（架构评估 §6.3/§8.9）：
 * - catalog 视图全量（含 discipline）——只读 executable 会让 discipline 从进化视野消失；
 * - executable 视图仅 gate 通道；
 * - 5.1 降级 getEffectiveConstraints 等价口径；mock 新 API 形态验证探测与映射。
 */
import { describe, it, expect, vi } from 'vitest';

const { mockReadConstraintCatalog, mockGetExecutablePolicy } = vi.hoisted(() => ({
  mockReadConstraintCatalog: vi.fn(),
  mockGetExecutablePolicy: vi.fn(),
}));

vi.mock('@dommaker/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/harness')>();
  return {
    ...actual,
    readConstraintCatalog: mockReadConstraintCatalog,
    getExecutablePolicy: mockGetExecutablePolicy,
    // 5.1 降级探测：collectConstraints 等保留 actual
  };
});

import {
  readConstraintCatalogEntries,
  readExecutableConstraintEntries,
} from '../constraint-views.js';

const CATALOG = {
  projectPath: '/repo',
  entries: [
    { id: 'g1', channel: 'gate', severity: 'error', rule: 'gate rule', message: 'gm' },
    { id: 'w1', channel: 'workflow', severity: 'warning', rule: 'wf rule', message: 'wm' },
    { id: 'd1', channel: 'discipline', severity: 'warning', rule: '纪律条款', message: 'dm' },
  ],
  channels: { gate: [], workflow: [], discipline: [] },
  unknownIds: [],
};

describe('constraint-views（catalog / executable 双视图）', () => {
  it('新 API：catalog 全量含 discipline（进化视野不消失），rule/message 透传', async () => {
    mockReadConstraintCatalog.mockReturnValue(CATALOG);
    const entries = await readConstraintCatalogEntries('/repo');
    expect(mockReadConstraintCatalog).toHaveBeenCalledWith('/repo');
    expect(entries.map(e => e.id)).toEqual(['g1', 'w1', 'd1']);
    expect(entries.find(e => e.id === 'd1')).toMatchObject({ channel: 'discipline', rule: '纪律条款' });
  });

  it('新 API：executable 仅 gate 通道（登记≠可执行，不混淆）', async () => {
    mockGetExecutablePolicy.mockReturnValue({
      projectPath: '/repo',
      constraints: { g1: CATALOG.entries[0] },
      merged: {},
      policyHash: 'ph',
    });
    const entries = await readExecutableConstraintEntries('/repo');
    expect(entries.map(e => e.id)).toEqual(['g1']);
  });

  it('坏实现防御：catalog 返回 undefined 时 fail-fast 抛错（损坏≠缺失），不静默给空清单', async () => {
    mockReadConstraintCatalog.mockReturnValue(undefined as never);
    await expect(readConstraintCatalogEntries('/repo')).rejects.toThrow();
  });

  it('登记条目不会被 executable 视图误算为可执行（双视图消费方各自选择）', async () => {
    mockReadConstraintCatalog.mockReturnValue(CATALOG);
    mockGetExecutablePolicy.mockReturnValue({
      projectPath: '/repo',
      constraints: { g1: CATALOG.entries[0] },
      merged: {},
      policyHash: 'ph',
    });
    const catalog = await readConstraintCatalogEntries('/repo');
    const executable = await readExecutableConstraintEntries('/repo');
    expect(catalog.length).toBe(3);
    expect(executable.length).toBe(1);
    expect(executable.every(e => e.channel === 'gate')).toBe(true);
  });
});
