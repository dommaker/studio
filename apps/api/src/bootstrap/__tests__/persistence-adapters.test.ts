import { describe, expect, it, vi } from 'vitest';
import type { FileStore } from '@dommaker/studio-shared';
import type { RequirementStore } from '../../modules/requirements/persistence.js';
import type { AgentStore } from '../../modules/agents/persistence.js';
import {
  createAgentChannelWriteAdapter,
  createAgentDirectoryMaintenanceAdapter,
  createAgentProfileReadAdapter,
  createAgentStateCleanupAdapter,
  createAgentStateReadAdapter,
  createAgentStateWriteAdapter,
  createChannelAgentProfileWriteAdapter,
  createChannelConfigReadAdapter,
  createDefaultChannelWriteAdapter,
  createEvolutionAgentProfileAdapter,
  createRequirementReadAdapter,
  createTriggerAgentProfileAdapter,
  createWorkUnitAgentProfileAdapter,
  createWorkUnitAgentStateAdapter,
} from '../persistence-adapters.js';

describe('bootstrap/persistence-adapters', () => {
  it('provider-owned read ports 委托所属域 store 或迁移期旧 FileStore', async () => {
    const requirement = { id: 'REQ-1' };
    const profile = { id: 'agent-1', name: 'Agent', status: 'active', acceptedTypes: ['task'] };
    const state = { id: 'instance-1', roleId: 'agent-1', startedAt: 'now' };
    const channel = { id: 'channel-1' };
    const requirementStore = {
      list: vi.fn().mockResolvedValue([requirement]),
    } as unknown as RequirementStore;
    const agentStore = {
      getProfile: vi.fn().mockResolvedValue(profile),
      listProfiles: vi.fn().mockResolvedValue([profile]),
      getState: vi.fn().mockResolvedValue(state),
      listStates: vi.fn().mockResolvedValue([state]),
    } as unknown as AgentStore;
    const fileStore = {
      getChannel: vi.fn().mockResolvedValue(channel),
      listChannels: vi.fn().mockResolvedValue([channel]),
    } as unknown as FileStore;

    await expect(createRequirementReadAdapter(requirementStore).list()).resolves.toEqual([requirement]);
    expect(requirementStore.list).toHaveBeenCalledOnce();
    const profiles = createAgentProfileReadAdapter(agentStore);
    await expect(profiles.get('agent-1')).resolves.toBe(profile);
    await expect(profiles.list({ status: 'active' })).resolves.toEqual([profile]);
    expect(agentStore.listProfiles).toHaveBeenCalledWith({ status: 'active' });
    const states = createAgentStateReadAdapter(agentStore);
    await expect(states.get('instance-1')).resolves.toBe(state);
    await expect(states.list()).resolves.toEqual([state]);
    await expect(createWorkUnitAgentProfileAdapter(agentStore).get('agent-1')).resolves.toBe(profile);
    await expect(createWorkUnitAgentStateAdapter(agentStore).get('instance-1')).resolves.toBe(state);
    await expect(createTriggerAgentProfileAdapter(agentStore).list()).resolves.toEqual([profile]);
    const channels = createChannelConfigReadAdapter(fileStore);
    await expect(channels.get('channel-1')).resolves.toBe(channel);
    await expect(channels.list({ name: '#系统', excludeArchived: true })).resolves.toEqual([channel]);
    expect(fileStore.listChannels).toHaveBeenCalledWith({ name: '#系统', excludeArchived: true });
  });

  it('Agent 业务写口委托 AgentStore，Channel config 写口暂留旧实现', async () => {
    const agentStore = {
      getProfile: vi.fn().mockResolvedValue({ id: 'agent-1', persona: 'before' }),
      updateProfile: vi.fn().mockResolvedValue(undefined),
      createProfile: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentStore;
    const fileStore = { updateChannel: vi.fn().mockResolvedValue(undefined) } as unknown as FileStore;

    const evolution = createEvolutionAgentProfileAdapter(agentStore);
    await expect(evolution.getPersona('agent-1')).resolves.toEqual({ persona: 'before' });
    await evolution.setPersona('agent-1', 'after');
    expect(agentStore.updateProfile).toHaveBeenCalledWith('agent-1', { persona: 'after' });

    const profile = { id: 'agent-1' };
    await createChannelAgentProfileWriteAdapter(agentStore).createProfile(profile as never);
    expect(agentStore.createProfile).toHaveBeenCalledWith(profile);

    await createAgentChannelWriteAdapter(fileStore).updateChannel('channel-1', { members: '[]' });
    expect(fileStore.updateChannel).toHaveBeenCalledWith('channel-1', { members: '[]' });
  });

  it('state/maintenance/default-channel ports 不夹带调用方业务流程', async () => {
    const agentStore = {
      createState: vi.fn().mockResolvedValue(undefined),
      updateState: vi.fn().mockResolvedValue(undefined),
      deleteState: vi.fn().mockResolvedValue(undefined),
      sweepEmptyAgentDirs: vi.fn().mockResolvedValue({ removed: 2 }),
    } as unknown as AgentStore;
    const fileStore = { createChannel: vi.fn().mockResolvedValue(undefined) } as unknown as FileStore;
    const state = { id: 'instance-1' };

    const states = createAgentStateWriteAdapter(agentStore);
    await states.createState('agent-1', state as never);
    expect(agentStore.createState).toHaveBeenCalledWith('agent-1', state);
    await states.updateState('instance-1', { status: 'idle' });
    expect(agentStore.updateState).toHaveBeenCalledWith('instance-1', { status: 'idle' });

    await createAgentStateCleanupAdapter(agentStore).deleteState('instance-1');
    expect(agentStore.deleteState).toHaveBeenCalledWith('instance-1');
    await expect(createAgentDirectoryMaintenanceAdapter(agentStore).sweepEmptyAgentDirs()).resolves.toEqual({ removed: 2 });

    const channel = { id: 'channel-1' };
    await createDefaultChannelWriteAdapter(fileStore).createChannel(channel as never);
    expect(fileStore.createChannel).toHaveBeenCalledWith(channel);
  });
});
