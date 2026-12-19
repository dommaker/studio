import { afterEach, describe, expect, it } from 'vitest';
import { isAuthorizedInteraction } from '../interaction-authorization.js';

const allowlistKeys = [
  'DISCORD_ALLOWED_GUILD_IDS',
  'DISCORD_ALLOWED_CHANNEL_IDS',
  'DISCORD_ALLOWED_USER_IDS',
  'DISCORD_ALLOWED_ROLE_IDS',
] as const;

afterEach(() => {
  allowlistKeys.forEach(key => delete process.env[key]);
});

describe('Discord interaction source authorization', () => {
  it('authorizes a DM user from a trimmed, comma-separated allowlist', () => {
    process.env.DISCORD_ALLOWED_USER_IDS = ' other-user, allowed-user ';

    expect(isAuthorizedInteraction({ user: { id: 'allowed-user' } })).toBe(true);
    expect(isAuthorizedInteraction({ user: { id: 'stranger' } })).toBe(false);
  });

  it('fails closed when no allowlist is configured', () => {
    expect(isAuthorizedInteraction({
      guild_id: 'guild', channel_id: 'channel', user: { id: 'user' },
    })).toBe(false);
  });
});
