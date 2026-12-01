import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  channelMessageReadPort,
  registerChannelMessageReadPort,
  resetChannelMessageReadPort,
} from '../channel-message-read-port.js';

afterEach(() => resetChannelMessageReadPort());

describe('core ChannelMessageReadPort holder', () => {
  it('委托已注册读口并在 reset 后 fail-fast', async () => {
    const readSourceHead = vi.fn().mockResolvedValue({ dev: 1, ino: 2, size: 3 });
    registerChannelMessageReadPort({
      getChannelVersion: vi.fn(),
      getMessagesSince: vi.fn(),
      readMessagesTail: vi.fn(),
      readChannelMessagesDelta: vi.fn(),
      readSourceHead,
      listMessageChannelIds: vi.fn(),
      queryMessages: vi.fn(),
      queryMessagesPage: vi.fn(),
      queryAllMessages: vi.fn(),
      getMessageById: vi.fn(),
    });

    await expect((await channelMessageReadPort()).readSourceHead('channel-1')).resolves.toEqual({ dev: 1, ino: 2, size: 3 });
    expect(readSourceHead).toHaveBeenCalledWith('channel-1');

    resetChannelMessageReadPort();
    await expect(channelMessageReadPort()).rejects.toThrow('ChannelMessageReadPort 未注册');
  });
});
