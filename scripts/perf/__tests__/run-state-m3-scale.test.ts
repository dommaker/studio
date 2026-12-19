import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileStoreCore } from '../../../packages/studio-shared/src/file-io.js';
import { WorkUnitStore } from '../../../apps/api/src/modules/workunit/persistence.js';
import { WorkUnitQueryService } from '../../../apps/api/src/modules/workunit/workunit-query.js';
import { FileWorkUnitEventLogReader } from '../../../apps/api/src/modules/workunit/persistence/event-log-reader.js';
import { ExecutionJournal } from '../../../apps/api/src/modules/workunit/execution-journal.js';
import { WorkUnitMetadataRepository } from '../../../apps/api/src/modules/workunit/persistence/metadata-repository.js';
import { snapshotToData } from '../../../apps/api/src/modules/workunit/workunit-crud.js';
import type { WorkUnitSnapshot } from '../../../apps/api/src/modules/workunit/persistence-types.js';

const NOW = '2026-12-15T00:00:00.000Z';
const roots: string[] = [];

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-m3-scale-'));
  roots.push(root);
  return root;
}

function seed(id: string, i: number): WorkUnitSnapshot {
  const at = new Date(Date.parse(NOW) + i * 1000).toISOString();
  return {
    id, parentId: null, type: 'task', scope: `规模任务 ${id}`, assigneeId: 'inst-1', status: 'active',
    failureType: null, retryCount: 0, timeoutAt: null, channelId: 'ch-1', projectPath: null,
    metadata: JSON.stringify({ title: `规模任务 ${id}`, count: 0 }),
    createdAt: at, updatedAt: at, claimedAt: at, completedAt: null,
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

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('M3 有界写放大、索引恢复与分页下推规模验证', () => {
  it('小字段更新的 state.json 写盘字节与 JSONL 历史长度解耦', async () => {
    const root = mkRoot();
    const core = createFileStoreCore(root);
    const store = new WorkUnitStore(core);
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));

    const stateWriteSizes = new Map<string, number[]>();
    const origWrite = core.base.writeJsonAtomic.bind(core.base);
    vi.spyOn(core.base, 'writeJsonAtomic').mockImplementation(async (filePath, data, opts) => {
      if (filePath.endsWith('state.json')) {
        const runId = path.basename(path.dirname(filePath));
        const list = stateWriteSizes.get(runId) ?? [];
        list.push(Buffer.byteLength(JSON.stringify(data, null, 2)));
        stateWriteSizes.set(runId, list);
      }
      return origWrite(filePath, data, opts);
    });

    for (const [id, steps] of [['short', 2], ['long', 60]] as const) {
      const wu = seed(id, steps);
      await store.commitSnapshot({ type: 'created', wuId: id, timestamp: NOW }, wu);
      const begun = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude' }))!;
      for (let s = 0; s < steps; s++) {
        await journal.recordStepResult({
          wu: snapshotToData((await store.getIndex({ id }))[0]),
          metadata: {}, action: 'progress',
          result: { action: 'progress', summary: `第 ${s} 步 `.repeat(20), assignmentId: begun.currentAssignmentId! },
          guardUpdates: {}, freshnessUpdates: {},
          bookkeeping: { stepCount: s, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
        });
      }
      stateWriteSizes.delete(id);
      await store.updateMetadata(id, current => ({ ...current, count: 1 }));
      await store.updateMetadata(id, current => ({ ...current, count: 2 }));
    }

    const shortSizes = stateWriteSizes.get('short')!;
    const longSizes = stateWriteSizes.get('long')!;
    expect(shortSizes[0]).toBe(shortSizes[1]);
    expect(longSizes[0]).toBe(longSizes[1]);
    expect(longSizes[1]).toBeLessThan(shortSizes[1] + 4096);
    expect(fs.statSync(path.join(root, 'workunits', 'runs', 'long', 'steps.jsonl')).size).toBeGreaterThan(10_000);
  });

  it('200 Run × 多步历史下：启动恢复零历史读、列表只重组页内 Run、删索引重建一致', async () => {
    const root = mkRoot();
    const core = createFileStoreCore(root);
    const store = new WorkUnitStore(core);
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));
    for (let i = 0; i < 60; i++) {
      const id = `wu-${String(i).padStart(3, '0')}`;
      const wu = seed(id, i);
      await store.commitSnapshot({ type: 'created', wuId: id, timestamp: wu.createdAt }, wu);
      const begun = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude' }))!;
      for (let s = 0; s < 3; s++) {
        await journal.recordStepResult({
          wu: snapshotToData((await store.getIndex({ id }))[0]),
          metadata: {}, action: 'progress',
          result: { action: 'progress', summary: `step-${s}`, assignmentId: begun.currentAssignmentId! },
          guardUpdates: {}, freshnessUpdates: {},
          bookkeeping: { stepCount: s, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
        });
      }
    }

    const readSpy = vi.spyOn(fs.promises, 'readFile');
    const restarted = new WorkUnitStore(createFileStoreCore(root));
    const query = new WorkUnitQueryService(null as never, restarted);
    const page = await query.list({ limit: 10 });
    expect(page.total).toBe(60);
    const historyReads = readSpy.mock.calls.map(c => String(c[0]))
      .filter(p => p.includes(`${path.sep}runs${path.sep}`) && p.endsWith('.jsonl'));
    const hydratedRuns = new Set(historyReads.map(p => path.basename(path.dirname(p))));
    expect(hydratedRuns.size).toBeLessThanOrEqual(10);

    readSpy.mockClear();
    await restarted.reconcileIndex();
    await restarted.listPendingOutbox();
    await new FileWorkUnitEventLogReader(createFileStoreCore(root), { runStates: restarted.runStates }).readCommitted(null);
    expect(readSpy.mock.calls.filter(c => String(c[0]).endsWith('.jsonl') && String(c[0]).includes(`${path.sep}runs${path.sep}`))).toEqual([]);

    const beforeIds = page.data.map(w => w.id);
    fs.rmSync(path.join(root, 'workunits', 'indexes'), { recursive: true, force: true });
    const rebuilt = await query.list({ limit: 10 });
    expect(rebuilt.total).toBe(60);
    expect(rebuilt.data.map(w => w.id)).toEqual(beforeIds);
  }, 30_000);
});
