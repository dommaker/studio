/**
 * routes.ts 门面测试（T3 拆分新增，pre-commit TDD 门禁）。
 *
 * 验证拆分后门面（default export router）：
 * 1. 全部 6 个子路由的 21 个 (method, path) 完整注册（集合比较）；
 * 2. 关键顺序约束：GET /constraints/stats 必须在 GET /constraints/:id 之前；
 * 3. HTTP 层冒烟：/health 可达，已删除的 /sessions、/agents、/validate 返回 404。
 * HOME 指向临时目录隔离 knowledge-bus 链路。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

interface FlatRoute { method: string; path: string }

function flattenRoutes(router: any): FlatRoute[] {
  const out: FlatRoute[] = [];
  for (const layer of router.stack) {
    if (layer.route) {
      for (const m of Object.keys(layer.route.methods)) {
        out.push({ method: m.toUpperCase(), path: layer.route.path });
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      out.push(...flattenRoutes(layer.handle));
    }
  }
  return out;
}

/** 原单文件的全部路由（集合顺序无关，仅用于存在性校验）。
 *  harness 0.17.0（ADR-0001 决策 8）：删 /evolve、/constraints/:id/degrade、
 *  /constraints/:id/schedule，增 GET /constraints/retired → 42 个。
 *  harness 1.2.0（ADR-0003）：删 guards.routes（/check-input、/check-output、
 *  /sandbox 随 InputGuardrail/OutputGuardrail/Sandbox 移除）→ 39 个；
 *  删 /diagnose、/check-spec、/verify、/verify/rules、/dashboard
 *  （孤儿子系统断链，前端零消费）→ 34 个；
 *  ADR-0033 子项 8：增 POST /constraints/propose-upgrade → 35 个。
 *  #648：删 proposals.routes（/proposals、/proposals/:id/review、
 *  /proposals/:id/execute，legacy 面退役）→ 32 个。
 *  #659：删 cso.routes（恒返回 valid 的孤儿端点）→ 31 个。
 *  2026-12-10：删无生产消费的 sessions 四端点与 agents 六端点 → 21 个。 */
const EXPECTED: Array<[string, string]> = [
  // traces.routes
  ['GET', '/traces'], ['POST', '/traces'], ['GET', '/analysis'],
  ['GET', '/analysis/anomalies'],
  // constraints.routes
  ['GET', '/constraints'], ['GET', '/constraints/stats'], ['GET', '/constraints/retired'],
  ['GET', '/constraints/:id'], ['POST', '/constraints/:id/rollback'],
  ['POST', '/constraints/propose-upgrade'],
  ['POST', '/check-constraints'],
  // knowledge.routes
  ['POST', '/knowledge/query'], ['GET', '/knowledge'], ['GET', '/knowledge/:id'],
  ['POST', '/knowledge'], ['DELETE', '/knowledge/:id'], ['POST', '/knowledge/lint'],
  // sessions.routes（Session 四端点已删，token 估算保留）
  ['POST', '/estimate-tokens'],
  // diagnostics.routes
  ['POST', '/classify'], ['POST', '/failures'],
  // dashboard.routes
  ['GET', '/health'],
];

let tmpHome: string;
let prevHome: string | undefined;
let harnessRoutes: any;
let server: Server;
let baseHarness: string;

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-facade-'));
  prevHome = process.env.HOME;
  process.env.HOME = tmpHome;

  const mod = await import('../routes.js');
  harnessRoutes = mod.default;

  const app = express();
  app.use(express.json());
  app.use('/api/v1/harness', harnessRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as AddressInfo).port;
  baseHarness = `http://127.0.0.1:${port}/api/v1/harness`;
}, 30000);

afterAll(async () => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  await new Promise<void>(resolve => server?.close(() => resolve()));
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('harness routes facade', () => {
  it('default-exports an express router', () => {
    expect(typeof harnessRoutes.use).toBe('function');
    expect(typeof harnessRoutes.handle).toBe('function');
  });

  it('all 6 sub-routers fully registered: 21 routes (set comparison)', () => {
    const flat = flattenRoutes(harnessRoutes);
    const actualSet = new Set(flat.map(r => `${r.method} ${r.path}`));
    const expectedSet = new Set(EXPECTED.map(r => `${r[0]} ${r[1]}`));

    const missing = EXPECTED.filter(r => !actualSet.has(`${r[0]} ${r[1]}`));
    const extra = flat.filter(r => !expectedSet.has(`${r.method} ${r.path}`));

    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
    expect(flat).toHaveLength(21);
  });

  it('GET /constraints/stats registered before GET /constraints/:id (no shadowing)', () => {
    const flat = flattenRoutes(harnessRoutes);
    const statsIdx = flat.findIndex(r => r.method === 'GET' && r.path === '/constraints/stats');
    const idIdx = flat.findIndex(r => r.method === 'GET' && r.path === '/constraints/:id');
    expect(statsIdx).not.toBe(-1);
    expect(idIdx).not.toBe(-1);
    expect(statsIdx).toBeLessThan(idIdx);
  });

  it('GET /api/v1/harness/health reachable (200 ok)', async () => {
    const res = await fetch(`${baseHarness}/health`);
    expect(res.status).toBe(200);
    // { data } 壳（批次 6/7）
    expect(await res.json()).toEqual({ data: { status: 'ok', harness: 'connected', constraintsActive: true } });
  });

  it('retired Session surface is gone: POST /sessions → 404', async () => {
    const res = await fetch(`${baseHarness}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 's1' }),
    });
    expect(res.status).toBe(404);
  });

  it('retired Agent surface is gone: GET /agents → 404', async () => {
    const res = await fetch(`${baseHarness}/agents`);
    expect(res.status).toBe(404);
  });

  it('retired CSO surface is gone (#659): GET /validate → 404', async () => {
    const res = await fetch(`${baseHarness}/validate`);
    expect(res.status).toBe(404);
  });

  it('unregistered path falls through to Express 404', async () => {
    const res = await fetch(`${baseHarness}/no-such-endpoint`);
    expect(res.status).toBe(404);
  });

  it('retired proposals surface is gone (#648): GET /proposals → 404', async () => {
    const res = await fetch(`${baseHarness}/proposals`);
    expect(res.status).toBe(404);
  });
});
