import { describe, expect, it } from 'vitest';
import {
  agentStateWritePort,
  registerAgentStateWritePort,
  resetAgentStateWritePort,
} from '../agent-state-write-port.js';

describe('AgentStateWritePort', () => {
  it('委托 caller-owned create/update，reset 后未装配 fail-fast', async () => {
    const calls: unknown[] = [];
    registerAgentStateWritePort({
      createState: async (...args) => { calls.push(args); },
      updateState: async (...args) => { calls.push(args); },
    });
    const state = { id: 'instance-1' } as never;
    await (await agentStateWritePort()).createState('agent-1', state);
    await (await agentStateWritePort()).updateState('agent-1', { status: 'idle' });
    expect(calls).toEqual([['agent-1', state], ['agent-1', { status: 'idle' }]]);

    resetAgentStateWritePort();
    await expect(agentStateWritePort()).rejects.toThrow('AgentStateWritePort 未注册');
  });
});
