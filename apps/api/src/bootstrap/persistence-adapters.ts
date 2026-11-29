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

export function createRequirementReadAdapter(
  requirementStore: { list(): ReturnType<RequirementReadPort['list']> },
): RequirementReadPort {
  return { list: () => requirementStore.list() };
}

export function createAgentProfileReadAdapter(fileStore: FileStore): AgentProfileReadPort {
  return {
    get: id => fileStore.getProfile(id),
    list: filter => fileStore.listProfiles(filter),
  };
}

export function createAgentStateReadAdapter(fileStore: FileStore): AgentStateReadPort {
  return {
    get: id => fileStore.getState(id),
    list: () => fileStore.listStates(),
  };
}

export function createChannelConfigReadAdapter(fileStore: FileStore): ChannelConfigReadPort {
  return {
    get: id => fileStore.getChannel(id),
    list: filter => fileStore.listChannels(filter),
  };
}

export function createEvolutionAgentProfileAdapter(fileStore: FileStore): EvolutionAgentProfilePort {
  return {
    getPersona: async id => {
      const profile = await fileStore.getProfile(id);
      return profile ? { ...(profile.persona !== undefined ? { persona: profile.persona } : {}) } : null;
    },
    setPersona: (id, persona) => fileStore.updateProfile(id, { persona }),
  };
}

export function createChannelAgentProfileWriteAdapter(fileStore: FileStore): ChannelAgentProfileWritePort {
  return { createProfile: data => fileStore.createProfile(data) };
}

export function createAgentChannelWriteAdapter(fileStore: FileStore): AgentChannelWritePort {
  return { updateChannel: (id, patch) => fileStore.updateChannel(id, patch) };
}

export function createAgentStateWriteAdapter(fileStore: FileStore): AgentStateWritePort {
  return {
    createState: (agentId, data) => fileStore.createState(agentId, data),
    updateState: (agentId, patch) => fileStore.updateState(agentId, patch),
  };
}

export function createAgentStateCleanupAdapter(fileStore: FileStore): AgentStateCleanupPort {
  return { deleteState: agentId => fileStore.deleteState(agentId) };
}

export function createAgentDirectoryMaintenanceAdapter(fileStore: FileStore): AgentDirectoryMaintenancePort {
  return { sweepEmptyAgentDirs: () => fileStore.sweepEmptyAgentDirs() };
}

export function createDefaultChannelWriteAdapter(fileStore: FileStore): DefaultChannelWritePort {
  return { createChannel: data => fileStore.createChannel(data) };
}
