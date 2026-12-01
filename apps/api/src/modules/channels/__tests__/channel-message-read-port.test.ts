import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  channelMessageReadPort,
  registerChannelMessageReadPort,
  resetChannelMessageReadPort,
} from '../channel-message-read-port.js';

afterEach(() => resetChannelMessageReadPort());

describe('Channels channel-message-read-port', () => {
  it('从模块公共面委托 core holder', async () => {
    const getChannelVersion = vi.fn().mockResolvedValue({ lastMessageId: 'm1' });
    registerChannelMessageReadPort({
      getChannelVersion,
      getMessagesSince: vi.fn(),
      readMessagesTail: vi.fn(),
      readChannelMessagesDelta: vi.fn(),
      readSourceHead: vi.fn(),
      listMessageChannelIds: vi.fn(),
      queryMessages: vi.fn(),
      queryMessagesPage: vi.fn(),
      queryAllMessages: vi.fn(),
      getMessageById: vi.fn(),
    });

    await expect((await channelMessageReadPort()).getChannelVersion('ch-1')).resolves.toEqual({ lastMessageId: 'm1' });
    expect(getChannelVersion).toHaveBeenCalledWith('ch-1');
  });
});
