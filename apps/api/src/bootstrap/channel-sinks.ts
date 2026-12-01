/** Channel persistence 生产组合步骤；在 Agent sinks 之后、业务消费前装配。 */
import { getChannelConfigStore, getChannelMessageStore } from '../core/store.js';
import { registerChannelConfigReadPort, registerChannelMessageReadPort } from '../modules/channels/index.js';
import { registerAgentReadPorts } from '../modules/agents/index.js';
import { registerRequirementChannelReadPort } from '../modules/requirements/index.js';
import { registerDefaultChannelWritePort } from '../modules/ops/index.js';
import { registerWorkUnitPorts } from '../modules/workunit/index.js';
import {
  createAgentChannelReadAdapter,
  createAgentChannelWriteAdapter,
  createChannelConfigReadAdapter,
  createChannelMessageReadAdapter,
  createDefaultChannelWriteAdapter,
  createRequirementChannelReadAdapter,
  createWorkUnitChannelConfigAdapter,
} from './persistence-adapters.js';

export function registerChannelPersistencePorts(): void {
  const store = getChannelConfigStore();
  registerChannelConfigReadPort(createChannelConfigReadAdapter(store));
  registerChannelMessageReadPort(createChannelMessageReadAdapter(getChannelMessageStore()));
  registerAgentReadPorts({
    channel: {
      ...createAgentChannelReadAdapter(store),
      ...createAgentChannelWriteAdapter(store),
    },
  });
  registerRequirementChannelReadPort(createRequirementChannelReadAdapter(store));
  registerDefaultChannelWritePort(createDefaultChannelWriteAdapter(store));
  registerWorkUnitPorts({ channel: createWorkUnitChannelConfigAdapter(store) });
}
