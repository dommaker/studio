import { afterEach, describe, expect, it } from 'vitest';
import { agentChannelPort, resetAgentReadPorts } from '../../modules/agents/agent-read-ports.js';
import { channelConfigReadPort, resetChannelConfigReadPort } from '../../modules/channels/channel-config-read-port.js';
import { channelMessageReadPort, resetChannelMessageReadPort } from '../../modules/channels/channel-message-read-port.js';
import { defaultChannelWritePort, resetDefaultChannelWritePort } from '../../modules/ops/default-channel-write-port.js';
import { requirementChannelReadPort, resetRequirementChannelReadPort } from '../../modules/requirements/requirement-channel-read-port.js';
import { resetWorkUnitPorts, workUnitPort } from '../../modules/workunit/workunit-ports.js';
import { getChannelMessageStore, resetStoreForTesting } from '../../core/store.js';
import { registerChannelPersistencePorts } from '../channel-sinks.js';

afterEach(() => {
  resetAgentReadPorts();
  resetChannelConfigReadPort();
  resetChannelMessageReadPort();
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

  it('Messages 只读 provider 接同一域 store，覆盖 source head 且不暴露写口', async () => {
    registerChannelPersistencePorts();
    const message = {
      id: 'message-1', channelId: 'channel-1', workUnitId: null, authorType: 'human',
      agentName: null, content: 'hello', replyToId: null, meta: '{}', createdAt: new Date().toISOString(),
    };
    await getChannelMessageStore().appendMessage(message.channelId, message);
    const provider = await channelMessageReadPort();

    await expect(provider.getMessageById(message.id, message.channelId)).resolves.toEqual({ channelId: message.channelId, message });
    await expect(provider.readSourceHead(message.channelId)).resolves.toMatchObject({ size: expect.any(Number) });
    expect('appendMessage' in provider).toBe(false);
    expect('archiveChannelMessages' in provider).toBe(false);
    expect('thawWorkUnitMessages' in provider).toBe(false);
  });
});
