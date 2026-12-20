import { describe, expect, it } from 'vitest';
import { assembleMessagePage, iteratePageCandidates } from '../message-query.js';
import type { ChannelMessageData } from '../../persistence-types.js';

const message = (id: string): ChannelMessageData => ({
  id, channelId: 'ch-1', workUnitId: null, authorType: 'human', agentName: null,
  content: id, replyToId: null, meta: '{}', createdAt: '2026-01-01T00:00:00.000Z',
});

describe('message-query 分页装配', () => {
  it('热候选新到旧输入按升序出页并计算 hasMore', async () => {
    const page = await assembleMessagePage(
      iteratePageCandidates(['m3', 'm2', 'm1'].map(message), [], undefined, { found: true }),
      2,
      3,
    );
    expect(page).toEqual({ messages: ['m2', 'm3'].map(message), total: 3, hasMore: true });
  });
});
