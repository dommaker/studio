/**
 * sessions.routes 路由测试（T3 拆分新增，pre-commit TDD 门禁）。
 *
 * mock @dommaker/harness（estimateTokens），挂载 sessionsRoutes。
 * 覆盖保留的 POST /estimate-tokens；原 Session 四端点已随路由删除。
 * HOME 指向临时目录隔离 knowledge-bus 链路。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express, { type Router } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('@dommaker/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/harness')>();
  return {
    ...actual,
    estimateTokens: (text: string) => text.length,
  };
});

let tmpHome: string;
let prevHome: string | undefined;
let server: Server;
let base: string;
let sessionsRoutes: Router;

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
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-sessions-routes-'));
  prevHome = process.env.HOME;
  process.env.HOME = tmpHome;

  sessionsRoutes = (await import('../sessions.routes.js')).sessionsRoutes;
  const app = express();
  app.use(express.json());
  app.use('/api/v1/harness', sessionsRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/harness`;
});

afterAll(async () => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('sessions.routes', () => {
  it('POST /estimate-tokens 400 without text/object', async () => {
    const res = await api('POST', '/estimate-tokens', {});
    expect(res.status).toBe(400);
    // 契约驱动（批次 6/7）：必填收 zod，错误统一 { error: { code, message } }
    expect(res.json.error.code).toBe('BAD_REQUEST');
    expect(res.json.error.message).toContain('text or object is required');
  });

  it('POST /estimate-tokens estimates text and object', async () => {
    const text = await api('POST', '/estimate-tokens', { text: 'hello' });
    expect(text.status).toBe(200);
    expect(text.json).toEqual({ data: { tokens: 5, method: 'character-based-estimate' } });

    const obj = await api('POST', '/estimate-tokens', { object: { a: 1 } });
    expect(obj.status).toBe(200);
    expect(obj.json.data.tokens).toBe(JSON.stringify({ a: 1 }).length);
    expect(obj.json.data.method).toBe('character-based-estimate');
  });

  it('POST /estimate-tokens 循环引用 object 不抛：兜底 tokens 记 0（旧 estimateObject 兜底语义）', async () => {
    const circular: Record<string, unknown> = { id: 'cyc' };
    circular.self = circular; // JSON.stringify 必抛 TypeError
    // 循环引用对象过不了 HTTP JSON 线（客户端序列化即抛），用中间件直接注入 req.body 走同一路由
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.body = { object: circular };
      next();
    });
    app.use('/api/v1/harness', sessionsRoutes);
    const srv = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1/harness/estimate-tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { tokens: 0, method: 'character-based-estimate' } });
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });
});
