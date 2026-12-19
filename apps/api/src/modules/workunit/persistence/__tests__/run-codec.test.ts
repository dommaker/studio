import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventBus } from '@dommaker/studio-shared';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { WorkUnitStore } from '../../persistence.js';
import { ExecutionJournal } from '../../execution-journal.js';
import { EffectService } from '../../effects.js';
import { dispatchRunOutbox } from '../../run-outbox-dispatcher.js';
import { WorkUnitMetadataRepository } from '../metadata-repository.js';
import { snapshotToData } from '../../workunit-crud.js';
import type { WorkUnitData } from '../../workunit-crud.js';
import type { WorkUnitSnapshot } from '../../persistence-types.js';

const NOW = '2026-12-15T00:00:00.000Z';

function seedSnapshot(id: string): WorkUnitSnapshot {
  return {
    id,
    parentId: null,
    type: 'task',
    scope: id,
    assigneeId: 'inst-1',
    status: 'active',
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: null,
    projectPath: null,
    metadata: null,
    createdAt: NOW,
    updatedAt: NOW,
    claimedAt: NOW,
    completedAt: null,
    mandate: {
      workUnitId: id,
      revision: 1,
      policyVersion: '1',
      requestedBy: { id: 'op-1', type: 'Operator' },
      grantedBy: { id: 'op-1', type: 'Operator' },
      grantedAt: NOW,
      source: { kind: 'api' },
      reqId: null,
      pmoId: null,
      repositories: [],
      deliveryActions: [],
      budget: { tokens: null, planSteps: null },
      expansionPrincipals: [],
      history: [{ revision: 1, action: 'issued', actor: { id: 'op-1', type: 'Operator' }, at: NOW }],
    },
  };
}

