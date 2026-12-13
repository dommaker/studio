/**
 * GateCheckerService legacy 降级路径测试（RunFacts 接线收尾修订，2026-12）。
 *
 * mock 形态 = 5.1 生产运行时：无 createProjectHarness（probe 降级）、无
 * CheckpointValidator（getHarnessValidator 得 null → harness 不可用分支）。
 * 验收（终审问题 3）：
 * - harness 不可用时检查事实绝不伪装 passed：passed=false + details.skipped=true；
 * - canProceed 继续由 L1-L4/strictMode 独立决定：L1/L2 非严格可放行，L3/L4 与
 *   strictMode 不放行——放行结论与检查事实解耦。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@dommaker/harness', () => ({
  // 显式钉住两键为 undefined：probeHarnessExport 对 undefined 值按「缺新 API」降级，
  // getHarnessValidator 对 undefined 构造器得 null（与 5.1 真实运行时同形状）
  createProjectHarness: undefined,
  CheckpointValidator: undefined,
}));

import { gateCheckerService } from '../gate-checker.service.js';
import { changeHistoryService } from '../change-history.service.js';
import type { SpecContent, ChangeRecord } from '../types/change.types.js';

function saveChange(overrides: Partial<ChangeRecord> & { specId: string; newVersion: SpecContent }): ChangeRecord {
  const record: ChangeRecord = {
    level: 'L2',
    changeTypes: [],
    summary: '',
    status: 'auto_approved',
    submittedBy: 'user-001',
    submittedAt: new Date(),
    oldVersion: { metadata: { id: overrides.specId, title: '', status: 'draft' } },
    ...overrides,
    id: `mock-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  } as ChangeRecord;
  changeHistoryService.save(record);
  return record;
}

function validate(change: ChangeRecord, strictMode?: boolean) {
  return gateCheckerService.validate({
    changeId: change.id,
    checkpoints: ['file_exists'],
    harnessConfigs: [{ type: 'file_exists', harness: { path: 'package.json' } }],
    ...(strictMode !== undefined ? { strictMode } : {}),
  });
}

describe('GateCheckerService legacy 降级（harness 不可用，5.1 运行时形状）', () => {
  beforeEach(() => {
    changeHistoryService.clear();
  });

  it('L2 非严格：检查事实 passed=false+skipped=true（不伪装通过），canProceed 独立放行=true', async () => {
    const change = saveChange({ specId: 'l1', newVersion: { metadata: { id: 'l1', title: 't', status: 'draft' } } });
    const result = await validate(change);
    expect(result.passed).toBe(false);
    expect(result.checks[0]).toMatchObject({ passed: false });
    expect(result.checks[0].details).toMatchObject({ skipped: true, reason: 'harness_unavailable' });
    expect(result.summary).toContain('1 个检查未执行');
    // 放行由 L1-L4/strictMode 独立决定：L2 非严格不受 passed=false 拖累
    expect(result.canProceed).toBe(true);
  });

  it('L1：canProceed=true（政策放行），检查事实同样不伪装 passed', async () => {
    const change = saveChange({
      level: 'L1',
      specId: 'l2',
      newVersion: { metadata: { id: 'l2', title: 't', status: 'draft' } },
    });
    const result = await validate(change);
    expect(result.checks[0]).toMatchObject({ passed: false });
    expect(result.checks[0].details).toMatchObject({ skipped: true });
    expect(result.canProceed).toBe(true);
  });

  it('L3：harness 不可用不放行——canProceed=false，summary 走失败口径（非跳过）', async () => {
    const change = saveChange({
      level: 'L3',
      specId: 'l3',
      newVersion: { metadata: { id: 'l3', title: 't', status: 'draft' } },
    });
    const result = await validate(change);
    expect(result.passed).toBe(false);
    expect(result.checks[0]).toMatchObject({ passed: false });
    expect(result.checks[0].details).toMatchObject({ skipped: false, reason: 'harness_unavailable' });
    expect(result.canProceed).toBe(false);
    expect(result.summary).toContain('1 个检查未通过');
  });

  it('L2 strictMode：必须检查——passed=false+skipped=false，canProceed=false', async () => {
    const change = saveChange({ specId: 'l4', newVersion: { metadata: { id: 'l4', title: 't', status: 'draft' } } });
    const result = await validate(change, true);
    expect(result.checks[0]).toMatchObject({ passed: false });
    expect(result.checks[0].details).toMatchObject({ skipped: false, reason: 'harness_unavailable' });
    expect(result.canProceed).toBe(false);
    expect(result.summary).toContain('1 个检查未通过');
  });
});
