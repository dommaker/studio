import { describe, expect, it } from 'vitest';
import {
  distillAgentProfilePort,
  registerDistillAgentProfilePort,
  resetDistillAgentProfilePort,
} from '../agent-profile-port.js';

describe('DistillAgentProfilePort', () => {
  it('只暴露系统角色幂等维护，reset 后 fail-fast', async () => {
    registerDistillAgentProfilePort({ ensureStudioProfile: async () => ({ id: 'studio-1' }) });
    await expect((await distillAgentProfilePort()).ensureStudioProfile()).resolves.toEqual({ id: 'studio-1' });

    resetDistillAgentProfilePort();
    await expect(distillAgentProfilePort()).rejects.toThrow('DistillAgentProfilePort 未注册');
  });
});