describe('WorkUnit v13 有界 RunState 持久化', () => {
  let root: string;
  let store: WorkUnitStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-bounded-state-'));
    store = new WorkUnitStore(createFileStoreCore(root));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('stepRecords/终态 Attempt/effectReceipts 只进 JSONL；state.json 只留当前轮次与有界摘要；点查重组完整快照', async () => {
    const wu = seedSnapshot('wu-1');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));

    const begun1 = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude', sessionId: 's1' }))!;
    await journal.recordStepResult({
      wu: snapshotToData(begun1),
      metadata: {},
      action: 'progress',
      result: { action: 'progress', summary: '第一步', assignmentId: begun1.currentAssignmentId!, stepRecord: { nextStep: '继续' } },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 0, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await journal.recordStepResult({
      wu: snapshotToData((await store.getIndex({ id: 'wu-1' }))[0]),
      metadata: {},
      action: 'complete',
      result: { action: 'complete', summary: '第一轮完成', assignmentId: begun1.currentAssignmentId!, tokenCount: 12 },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    await store.claimWorkUnit('wu-1', 'inst-2', { assigneeRoleId: 'inst-2', assigneeInstanceId: null });
    const begun2 = (await journal.beginStep({ wu: snapshotToData((await store.getIndex({ id: 'wu-1' }))[0]), provider: 'codex', sessionId: 's2' }))!;
    await journal.recordStepResult({
      wu: snapshotToData(begun2),
      metadata: {},
      action: 'progress',
      result: { action: 'progress', summary: '第二轮第一步', assignmentId: begun2.currentAssignmentId!, tokenCount: 5 },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 2, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    const effects = new EffectService(store);
    const effect = await effects.enqueue('wu-1', { kind: 'external-reply', idempotencyKey: 'reply:wu-1', trigger: 'automatic' });
    await effects.execute('wu-1', effect.id, async () => ({ delivered: true }));

    const raw = JSON.parse(fs.readFileSync(path.join(root, 'workunits', 'runs', 'wu-1', 'state.json'), 'utf8'));
    expect(raw.snapshot.assignments).toHaveLength(1);
    expect(raw.snapshot.assignments[0].id).toBe(begun2.currentAssignmentId);
    expect(raw.snapshot.stepRecords ?? []).toEqual([]);
    expect(raw.snapshot.effectReceipts ?? []).toEqual([]);
    expect(raw.snapshot.attemptSummary).toMatchObject({ count: 2, maxAttempt: 2, lastAssignmentId: begun2.currentAssignmentId });
    expect(raw.snapshot.receiptSummary).toEqual({ byOutcome: { succeeded: 1 }, recoveryChecks: 0, duplicatesPrevented: 0 });
    const { items: summaries } = await store.querySummaries();
    expect((summaries[0] as import('../run-codec.js').PersistedWorkUnitSnapshot).receiptSummary)
      .toEqual({ byOutcome: { succeeded: 1 }, recoveryChecks: 0, duplicatesPrevented: 0 });
    expect(raw.history.attempts.count).toBe(1);
    expect(raw.history.steps.count).toBe(3);
    expect(raw.history.receipts.count).toBe(1);
    expect(fs.existsSync(path.join(root, 'workunits', 'runs', 'wu-1', 'attempts.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'workunits', 'runs', 'wu-1', 'steps.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'workunits', 'runs', 'wu-1', 'receipts.jsonl'))).toBe(true);

    const reloaded = (await store.getIndex({ id: 'wu-1' }))[0];
    expect(reloaded.assignments?.map(a => a.attempt)).toEqual([1, 2]);
    expect(reloaded.assignments?.[0].status).toBe('succeeded');
    expect(reloaded.stepRecords?.map(s => s.result)).toEqual(['第一步', '第一轮完成', '第二轮第一步']);
    expect(reloaded.effectReceipts?.map(r => r.outcome)).toEqual(['succeeded']);
    expect((reloaded as import('../run-codec.js').PersistedWorkUnitSnapshot).receiptSummary).toBeUndefined();

    const data = snapshotToData(reloaded);
    expect(data.execution?.assignments).toHaveLength(2);
    expect(data.execution?.current?.id).toBe(begun2.currentAssignmentId);
    expect(data.execution?.totals.tokenCount).toBe(17);
  });

  it('outbox payload.snapshot 只存有界快照，投递时重组完整 WorkUnitData 且 Effect 启动恢复不依赖内联历史', async () => {
    const wu = seedSnapshot('wu-outbox');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const begun = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude' }))!;
    await journal.recordStepResult({
      wu: snapshotToData(begun),
      metadata: {},
      action: 'progress',
      result: { action: 'progress', summary: 'step-1', assignmentId: begun.currentAssignmentId! },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 0, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await store.commitSnapshot({ type: 'updated', wuId: wu.id, timestamp: NOW }, {
      ...(await store.getIndex({ id: wu.id }))[0],
      status: 'in_review',
    });

    const raw = JSON.parse(fs.readFileSync(path.join(root, 'workunits', 'runs', wu.id, 'state.json'), 'utf8'));
    const pendingEntry = raw.outbox.find((entry: { kind: string; processedAt?: string }) => !entry.processedAt && entry.kind === 'workunit.status_changed');
    expect(pendingEntry.payload.snapshot.stepRecords ?? []).toEqual([]);
    expect(pendingEntry.payload.snapshot.assignments ?? []).toHaveLength(1);

    const received: WorkUnitData[] = [];
    const listener = (payload: { workunit: WorkUnitData }) => { received.push(payload.workunit); };
    eventBus.subscribe('workunit.status_changed', listener);
    try {
      await dispatchRunOutbox(wu.id, store);
    } finally {
      eventBus.unsubscribe('workunit.status_changed', listener);
    }
    expect(received.at(-1)?.status).toBe('in_review');
    expect(received.at(-1)?.execution?.stepCount).toBe(1);

    const effects = new EffectService(store);
    const queued = await effects.enqueue(wu.id, { kind: 'external-reply', idempotencyKey: `reply:${wu.id}`, trigger: 'automatic' });
    const restartedStore = new WorkUnitStore(createFileStoreCore(root));
    const restartedEffects = new EffectService(restartedStore);
    const recovered = await restartedEffects.recover(async () => ({ ok: true }));
    expect(recovered).toMatchObject({ attempted: 1, succeeded: 1 });
    expect((await restartedEffects.getProjection(wu.id)).effects.find(e => e.id === queued.id)?.status).toBe('succeeded');
  });

  it('已提交旧轮次被就地取消后不丢失：重启后不存在双活动轮次；常规小更新不读全量历史 JSONL', async () => {
    const wu = seedSnapshot('wu-hist');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const first = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude', sessionId: 's1' }))!;
    await journal.replaceForSession('wu-hist', first.currentAssignmentId!, 's2');
    // 构造旧轮次仍在历史文件中处于 waiting/running 的存量形态（如崩溃前旧态/导入快照）
    const full = (await store.getIndex({ id: 'wu-hist' }))[0];
    full.assignments![0] = { ...full.assignments![0], status: 'running' };
    await store.upsertSnapshot(full);
    await store.mutateSnapshot('wu-hist', c => ({ ...c, status: 'unassigned' }));

    expect(await store.claimWorkUnit('wu-hist', 'inst-1', { assigneeRoleId: 'inst-1', assigneeInstanceId: null })).toBe(true);
    const restarted = new WorkUnitStore(createFileStoreCore(root));
    const reloaded = (await restarted.getIndex({ id: 'wu-hist' }))[0];
    expect(reloaded.assignments?.filter(a => ['queued', 'running', 'waiting'].includes(a.status))).toHaveLength(1);

    const readSpy = vi.spyOn(fs.promises, 'readFile');
    await restarted.updateMetadata('wu-hist', current => ({ ...current, count: 1 }));
    await journal.recordTimeoutRelease('wu-hist');
    const historyReads = readSpy.mock.calls.filter(call =>
      String(call[0]).includes(`${path.sep}runs${path.sep}`) && String(call[0]).endsWith('.jsonl'));
    expect(historyReads).toEqual([]);
  });
});
