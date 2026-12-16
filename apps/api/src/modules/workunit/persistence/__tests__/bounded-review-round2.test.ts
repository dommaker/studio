import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventBus } from '@dommaker/studio-shared';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { RunStateValidationError } from '@dommaker/studio-shared/run-state';
import { WorkUnitStore } from '../../persistence.js';
import { ExecutionJournal } from '../../execution-journal.js';
import { EffectService } from '../../effects.js';
import { dispatchRunOutbox } from '../../run-outbox-dispatcher.js';
import { WorkUnitMetadataRepository } from '../metadata-repository.js';
import { snapshotToData, type WorkUnitData } from '../../workunit-crud.js';
import type { PersistedWorkUnitSnapshot } from '../run-codec.js';
import type { WorkUnitSnapshot } from '../../persistence-types.js';

const NOW = '2026-12-15T00:00:00.000Z';
let roots: string[];

function seed(id: string): WorkUnitSnapshot {
  return {
    id, parentId: null, type: 'task', scope: id, assigneeId: 'inst-1', status: 'active',
    failureType: null, retryCount: 0, timeoutAt: null, channelId: 'ch-1', projectPath: null,
    metadata: JSON.stringify({ title: id }),
    createdAt: NOW, updatedAt: NOW, claimedAt: NOW, completedAt: null,
    mandate: {
      workUnitId: id, revision: 1, policyVersion: '1',
      requestedBy: { id: 'op-1', type: 'Operator' }, grantedBy: { id: 'op-1', type: 'Operator' },
      grantedAt: NOW, source: { kind: 'api' }, reqId: null, pmoId: null,
      repositories: [], deliveryActions: [], budget: { tokens: null, planSteps: null },
      expansionPrincipals: [],
      history: [{ revision: 1, action: 'issued', actor: { id: 'op-1', type: 'Operator' }, at: NOW }],
    },
  };
}

