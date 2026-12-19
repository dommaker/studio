import { describe, expect, it } from 'vitest';
import {
  agentDirectoryMaintenancePort,
  agentProfileReadPort,
  agentStateReadPort,
  registerAgentReadPorts,
  resetAgentReadPorts,
} from '../agent-read-ports.js';

describe('Agents read ports', () => {
  it('分别暴露 Profile/State/目录维护窄口，reset 后 fail-fast', async () => {
    const profile = { id: 'agent-1' };
    const state = { id: 'instance-1' };
    registerAgentReadPorts({
      profile: { get: async () => profile as never, list: async () => [profile as never] },
      state: { get: async () => state as never, list: async () => [state as never] },
      directoryMaintenance: { sweepEmptyAgentDirs: async () => ({ removed: 2 }) },
    });
    await expect((await agentProfileReadPort()).get('agent-1')).resolves.toBe(profile);
    await expect((await agentStateReadPort()).get('instance-1')).resolves.toBe(state);
    await expect((await agentDirectoryMaintenancePort()).sweepEmptyAgentDirs()).resolves.toEqual({ removed: 2 });

    resetAgentReadPorts();
    await expect(agentProfileReadPort()).rejects.toThrow('Agent profile port 未注册');
  });
});
