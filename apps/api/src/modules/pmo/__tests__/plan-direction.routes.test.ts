import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { FileStore } from '@dommaker/studio-shared';

import { ExecutionJournal, WorkUnitService, parseSnapshotMetadata } from '../../workunit/index.js';
import { pmoPlanDecisionWriteRoutes } from '../plan-decision.routes.js';
import { projectService } from '../project.service.js';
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

describe('#567 POST /workunits/:id/direction（PMO 方向锁定提交）', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/workunits', requireAuth(), requireNotGuest(), pmoPlanDecisionWriteRoutes);
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    base = `http://127.0.0.1:${port}/workunits`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-direction-route-'));
    fileStore = initStore(tmpDir);
    wuService = new WorkUnitService(fileStore);
  });

  afterEach(() => {
    resetStoreForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function createDirectionWu(directions: unknown = DIRECTIONS) {
    return wuService.create({
      scope: '规划需求', type: 'plan', status: 'blocked', assigneeId: 'instance-1',
      metadata: { waitingForInput: true, waitingReason: 'plan-direction', ...(directions ? { planDirections: directions } : {}) },
    });
  }

  function post(id: string, body?: unknown) {
    return fetch(`${base}/${id}/direction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  it('200：blocked + 待选 planDirections + 合法 choice → PMO 落账并复活同会话', async () => {
    const project = await projectService.create({ title: '方向项目' });
    const wu = await createDirectionWu();
    await projectService.update(project.id, { map: { destination: '方向项目', fog: [{ id: 'fog-1', question: DIRECTIONS.question, wuId: null, status: 'open' }], decisions: [] } });
    await new ExecutionJournal().recordStepResult({
      wu, metadata: {}, action: 'need_input',
      result: { action: 'need_input', summary: '选择方向', metadataUpdates: { pmoId: project.id, planDirections: DIRECTIONS } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    const res = await post(wu.id, { choice: '自研', note: '要可控' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('active');
    const meta = parseSnapshotMetadata(body.data);
    expect(meta.planDirections).toBeUndefined();
    expect(meta.waitingReason).toBeUndefined();
    expect(meta.pendingReplies?.[0]).toContain('自研');
    const updatedProject = await projectService.get(project.id);
    expect(updatedProject?.map?.decisions[0]?.summary).toContain('方向：自研');
    expect(updatedProject?.map?.fog[0]?.status).toBe('resolved');
    await projectService.delete(project.id);
  });

  it('404：WU 不存在', async () => {
    expect((await post('wu-x', { choice: '自研' })).status).toBe(404);
  });

  it('409：非 blocked / 无待选 planDirections', async () => {
    const active = await wuService.create({ scope: '进行中', type: 'plan', status: 'active' });
    expect((await post(active.id, { choice: '自研' })).status).toBe(409);

    const empty = await createDirectionWu(null);
    expect((await post(empty.id, { choice: '自研' })).status).toBe(409);
  });

  it('400：载荷非法（缺 choice / choice 不在候选内）', async () => {
    const wu = await createDirectionWu();
    expect((await post(wu.id, {})).status).toBe(400);
    expect((await post(wu.id, { choice: '第三条路' })).status).toBe(400);
    expect((await post(wu.id, { note: '只有说明' })).status).toBe(400);
  });
});
