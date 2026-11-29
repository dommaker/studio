import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerRequirementReadPort,
  requirementReadPort,
  resetRequirementReadPort,
} from '../requirement-read-port.js';

afterEach(() => resetRequirementReadPort());

describe('RequirementReadPort', () => {
  it('未装配时 fail-fast，不直接获取域 store', async () => {
    resetRequirementReadPort();
    await expect(requirementReadPort()).rejects.toThrow('RequirementReadPort 未注册');
  });

  it('消费方只经已注册的窄读口列表读取', async () => {
    const requirement = { id: 'REQ-0001', projectId: 'proj-1' };
    const list = vi.fn().mockResolvedValue([requirement]);
    registerRequirementReadPort({ list });

    await expect((await requirementReadPort()).list()).resolves.toEqual([requirement]);
    expect(list).toHaveBeenCalledOnce();
  });
});
