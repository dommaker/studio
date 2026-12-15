import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileStore } from '@dommaker/studio-shared';
import { logger } from '@dommaker/studio-shared/node';
import { registerWorkUnitPorts, resetWorkUnitPorts, type WorkUnitPorts } from '../workunit-ports.js';
import { resolveWuRequiredChecks } from '../wu-required-checks.js';

describe('resolveWuRequiredChecks', () => {
  afterEach(() => {
    resetWorkUnitPorts();
    vi.restoreAllMocks();
  });

  it('经 projectRead 端口注入项目验证策略与 WU 类型覆盖', async () => {
    const resolveVerificationPolicy = vi.fn().mockResolvedValue({ checks: ['test'], byType: { bug: ['lint'] } });
    registerWorkUnitPorts({
      projectRead: { resolveVerificationPolicy } as unknown as WorkUnitPorts['projectRead'],
    });
    const fileStore = {} as FileStore;

    await expect(resolveWuRequiredChecks({ type: 'task', reqId: 'req-1', metadata: null }, fileStore)).resolves.toEqual(['test']);
    await expect(resolveWuRequiredChecks({ type: 'bug', metadata: null }, fileStore)).resolves.toEqual(['lint']);
    expect(resolveVerificationPolicy).toHaveBeenCalledWith({ reqId: 'req-1', metadata: null }, fileStore);
  });

  it('projectRead 端口未装配时告警并回退默认三项', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(resolveWuRequiredChecks({ type: 'task', metadata: null }, {} as FileStore)).resolves.toEqual(['test', 'typecheck', 'lint']);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
