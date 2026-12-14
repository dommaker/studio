import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetEffectiveConstraints } = vi.hoisted(() => ({
  mockGetEffectiveConstraints: vi.fn(),
}));

vi.mock('@dommaker/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/harness')>();
  return {
    ...actual,
    getEffectiveConstraints: mockGetEffectiveConstraints,
  };
});

import {
  readConstraintCatalogEntries,
  readExecutableConstraintEntries,
} from '../constraint-views.js';

const CONSTRAINTS = [
  { id: 'g1', channel: 'gate', severity: 'error', rule: 'gate rule', message: 'gm' },
  { id: 'w1', channel: 'workflow', severity: 'warning', rule: 'wf rule', message: 'wm' },
  { id: 'd1', channel: 'discipline', severity: 'warning', rule: '纪律条款', message: 'dm' },
];

describe('constraint-views（catalog / executable 双视图）', () => {
  beforeEach(() => {
    mockGetEffectiveConstraints.mockReset();
    mockGetEffectiveConstraints.mockReturnValue(CONSTRAINTS);
  });

  it('catalog 全量含 discipline（进化视野不消失），rule/message 透传', async () => {
    const entries = await readConstraintCatalogEntries('/repo');
    expect(mockGetEffectiveConstraints).toHaveBeenCalledWith('/repo');
    expect(entries).toEqual(CONSTRAINTS);
  });

  it('executable 仅 gate 通道（登记≠可执行，不混淆）', async () => {
    const entries = await readExecutableConstraintEntries('/repo');
    expect(entries).toEqual([
      { id: 'g1', channel: 'gate', severity: 'error' },
    ]);
  });

  it('坏实现防御：catalog 返回 undefined 时 fail-fast 抛错（损坏≠缺失），不静默给空清单', async () => {
    mockGetEffectiveConstraints.mockReturnValue(undefined as never);
    await expect(readConstraintCatalogEntries('/repo')).rejects.toThrow();
  });

  it('缺省 channel 按 gate 处理', async () => {
    mockGetEffectiveConstraints.mockReturnValue([
      { id: 'legacy', severity: 'error', rule: 'legacy rule' },
    ]);
    await expect(readConstraintCatalogEntries('/repo')).resolves.toEqual([
      { id: 'legacy', channel: 'gate', severity: 'error', rule: 'legacy rule' },
    ]);
    await expect(readExecutableConstraintEntries('/repo')).resolves.toEqual([
      { id: 'legacy', channel: 'gate', severity: 'error' },
    ]);
  });
});
