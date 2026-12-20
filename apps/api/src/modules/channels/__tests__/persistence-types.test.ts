import { describe, expect, it } from 'vitest';
import type { ChannelData } from '../persistence-types.js';

describe('Channels persistence types', () => {
  it('保留 ChannelData canonical 落盘字段与可选 routing', () => {
    const channel: ChannelData = {
      id: 'channel-1', name: '#研发', type: 'rnd', defaultPath: '/repo',
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      routing: { plan: 'planner', implement: null, review: 'reviewer' },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };

    expect(channel.routing).toEqual({ plan: 'planner', implement: null, review: 'reviewer' });
    expect(channel).not.toHaveProperty('defaultWorkspaceId');
  });
});
