import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@dommaker/studio-shared/node';
import { resolveRequiredChecks } from '../wu-verification-policy.js';

describe('wu-verification-policy', () => {
  afterEach(() => vi.restoreAllMocks());

  it('代码 WU 空 checks 告警并回退默认三项；非代码 WU 不自动附加检查', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(resolveRequiredChecks({ type: 'task' }, { checks: [] })).toEqual(['test', 'typecheck', 'lint']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(resolveRequiredChecks({ type: 'analysis' }, { checks: [] })).toEqual([]);
  });
});
