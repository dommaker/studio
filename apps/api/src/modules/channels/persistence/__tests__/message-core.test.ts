import { describe, expect, it } from 'vitest';
import { mergeActiveRows } from '../message-core.js';
import type { ChannelMessageRow } from '../../persistence-types.js';

function row(id: string, content: string, deleted = false): ChannelMessageRow {
  return {
    id, channelId: 'ch-1', workUnitId: null, authorType: 'human', agentName: null,
    content, replyToId: null, meta: '{}', createdAt: '2026-01-01T00:00:00.000Z', deleted,
  };
}

describe('message-core mergeActiveRows', () => {
  it('同 id 最新内容挂首现位置，tombstone 过滤整组', () => {
    const active = mergeActiveRows([
      row('m1', 'v1'), row('m2', 'keep'), row('m1', 'v2'), row('m1', 'deleted', true),
    ]);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ id: 'm2', content: 'keep' });
    expect(active[0]).not.toHaveProperty('deleted');
  });
});
