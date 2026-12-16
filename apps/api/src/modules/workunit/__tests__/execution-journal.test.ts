import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getWorkUnitStore, initStore } from '../../../core/store.js';
import type { WorkUnitStore } from '../persistence.js';
import { ExecutionJournal } from '../execution-journal.js';
import { TraceLink } from '../trace-link.js';
import { snapshotToData } from '../workunit-crud.js';
import { parseSnapshotMetadata } from '../run-partitions.js';
import { WorkUnitMetadataRepository } from '../persistence/metadata-repository.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

let tmpDir: string;
let store: WorkUnitStore;
let repository: WorkUnitMetadataRepository;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-journal-'));
  initStore(tmpDir);
  store = getWorkUnitStore();
  repository = new WorkUnitMetadataRepository(store);
});

afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

async function createWu(metadata: Record<string, unknown> = {}): Promise<WorkUnitSnapshot> {
  const now = new Date().toISOString();
  const snapshot: WorkUnitSnapshot = {
    id: 'wu-1', parentId: null, type: 'task', scope: 'test', assigneeId: 'agent-1',
    status: 'active', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
    projectPath: null, metadata: JSON.stringify(metadata), createdAt: now, updatedAt: now,
    claimedAt: now, completedAt: null,
  };
  await store.commitSnapshot({ type: 'created', wuId: snapshot.id, timestamp: now, data: snapshot as unknown as Record<string, unknown> }, snapshot);
  return snapshot;
}

function recordInput(snapshot: WorkUnitSnapshot) {
  const wu = snapshotToData(snapshot);
  const metadata = { stepCount: 1, pendingReplies: ['old'] };
  return {
    wu,
    metadata,
    action: 'progress' as const,
    result: { action: 'progress' as const, summary: 'done', metadataUpdates: { pendingReplies: undefined } },
    guardUpdates: {},
    freshnessUpdates: {},
    bookkeeping: { stepCount: 2, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
  };
}

describe('ExecutionJournal.recordStepResult', () => {
  it('缺省经 getWorkUnitStore 创建内部 metadata repository', async () => {
    const snapshot = await createWu();
    const result = await new ExecutionJournal().cancelUnresolved(snapshot.id);
    expect(result?.id).toBe(snapshot.id);
    expect(result?.assignments).toEqual([]);
  });

  it('在锁内重计步数并合并非本步字段，不丢并发 TraceLink 写入', async () => {
    const snapshot = await createWu({ stepCount: 1, pendingReplies: ['old'], keep: true });
    const journal = new ExecutionJournal(repository);
    const trace = new TraceLink(repository);

    await Promise.all([
      journal.recordStepResult(recordInput(snapshot)),
      trace.attach(snapshot.id, 'trace-new'),
    ]);

    const [current] = await store.getIndex({ id: snapshot.id });
    const metadata = parseSnapshotMetadata(current);
    expect(metadata.stepCount).toBe(2);
    expect(metadata.traceId).toBe('trace-new');
    expect(metadata.keep).toBe(true);
    expect(metadata.pendingReplies).toBeUndefined();
    expect(metadata.progressLog).toHaveLength(1);
    // M5-3：公开 progressLog 是由 StepRecord 派生的投影，原始 metadata 不再存第二份副本。
    const rawMeta = JSON.parse(current.metadata ?? '{}') as Record<string, unknown>;
    expect(rawMeta.progressLog).toBeUndefined();
    expect(rawMeta.sessionSummary).toBeUndefined();
    expect(current.stepRecords?.[0]).toMatchObject({ assignmentId: 'legacy-assignment:wu-1:1', step: 2 });
  });

  it('WU 不存在时返回 null 且不写 state.json', async () => {
    const snapshot = await createWu();
    const before = fs.readFileSync(path.join(tmpDir, 'workunits/runs', snapshot.id, 'state.json'), 'utf8');
    const result = await new ExecutionJournal(repository).recordStepResult({
      ...recordInput(snapshot),
      wu: { ...snapshotToData(snapshot), id: 'missing' },
    });
    expect(result).toBeNull();
    expect(fs.existsSync(path.join(tmpDir, 'workunits/runs/missing/state.json'))).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, 'workunits/runs', snapshot.id, 'state.json'), 'utf8')).toBe(before);
  });
});
