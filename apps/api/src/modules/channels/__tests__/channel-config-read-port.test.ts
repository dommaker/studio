import { afterEach, describe, expect, it } from 'vitest';
import {
  channelConfigReadPort,
  registerChannelConfigReadPort,
  resetChannelConfigReadPort,
} from '../channel-config-read-port.js';

afterEach(() => resetChannelConfigReadPort());

describe('Channels ChannelConfigReadPort public wrapper', () => {
  it('使用 core 同一 holder，保持 canonical ChannelData 读取', async () => {
    const channel = {
      id: 'channel-1', name: '#研发', type: 'rnd', defaultPath: '/repo',
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    registerChannelConfigReadPort({ get: async () => channel, list: async () => [channel] });

    await expect((await channelConfigReadPort()).get(channel.id)).resolves.toBe(channel);
    resetChannelConfigReadPort();
    await expect(channelConfigReadPort()).rejects.toThrow('ChannelConfigReadPort 未注册');
  });
});
