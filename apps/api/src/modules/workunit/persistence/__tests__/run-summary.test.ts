import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { WorkUnitStore } from '../../persistence.js';
import { FileWorkUnitEventLogReader } from '../event-log-reader.js';
import { WorkUnitQueryService } from '../../workunit-query.js';
import { ExecutionJournal } from '../../execution-journal.js';
import { WorkUnitMetadataRepository } from '../metadata-repository.js';
import { snapshotToData } from '../../workunit-crud.js';
import type { WorkUnitSnapshot } from '../../persistence-types.js';

const NOW = '2026-12-15T00:00:00.000Z';
let roots: string[];

function seed(id: string, createdAt: string, status = 'done'): WorkUnitSnapshot {
  return {
    id, parentId: null, type: 'task', scope: `任务 ${id}`, assigneeId: 'inst-1', status,
    failureType: null, retryCount: 0, timeoutAt: null, channelId: 'ch-1', projectPath: null,
    metadata: JSON.stringify({ title: `任务 ${id}` }),
    createdAt, updatedAt: createdAt, claimedAt: createdAt,
    completedAt: status === 'done' ? createdAt : null,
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

function historyReads(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map(call => String(call[0]))
    .filter(p => p.includes(`${path.sep}runs${path.sep}`) && p.endsWith('.jsonl'));
}

beforeEach(() => { roots = []; });
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('WorkUnit M3 持久摘要索引与列表下推', () => {
  it('querySummaries 下推过滤/排序/分页，list 只重组最终页 Run 历史，event-log 与 pendingOutbox 不读历史', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-m3-index-'));
    roots.push(root);
    const core = createFileStoreCore(root);
    const store = new WorkUnitStore(core);
    const journal = new ExecutionJournal(new WorkUnitMetadataRepository(store, 'attempt'));

    for (let i = 0; i < 20; i++) {
      const id = `wu-${String(i).padStart(2, '0')}`;
      const createdAt = new Date(Date.parse(NOW) + i * 1000).toISOString();
      const wu = seed(id, createdAt, i % 2 === 0 ? 'done' : 'active');
      await store.commitSnapshot({ type: 'created', wuId: id, timestamp: createdAt }, wu, { notify: 'created' });
      if (i % 2 === 0) {
        const begun = (await journal.beginStep({ wu: snapshotToData(wu), provider: 'claude' }))!;
        await journal.recordStepResult({
          wu: snapshotToData(begun), metadata: {}, action: 'progress',
          result: { action: 'progress', summary: `step-${i}`, assignmentId: begun.currentAssignmentId! },
          guardUpdates: {}, freshnessUpdates: {},
          bookkeeping: { stepCount: 0, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
        });
      }
    }
    await store.ackOutbox('wu-00', (await store.listPendingOutbox()).filter(p => p.runId === 'wu-00').map(p => p.entry.id));

    // 全新实例从索引恢复；只读最终页 5 条 done 的历史
    const restarted = new WorkUnitStore(createFileStoreCore(root));
    const query = new WorkUnitQueryService(null as never, restarted);
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    const page = await query.list({ status: 'done', limit: 5 });
    expect(page.total).toBe(10);
    expect(page.data.map(w => w.id)).toEqual(['wu-18', 'wu-16', 'wu-14', 'wu-12', 'wu-10']);
    expect(page.data.every(w => w.execution?.current !== null)).toBe(true);
    const reads = historyReads(readSpy);
    expect(new Set(reads).size).toBeLessThanOrEqual(5);
    expect(reads.every(p => /wu-(18|16|14|12|10)\//.test(p))).toBe(true);

    // 全量重建（cursor=null）：只有已 ack 的活动进入历史（wu-00 的 created），未处理条目尚未成为历史；
    // 稳态增量（各 Run revision 未前进）零 JSONL 历史读。
    readSpy.mockClear();
    const reader = new FileWorkUnitEventLogReader(core, { runStates: restarted.runStates });
    const delta = await reader.readCommitted(null);
    expect(delta.events.map(e => `${e.wuId}:${e.type}`)).toEqual(['wu-00:created']);
    expect((await restarted.listPendingOutbox()).every(p => p.runId !== 'wu-00')).toBe(true);
    readSpy.mockClear();
    const steady = await reader.readCommitted(delta.head);
    expect(steady.events).toEqual([]);
    expect(steady.reset).toBe(false);
    expect(historyReads(readSpy)).toEqual([]);
  });

  it('删除 indexes 目录后下次查询自动从权威 state 重建且结果一致；跨进程写入对查询立即可见', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-m3-rebuild-'));
    roots.push(root);
    const store = new WorkUnitStore(createFileStoreCore(root));
    await store.commitSnapshot({ type: 'created', wuId: 'a', timestamp: NOW }, seed('a', NOW));
    const later = new Date(Date.parse(NOW) + 1000).toISOString();
    await store.commitSnapshot({ type: 'created', wuId: 'b', timestamp: later }, seed('b', later, 'active'));
    const query = new WorkUnitQueryService(null as never, store);
    const before = await query.list({});

    fs.rmSync(path.join(root, 'workunits', 'indexes'), { recursive: true, force: true });
    const after = await query.list({});
    expect(after.total).toBe(before.total);
    expect(after.data.map(w => w.id)).toEqual(before.data.map(w => w.id));

    const otherProcess = new WorkUnitStore(createFileStoreCore(root));
    await otherProcess.mutateSnapshot('b', current => ({ ...current, status: 'done' }));
    const visible = await query.list({ status: 'done' });
    expect(visible.data.map(w => w.id)).toEqual(['b', 'a']);
  });
});