beforeEach(() => { roots = []; });
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('第二轮复审：大历史与累计摘要不变量', () => {
  it('>64KiB attempts.jsonl 后普通完整快照 commitSnapshot 与租约更新不增加 attempts 行数或字节', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-r2-attempts-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const wu = seed('wu-big');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);

    for (let i = 0; i < 90; i++) {
      const current = (await store.getIndex({ id: wu.id }))[0];
      const begun = (await journal.beginStep({ wu: snapshotToData(current), provider: 'claude' }))!;
      await journal.replaceForSession(wu.id, begun.currentAssignmentId!, `session-${i}-${'x'.repeat(400)}`);
      await journal.recordStepResult({
        wu: snapshotToData((await store.getIndex({ id: wu.id }))[0]),
        metadata: {}, action: 'failed',
        result: { action: 'failed', summary: `失败 ${i} `.repeat(40), assignmentId: begun.currentAssignmentId! },
        guardUpdates: {}, freshnessUpdates: {},
        bookkeeping: { stepCount: i, consecutiveStuck: 1, waitingUpdates: {}, blockReasonUpdates: {} },
      });
    }
    const logFile = path.join(root, 'workunits', 'runs', wu.id, 'attempts.jsonl');
    expect(fs.statSync(logFile).size).toBeGreaterThan(64 * 1024);
    const beforeLines = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
    const beforeBytes = fs.statSync(logFile).size;

    for (let i = 0; i < 3; i++) {
      const full = (await store.getIndex({ id: wu.id }))[0];
      await store.commitSnapshot({ type: 'updated', wuId: wu.id, timestamp: NOW }, {
        ...full, metadata: JSON.stringify({ title: `update-${i}` }),
      });
    }
    const afterLines = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
    const afterBytes = fs.statSync(logFile).size;
    expect({ afterLines, afterBytes }).toEqual({ afterLines: beforeLines, afterBytes: beforeBytes });
  }, 30_000);

  it('跨多轮有界步写与 >50 Effect 后，attemptSummary/effectSummary 累计计数不缩小且真实反映全历史', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-r2-totals-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const wu = seed('wu-totals');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);

    let expectedTokens = 0;
    for (let round = 0; round < 3; round++) {
      const current = (await store.getIndex({ id: wu.id }))[0];
      const begun = (await journal.beginStep({ wu: snapshotToData(current), provider: 'claude' }))!;
      const attId = begun.currentAssignmentId!;
      await journal.recordTokenUsage(wu.id, attId, 100);
      expectedTokens += 100;
      await journal.recordStepResult({
        wu: snapshotToData((await store.getIndex({ id: wu.id }))[0]),
        action: round === 2 ? 'complete' : 'progress',
        result: {
          action: round === 2 ? 'complete' : 'progress', summary: `round-${round}`, assignmentId: attId, tokenCount: 50,
          metadataUpdates: { attestations: { l1: { verdict: 'approved', by: 'sys', at: new Date(Date.parse(NOW) + round * 1000).toISOString() } } },
        },
        guardUpdates: {}, freshnessUpdates: {},
        bookkeeping: { stepCount: round, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
      });
      expectedTokens += 50;
      const persisted = JSON.parse(fs.readFileSync(store.runStates.statePath(wu.id), 'utf8')) as { snapshot: PersistedWorkUnitSnapshot };
      expect(persisted.snapshot.attemptSummary?.totals.tokenCount).toBe(expectedTokens);
      expect(persisted.snapshot.attemptSummary?.totals.progressCount).toBe(round + 1);
      expect(persisted.snapshot.attemptSummary?.totals.evidenceCount).toBe(round + 1);
    }

    const effects = new EffectService(store, { retryDelayMs: 0 });
    for (let i = 0; i < 55; i++) {
      const e = await effects.enqueue(wu.id, { kind: 'external-reply', idempotencyKey: `k-${i}`, trigger: 'automatic' });
      await effects.execute(wu.id, e.id, async () => ({}));
    }
    const persisted = JSON.parse(fs.readFileSync(store.runStates.statePath(wu.id), 'utf8')) as { snapshot: PersistedWorkUnitSnapshot };
    expect(persisted.snapshot.effects).toHaveLength(50);
    expect(persisted.snapshot.effectSummary).toEqual({ total: 55, byStatus: { succeeded: 55 } });
  }, 30_000);

  it('listCurrentSnapshots / listBoundedSnapshots / querySummaries 零 JSONL 读；无 id getIndex 与点查均返回完整历史', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-r2-observe-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const wu = seed('wu-observe');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);
    await store.runStates.update(wu.id, c => ({ snapshot: c.snapshot }), {
      history: { steps: [{ id: 's1', workUnitId: wu.id, assignmentId: 'a1', step: 1, action: 'progress', result: 'x'.repeat(500) }] },
    });

    const readSpy = vi.spyOn(fs.promises, 'readFile');
    expect((await store.listCurrentSnapshots()).map(s => s.id)).toEqual([wu.id]);
    expect((await store.listBoundedSnapshots()).map(s => s.id)).toEqual([wu.id]);
    expect((await store.querySummaries()).items.map(s => s.id)).toEqual([wu.id]);
    const historyReads = readSpy.mock.calls.filter(c => String(c[0]).includes(`${path.sep}runs${path.sep}`) && String(c[0]).endsWith('.jsonl'));
    expect(historyReads).toEqual([]);
    expect((await store.getIndex())[0]?.stepRecords).toHaveLength(1);
    expect((await store.getIndex({ id: wu.id }))[0]?.stepRecords).toHaveLength(1);
  });

  it('日志僵尸 X + 内联 A + 新 B：claim 同事务合入 codec 归档与显式取消版本，A token/evidence 不丢且仅 B 活动', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-r3-merge-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const wu = seed('wu-merge-history');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);

    const begun = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude' }))!;
    const aId = begun.currentAssignmentId!;
    await journal.recordTokenUsage(wu.id, aId, 120);
    await journal.recordStepResult({
      wu: snapshotToData((await store.getIndex({ id: wu.id }))[0]),
      action: 'progress',
      result: {
        action: 'progress', summary: 'A-progress', assignmentId: aId,
        metadataUpdates: { attestations: { l1: { verdict: 'approved', by: 'sys', at: NOW } } },
      },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 0, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    const zombie = {
      id: 'att-zombie-x', workUnitId: wu.id, attempt: 2, previousAssignmentId: aId,
      status: 'running' as const, reason: 'claim' as const, createdAt: NOW, updatedAt: NOW,
      tokenCount: 0, transcriptCount: 0, progress: [], evidence: [],
    };
    await store.runStates.updateWithHistory(wu.id, c => ({ snapshot: { ...c.snapshot, status: 'unassigned' } }), {
      history: { attempts: [zombie] },
    });

    expect(await store.claimWorkUnit(wu.id, 'inst-1', { assigneeRoleId: 'inst-1', assigneeInstanceId: null })).toBe(true);
    const claimed = (await store.getIndex({ id: wu.id }))[0];
    const assignments = claimed.assignments!;
    const a = assignments.find(item => item.id === aId);
    const x = assignments.find(item => item.id === 'att-zombie-x');
    const b = assignments.find(item => item.id === claimed.currentAssignmentId);
    expect(a).toMatchObject({ status: 'cancelled', tokenCount: 120 });
    expect(a?.evidence).toHaveLength(1);
    expect(x).toMatchObject({ status: 'cancelled' });
    expect(b).toMatchObject({ attempt: 3, status: 'queued' });
    expect(assignments.filter(item => ['queued', 'running', 'waiting'].includes(item.status)).map(item => item.id))
      .toEqual([claimed.currentAssignmentId]);
    const data = snapshotToData(claimed);
    expect(data.execution?.totals.tokenCount).toBe(120);
    expect(data.execution?.totals.evidenceCount).toBe(1);
  });

  it('退休轮次最终 token/progress/evidence 在 replaceForSession 与 claim 换新轮次后累计不减少，公开 execution 摘要正确', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-r3-retire-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const wu = seed('wu-retire-totals');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);

    const first = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude' }))!;
    const a1 = first.currentAssignmentId!;
    await journal.recordTokenUsage(wu.id, a1, 100);
    await journal.recordStepResult({
      wu: snapshotToData((await store.getIndex({ id: wu.id }))[0]),
      action: 'progress',
      result: {
        action: 'progress', summary: 'round-1', assignmentId: a1, tokenCount: 50,
        metadataUpdates: { attestations: { l1: { verdict: 'approved', by: 'sys', at: NOW } } },
      },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 0, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    const replaced = (await journal.replaceForSession(wu.id, a1, 'session-2'))!;
    const a2 = replaced.currentAssignmentId!;
    const persistedAfterReplace = JSON.parse(fs.readFileSync(store.runStates.statePath(wu.id), 'utf8')) as { snapshot: PersistedWorkUnitSnapshot };
    expect(persistedAfterReplace.snapshot.attemptSummary?.totals).toEqual({
      tokenCount: 150, transcriptCount: 0, progressCount: 1, evidenceCount: 1,
    });
    const afterReplace = (await store.getIndex({ id: wu.id }))[0];
    expect(snapshotToData(afterReplace).execution?.totals).toEqual({
      tokenCount: 150, transcriptCount: 0, progressCount: 1, evidenceCount: 1,
    });
    expect(snapshotToData(afterReplace).execution?.current?.id).toBe(a2);

    await journal.recordTokenUsage(wu.id, a2, 30);
    await journal.recordStepResult({
      wu: snapshotToData((await store.getIndex({ id: wu.id }))[0]),
      action: 'progress',
      result: {
        action: 'progress', summary: 'round-2', assignmentId: a2, tokenCount: 20,
        metadataUpdates: { attestations: { l1: { verdict: 'approved', by: 'sys', at: '2026-12-15T00:01:00.000Z' } } },
      },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await store.mutateSnapshot(wu.id, current => ({ ...current, status: 'unassigned' }));
    expect(await store.claimWorkUnit(wu.id, 'inst-1', { assigneeRoleId: 'inst-1', assigneeInstanceId: null })).toBe(true);

    const persistedAfterClaim = JSON.parse(fs.readFileSync(store.runStates.statePath(wu.id), 'utf8')) as { snapshot: PersistedWorkUnitSnapshot };
    expect(persistedAfterClaim.snapshot.attemptSummary?.totals).toEqual({
      tokenCount: 200, transcriptCount: 0, progressCount: 2, evidenceCount: 2,
    });
    const claimed = (await store.getIndex({ id: wu.id }))[0];
    const data = snapshotToData(claimed);
    expect(data.execution?.totals).toEqual({
      tokenCount: 200, transcriptCount: 0, progressCount: 2, evidenceCount: 2,
    });
    expect(data.execution?.current?.id).toBe(claimed.currentAssignmentId);
    expect(data.execution?.current?.id).not.toBe(a1);
    expect(data.execution?.current?.id).not.toBe(a2);
  });

  it('有界列表公开 execution.totals 形状不变，progressCount 按 StepRecord 跨 Attempt 累计', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-list-progress-shape-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const wu = seed('wu-list-progress-shape');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);

    const first = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude' }))!;
    const a1 = first.currentAssignmentId!;
    await journal.recordStepResult({
      wu: snapshotToData((await store.getIndex({ id: wu.id }))[0]),
      action: 'progress',
      result: { action: 'progress', summary: 'round-1', assignmentId: a1 },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 0, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    const replaced = (await journal.replaceForSession(wu.id, a1, 'session-2'))!;
    const a2 = replaced.currentAssignmentId!;
    await journal.recordStepResult({
      wu: snapshotToData((await store.getIndex({ id: wu.id }))[0]),
      action: 'progress',
      result: { action: 'progress', summary: 'round-2', assignmentId: a2 },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    const persisted = JSON.parse(fs.readFileSync(store.runStates.statePath(wu.id), 'utf8')) as { snapshot: PersistedWorkUnitSnapshot };
    expect(persisted.snapshot.attemptSummary?.totals.progressCount).toBe(2);
    const bounded = (await store.listBoundedSnapshots()).find(s => s.id === wu.id)!;
    const data = snapshotToData(bounded);
    expect(data.execution?.totals).toEqual({ tokenCount: 0, transcriptCount: 0, progressCount: 2, evidenceCount: 0 });
    expect(Object.keys(data.execution?.totals ?? {}).sort()).toEqual(['evidenceCount', 'progressCount', 'tokenCount', 'transcriptCount']);
    expect(data).not.toHaveProperty('attemptSummary');
  });

  it('有界列表对无 StepRecord 的旧 Attempt 回退 progressTotal，保持公开形状', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-list-legacy-progress-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const wu = seed('wu-list-legacy-progress');
    const legacy: WorkUnitSnapshot = {
      ...wu,
      currentAssignmentId: 'att-legacy',
      assignments: [{
        id: 'att-legacy', workUnitId: wu.id, attempt: 1, status: 'running', reason: 'claim',
        createdAt: NOW, updatedAt: NOW, tokenCount: 0, transcriptCount: 0,
        progress: [{ step: 1 }], progressTotal: 4, evidence: [],
      }],
    };
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, legacy);

    const bounded = (await store.listBoundedSnapshots()).find(s => s.id === wu.id)!;
    const data = snapshotToData(bounded);
    expect(data.execution?.totals).toEqual({ tokenCount: 0, transcriptCount: 0, progressCount: 4, evidenceCount: 0 });
    expect(Object.keys(data.execution?.totals ?? {}).sort()).toEqual(['evidenceCount', 'progressCount', 'tokenCount', 'transcriptCount']);
  });

  it('full-snapshot 对 attempt <= prevMax 的未知新 ID 显式校验失败，绝不静默丢弃', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-r3-noninc-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const wu = seed('wu-non-increasing');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);

    const first = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude' }))!;
    const a1 = first.currentAssignmentId!;
    await journal.replaceForSession(wu.id, a1, 'session-2');
    const full = (await store.getIndex({ id: wu.id }))[0];
    const stateBefore = fs.readFileSync(store.runStates.statePath(wu.id), 'utf8');
    const logBefore = fs.readFileSync(path.join(root, 'workunits', 'runs', wu.id, 'attempts.jsonl'), 'utf8');

    // 用同编号（attempt=1）的全新 ID 替换已知历史轮次，数组内无重复编号，必须识别出该 ID 不在已提交日志中
    const rogue = { ...full.assignments![0], id: 'att-rogue-1' };
    await expect(store.upsertSnapshot({
      ...full,
      assignments: [rogue, ...full.assignments!.slice(1)],
    })).rejects.toBeInstanceOf(RunStateValidationError);

    expect(fs.readFileSync(store.runStates.statePath(wu.id), 'utf8')).toBe(stateBefore);
    expect(fs.readFileSync(path.join(root, 'workunits', 'runs', wu.id, 'attempts.jsonl'), 'utf8')).toBe(logBefore);
  });

  it('claimWorkUnit 先折叠 attempts 版本行再判定 previous/staleActive，不被旧版本行误导', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-r2-fold-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const wu = seed('wu-fold');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu);
    await store.runStates.updateWithHistory(wu.id, c => ({
      snapshot: { ...c.snapshot, currentAssignmentId: 'a2', assignments: [
        { id: 'a1', workUnitId: wu.id, attempt: 1, previousAssignmentId: null, status: 'superseded', reason: 'claim', createdAt: NOW, updatedAt: NOW, tokenCount: 0, transcriptCount: 0, progress: [], evidence: [] },
        { id: 'a2', workUnitId: wu.id, attempt: 2, previousAssignmentId: 'a1', status: 'cancelled', reason: 'retry', createdAt: NOW, updatedAt: NOW, tokenCount: 0, transcriptCount: 0, progress: [], evidence: [] },
      ], status: 'unassigned' },
    }));
    // 追加一条旧版本 running 行，再追加最新 superseded 行（模拟版本化历史尾部）
    await store.runStates.updateWithHistory(wu.id, c => ({ snapshot: c.snapshot }), {
      history: { attempts: [
        { id: 'a1', workUnitId: wu.id, attempt: 1, previousAssignmentId: null, status: 'running', reason: 'claim', createdAt: NOW, updatedAt: NOW, tokenCount: 0, transcriptCount: 0, progress: [], evidence: [] },
        { id: 'a1', workUnitId: wu.id, attempt: 1, previousAssignmentId: null, status: 'superseded', reason: 'claim', createdAt: NOW, updatedAt: NOW, tokenCount: 0, transcriptCount: 0, progress: [], evidence: [] },
      ] },
    });
    expect(await store.claimWorkUnit(wu.id, 'inst-1', { assigneeRoleId: 'inst-1', assigneeInstanceId: null })).toBe(true);
    const claimed = (await store.getIndex({ id: wu.id }))[0];
    expect(claimed.assignments?.filter(a => ['queued', 'running', 'waiting'].includes(a.status))).toHaveLength(1);
    expect(claimed.assignments?.at(-1)).toMatchObject({ attempt: 3, reason: 'retry' });
  });

  it('outbox 事件按提交时历史水位重组：迟到 created/status 事件的 steps 停留在事件时刻而非最新', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-r2-outbox-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    const wu = seed('wu-ob');
    await store.commitSnapshot({ type: 'created', wuId: wu.id, timestamp: NOW }, wu, { notify: 'created' });

    const record = async (summary: string) => {
      const current = (await store.getIndex({ id: wu.id }))[0];
      const begun = current.currentAssignmentId
        ? current
        : (await journal.beginStep({ wu: snapshotToData(current), provider: 'claude' }))!;
      await journal.recordStepResult({
        wu: snapshotToData(begun), metadata: {}, action: 'progress',
        result: { action: 'progress', summary, assignmentId: begun.currentAssignmentId! },
        guardUpdates: {}, freshnessUpdates: {},
        bookkeeping: { stepCount: 0, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
      });
    };
    await record('step-1');
    await store.commitSnapshot({ type: 'updated', wuId: wu.id, timestamp: NOW }, {
      ...(await store.getIndex({ id: wu.id }))[0], status: 'in_review',
    });
    await record('step-2');

    const seen: Array<{ status: string; stepCount?: number }> = [];
    const onCreated = (p: { workunit: WorkUnitData }) => seen.push({ status: p.workunit.status, stepCount: p.workunit.execution?.stepCount });
    const onChanged = (p: { workunit: WorkUnitData }) => seen.push({ status: p.workunit.status, stepCount: p.workunit.execution?.stepCount });
    eventBus.subscribe('workunit.created', onCreated);
    eventBus.subscribe('workunit.status_changed', onChanged);
    try {
      await dispatchRunOutbox(wu.id, store);
    } finally {
      eventBus.unsubscribe('workunit.created', onCreated);
      eventBus.unsubscribe('workunit.status_changed', onChanged);
    }
    expect(seen.find(e => e.status === 'active')?.stepCount ?? 0).toBe(0);
    expect(seen.find(e => e.status === 'in_review')?.stepCount).toBe(1);
    expect((await store.getIndex({ id: wu.id }))[0]?.stepRecords).toHaveLength(2);
  });
});
