import { describe, expect, it } from 'vitest';
import {
  OUTBOX_PROCESSED_MAX_ENTRIES,
  OUTBOX_PROCESSED_RETENTION_MS,
  parseRunState,
  pruneRunOutbox,
  sameRunSnapshot,
  validateRunSnapshot,
} from '../run-state-codec';
import { RUN_STATE_SCHEMA_VERSION, RunStateValidationError, type RunOutboxEntry, type RunSnapshotBase } from '../types';

const NOW = '2026-12-11T01:00:00.000Z';

function snapshot(id = 'run-1'): RunSnapshotBase & Record<string, unknown> {
  return {
    id,
    status: 'active',
    createdAt: NOW,
    updatedAt: NOW,
    currentAssignmentId: 'att-1',
    assignments: [{ id: 'att-1', workUnitId: id, attempt: 1, status: 'running' }],
    execution: { stepCount: 2, consecutiveStuck: 0 },
    wait: { waitingForInput: true, waitingReason: 'clarify' },
    approval: { attestations: { l3: { verdict: 'approved', by: 'op-1', at: NOW } } },
    delivery: { mergeIntent: { id: `merge:${id}`, state: 'queued' } },
  };
}

function validState() {
  return {
    schemaVersion: RUN_STATE_SCHEMA_VERSION,
    runId: 'run-1',
    revision: 3,
    updatedAt: NOW,
    snapshot: snapshot(),
    outbox: [{ id: 'ob-1', kind: 'workunit.created', payload: { activity: { revision: 1 } }, createdAt: NOW }],
  };
}

describe('run-state-codec：有效 state 解析、损坏拒读与 outbox 压缩', () => {
  it('接受含 M4 typed 分区的合法 state，也接受无分区的旧快照', () => {
    const parsed = parseRunState(validState(), 'run-1');
    expect(parsed.revision).toBe(3);
    expect(parsed.snapshot.wait?.waitingForInput).toBe(true);
    const legacy = snapshot();
    delete legacy.execution;
    delete legacy.wait;
    delete legacy.approval;
    delete legacy.delivery;
    expect(validateRunSnapshot(legacy, 'run-1').id).toBe('run-1');
  });

  it.each([
    ['schemaVersion 不支持', (s: ReturnType<typeof validState>) => ({ ...s, schemaVersion: 99 })],
    ['revision 非正整数', (s: ReturnType<typeof validState>) => ({ ...s, revision: 0 })],
    ['runId 与目录不一致', (s: ReturnType<typeof validState>) => ({ ...s, runId: 'other' })],
    ['snapshot.id 不一致', (s: ReturnType<typeof validState>) => ({ ...s, snapshot: { ...s.snapshot, id: 'other' } })],
    ['wait 分区字段类型错误', (s: ReturnType<typeof validState>) => ({ ...s, snapshot: { ...s.snapshot, wait: { waitingForInput: 'yes' } } })],
    ['execution 分区负步数', (s: ReturnType<typeof validState>) => ({ ...s, snapshot: { ...s.snapshot, execution: { stepCount: -1 } } })],
    ['delivery 非法 mergeIntent 状态', (s: ReturnType<typeof validState>) => ({ ...s, snapshot: { ...s.snapshot, delivery: { mergeIntent: { id: 'm', state: 'unknown' } } } })],
    ['outbox processedAt 非日期', (s: ReturnType<typeof validState>) => ({ ...s, outbox: [{ id: 'ob-1', kind: 'k', payload: {}, createdAt: NOW, processedAt: 'bad' }] })],
  ])('损坏 state 拒读：%s', (_label, mutate) => {
    expect(() => parseRunState(mutate(validState()), 'run-1', '/tmp/state.json')).toThrow(RunStateValidationError);
  });

  it('pruneRunOutbox：窗口内 activity 不受条数 cap 截断，普通已处理项受限，未处理项与窗口外规则明确', () => {
    const nowMs = Date.parse(NOW);
    const activities: RunOutboxEntry[] = Array.from({ length: 120 }, (_, i) => ({
      id: `act-${i}`, kind: 'workunit.status_changed',
      payload: { activity: { revision: i + 1, type: 'updated', timestamp: NOW } },
      createdAt: NOW, processedAt: NOW,
    }));
    const plain: RunOutboxEntry[] = Array.from({ length: 5 }, (_, i) => ({
      id: `plain-${i}`, kind: 'other', payload: {}, createdAt: NOW, processedAt: NOW,
    }));
    const pending: RunOutboxEntry = { id: 'pending', kind: 'other', payload: {}, createdAt: NOW };

    const kept = pruneRunOutbox([...activities, ...plain, pending], nowMs, 3, 30 * 86_400_000);
    expect(kept.filter(e => e.id.startsWith('act-'))).toHaveLength(120);
    expect(kept.filter(e => e.id.startsWith('plain-'))).toHaveLength(3);
    expect(kept.some(e => e.id === 'pending')).toBe(true);

    const expired = pruneRunOutbox([...activities, pending], nowMs + 31 * 86_400_000, 3, 30 * 86_400_000);
    expect(expired.map(e => e.id)).toEqual(['pending']);
    expect(OUTBOX_PROCESSED_MAX_ENTRIES).toBeGreaterThan(0);
    expect(OUTBOX_PROCESSED_RETENTION_MS).toBeGreaterThan(0);
  });

  it('sameRunSnapshot 对业务字段做深比较', () => {
    expect(sameRunSnapshot(snapshot(), snapshot())).toBe(true);
    expect(sameRunSnapshot(snapshot(), { ...snapshot(), status: 'done' })).toBe(false);
  });
});
