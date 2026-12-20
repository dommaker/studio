import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { eventBus } from '@dommaker/studio-shared';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { getWorkUnitStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import { registerWorkUnitPersistencePorts } from '../../../bootstrap/workunit-persistence-sinks.js';
import { initWorkunitEventsBridge } from '../../events/workunit-events-bridge.js';
import { workunitOpenRoutes, workunitWriteRoutes } from '../workunit.routes.js';
import { pmoPlanDecisionWriteRoutes } from '../../pmo/plan-decision.routes.js';
import { WorkUnitService } from '../workunit-review.js';
import { WorkUnitStore } from '../persistence.js';
import { ExecutionJournal } from '../execution-journal.js';
import { WaitingGate } from '../waiting-gate.js';
import { EffectService } from '../effects.js';
import { parseSnapshotMetadata, projectSnapshotMetadata } from '../run-partitions.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

let tmpDir: string;
let fileStore: ReturnType<typeof initStore>;
let service: WorkUnitService;

const readState = (id: string) => JSON.parse(fs.readFileSync(path.join(tmpDir, 'workunits', 'runs', id, 'state.json'), 'utf8'));

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-partitions-'));
  fileStore = initStore(tmpDir);
  registerWorkUnitPersistencePorts();
  service = new WorkUnitService(fileStore);
});

