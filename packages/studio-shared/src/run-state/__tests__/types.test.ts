import { describe, expect, it } from 'vitest';
import {
  RUN_STATE_SCHEMA_VERSION,
  RunStateConflictError,
  RunStateValidationError,
} from '../types';

describe('run-state types：schema 常量与错误语义', () => {
  it('RUN_STATE_SCHEMA_VERSION 为正整数文档版本', () => {
    expect(RUN_STATE_SCHEMA_VERSION).toBe(1);
    expect(Number.isSafeInteger(RUN_STATE_SCHEMA_VERSION)).toBe(true);
  });

  it('RunStateConflictError 保留 runId、reason 与 expected/actual（含 revision/assignmentId/updatedAt）', () => {
    const err = new RunStateConflictError(
      'run-1',
      'fencing',
      { assignmentId: 'att-1', revision: 3, updatedAt: '2026-12-11T00:00:00.000Z' },
      { assignmentId: null, revision: 4 },
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('RunStateConflictError');
    expect(err.runId).toBe('run-1');
    expect(err.reason).toBe('fencing');
    expect(err.expected).toEqual({ assignmentId: 'att-1', revision: 3, updatedAt: '2026-12-11T00:00:00.000Z' });
    expect(err.actual).toEqual({ assignmentId: null, revision: 4 });
    expect(err.message).toContain('fencing');
    expect(err.message).toContain('run-1');
  });

  it('RunStateValidationError 保留 filePath 并输出带路径的失败信息', () => {
    const err = new RunStateValidationError('/data/workunits/runs/run-1/state.json', 'corrupt JSON');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('RunStateValidationError');
    expect(err.filePath).toBe('/data/workunits/runs/run-1/state.json');
    expect(err.message).toBe('RunState validation failed (/data/workunits/runs/run-1/state.json): corrupt JSON');
  });
});
