/**
 * GateCheckerService 结构化路径测试（RunFacts 接线，2026-12）。
 *
 * mock createProjectHarness（harness ≥6.0.0 形态）：runHarnessCheckpoint 优先走
 * validateCheckpoints 消费结构化 reasonCode——检查未执行/无法判定不再伪装 passed
 * （details.skipped 结构化标注，不再靠 message.includes('跳过') 文案匹配）；
 * canProceed（L1-L4/strictMode）留 studio 不受影响。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { mockValidateCheckpoints } = vi.hoisted(() => ({
  mockValidateCheckpoints: vi.fn(),
}));

vi.mock('@dommaker/harness', () => ({
  createProjectHarness: () => ({ validateCheckpoints: mockValidateCheckpoints }),
}));

import { gateCheckerService } from '../gate-checker.service.js';
import { changeHistoryService } from '../change-history.service.js';
import type { SpecContent, ChangeRecord } from '../types/change.types.js';

function saveChange(overrides: Partial<ChangeRecord> & { specId: string; newVersion: SpecContent }): ChangeRecord {
  const record: ChangeRecord = {
    level: 'L3',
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

function fact(over: Record<string, unknown>) {
  return {
    ruleId: 'gate-file_exists/file_exists',
    execution: 'completed',
    evidence: [],
    ...over,
  };
}

describe('GateCheckerService 结构化路径（ProjectHarness.validateCheckpoints）', () => {
  beforeEach(() => {
    changeHistoryService.clear();
    vi.clearAllMocks();
  });

  it('completed+pass → passed=true，details.skipped=false', async () => {
    mockValidateCheckpoints.mockResolvedValue({ items: [fact({ finding: 'pass' })] });
    const change = saveChange({ specId: 's1', newVersion: { metadata: { id: 's1', title: 't', status: 'draft' } } });
    const result = await gateCheckerService.validate({
      changeId: change.id,
      checkpoints: ['file_exists'],
      harnessConfigs: [{ type: 'file_exists', harness: { path: 'package.json' } }],
      strictMode: true,
    });
    expect(result.passed).toBe(true);
    expect(result.checks[0]).toMatchObject({ passed: true });
    expect(result.checks[0].details).toMatchObject({ skipped: false, execution: 'completed', finding: 'pass' });
  });

  it('finding=unknown（reasonCode）→ passed=false + skipped=true，summary 走结构化计数', async () => {
    mockValidateCheckpoints.mockResolvedValue({
      items: [fact({ finding: 'unknown', reasonCode: 'EvidenceMissing', evidence: ['证据不可得'] })],
    });
    const change = saveChange({ specId: 's2', newVersion: { metadata: { id: 's2', title: 't', status: 'draft' } } });
    const result = await gateCheckerService.validate({
      changeId: change.id,
      checkpoints: ['file_exists'],
      harnessConfigs: [{ type: 'file_exists', harness: { path: 'package.json' } }],
      strictMode: true,
    });
    expect(result.passed).toBe(false);
    expect(result.checks[0].passed).toBe(false);
    expect(result.checks[0].details).toMatchObject({
      skipped: true, finding: 'unknown', reasonCode: 'EvidenceMissing',
    });
    expect(result.checks[0].message).toContain('无法判定');
    expect(result.summary).toContain('1 个检查未执行');
    // canProceed 留 studio：L3 非通过 ⇒ false（政策放行不被事实层篡改）
    expect(result.canProceed).toBe(false);
  });

  it('execution=not_run（ReadOnlyPolicy）→ passed=false + skipped=true', async () => {
    mockValidateCheckpoints.mockResolvedValue({
      items: [fact({ execution: 'not_run', finding: undefined, reasonCode: 'ReadOnlyPolicy' })],
    });
    const change = saveChange({ specId: 's3', newVersion: { metadata: { id: 's3', title: 't', status: 'draft' } } });
    const result = await gateCheckerService.validate({
      changeId: change.id,
      checkpoints: ['file_exists'],
      harnessConfigs: [{ type: 'file_exists', harness: { path: 'package.json' } }],
      strictMode: true,
    });
    expect(result.checks[0]).toMatchObject({ passed: false });
    expect(result.checks[0].details).toMatchObject({ skipped: true, execution: 'not_run', reasonCode: 'ReadOnlyPolicy' });
  });

  it('查实 fail → passed=false + skipped=false（deny，非跳过）', async () => {
    mockValidateCheckpoints.mockResolvedValue({
      items: [fact({ finding: 'fail', reasonCode: undefined, evidence: ['文件缺失'] })],
    });
    const change = saveChange({ specId: 's4', newVersion: { metadata: { id: 's4', title: 't', status: 'draft' } } });
    const result = await gateCheckerService.validate({
      changeId: change.id,
      checkpoints: ['file_exists'],
      harnessConfigs: [{ type: 'file_exists', harness: { path: 'package.json' } }],
      strictMode: true,
    });
    expect(result.checks[0]).toMatchObject({ passed: false });
    expect(result.checks[0].details).toMatchObject({ skipped: false, finding: 'fail' });
    expect(result.summary).toContain('1 个检查未通过');
  });

  it('L1 放行政策不被事实层影响：unknown 时 canProceed 仍可为 true（canProceed 留 studio）', async () => {
    mockValidateCheckpoints.mockResolvedValue({
      items: [fact({ finding: 'unknown', reasonCode: 'EvidenceMissing' })],
    });
    const change = saveChange({
      specId: 's5',
      level: 'L1',
      newVersion: { metadata: { id: 's5', title: 't', status: 'draft' } },
    });
    const result = await gateCheckerService.validate({
      changeId: change.id,
      checkpoints: ['file_exists'],
      harnessConfigs: [{ type: 'file_exists', harness: { path: 'package.json' } }],
    });
    // passed=false（事实）但 L1 业务放行 true——原 CheckFact 不被改写
    expect(result.checks[0].passed).toBe(false);
    expect(result.canProceed).toBe(true);
  });

  it('validateCheckpoints 抛错 → passed=false，不冒报通过', async () => {
    mockValidateCheckpoints.mockRejectedValue(new Error('checkpoint down'));
    const change = saveChange({ specId: 's6', newVersion: { metadata: { id: 's6', title: 't', status: 'draft' } } });
    const result = await gateCheckerService.validate({
      changeId: change.id,
      checkpoints: ['file_exists'],
      harnessConfigs: [{ type: 'file_exists', harness: { path: 'package.json' } }],
      strictMode: true,
    });
    expect(result.checks[0]).toMatchObject({ passed: false });
    expect(result.checks[0].message).toContain('checkpoint down');
  });
});
