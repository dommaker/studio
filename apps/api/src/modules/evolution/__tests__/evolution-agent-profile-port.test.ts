import { describe, expect, it } from 'vitest';
import {
  evolutionAgentProfilePort,
  registerEvolutionAgentProfilePort,
  resetEvolutionAgentProfilePort,
} from '../evolution-agent-profile-port.js';

describe('EvolutionAgentProfilePort', () => {
  it('保留 persona 读取/写入与 undefined 清空语义，reset 后 fail-fast', async () => {
    const calls: unknown[] = [];
    registerEvolutionAgentProfilePort({
      getPersona: async () => ({ persona: 'before' }),
      setPersona: async (...args) => { calls.push(args); },
    });
    await expect((await evolutionAgentProfilePort()).getPersona('agent-1')).resolves.toEqual({ persona: 'before' });
    await (await evolutionAgentProfilePort()).setPersona('agent-1', undefined);
    expect(calls).toEqual([['agent-1', undefined]]);

    resetEvolutionAgentProfilePort();
    await expect(evolutionAgentProfilePort()).rejects.toThrow('EvolutionAgentProfilePort 未注册');
  });
});
