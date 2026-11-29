import { afterEach, describe, expect, it } from 'vitest';
import { agentChannelPort, resetAgentReadPorts } from '../../modules/agents/agent-read-ports.js';
import { channelConfigReadPort, resetChannelConfigReadPort } from '../../modules/channels/channel-config-read-port.js';
import { defaultChannelWritePort, resetDefaultChannelWritePort } from '../../modules/ops/default-channel-write-port.js';
import { requirementChannelReadPort, resetRequirementChannelReadPort } from '../../modules/requirements/requirement-channel-read-port.js';
import { resetWorkUnitPorts, workUnitPort } from '../../modules/workunit/workunit-ports.js';
import { resetStoreForTesting } from '../../core/store.js';
import { registerChannelPersistencePorts } from '../channel-sinks.js';

afterEach(() => {
  resetAgentReadPorts();
  resetChannelConfigReadPort();
  resetDefaultChannelWritePort();
  resetRequirementChannelReadPort();
  resetWorkUnitPorts();
  resetStoreForTesting();
});

describe('bootstrap/channel-sinks', () => {
  it('生产组合把全部 Channel config ports 接到同一 ChannelConfigStore', async () => {
    registerChannelPersistencePorts();
    const now = new Date().toISOString();
    const channel = {
      id: 'channel-1', name: '#系统', type: 'system', defaultPath: '/repo',
      discordChannelId: null, discordWebhookUrl: null, members: '[]', createdAt: now, updatedAt: now,
    };
    await (await defaultChannelWritePort()).createChannel(channel);

    await expect((await channelConfigReadPort()).get(channel.id)).resolves.toEqual(channel);
    await expect((await requirementChannelReadPort()).get(channel.id)).resolves.toMatchObject({ defaultPath: '/repo' });
    await expect((await workUnitPort('channel')).list({ name: '#系统' })).resolves.toMatchObject([{ id: channel.id }]);
    const agentChannels = await agentChannelPort();
    await agentChannels.updateChannel(channel.id, { members: '["agent-1"]' });
    await expect(agentChannels.get(channel.id)).resolves.toMatchObject({ members: '["agent-1"]' });
    await expect((await channelConfigReadPort()).get(channel.id)).resolves.toMatchObject({ members: '["agent-1"]' });
  });
});