afterEach(() => {
  resetStoreForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('M4 Run typed 分区与语义命令行为契约', () => {
  it('执行/等待/评审/交付并发命令各自落入 typed 分区且互不丢更新', async () => {
    const wu = await service.create({ scope: '并发分区', type: 'task', status: 'unassigned', metadata: { priority: 'high' } });
    const claimed = await service.claim(wu.id, 'inst-1');
    const journal = new ExecutionJournal();
    const begun = await journal.beginStep({ wu: claimed, provider: 'claude', sessionId: 'sess-1' });
    await service.transitionStatus(wu.id, 'in_review');

    const effects = new EffectService(getWorkUnitStore());
    await Promise.all([
      journal.recordStepResult({
        wu: claimed, metadata: {}, action: 'progress',
        result: { action: 'progress', summary: '进展', assignmentId: begun!.currentAssignmentId!, metadataUpdates: { sessionResumes: 1 } },
        guardUpdates: { verifyFailCount: 0 }, freshnessUpdates: {},
        bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
      }),
      new WaitingGate().apply(wu.id, { kind: 'buffer-reply', replyText: '补充约束', traceId: 'trace-1' }),
      effects.enqueue(wu.id, { kind: 'external-reply', idempotencyKey: `reply:${wu.id}`, trigger: 'automatic', payload: { text: 'ok' } }),
      service.recordMergeProgress(wu.id, {
        id: `merge:${wu.id}`, state: 'running', requestedAt: new Date().toISOString(),
        sourceBranch: 'task/x', targetBranch: 'main',
      }),
    ]);
    await service.recordL1Verification(wu.id, { by: 'ci', ran: ['pnpm test'], source: 'convention' });

    const raw = readState(wu.id).snapshot as WorkUnitSnapshot;
    expect(JSON.parse(raw.metadata!)).toEqual({ priority: 'high', traceId: 'trace-1' });
    expect(raw.execution?.stepCount).toBe(1);
    expect(raw.wait?.pendingReplies).toEqual(['补充约束']);
    expect(raw.approval?.attestations?.l1?.verdict).toBe('approved');
    expect(raw.delivery?.mergeIntent?.state).toBeUndefined();
    expect(raw.effects?.some(effect => effect.kind === 'merge' && effect.status === 'running')).toBe(true);
    expect(raw.effects?.some(effect => effect.kind === 'external-reply')).toBe(true);

    const projected = await service.getById(wu.id);
    expect(JSON.parse(projected!.metadata!)).toMatchObject({
      priority: 'high', stepCount: 1, sessionResumes: 1, pendingReplies: ['补充约束'], traceId: 'trace-1',
      attestations: { l1: { verdict: 'approved' } }, mergeIntent: { id: `merge:${wu.id}` },
    });

    // 进程重启后从单文件 state.json 独立恢复全部分区
    const restarted = new WorkUnitService(fileStore, undefined, new WorkUnitStore(createFileStoreCore(tmpDir)));
    const recovered = await restarted.getById(wu.id);
    expect(recovered).toEqual(projected);
  });

  it('开放 metadata 不能新写领域状态，legacy v12 数据仍可读且兼容写不擦除分区', async () => {
    const wu = await service.create({ scope: 'legacy 兼容', type: 'task', status: 'blocked' });
    await new WaitingGate().apply(wu.id, { kind: 'buffer-reply', replyText: '你好' });
    const raw = readState(wu.id).snapshot as WorkUnitSnapshot;
    expect(raw.wait?.pendingReplies).toEqual(['你好']);
    expect(raw.metadata).toBe('{}');

    // legacy updateMetadata 只改静态字段，不触碰 typed wait 分区
    await service.updateMetadata(wu.id, { priority: 'low' });
    const after = await service.getById(wu.id);
    expect(JSON.parse(after!.metadata!)).toEqual({ priority: 'low', pendingReplies: ['你好'] });

    // 历史 metadata-only 快照仍按原样读出
    const legacy: WorkUnitSnapshot = {
      ...raw,
      id: 'legacy-meta-only',
      mandate: undefined,
      execution: undefined,
      wait: undefined,
      metadata: JSON.stringify({ waitingForInput: true, waitingQuestion: '旧问题' }),
    };
    delete legacy.wait;
    await getWorkUnitStore().runStates.create(legacy);
    expect(parseSnapshotMetadata(legacy)).toMatchObject({ waitingForInput: true, waitingQuestion: '旧问题' });
    expect(projectSnapshotMetadata(legacy)).toBe(legacy.metadata);
  });

  it('运行时拒绝变量/别名/类型断言形式的领域 metadata patch（update 与 updateMetadata 均零副作用）', async () => {
    const wu = await service.create({ scope: '运行时边界', type: 'task', status: 'blocked', metadata: { priority: 'normal' } });
    const before = readState(wu.id);

    const patches: Array<Record<string, unknown>> = [
      { waitingForInput: true, waitingReason: 'forged' },
      { mergeReceipt: { id: 'forged', merged: true } },
      { attestations: { l3: { verdict: 'approved', by: 'forged' } } },
      { stepCount: 99 },
      { waitingForInput: undefined },
      { priority: 'high', blockReason: 'bypass' },
    ];
    for (const patch of patches) {
      const alias = patch;
      await expect(service.updateMetadata(wu.id, alias as Parameters<typeof service.updateMetadata>[1]))
        .rejects.toMatchObject({ code: 'DOMAIN_METADATA_WRITE_FORBIDDEN' });
      await expect(service.update(wu.id, { metadata: alias as Parameters<typeof service.updateMetadata>[1] }))
        .rejects.toMatchObject({ code: 'DOMAIN_METADATA_WRITE_FORBIDDEN' });
    }
    expect(readState(wu.id)).toEqual(before);

    // 合法静态 metadata 更新仍可用，且不擦除既有 typed 分区
    await new WaitingGate().apply(wu.id, { kind: 'buffer-reply', replyText: '保留我' });
    await service.update(wu.id, { metadata: { priority: 'high' } });
    const after = await service.getById(wu.id);
    expect(JSON.parse(after!.metadata!)).toEqual({ priority: 'high', pendingReplies: ['保留我'] });
  });

  it('公共 barrel 不导出内部分区 mutator（applyMetadataToSnapshot / replaceMetadataOnSnapshot / writeRunPartition）', async () => {
    const barrel = await import('../index.js');
    expect(barrel).not.toHaveProperty('applyMetadataToSnapshot');
    expect(barrel).not.toHaveProperty('replaceMetadataOnSnapshot');
    expect(barrel).not.toHaveProperty('writeRunPartition');
  });

  it('通用 Effect envelope 与知识提取解耦，稳定幂等键恢复不重复执行', async () => {
    const wu = await service.create({ scope: '副作用 envelope', type: 'task', status: 'done' });
    const effects = new EffectService(getWorkUnitStore());
    const payload = { learning: { extractionVersion: 'conversation-1', revision: 1, outcome: { execution: 'succeeded' } } };
    const first = await effects.enqueue(wu.id, { kind: 'knowledge-extraction', idempotencyKey: `knowledge-extraction:${wu.id}:a1`, trigger: 'automatic', payload });
    let calls = 0;
    await effects.execute(wu.id, first.id, async () => { calls++; return { consumed: 3 }; });
    const second = await effects.enqueue(wu.id, { kind: 'knowledge-extraction', idempotencyKey: `knowledge-extraction:${wu.id}:a1`, trigger: 'automatic', payload });
    await effects.execute(wu.id, second.id, async () => { calls++; return { consumed: 3 }; });
    expect(first.id).toBe(second.id);
    expect(calls).toBe(1);
  });

  it('REST 与 SSE wire 形状在 typed 分区写入后保持兼容', async () => {
    initWorkunitEventsBridge();
    const sse: Array<{ event_type: string; data: { workunit?: { id: string; status: string; metadata: string } } }> = [];
    const onEvent = (envelope: (typeof sse)[number]) => sse.push(envelope);
    eventBus.subscribe('events', onEvent);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 'operator-1', actorType: 'Operator' } as never;
      next();
    });
    app.use('/workunits', workunitOpenRoutes, pmoPlanDecisionWriteRoutes, workunitWriteRoutes);
    const server: Server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/workunits`;
    try {
      const createdRes = await fetch(base, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'wire 兼容', type: 'task', status: 'unassigned', metadata: { priority: 'normal' } }),
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json() as { data: { id: string } }).data;

      const claimRes = await fetch(`${base}/${created.id}/claim`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: 'inst-1' }),
      });
      expect(claimRes.status).toBe(200);
      const claimed = (await claimRes.json() as { data: Record<string, unknown> }).data;
      expect(claimed).toMatchObject({
        id: created.id, status: 'active', assigneeId: 'inst-1', assigneeRoleId: null,
        failureType: null, retryCount: 0, channelId: null, projectPath: null, reqId: null,
      });
      expect(claimed.createdAt).toEqual(expect.any(String));
      expect((claimed.execution as { current: { status: string } }).current.status).toBe('queued');
      expect(JSON.parse(claimed.metadata as string)).toEqual({ priority: 'normal' });

      const sseUpdate = sse.find(e => e.event_type === 'workunit.status_changed' && e.data.workunit?.id === created.id);
      expect(sseUpdate?.data.workunit?.status).toBe('active');
      expect(JSON.parse(sseUpdate!.data.workunit!.metadata)).toEqual({ priority: 'normal' });
    } finally {
      eventBus.unsubscribe('events', onEvent);
      await new Promise(resolve => server.close(resolve));
    }
  });
});
