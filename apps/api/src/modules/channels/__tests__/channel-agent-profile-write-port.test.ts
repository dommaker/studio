import { describe, expect, it } from 'vitest';
import {
  channelAgentProfileWritePort,
  registerChannelAgentProfileWritePort,
  resetChannelAgentProfileWritePort,
} from '../channel-agent-profile-write-port.js';

describe('ChannelAgentProfileWritePort', () => {
  it('只委托初始 profile 创建，reset 后 fail-fast', async () => {
    const profile = { id: 'agent-1' } as never;
    let received: unknown;
    registerChannelAgentProfileWritePort({ createProfile: async data => { received = data; } });
    await (await channelAgentProfileWritePort()).createProfile(profile);
    expect(received).toBe(profile);

    resetChannelAgentProfileWritePort();
    await expect(channelAgentProfileWritePort()).rejects.toThrow('ChannelAgentProfileWritePort 未注册');
  });
});
