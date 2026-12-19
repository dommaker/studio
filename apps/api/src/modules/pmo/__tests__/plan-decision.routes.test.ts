import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { FileStore } from '@dommaker/studio-shared';
import { workUnitResponseSchema } from '@dommaker/studio-contract';

import { ExecutionJournal, WorkUnitService } from '../../workunit/index.js';
import { pmoPlanDecisionWriteRoutes } from '../plan-decision.routes.js';
import { PlanRulingError, submitPlanRuling } from '../plan-ruling.js';
import { PlanDirectionError, submitPlanDirection } from '../plan-direction.js';
import { requireAuth, requireNotGuest } from '../../../middleware/auth.js';
import { initStore, resetStoreForTesting } from '../../../core/store.js';

const DIRECTIONS = {
  question: '自研还是引入依赖？',
  options: [
    { name: '自研', summary: '自研调度内核', tradeoffs: '可控但慢', impact: '触及 scheduler 模块', recommended: true },
    { name: '引入依赖', summary: '引入 bullmq', tradeoffs: '快但多一个依赖', impact: '触及 api 与 daemon', recommended: false },
  ],
};

let tmpDir: string;
let fileStore: FileStore;
let wuService: WorkUnitService;

async function createParkedPlan(metadata: Record<string, unknown>) {
  const wu = await wuService.create({
    scope: '规划需求', type: 'plan', status: 'active', assigneeId: 'instance-1',
  });
  await wuService.transitionStatus(wu.id, 'blocked');
  await new ExecutionJournal().recordStepResult({
    wu, metadata: {}, action: 'need_input',
    result: { action: 'need_input', summary: '等待人工提交', metadataUpdates: { waitingForInput: true, ...metadata } },
    guardUpdates: {}, freshnessUpdates: {},
    bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
  });
  return wu;
}

describe('PMO plan-decision HTTP 适配器契约（/workunits/:id/ruling | /direction）', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    // 与 route-registry 挂载姿态一致：同一前缀共挂 ruling/direction 两个写端点
    app.use('/api/v1/workunits', requireAuth(), requireNotGuest(), pmoPlanDecisionWriteRoutes);
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    base = `http://127.0.0.1:${(addr as { port: number }).port}/api/v1/workunits`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-decision-route-'));
    fileStore = initStore(tmpDir);
    wuService = new WorkUnitService(fileStore);
  });

  afterEach(() => {
    resetStoreForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function post(path: string, body?: unknown) {
    return fetch(`${base}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  it('ruling 与 direction 共挂同一前缀；成功响应统一为 { data } wire envelope（ISO 日期字符串）', async () => {
    const rulingWu = await createParkedPlan({
      waitingReason: 'plan-ruling',
      planRulings: [{ question: '存储选型？', suggestion: 'SQLite' }],
    });
    const rulingRes = await post(`${rulingWu.id}/ruling`, {
      items: [{ question: '存储选型？', action: 'accept', conclusion: 'SQLite' }],
    });
    expect(rulingRes.status).toBe(200);
    const rulingBody = await rulingRes.json();
    expect(Object.keys(rulingBody)).toEqual(['data']);
    expect(workUnitResponseSchema.safeParse(rulingBody).success).toBe(true);
    expect(rulingBody.data).toMatchObject({ id: rulingWu.id, status: 'active' });
    expect(typeof rulingBody.data.createdAt).toBe('string');
    expect(typeof rulingBody.data.updatedAt).toBe('string');

    const directionWu = await createParkedPlan({
      waitingReason: 'plan-direction',
      planDirections: DIRECTIONS,
    });
    const directionRes = await post(`${directionWu.id}/direction`, { choice: '自研' });
    expect(directionRes.status).toBe(200);
    const directionBody = await directionRes.json();
    expect(Object.keys(directionBody)).toEqual(['data']);
    expect(workUnitResponseSchema.safeParse(directionBody).success).toBe(true);
    expect(directionBody.data).toMatchObject({ id: directionWu.id, status: 'active' });

    expect((await fetch(`${base}/${rulingWu.id}/ruling`)).status).toBe(404);
    expect((await post(`${rulingWu.id}/unknown`, {})).status).toBe(404);
  });

  it.each([
    ['ruling', { items: [{ question: 'q', action: 'accept', conclusion: 'c' }] }],
    ['direction', { choice: '自研' }],
  ] as const)('%s：404 NOT_FOUND 与 409 NOT_BLOCKED 错误码映射', async (kind, body) => {
    const missing = await post(`wu-missing/${kind}`, body);
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.code).toBe('NOT_FOUND');

    const active = await wuService.create({ scope: '进行中', type: 'plan', status: 'active' });
    const notBlocked = await post(`${active.id}/${kind}`, body);
    expect(notBlocked.status).toBe(409);
    expect((await notBlocked.json()).error.code).toBe('NOT_BLOCKED');
  });

  it('ruling：无待裁项 409 NO_PENDING_RULING；采纳缺结论 400 INVALID_RULING', async () => {
    const empty = await createParkedPlan({ waitingReason: 'plan-ruling' });
    const noPending = await post(`${empty.id}/ruling`, { items: [{ question: 'q', action: 'reopen' }] });
    expect(noPending.status).toBe(409);
    expect((await noPending.json()).error.code).toBe('NO_PENDING_RULING');

    const pending = await createParkedPlan({
      waitingReason: 'plan-ruling',
      planRulings: [{ question: 'q', suggestion: 's' }],
    });
    const invalid = await post(`${pending.id}/ruling`, { items: [{ question: 'q', action: 'accept' }] });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe('INVALID_RULING');
  });

  it('direction：无待选方向 409 NO_PENDING_DIRECTION；候选外 choice 400 INVALID_DIRECTION', async () => {
    const empty = await createParkedPlan({ waitingReason: 'plan-direction' });
    const noPending = await post(`${empty.id}/direction`, { choice: '自研' });
    expect(noPending.status).toBe(409);
    expect((await noPending.json()).error.code).toBe('NO_PENDING_DIRECTION');

    const pending = await createParkedPlan({
      waitingReason: 'plan-direction',
      planDirections: DIRECTIONS,
    });
    const invalid = await post(`${pending.id}/direction`, { choice: '第三条路' });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe('INVALID_DIRECTION');
  });

  it('非领域异常不被吞成 4xx：存储/内部错误仍走 500 边界', async () => {
    const rulingSpy = vi.spyOn(await import('../plan-ruling.js'), 'submitPlanRuling')
      .mockRejectedValueOnce(new Error('unexpected disk failure'));
    const directionSpy = vi.spyOn(await import('../plan-direction.js'), 'submitPlanDirection')
      .mockRejectedValueOnce(new PlanDirectionError('bad choice', 'INVALID_DIRECTION'));
    try {
      expect((await post('wu-1/ruling', { items: [{ question: 'q', action: 'reopen' }] })).status).toBe(500);
      expect((await post('wu-1/direction', { choice: '自研' })).status).toBe(400);
      expect(typeof submitPlanRuling).toBe('function');
      expect(typeof PlanRulingError).toBe('function');
    } finally {
      rulingSpy.mockRestore();
      directionSpy.mockRestore();
    }
  });
});
