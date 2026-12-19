import { describe, expect, it } from 'vitest';
import {
  agentStateCleanupPort,
  registerAgentStateCleanupPort,
  resetAgentStateCleanupPort,
} from '../agent-state-cleanup-port.js';

describe('AgentStateCleanupPort', () => {
  it('只委托语义化 deleteState，reset 后 fail-fast', async () => {
    let deleted = '';
    registerAgentStateCleanupPort({ deleteState: async id => { deleted = id; } });
    await (await agentStateCleanupPort()).deleteState('agent-1');
    expect(deleted).toBe('agent-1');

    resetAgentStateCleanupPort();
    await expect(agentStateCleanupPort()).rejects.toThrow('AgentStateCleanupPort 未注册');
  });
});
