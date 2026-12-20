import { describe, expect, it } from 'vitest';
import {
  registerTriggerAgentProfileReadPort,
  resetTriggerAgentProfileReadPort,
  triggerAgentProfileReadPort,
} from '../trigger-agent-profile-port.js';

describe('TriggerAgentProfileReadPort', () => {
  it('只暴露调用方局部 profile 投影，reset 后 fail-fast', async () => {
    const profiles = [{ id: 'agent-1', name: 'Agent', status: 'active' }];
    registerTriggerAgentProfileReadPort({ list: async () => profiles });
    await expect((await triggerAgentProfileReadPort()).list()).resolves.toBe(profiles);

    resetTriggerAgentProfileReadPort();
    await expect(triggerAgentProfileReadPort()).rejects.toThrow('TriggerAgentProfileReadPort 未注册');
  });
});
