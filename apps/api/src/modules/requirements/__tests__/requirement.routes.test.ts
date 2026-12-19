/**
 * Requirement API 路由测试（vision §5.3）
 *
 * 挂载 createRequirementRoutes(tmpFileStore) 到 express app，
 * 监听临时端口后用 fetch 验证 happy paths + 校验错误。
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import { createRequirementRoutes } from '../requirement.routes.js';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { initStore, resetStoreForTesting } from '../../../core/store.js';

let tmpDir: string;
let fileStore: FileStore;
let server: Server;
let base: string;

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'req-routes-test-'));
  fileStore = initStore(tmpDir);

  const app = express();
  app.use(express.json());
  // P2-e：镜像 route-registry 挂载姿态（open 无鉴权 + write 挂 authNotGuest）
  const { openRoutes, writeRoutes } = createRequirementRoutes(fileStore);
  const { requireAuth, requireNotGuest } = await import('../../../middleware/auth.js');
  app.use('/api/v1/requirements', openRoutes, requireAuth(), requireNotGuest(), writeRoutes);
  // 与生产一致的兜底错误形状
  app.use((err: any, _req: any, res: any, _next: any) => {
    res.status(500).json({ success: false, error: err?.message ?? 'Internal error' });
  });

  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}/api/v1/requirements`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  resetStoreForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Requirement API (vision §5.3)', () => {
  it('POST / creates a requirement (201 + REQ id)', async () => {
    const { status, json } = await api('POST', '/', { title: '手动需求', description: 'desc' });

    expect(status).toBe(201);
    expect(json.data.id).toBe('REQ-0001');
    expect(json.data.title).toBe('手动需求');
    expect(json.data.status).toBe('open');
    expect(json.data.createdBy).toBe('manual');
    expect(json.data.description).toBe('desc');
  });

  it('POST / without title → 400', async () => {
    for (const body of [{}, { title: '' }, { title: '   ' }, { title: 123 }]) {
      const { status, json } = await api('POST', '/', body);
      expect(status).toBe(400);
      expect(json.error.message).toContain('title');
    }
  });

  it('POST / with non-string-array docs → 400', async () => {
    const { status } = await api('POST', '/', { title: 'x', docs: ['ok', 1] });
    expect(status).toBe(400);
  });

  it('GET / lists requirements with filters', async () => {
    await api('POST', '/', { title: 'CH1 需求', channelId: 'ch-1' });
    await api('POST', '/', { title: 'CH2 需求', channelId: 'ch-2' });

    const all = await api('GET', '/');
    expect(all.status).toBe(200);
    expect(all.json.data.length).toBeGreaterThanOrEqual(3);

    const filtered = await api('GET', '/?channelId=ch-1');
    expect(filtered.json.data.length).toBe(1);
    expect(filtered.json.data[0].title).toBe('CH1 需求');

    const byStatus = await api('GET', '/?status=open');
    expect(byStatus.json.data.every((r: any) => r.status === 'open')).toBe(true);
  });

  it('GET / with invalid status → 400', async () => {
    const { status, json } = await api('GET', '/?status=bogus');
    expect(status).toBe(400);
    expect(json.error.message).toContain('status');
  });

  it('GET /:id returns the requirement; unknown → 404', async () => {
    const created = (await api('POST', '/', { title: '单个查询' })).json.data;

    const found = await api('GET', `/${created.id}`);
    expect(found.status).toBe(200);
    expect(found.json.data.id).toBe(created.id);

    const missing = await api('GET', '/REQ-9999');
    expect(missing.status).toBe(404);
    expect(missing.json.error.message).toContain('Requirement not found');
  });

  it('PATCH /:id updates status/title/docs', async () => {
    const created = (await api('POST', '/', { title: '待更新' })).json.data;

    const { status, json } = await api('PATCH', `/${created.id}`, {
      status: 'in-progress',
      title: '已更新',
      docs: ['docs/a.md'],
    });
    expect(status).toBe(200);
    expect(json.data.status).toBe('in-progress');
    expect(json.data.title).toBe('已更新');
    expect(json.data.docs).toEqual(['docs/a.md']);
  });

  it('PATCH /:id invalid status / empty title / bad docs → 400; unknown → 404', async () => {
    const created = (await api('POST', '/', { title: '校验需求' })).json.data;

    expect((await api('PATCH', `/${created.id}`, { status: 'bogus' })).status).toBe(400);
    expect((await api('PATCH', `/${created.id}`, { title: '  ' })).status).toBe(400);
    expect((await api('PATCH', `/${created.id}`, { docs: 'not-array' })).status).toBe(400);
    expect((await api('PATCH', '/REQ-9999', { status: 'done' })).status).toBe(404);
  });

  it('GET /:id/chain returns requirement + workunit summaries', async () => {
    const created = (await api('POST', '/', { title: '链路需求' })).json.data;
    const wuService = new WorkUnitService(fileStore);
    const wu = await wuService.create({ scope: '链路任务', reqId: created.id, status: 'unassigned', assigneeId: 'agent-9' });

    const { status, json } = await api('GET', `/${created.id}/chain`);
    expect(status).toBe(200);
    expect(json.data.requirement.id).toBe(created.id);
    // §10：chain 条目自带 type/createdAt/claimedAt/completedAt（createdAt 动态，分开断言）
    expect(json.data.workunits).toHaveLength(1);
    const [entry] = json.data.workunits;
    expect(entry).toMatchObject({
      id: wu.id, title: '链路任务', status: 'unassigned', assigneeId: 'agent-9',
      metadata: null, type: 'task', claimedAt: null, completedAt: null,
    });
    expect(Number.isNaN(Date.parse(entry.createdAt))).toBe(false);
  });

  it('GET /:id/chain unknown → 404', async () => {
    const { status } = await api('GET', '/REQ-9999/chain');
    expect(status).toBe(404);
  });

  // #387 批量徽章统计：单请求出每需求 {finished,total}（消 PMO 页逐项目 getChain 的 N+1）
  it('GET /chain-stats 批量统计；不存在的需求 key 缺省', async () => {
    const r1 = (await api('POST', '/', { title: '统计甲' })).json.data;
    const r2 = (await api('POST', '/', { title: '统计乙' })).json.data;
    const wuService = new WorkUnitService(fileStore);
    await wuService.create({ scope: '完', reqId: r1.id, status: 'done' });
    await wuService.create({ scope: '活', reqId: r1.id, status: 'active' });
    await wuService.create({ scope: '空', reqId: r2.id, status: 'unassigned' });

    const { status, json } = await api('GET', `/chain-stats?reqIds=${r1.id},${r2.id},REQ-99999`);
    expect(status).toBe(200);
    expect(json.data[r1.id]).toEqual({ finished: 1, total: 2 });
    expect(json.data[r2.id]).toEqual({ finished: 0, total: 1 });
    expect(json.data['REQ-99999']).toBeUndefined();
  });

  it('GET /chain-stats 缺 reqIds → 400', async () => {
    const { status } = await api('GET', '/chain-stats');
    expect(status).toBe(400);
  });

  // B3a 工程归属链（决策 D2）：projectId 挂接 —— PMO 项目经 projectService 写入
  // （落 #219 setup 钉的隔离根 projects/，非真实 ~/.studio），用例结束统一删除。
  describe('B3a: projectId 挂接', () => {
    let projectId: string | null = null;

    afterEach(async () => {
      if (projectId) {
        const { projectService } = await import('../../pmo/project.service.js');
        await projectService.delete(projectId).catch(() => { /* 忽略 */ });
        projectId = null;
      }
    });

    it('POST / with valid projectId → 201 + 落档', async () => {
      const { projectService } = await import('../../pmo/project.service.js');
      const project = await projectService.create({ title: `b3a-routes-${Date.now()}` });
      projectId = project.id;

      const { status, json } = await api('POST', '/', { title: '挂项目需求', projectId: project.id });

      expect(status).toBe(201);
      expect(json.data.projectId).toBe(project.id);
    });

    it('POST / with non-existent projectId → 400', async () => {
      const { status, json } = await api('POST', '/', { title: '挂空项目', projectId: 'proj-no-such-b3a' });

      expect(status).toBe(400);
      expect(json.error.message).toContain('Project not found');
    });

    it('POST / with non-string projectId → 400', async () => {
      const { status } = await api('POST', '/', { title: '类型错误', projectId: 123 });
      expect(status).toBe(400);
    });

    it('PATCH /:id 挂接 / 清除 projectId；bogus → 400', async () => {
      const { projectService } = await import('../../pmo/project.service.js');
      const project = await projectService.create({ title: `b3a-routes-${Date.now()}` });
      projectId = project.id;
      const created = (await api('POST', '/', { title: '待挂接' })).json.data;

      const linked = await api('PATCH', `/${created.id}`, { projectId: project.id });
      expect(linked.status).toBe(200);
      expect(linked.json.data.projectId).toBe(project.id);

      const cleared = await api('PATCH', `/${created.id}`, { projectId: null });
      expect(cleared.status).toBe(200);
      expect(cleared.json.data.projectId).toBeNull();

      expect((await api('PATCH', `/${created.id}`, { projectId: 'proj-no-such-b3a' })).status).toBe(400);
      expect((await api('PATCH', `/${created.id}`, { projectId: 42 })).status).toBe(400);
    });
  });
});
