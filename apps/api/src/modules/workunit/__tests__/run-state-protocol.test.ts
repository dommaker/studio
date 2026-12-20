import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { eventBus } from '@dommaker/studio-shared';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { RunStateValidationError } from '@dommaker/studio-shared/run-state';
import { getWorkUnitStore, initStore, resetStoreForTesting } from '../../../core/store.js';
import { registerWorkUnitPersistencePorts } from '../../../bootstrap/workunit-persistence-sinks.js';
import { initWorkunitEventsBridge } from '../../events/workunit-events-bridge.js';
import { workunitOpenRoutes, workunitWriteRoutes } from '../workunit.routes.js';
import { WorkUnitService } from '../workunit-review.js';
import { WorkUnitStore, WorkUnitSnapshotConflictError } from '../persistence.js';
import { ExecutionJournal } from '../execution-journal.js';
import { WaitingGate } from '../waiting-gate.js';
import { resumeWaitingWorkUnit } from '../waiting-input.js';
import { EffectService } from '../effects.js';
import { dispatchAllPendingOutbox } from '../run-outbox-dispatcher.js';
import { resetWorkUnitReadPorts, workUnitSnapshotReader } from '../workunit-read-ports.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

let tmpDir: string;
let fileStore: ReturnType<typeof initStore>;
let service: WorkUnitService;

const stateFile = (id: string) => path.join(tmpDir, 'workunits', 'runs', id, 'state.json');
const readState = (id: string) => JSON.parse(fs.readFileSync(stateFile(id), 'utf8'));

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-v12-protocol-'));
  fileStore = initStore(tmpDir);
  registerWorkUnitPersistencePorts();
  service = new WorkUnitService(fileStore);
});

