import { describe, expect, it } from 'vitest';
import {
  applyWorkUnitFilter,
  assertCommittedEventsTail,
  parseWorkUnitIndexContent,
  recoverLegacyV11Snapshots,
  reduceWorkUnitEventsToSnapshots,
  type LegacyWorkUnitEvent,
} from '../legacy-codec';
import type { RunSnapshotBase } from '../types';

const NOW = '2026-12-10T00:00:00.000Z';

function snap(id: string, overrides: Record<string, unknown> = {}): RunSnapshotBase & Record<string, unknown> {
  return {
    id, status: 'unassigned', scope: `scope-${id}`, assigneeId: null,
    createdAt: NOW, updatedAt: NOW, ...overrides,
  };
}

function evt(type: LegacyWorkUnitEvent['type'], id: string, data?: Record<string, unknown>): LegacyWorkUnitEvent {
  return { type, wuId: id, timestamp: NOW, ...(data ? { data } : {}) };
}

describe('legacy-codec：v11 事件 fold、墓碑、半行与 legacy pending 恢复', () => {
  it('parseWorkUnitIndexContent 兼容 JSON 数组与 JSONL fold（后行覆盖、首现位置序、墓碑移除、撕裂尾行跳过）', () => {
    expect(parseWorkUnitIndexContent(JSON.stringify([snap('a'), snap('b')])).map(s => s.id)).toEqual(['a', 'b']);

    const jsonl = [
      JSON.stringify(snap('a', { status: 'active' })),
      JSON.stringify(snap('b')),
      JSON.stringify({ ...snap('a'), status: 'done' }),
      JSON.stringify({ id: 'b', deleted: true }),
      '{"id":"torn"',
    ].join('\n');
    const folded = parseWorkUnitIndexContent(jsonl);
    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({ id: 'a', status: 'done' });

    expect(() => parseWorkUnitIndexContent('{"scope":"no-id"}\n')).toThrow('missing id');
    expect(() => parseWorkUnitIndexContent('[{"id":"a"')).toThrow('corrupted');
  });

  it('assertCommittedEventsTail：空内容或以换行结尾放行，未提交半行 fail-closed', () => {
    expect(() => assertCommittedEventsTail('')).not.toThrow();
    expect(() => assertCommittedEventsTail('{}\n')).not.toThrow();
    expect(() => assertCommittedEventsTail('{"type":"updated"')).toThrow('incomplete trailing line');
  });

  it('reduceWorkUnitEventsToSnapshots：增量字段合并，deleted:true 墓碑移除，普通 closed 保留快照', () => {
    const reduced = reduceWorkUnitEventsToSnapshots([
      evt('created', 'a', snap('a')),
      evt('updated', 'a', { status: 'active', claimedAt: NOW }),
      evt('created', 'b', snap('b')),
      evt('closed', 'b', { deleted: true }),
      evt('created', 'c', snap('c')),
      evt('closed', 'c', { status: 'closed', closedAt: NOW }),
    ]);
    expect([...reduced.keys()]).toEqual(['a', 'c']);
    expect(reduced.get('a')).toMatchObject({ id: 'a', scope: 'scope-a', status: 'active', claimedAt: NOW });
    expect(reduced.get('c')).toMatchObject({ id: 'c', status: 'closed' });
  });

  it('recoverLegacyV11Snapshots：legacy pending 优先于 events；无事件回退 index-bootstrap；空区返回 empty', () => {
    const events = `${JSON.stringify(evt('created', 'from-events', snap('from-events')))}\n`;
    const index = `${JSON.stringify(snap('direct-write', { status: 'active' }))}\n${JSON.stringify({ id: 'deleted-direct', deleted: true })}\n`;

    const pending = recoverLegacyV11Snapshots({
      eventsContent: events, indexContent: index, hasLegacyPending: true,
    });
    expect(pending.source).toBe('legacy-pending');
    expect(pending.snapshots.map(s => s.id)).toEqual(['direct-write']);

    const fromEvents = recoverLegacyV11Snapshots({ eventsContent: events, indexContent: index, hasLegacyPending: false });
    expect(fromEvents.source).toBe('events');
    expect(fromEvents.snapshots.map(s => s.id)).toEqual(['from-events']);

    const bootstrap = recoverLegacyV11Snapshots({ eventsContent: '', indexContent: index, hasLegacyPending: false });
    expect(bootstrap.source).toBe('index-bootstrap');
    expect(recoverLegacyV11Snapshots({ eventsContent: null, indexContent: null, hasLegacyPending: false }).source).toBe('empty');
  });

  it('applyWorkUnitFilter 按 AND 组合过滤，空 statuses 不匹配任何行', () => {
    const rows = [
      snap('1', { status: 'active', type: 'task', channelId: 'ch-1', assigneeId: 'inst-1' }),
      snap('2', { status: 'done', type: 'bug', channelId: 'ch-1', assigneeId: 'inst-2' }),
    ];
    expect(applyWorkUnitFilter(rows, { statuses: ['active'], channelId: 'ch-1' }).map(s => s.id)).toEqual(['1']);
    expect(applyWorkUnitFilter(rows, { statuses: [] })).toEqual([]);
    expect(applyWorkUnitFilter(rows, { id: '2', type: 'bug' }).map(s => s.id)).toEqual(['2']);
  });
});
