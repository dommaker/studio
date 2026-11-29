import { afterEach, describe, expect, it } from 'vitest';
import {
  agentDirectoryMaintenancePort,
  agentProfileReadPort,
  agentStateReadPort,
  resetAgentReadPorts,
} from '../../modules/agents/agent-read-ports.js';
import { agentStateWritePort, resetAgentStateWritePort } from '../../modules/agent-loop/agent-state-write-port.js';
import { channelAgentProfileWritePort, resetChannelAgentProfileWritePort } from '../../modules/channels/channel-agent-profile-write-port.js';
import { evolutionAgentProfilePort, resetEvolutionAgentProfilePort } from '../../modules/evolution/evolution-agent-profile-port.js';
import { agentStateCleanupPort, resetAgentStateCleanupPort } from '../../modules/ops/agent-state-cleanup-port.js';
import { resetTriggerAgentProfileReadPort, triggerAgentProfileReadPort } from '../../modules/triggers/trigger-agent-profile-port.js';
import { distillAgentProfilePort, resetDistillAgentProfilePort } from '../../modules/distill/agent-profile-port.js';
import { resetWorkUnitPorts, workUnitPort } from '../../modules/workunit/workunit-ports.js';
import { registerAgentPersistencePorts } from '../agent-sinks.js';

afterEach(() => {
  resetAgentReadPorts();
  resetAgentStateWritePort();
  resetChannelAgentProfileWritePort();
  resetEvolutionAgentProfilePort();
  resetAgentStateCleanupPort();
  resetTriggerAgentProfileReadPort();
  resetDistillAgentProfilePort();
  resetWorkUnitPorts();
});

describe('bootstrap/agent-sinks', () => {
  it('生产组合注册全部 Agent read/write/cleanup ports，并委托同一 AgentStore', async () => {
    registerAgentPersistencePorts();
    const now = new Date().toISOString();
    const profile = {
      id: 'profile-1', name: 'profile-one', description: null, channels: '[]', status: 'active',
      provider: 'claude' as string | null, createdAt: now, updatedAt: now,
    };
    await (await channelAgentProfileWritePort()).createProfile(profile);
    await expect((await agentProfileReadPort()).get(profile.id)).resolves.toEqual(profile);
    await expect((await workUnitPort('agentProfiles')).get(profile.id)).resolves.toEqual(profile);
    expect((await (await triggerAgentProfileReadPort()).list()).map(item => item.id)).toContain(profile.id);

    await (await evolutionAgentProfilePort()).setPersona(profile.id, 'persona');
    await expect((await evolutionAgentProfilePort()).getPersona(profile.id)).resolves.toEqual({ persona: 'persona' });

    const state = {
      id: 'instance-1', roleId: profile.id, sessionId: null, status: 'idle', currentWorkUnitId: null,
      startedAt: now, terminatedAt: null, lastHeartbeat: null, metadata: null,
    };
    await (await agentStateWritePort()).createState(profile.id, state);
    await expect((await agentStateReadPort()).get(profile.id)).resolves.toMatchObject({ id: state.id });
    await expect((await workUnitPort('agentStates')).get(profile.id)).resolves.toMatchObject({ roleId: profile.id });
    await (await agentStateWritePort()).updateState(profile.id, { status: 'active' });
    await expect((await agentStateReadPort()).get(profile.id)).resolves.toMatchObject({ status: 'active' });

    await (await agentStateCleanupPort()).deleteState(profile.id);
    await expect((await agentStateReadPort()).get(profile.id)).resolves.toBeNull();
    await expect((await agentProfileReadPort()).get(profile.id)).resolves.toMatchObject({ persona: 'persona' });
    await expect((await agentDirectoryMaintenancePort()).sweepEmptyAgentDirs()).resolves.toEqual({ removed: 0 });
    const studio = await (await distillAgentProfilePort()).ensureStudioProfile();
    await expect((await agentProfileReadPort()).get(studio.id)).resolves.toMatchObject({ name: 'studio', kind: 'system' });
  });
});
