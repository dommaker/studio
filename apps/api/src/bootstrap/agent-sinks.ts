/** Agents persistence 生产组合步骤：所有跨域 Profile/State 读写均经窄 port 注入。 */
import { getAgentStore } from '../core/store.js';
import { ensureStudioProfile, registerAgentReadPorts } from '../modules/agents/index.js';
import { registerDistillAgentProfilePort } from '../modules/distill/index.js';
import { registerAgentStateWritePort } from '../modules/agent-loop/index.js';
import { registerChannelAgentProfileWritePort } from '../modules/channels/index.js';
import { registerEvolutionAgentProfilePort } from '../modules/evolution/index.js';
import { registerAgentStateCleanupPort } from '../modules/ops/index.js';
import { registerTriggerAgentProfileReadPort } from '../modules/triggers/index.js';
import { registerWorkUnitPorts } from '../modules/workunit/index.js';
import {
  createAgentDirectoryMaintenanceAdapter,
  createAgentProfileReadAdapter,
  createAgentStateCleanupAdapter,
  createAgentStateReadAdapter,
  createAgentStateWriteAdapter,
  createChannelAgentProfileWriteAdapter,
  createEvolutionAgentProfileAdapter,
  createTriggerAgentProfileAdapter,
  createWorkUnitAgentProfileAdapter,
  createWorkUnitAgentStateAdapter,
} from './persistence-adapters.js';

export function registerAgentPersistencePorts(): void {
  const store = getAgentStore();
  registerAgentReadPorts({
    profile: createAgentProfileReadAdapter(store),
    state: createAgentStateReadAdapter(store),
    directoryMaintenance: createAgentDirectoryMaintenanceAdapter(store),
  });
  registerAgentStateWritePort(createAgentStateWriteAdapter(store));
  registerChannelAgentProfileWritePort(createChannelAgentProfileWriteAdapter(store));
  registerEvolutionAgentProfilePort(createEvolutionAgentProfileAdapter(store));
  registerAgentStateCleanupPort(createAgentStateCleanupAdapter(store));
  registerTriggerAgentProfileReadPort(createTriggerAgentProfileAdapter(store));
  registerDistillAgentProfilePort({ ensureStudioProfile: () => ensureStudioProfile(store) });
  registerWorkUnitPorts({
    agentProfiles: createWorkUnitAgentProfileAdapter(store),
    agentStates: createWorkUnitAgentStateAdapter(store),
  });
}