afterEach(() => {
  resetWorkUnitReadPorts();
  resetStoreForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function transitionThroughLifecycle() {
  const created = await service.create({ scope: '全生命周期恢复', type: 'task', status: 'unassigned' });
  const claimed = await service.claim(created.id, 'inst-1');
  const journal = new ExecutionJournal();
  const begun = await journal.beginStep({ wu: claimed, provider: 'claude', sessionId: 'sess-1' });
  await journal.recordStepResult({
    wu: claimed,
    metadata: { waitingForInput: true, waitingQuestion: '选择方案？' },
    action: 'need_input',
    result: { action: 'need_input', summary: '等待人选择方案', assignmentId: begun!.currentAssignmentId! },
    guardUpdates: {},
    freshnessUpdates: {},
    bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
  });
  await service.transitionStatus(created.id, 'blocked');
  return created;
}

describe('M3 v12 单文件运行态协议', () => {
  it('独立 state.json 恢复 Task/Assignment/Wait/Approval/Delivery/Effect，正常写不触碰旧多文件', async () => {
    const wu = await transitionThroughLifecycle();
    const blocked = await service.getById(wu.id);
    expect(blocked?.status).toBe('blocked');

    await new WaitingGate().apply(wu.id, { kind: 'clear-wait' });
    await resumeWaitingWorkUnit(wu.id, '按方案 A 执行', fileStore);
    const resumed = (await service.getById(wu.id))!;
    await new ExecutionJournal().recordStepResult({
      wu: resumed,
      metadata: {},
      action: 'complete',
      result: { action: 'complete', summary: '已完成' },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    await service.transitionStatus(wu.id, 'in_review');
    await service.reviewPassed(wu.id, { kind: 'human-confirm', by: 'operator-1', summary: 'L3 通过' });

    const effects = new EffectService(getWorkUnitStore());
    const effect = await effects.enqueue(wu.id, {
      kind: 'external-reply', idempotencyKey: `reply:${wu.id}`, trigger: 'automatic', payload: { text: '已交付' },
    });
    await effects.execute(wu.id, effect.id, async () => ({ delivered: true }));

    const deliveryWu = await service.create({ scope: '交付恢复', type: 'task', status: 'in_review' });
    await service.settleMerge(deliveryWu.id, {
      outcome: 'done',
      receipt: {
        id: `merge:${deliveryWu.id}`, merged: true, targetBranch: 'main', mergeCommit: 'abc123', mergedAt: new Date().toISOString(),
        verification: { status: 'passed', ran: ['test', 'typecheck', 'lint'] },
      },
    });

    for (const legacy of ['events.jsonl', 'index.json', 'current']) {
      expect(fs.existsSync(path.join(tmpDir, 'workunits', legacy)), legacy).toBe(false);
    }
    expect(fs.existsSync(path.join(tmpDir, 'manifest.json'))).toBe(false);

    // 模拟进程重启：全新 core/store 实例，只扫描 runs/*/state.json
    const restartedCore = createFileStoreCore(tmpDir);
    const restartedStore = new WorkUnitStore(restartedCore);
    const restarted = new WorkUnitService(fileStore, undefined, restartedStore);
    const point = await restarted.getById(wu.id);
    const deliveryPoint = await restarted.getById(deliveryWu.id);
    const list = await restarted.list({ q: '全生命周期恢复' });

    expect(point?.status).toBe('done');
    expect(point?.execution?.assignments.length).toBeGreaterThanOrEqual(1);
    expect(point?.execution?.current?.status).toBe('succeeded');
    expect(point?.effects?.find(e => e.id === effect.id)?.status).toBe('succeeded');
    expect(point?.effectReceipts?.some(r => r.effectId === effect.id && r.outcome === 'succeeded')).toBe(true);
    expect(JSON.parse(point!.metadata!)).toMatchObject({
      attestations: { l3: { verdict: 'approved', by: 'operator-1' } },
    });
    expect(deliveryPoint?.status).toBe('done');
    expect(JSON.parse(deliveryPoint!.metadata!)).toMatchObject({
      mergeReceipt: { id: `merge:${deliveryWu.id}`, mergeCommit: 'abc123' },
      attestations: { l1: { verdict: 'approved' } },
    });
    expect(list.total).toBe(1);
    expect(list.data[0].id).toBe(wu.id);
  });

  it('删除全部旧派生物后重启，列表与点查完全一致', async () => {
    await service.create({ scope: '甲', type: 'task', status: 'unassigned' });
    const second = await service.create({ scope: '乙', type: 'task', status: 'active' });
    await service.close(second.id, { closedBy: 'human-command', reason: '不需要' });

    const beforeList = await service.list({ limit: 50 });
    const beforePoint = await service.getById(second.id);

    for (const legacy of ['events.jsonl', 'index.json', 'current', 'manifest.json']) {
      fs.rmSync(path.join(tmpDir, 'workunits', legacy), { recursive: true, force: true });
    }
    const restartedStore = new WorkUnitStore(createFileStoreCore(tmpDir));
    const restarted = new WorkUnitService(fileStore, undefined, restartedStore);
    const afterList = await restarted.list({ limit: 50 });
    const afterPoint = await restarted.getById(second.id);

    expect(afterList.total).toBe(beforeList.total);
    expect(afterList.data.map(w => w.id).sort()).toEqual(beforeList.data.map(w => w.id).sort());
    expect(afterPoint).toEqual(beforePoint);
  });

  it('多角色并发认领唯一胜者；审批与 Delivery CAS 竞争不丢更新；迟到 Attempt 被 fencing', async () => {
    const wu = await service.create({ scope: '并发竞争', type: 'task', status: 'unassigned' });
    const claims = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      service.claim(wu.id, `inst-${i}`).then(() => i).catch(() => null)));
    const winners = claims.filter((i): i is number => i !== null);
    expect(winners).toHaveLength(1);

    const journal = new ExecutionJournal();
    const claimed = (await service.getById(wu.id))!;
    const first = await journal.beginStep({ wu: claimed, provider: 'claude', sessionId: 'sess-old' });
    const staleAssignmentId = first!.currentAssignmentId!;
    await service.unclaim(wu.id);
    const reclaimed = await service.claim(wu.id, `inst-${(winners[0] + 1) % 8}`);
    const second = await journal.beginStep({ wu: reclaimed, provider: 'claude', sessionId: 'sess-new' });
    expect(second!.currentAssignmentId).not.toBe(staleAssignmentId);

    const late = await journal.recordStepResult({
      wu: reclaimed,
      metadata: {},
      action: 'complete',
      result: { action: 'complete', summary: '迟到的旧轮次结果', assignmentId: staleAssignmentId },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    expect(late).toBeNull();
    expect((await service.getById(wu.id))?.execution?.current?.id).toBe(second!.currentAssignmentId);

    await service.transitionStatus(wu.id, 'in_review');
    await Promise.all([
      service.updateMetadata(wu.id, { concurrentNote: 'kept' }),
      service.settleMerge(wu.id, {
        outcome: 'in_review',
        receipt: {
          id: `merge:${wu.id}`, merged: true, targetBranch: 'main', mergeCommit: 'def456',
          verification: { status: 'passed', ran: ['test', 'typecheck', 'lint'] },
        },
      }).catch(err => {
        if (!(err instanceof WorkUnitSnapshotConflictError)) throw err;
      }),
    ]);
    await service.recordL1Verification(wu.id, { by: 'operator-1', ran: ['test', 'typecheck', 'lint'], source: 'convention' });
    const afterRace = await service.getById(wu.id);
    const meta = JSON.parse(afterRace!.metadata!);
    expect(meta.concurrentNote).toBe('kept');
    expect(meta.attestations?.l1?.verdict).toBe('approved');
    expect(meta.mergeReceipt?.mergeCommit).toBe('def456');
  });

  it('outbox 提交后崩溃未派发：重启经稳定 ID 续投并 ack；已完成 Effect 不重复执行', async () => {
    const wu = await service.create({ scope: 'outbox 恢复', type: 'task', status: 'active' });
    const store = getWorkUnitStore();
    const effects = new EffectService(store);
    const effect = await effects.enqueue(wu.id, {
      kind: 'external-reply', idempotencyKey: `reply:${wu.id}:once`, trigger: 'automatic',
    });
    let handlerCalls = 0;
    await effects.execute(wu.id, effect.id, async () => { handlerCalls++; return { ok: true }; });
    expect(handlerCalls).toBe(1);

    // 模拟 state.json 已提交但进程在 eventBus 派发前被杀（outbox 未 ack）
    const state = readState(wu.id);
    state.outbox.push({
      id: `outbox:${wu.id}:recovery-test`,
      kind: 'workunit.status_changed',
      payload: { snapshot: state.snapshot, previousStatus: 'unassigned' },
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(stateFile(wu.id), JSON.stringify(state));

    const restartedStore = new WorkUnitStore(createFileStoreCore(tmpDir));
    await restartedStore.reconcileIndex();
    const delivered: Array<{ id: string; status: string }> = [];
    const listener = (payload: { workunit: { id: string; status: string } }) => delivered.push(payload.workunit);
    eventBus.subscribe('workunit.status_changed', listener);
    try {
      const redelivered = await dispatchAllPendingOutbox(restartedStore);
      expect(redelivered).toBe(1);
      expect(delivered.map(w => ({ id: w.id, status: w.status }))).toEqual([{ id: wu.id, status: 'active' }]);
      // M1 ack 搬移：无 activity 的合成条目 ack 后直接移出 state outbox（不产生历史行）
      expect(readState(wu.id).outbox.some(entry => entry.id === `outbox:${wu.id}:recovery-test`)).toBe(false);

      // 再次启动扫描不重复投递，已完成 Effect 经 Receipt 跳过
      delivered.length = 0;
      expect(await dispatchAllPendingOutbox(restartedStore)).toBe(0);
      const recovered = await new EffectService(restartedStore).recover(async () => { handlerCalls++; return {}; });
      expect(recovered.attempted).toBe(0);
      expect(handlerCalls).toBe(1);
      expect(delivered).toEqual([]);
    } finally {
      eventBus.unsubscribe('workunit.status_changed', listener);
    }
  });

  it('真实子进程重启：从 state.json 扫描未处理 outbox 并续投', async () => {
    const wu = await service.create({ scope: '子进程 outbox', type: 'task', status: 'unassigned' });
    const state = readState(wu.id);
    state.outbox.push({
      id: `outbox:${wu.id}:child-test`,
      kind: 'workunit.status_changed',
      payload: { snapshot: state.snapshot, previousStatus: 'pending' },
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(stateFile(wu.id), JSON.stringify(state));

    const entry = pathToFileURL(path.resolve(__dirname, '..', 'run-outbox-dispatcher.ts')).href;
    const script = `
      import { WorkUnitStore } from ${JSON.stringify(pathToFileURL(path.resolve(__dirname, '..', 'persistence.ts')).href)};
      import { dispatchAllPendingOutbox } from ${JSON.stringify(entry)};
      import { eventBus } from '@dommaker/studio-shared';
      import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
      async function main() {
        eventBus.subscribe('workunit.status_changed', p => console.log('OUTBOX:' + p.workunit.id));
        const store = new WorkUnitStore(createFileStoreCore(process.argv[2]));
        await store.reconcileIndex();
        await dispatchAllPendingOutbox(store);
      }
      main().catch(err => { console.error(err); process.exit(1); });
    `;
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [path.resolve('node_modules/tsx/dist/cli.mjs'), '--eval', script, tmpDir], {
        cwd: path.resolve(__dirname, '../../../../..'),
        env: { ...process.env, STUDIO_DATA_DIR: tmpDir },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += String(chunk); });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}: ${stderr}`)));
    });
    expect(output).toContain(`OUTBOX:${wu.id}`);
    expect(readState(wu.id).outbox.some(entry => entry.id === `outbox:${wu.id}:child-test`)).toBe(false);
  }, 20_000);

  it('物理损坏 state.json：点查、列表、写入全部 fail-closed，绝不当作不存在覆盖', async () => {
    const wu = await service.create({ scope: '损坏保护', type: 'task', status: 'unassigned' });
    const original = fs.readFileSync(stateFile(wu.id), 'utf8');
    const corrupt = original.slice(0, original.length - 8);
    fs.writeFileSync(stateFile(wu.id), corrupt);

    const store = getWorkUnitStore();
    await expect(store.getIndex({ id: wu.id })).rejects.toBeInstanceOf(RunStateValidationError);
    await expect(store.mutateSnapshot(wu.id, s => ({ ...s, status: 'active' }))).rejects.toBeInstanceOf(RunStateValidationError);
    await expect(store.commitSnapshot(
      { type: 'updated', wuId: wu.id, timestamp: new Date().toISOString() },
      { ...JSON.parse(original).snapshot, status: 'active' },
    )).rejects.toBeInstanceOf(RunStateValidationError);
    expect(fs.readFileSync(stateFile(wu.id), 'utf8')).toBe(corrupt);

    // 重启扫描同样 fail-closed，且不把损坏文件当成不存在
    const restartedStore = new WorkUnitStore(createFileStoreCore(tmpDir));
    await expect(restartedStore.reconcileIndex()).rejects.toBeInstanceOf(RunStateValidationError);
    await expect(restartedStore.getIndex()).rejects.toBeInstanceOf(RunStateValidationError);
    expect(fs.readFileSync(stateFile(wu.id), 'utf8')).toBe(corrupt);
  });

  it('公开 REST 与 SSE 在 v12 state.json 上保持兼容', async () => {
    initWorkunitEventsBridge();
    const sseEvents: Array<{ event_type: string; data: { workunit?: { id: string; status: string } } }> = [];
    const onEvent = (envelope: (typeof sseEvents)[number]) => sseEvents.push(envelope);
    eventBus.subscribe('events', onEvent);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 'operator-1', actorType: 'Operator' } as never;
      next();
    });
    app.use('/workunits', workunitOpenRoutes, workunitWriteRoutes);
    const server: Server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/workunits`;
    try {
      const createdRes = await fetch(base, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'REST 兼容', type: 'task', status: 'unassigned' }),
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json() as { data: { id: string } }).data;

      const listRes = await fetch(`${base}?q=REST`);
      const list = await listRes.json() as { data: Array<{ id: string }>; pagination: { total: number } };
      expect(list.pagination.total).toBe(1);
      expect(list.data[0].id).toBe(created.id);

      const detailRes = await fetch(`${base}/${created.id}`);
      expect((await detailRes.json() as { data: { status: string } }).data.status).toBe('unassigned');
      expect(fs.existsSync(stateFile(created.id))).toBe(true);
      expect(sseEvents.some(e => e.event_type === 'workunit.created' && e.data.workunit?.id === created.id)).toBe(true);
    } finally {
      eventBus.unsubscribe('events', onEvent);
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('恢复包读口经 RunStateStore 点查返回当前 Assignment 与 StepRecord', async () => {
    const wu = await service.create({ scope: '恢复包', type: 'task', status: 'unassigned' });
    await service.claim(wu.id, 'inst-1');
    const snap = (await (await workUnitSnapshotReader()).list({ id: wu.id }))[0];
    expect(snap.id).toBe(wu.id);
    expect(snap.assignments).toHaveLength(1);
  });
});
