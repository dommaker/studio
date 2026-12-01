/**
 * Persistence adapters：跨域窄口机械委托所属域 store。
 * 不在此夹带调用方业务流程或建立 API 总 FileStore。
 */
import type { AgentChannelReadPort, AgentChannelWritePort, AgentDirectoryMaintenancePort, AgentProfileReadPort, AgentStateReadPort } from '../modules/agents/index.js';
import type { AgentStateWritePort } from '../modules/agent-loop/index.js';
import type { ChannelAgentProfileWritePort, ChannelConfigReadPort, ChannelMessageReadPort } from '../modules/channels/index.js';
import type { EvolutionAgentProfilePort } from '../modules/evolution/index.js';
import type { AgentStateCleanupPort, DefaultChannelWritePort } from '../modules/ops/index.js';
import type { RequirementChannelReadPort, RequirementReadPort } from '../modules/requirements/index.js';
import type { TriggerAgentProfileReadPort } from '../modules/triggers/index.js';
import type { WorkUnitAgentProfileReadPort, WorkUnitAgentStateReadPort, WorkUnitChannelConfigPort } from '../modules/workunit/index.js';

type AgentPersistence = AgentDirectoryMaintenancePort & AgentStateCleanupPort & ChannelAgentProfileWritePort & {
  getProfile(id: string): ReturnType<AgentProfileReadPort['get']>;
  listProfiles(filter?: { status?: string }): ReturnType<AgentProfileReadPort['list']>;
  updateProfile(id: string, patch: { persona?: string }): Promise<void>;
  getState(id: string): ReturnType<AgentStateReadPort['get']>;
  listStates(): ReturnType<AgentStateReadPort['list']>;
  createState: AgentStateWritePort['createState'];
  updateState: AgentStateWritePort['updateState'];
};

type ChannelPersistence = ChannelConfigReadPort & {
  create(data: Parameters<DefaultChannelWritePort['createChannel']>[0]): Promise<void>;
  update(id: string, patch: Parameters<AgentChannelWritePort['updateChannel']>[1]): Promise<void>;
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

export function createChannelConfigReadAdapter(store: ChannelPersistence): ChannelConfigReadPort {
  return {
    get: id => store.get(id),
    list: filter => store.list(filter),
  };
}

export function createAgentChannelReadAdapter(store: ChannelPersistence): AgentChannelReadPort {
  return {
    get: id => store.get(id),
    list: () => store.list(),
  };
}

export function createRequirementChannelReadAdapter(store: ChannelPersistence): RequirementChannelReadPort {
  return { get: id => store.get(id) };
}

export function createWorkUnitChannelConfigAdapter(store: ChannelPersistence): WorkUnitChannelConfigPort {
  return {
    get: id => store.get(id),
    list: filter => store.list(filter),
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

export function createAgentChannelWriteAdapter(store: ChannelPersistence): AgentChannelWritePort {
  return { updateChannel: (id, patch) => store.update(id, patch) };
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

export function createDefaultChannelWriteAdapter(store: ChannelPersistence): DefaultChannelWritePort {
  return { createChannel: data => store.create(data) };
}

export function createChannelMessageReadAdapter(store: ChannelMessageReadPort): ChannelMessageReadPort {
  return {
    getChannelVersion: channelId => store.getChannelVersion(channelId),
    getMessagesSince: (channelId, messageId) => store.getMessagesSince(channelId, messageId),
    readMessagesTail: (channelId, opts) => store.readMessagesTail(channelId, opts),
    readChannelMessagesDelta: (channelId, fromOffset, opts) => store.readChannelMessagesDelta(channelId, fromOffset, opts),
    readSourceHead: channelId => store.readSourceHead(channelId),
    listMessageChannelIds: () => store.listMessageChannelIds(),
    queryMessages: (channelId, opts) => store.queryMessages(channelId, opts),
    queryMessagesPage: (channelId, opts) => store.queryMessagesPage(channelId, opts),
    queryAllMessages: filter => store.queryAllMessages(filter),
    getMessageById: (messageId, channelId) => store.getMessageById(messageId, channelId),
  };
}
