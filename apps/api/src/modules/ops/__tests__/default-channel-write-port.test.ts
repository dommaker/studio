import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultChannelWritePort,
  registerDefaultChannelWritePort,
  resetDefaultChannelWritePort,
  type DefaultChannelData,
} from '../default-channel-write-port.js';

afterEach(() => resetDefaultChannelWritePort());

describe('DefaultChannelWritePort', () => {
  it('只委托语义化默认频道创建，reset 后 fail-fast', async () => {
    const createChannel = vi.fn().mockResolvedValue(undefined);
    registerDefaultChannelWritePort({ createChannel });
    const channel: DefaultChannelData = {
      id: 'channel-1', name: '#研发', type: 'rnd', defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };

    await (await defaultChannelWritePort()).createChannel(channel);
    expect(createChannel).toHaveBeenCalledWith(channel);
    resetDefaultChannelWritePort();
    await expect(defaultChannelWritePort()).rejects.toThrow('DefaultChannelWritePort 未注册');
  });
});
