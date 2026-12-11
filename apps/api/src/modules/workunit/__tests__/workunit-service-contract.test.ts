import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore, type FileStore } from '@dommaker/studio-shared/file-io';
import { FileStore as Store } from '@dommaker/studio-shared';
import { registerWorkUnitPersistencePorts } from '../../../bootstrap/workunit-persistence-sinks.js';
import { resetStoreForTesting, initStore, getWorkUnitStore } from '../../../core/store.js';
import { WorkUnitStore } from '../persistence.js';
import { WorkUnitService } from '../workunit-review.js';
import { WorkUnitCrudService, type WorkUnitLifecycleRepository } from '../workunit-crud.js';
import { WorkUnitQueryService } from '../workunit-query.js';
import { WorkUnitLifecycleService, type WorkUnitLifecyclePersistence } from '../workunit-lifecycle.js';
import { WorkUnitReviewService } from '../workunit-review.js';
import { parseSnapshotMetadata, projectSnapshotMetadata } from '../run-partitions.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

let tmpDir: string;
let fileStore: FileStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-service-contract-'));
  fileStore = initStore(tmpDir);
  registerWorkUnitPersistencePorts();
});

afterEach(() => {
  resetStoreForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('M4 WorkUnit 用例 owner 行为契约（替代 prototype/源码钉线）', () => {
  it('Query owner 可独立构造并完成点查、分页过滤与最近完成查询', async () => {
    const query = new WorkUnitQueryService(fileStore, getWorkUnitStore());
    const crud = new WorkUnitCrudService(fileStore);
    const first = await crud.create({ scope: '独立查询一', type: 'task', status: 'unassigned' });
    const done = await crud.create({ scope: '独立查询二', type: 'task', status: 'done', completedAt: new Date() });
    await crud.update(done.id, { assigneeId: 'inst-1' });

    expect((await query.getById(first.id))?.id).toBe(first.id);
    expect((await query.list({ q: '独立查询' })).total).toBe(2);
    expect((await query.list({ status: 'unassigned' })).data.map(w => w.id)).toEqual([first.id]);
    expect((await query.lastDoneByAssignee(['inst-1']))['inst-1']?.id).toBe(done.id);
  });

  it('Lifecycle owner 仅依赖窄仓储接口即可驱动状态机、关闭锚点与父聚合回调', async () => {
    const repository = new WorkUnitCrudService(fileStore);
    const aggregateParentStatus = vi.fn().mockResolvedValue(undefined);
    const lifecycleRepo: WorkUnitLifecycleRepository = {
      aggregateParentStatus,
      expandRoutingHead: vi.fn(),
      publishStatusChanged: snapshot => repository.publishStatusChanged(snapshot),
    };
    const lifecycle = new WorkUnitLifecycleService(fileStore, lifecycleRepo, getWorkUnitStore());
    const wu = await repository.create({ scope: '独立状态机', type: 'task', status: 'unassigned' });

    const active = await lifecycle.transitionStatus(wu.id, 'active');
    expect(active.status).toBe('active');
    const closed = await lifecycle.close(wu.id, { reason: '不需要', closedBy: 'human-command' });
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).toBeInstanceOf(Date);
    expect(closed.completedAt?.toISOString()).toBe(closed.closedAt?.toISOString());
    expect(aggregateParentStatus).toHaveBeenCalledWith(wu.id);
  });

  it('Review owner 通过注入的 LifecyclePersistence 窄口落评审结论与 L1 证据', async () => {
    const store = getWorkUnitStore();
    const crud = new WorkUnitCrudService(fileStore);
    const query = new WorkUnitQueryService(fileStore, store);
    const lifecycle = new WorkUnitLifecycleService(fileStore, crud, store);
    const persistSpy = vi.spyOn(lifecycle, 'persistSnapshot');
    const persistence: WorkUnitLifecyclePersistence = { persistSnapshot: (c, m, o) => lifecycle.persistSnapshot(c, m, o) };
    const review = new WorkUnitReviewService(persistence, query, crud, fileStore, store);
    const wu = await crud.create({ scope: '独立评审', type: 'task', status: 'in_review' });

    const l1 = await review.recordL1Verification(wu.id, { by: 'op-1', ran: ['pnpm test'], source: 'convention' });
    expect(parseSnapshotMetadata(l1).attestations?.l1?.verdict).toBe('approved');
    const passed = await review.reviewPassed(wu.id, { kind: 'human-confirm', by: 'op-1', summary: '验收通过' });
    expect(passed.status).toBe('done');
    expect(parseSnapshotMetadata(passed).attestations?.l3?.summary).toBe('验收通过');
    expect(persistSpy).toHaveBeenCalledTimes(2);
  });

  it('WorkUnitService 门面组合 CRUD/Claim/状态机/评审/Mandate 且公开数据形状稳定', async () => {
    const service = new WorkUnitService(fileStore);
    const created = await service.create({
      scope: '门面全链路', type: 'task', status: 'unassigned',
      metadata: { priority: 'high', ac: ['AC-1'] },
    });
    expect(created).toMatchObject({
      parentId: null, type: 'task', scope: '门面全链路', status: 'unassigned',
      assigneeId: null, channelId: null, projectPath: null, reqId: null, assigneeRoleId: null,
      failureType: null, retryCount: 0, timeoutAt: null, claimedAt: null, completedAt: null,
    });
    expect(created.createdAt).toBeInstanceOf(Date);
    expect(created.updatedAt).toBeInstanceOf(Date);
    expect(JSON.parse(created.metadata!)).toEqual({ priority: 'high', ac: ['AC-1'] });

    const claimed = await service.claim(created.id, 'inst-1');
    expect(claimed.status).toBe('active');
    expect(claimed.execution?.current?.status).toBe('queued');

    await service.transitionStatus(created.id, 'in_review');
    const passed = await service.reviewPassed(created.id, { kind: 'human-confirm', by: 'op-1' });
    expect(passed.status).toBe('done');
    expect(JSON.parse(passed.metadata!).attestations.l3).toMatchObject({ verdict: 'approved', by: 'op-1' });

    const rejected = await service.create({ scope: '打回链', type: 'task', status: 'in_review' });
    const back = await service.reviewRejected(rejected.id, '需修改');
    expect(back.status).toBe('active');
    expect(JSON.parse(back.metadata!)._consecutiveReviewRejections).toBe(1);

    const reopened = await service.authorizeMandate(created.id, { id: 'op-1', type: 'Operator' }, { budget: { tokens: 5000 } });
    expect(reopened.mandate?.budget.tokens).toBe(5000);
    expect(JSON.parse(reopened.metadata!).tokenBudget).toBe(5000);
  });

  it('旧 v12 state.json（无分区、仅 metadata）只读兼容，新写后迁移到 typed 分区且组合值不变', async () => {
    const store = new WorkUnitStore(createFileStoreCore(tmpDir));
    const service = new WorkUnitService(fileStore, undefined, store);
    const legacySnapshot: WorkUnitSnapshot = {
      id: 'legacy-v12', parentId: null, type: 'task', scope: '旧格式', assigneeId: null,
      status: 'blocked', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
      projectPath: null, metadata: JSON.stringify({
        waitingForInput: true, waitingReason: 'plan-ruling',
        planRulings: [{ question: 'q', suggestion: 's' }],
        attestations: { l1: { verdict: 'approved', by: 'ci', at: '2026-01-01T00:00:00.000Z', kind: 'verify' } },
        mergeReceipt: { id: 'm1', merged: true, targetBranch: 'main', mergeCommit: 'abc', verification: { status: 'passed', ran: [] } },
      }),
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      claimedAt: null, completedAt: null,
    };
    await store.runStates.create(legacySnapshot);

    const before = await service.getById('legacy-v12');
    expect(parseSnapshotMetadata(before!)).toMatchObject({ waitingForInput: true, waitingReason: 'plan-ruling' });

    await service.reviewPassed('legacy-v12', { kind: 'human-confirm', by: 'op-2' }).catch(() => null);
    const raw = (await store.getIndex({ id: 'legacy-v12' }))[0];
    const after = await service.getById('legacy-v12');
    expect(raw).toBeDefined();
    expect(projectSnapshotMetadata(raw!)).toBe(after!.metadata);
  });
});
