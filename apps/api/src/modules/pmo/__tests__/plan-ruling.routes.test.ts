import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { FileStore } from '@dommaker/studio-shared';

import { WorkUnitService, parseSnapshotMetadata } from '../../workunit/index.js';
import { pmoPlanDecisionWriteRoutes } from '../plan-decision.routes.js';
import { projectService } from '../project.service.js';
import { requireAuth, requireNotGuest } from '../../../middleware/auth.js';
import { initStore, resetStoreForTesting } from '../../../core/store.js';

let tmpDir: string;
let fileStore: FileStore;
let wuService: WorkUnitService;

describe('#467 POST /workunits/:id/ruling（PMO 裁决轮提交）', () => {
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-ruling-route-'));
    fileStore = initStore(tmpDir);
    wuService = new WorkUnitService(fileStore);
  });

  afterEach(() => {
    resetStoreForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function createRulingWu(metadata: Record<string, unknown> = {}) {
    return wuService.create({
      scope: '规划需求', type: 'plan', status: 'blocked', assigneeId: 'instance-1',
      metadata: {
        waitingForInput: true, waitingReason: 'plan-ruling',
        planRulings: [{ question: '存储选型？', suggestion: 'SQLite' }],
        ...metadata,
      },
    });
  }

  function post(id: string, body?: unknown) {
    return fetch(`${base}/${id}/ruling`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  it('200：blocked + 待裁 rulings + 合法 items → PMO 落账并复活同会话，返回更新后 WU', async () => {
    const project = await projectService.create({ title: '裁决项目' });
    const wu = await createRulingWu({ pmoId: project.id });

    const items = [{ question: '存储选型？', action: 'accept', conclusion: 'SQLite' }];
    const res = await post(wu.id, { items });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('active');
    const meta = parseSnapshotMetadata(body.data);
    expect(meta.planRulings).toBeUndefined();
    expect(meta.waitingReason).toBeUndefined();
    expect(meta.pendingReplies?.[0]).toContain('SQLite');
    const updatedProject = await projectService.get(project.id);
    expect(updatedProject?.map?.decisions).toEqual([expect.objectContaining({ wuId: wu.id, summary: 'SQLite' })]);
    await projectService.delete(project.id);
  });

  it('404：WU 不存在', async () => {
    expect((await post('wu-x', { items: [{ question: 'q', action: 'reopen' }] })).status).toBe(404);
  });

  it('409：非 blocked / 无待裁 rulings', async () => {
    const active = await wuService.create({ scope: '进行中', type: 'plan', status: 'active' });
    expect((await post(active.id, { items: [{ question: 'q', action: 'reopen' }] })).status).toBe(409);

    const empty = await createRulingWu({ planRulings: [] });
    expect((await post(empty.id, { items: [{ question: 'q', action: 'reopen' }] })).status).toBe(409);
  });

  it('400：载荷非法（缺 items / 采纳缺结论 / 未知 action）', async () => {
    const wu = await createRulingWu();
    expect((await post(wu.id, {})).status).toBe(400);
    expect((await post(wu.id, { items: [{ question: 'q', action: 'accept' }] })).status).toBe(400);
    expect((await post(wu.id, { items: [{ question: 'q', action: 'maybe' }] })).status).toBe(400);
  });
});
