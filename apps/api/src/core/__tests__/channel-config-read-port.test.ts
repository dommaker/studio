import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  channelConfigReadPort,
  registerChannelConfigReadPort,
  resetChannelConfigReadPort,
} from '../channel-config-read-port.js';

afterEach(() => resetChannelConfigReadPort());

describe('core ChannelConfigReadPort holder', () => {
  it('委托已注册读口并在 reset 后 fail-fast', async () => {
    const channel = {
      id: 'channel-1', name: '#系统', type: 'system', defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const list = vi.fn().mockResolvedValue([channel]);
    registerChannelConfigReadPort({ get: vi.fn().mockResolvedValue(channel), list });

    await expect((await channelConfigReadPort()).get(channel.id)).resolves.toBe(channel);
    await expect((await channelConfigReadPort()).list({ name: '#系统' })).resolves.toEqual([channel]);
    expect(list).toHaveBeenCalledWith({ name: '#系统' });

    resetChannelConfigReadPort();
    await expect(channelConfigReadPort()).rejects.toThrow('ChannelConfigReadPort 未注册');
  });
});
