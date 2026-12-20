import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerRequirementChannelReadPort,
  requirementChannelReadPort,
  resetRequirementChannelReadPort,
} from '../requirement-channel-read-port.js';

afterEach(() => resetRequirementChannelReadPort());

describe('RequirementChannelReadPort', () => {
  it('只暴露归属解析所需 defaultPath，reset 后 fail-fast', async () => {
    const get = vi.fn().mockResolvedValue({ defaultPath: '/repo' });
    registerRequirementChannelReadPort({ get });

    await expect((await requirementChannelReadPort()).get('channel-1')).resolves.toEqual({ defaultPath: '/repo' });
    expect(get).toHaveBeenCalledWith('channel-1');
    resetRequirementChannelReadPort();
    await expect(requirementChannelReadPort()).rejects.toThrow('RequirementChannelReadPort 未注册');
  });
});
