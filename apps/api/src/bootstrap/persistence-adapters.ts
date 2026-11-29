/**
 * Persistence adapters：已迁域委托所属域 store，其余暂委托旧 FileStore。
 * 不在此夹带调用方业务流程或建立 API 总 FileStore。
 */
import type { FileStore } from '@dommaker/studio-shared';
import type { AgentChannelWritePort, AgentDirectoryMaintenancePort, AgentProfileReadPort, AgentStateReadPort } from '../modules/agents/index.js';
import type { AgentStateWritePort } from '../modules/agent-loop/index.js';
import type { ChannelAgentProfileWritePort, ChannelConfigReadPort } from '../modules/channels/index.js';
import type { EvolutionAgentProfilePort } from '../modules/evolution/index.js';
import type { AgentStateCleanupPort, DefaultChannelWritePort } from '../modules/ops/index.js';
import type { RequirementReadPort } from '../modules/requirements/index.js';
import type { TriggerAgentProfileReadPort } from '../modules/triggers/index.js';
import type { WorkUnitAgentProfileReadPort, WorkUnitAgentStateReadPort } from '../modules/workunit/index.js';

type AgentPersistence = AgentDirectoryMaintenancePort & AgentStateCleanupPort & ChannelAgentProfileWritePort & {
  getProfile(id: string): ReturnType<AgentProfileReadPort['get']>;
  listProfiles(filter?: { status?: string }): ReturnType<AgentProfileReadPort['list']>;
  updateProfile(id: string, patch: { persona?: string }): Promise<void>;
  getState(id: string): ReturnType<AgentStateReadPort['get']>;
  listStates(): ReturnType<AgentStateReadPort['list']>;
  createState: AgentStateWritePort['createState'];
  updateState: AgentStateWritePort['updateState'];
};

export function createRequirementReadAdapter(
  requirementStore: { list(): ReturnType<RequirementReadPort['list']> },
): RequirementReadPort {
  return { list: () => requirementStore.list() };
}

export function createAgentProfileReadAdapter(agentStore: AgentPersistence): AgentProfileReadPort {
  return {
    get: id => agentStore.getProfile(id),
    list: filter => agentStore.listProfiles(filter),
  };
}

export function createAgentStateReadAdapter(agentStore: AgentPersistence): AgentStateReadPort {
  return {
    get: id => agentStore.getState(id),
    list: () => agentStore.listStates(),
  };
}

export function createChannelConfigReadAdapter(fileStore: FileStore): ChannelConfigReadPort {
  return {
    get: id => fileStore.getChannel(id),
    list: filter => fileStore.listChannels(filter),
  };
}

export function createEvolutionAgentProfileAdapter(agentStore: AgentPersistence): EvolutionAgentProfilePort {
  return {
    getPersona: async id => {
      const profile = await agentStore.getProfile(id);
      return profile ? { ...(profile.persona !== undefined ? { persona: profile.persona } : {}) } : null;
    },
    setPersona: (id, persona) => agentStore.updateProfile(id, { persona }),
  };
}

export function createChannelAgentProfileWriteAdapter(agentStore: AgentPersistence): ChannelAgentProfileWritePort {
  return { createProfile: data => agentStore.createProfile(data) };
}

export function createAgentChannelWriteAdapter(fileStore: FileStore): AgentChannelWritePort {
  return { updateChannel: (id, patch) => fileStore.updateChannel(id, patch) };
}

export function createAgentStateWriteAdapter(agentStore: AgentPersistence): AgentStateWritePort {
  return {
    createState: (agentId, data) => agentStore.createState(agentId, data),
    updateState: (agentId, patch) => agentStore.updateState(agentId, patch),
  };
}

export function createAgentStateCleanupAdapter(agentStore: AgentPersistence): AgentStateCleanupPort {
  return { deleteState: agentId => agentStore.deleteState(agentId) };
}

export function createAgentDirectoryMaintenanceAdapter(agentStore: AgentPersistence): AgentDirectoryMaintenancePort {
  return { sweepEmptyAgentDirs: () => agentStore.sweepEmptyAgentDirs() };
}

export function createWorkUnitAgentProfileAdapter(agentStore: AgentPersistence): WorkUnitAgentProfileReadPort {
  return {
    get: id => agentStore.getProfile(id),
    list: filter => agentStore.listProfiles(filter),
  };
}

export function createWorkUnitAgentStateAdapter(agentStore: AgentPersistence): WorkUnitAgentStateReadPort {
  return { get: id => agentStore.getState(id) };
}

export function createTriggerAgentProfileAdapter(agentStore: AgentPersistence): TriggerAgentProfileReadPort {
  return { list: () => agentStore.listProfiles() };
}

export function createDefaultChannelWriteAdapter(fileStore: FileStore): DefaultChannelWritePort {
  return { createChannel: data => fileStore.createChannel(data) };
}
