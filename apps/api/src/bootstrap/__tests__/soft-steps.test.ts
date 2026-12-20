/**
 * bootstrap/soft-steps 测试（#686）：「失败只 log 不拒启」纪律的唯一固化点。
 * runSoftSteps：按表顺序执行、单项失败（同步抛/异步拒）只 warn 后继续、不外抛；
 * mountSoftSteps：同步返回、加载/挂载失败只 warn 不产生未处理拒绝。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';

import { runSoftSteps, mountSoftSteps } from '../soft-steps.js';
import { markReady, resetReadiness } from '../readiness.js';
import { app } from '../../app.js';
import { logger } from '@dommaker/studio-shared/node';

let server: Server | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  resetReadiness();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

describe('runSoftSteps', () => {
  it('按表顺序逐项执行', async () => {
    const calls: string[] = [];
    await runSoftSteps([
      { name: 'a', run: () => { calls.push('a'); } },
      { name: 'b', run: async () => { calls.push('b'); } },
    ]);
    expect(calls).toEqual(['a', 'b']);
  });

  it('单项同步抛错只 warn，不阻断后续、不外抛', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const calls: string[] = [];
    await expect(runSoftSteps([
      { name: 'bad', run: () => { throw new Error('boom'); } },
      { name: 'good', run: () => { calls.push('good'); } },
    ])).resolves.toBeUndefined();
    expect(calls).toEqual(['good']);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('bad');
  });

  it('单项异步拒绝同样只 warn 后继续', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const calls: string[] = [];
    await runSoftSteps([
      { name: 'bad', run: async () => { throw new Error('boom'); } },
      { name: 'good', run: () => { calls.push('good'); } },
    ]);
    expect(calls).toEqual(['good']);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('mountSoftSteps', () => {
  it('同步返回，各步被触达（fire-and-forget）', async () => {
    const calls: string[] = [];
    expect(() => mountSoftSteps([
      { name: 'a', run: async () => { calls.push('a'); } },
      { name: 'b', run: async () => { calls.push('b'); } },
    ])).not.toThrow();
    await vi.waitFor(() => expect(calls).toEqual(['a', 'b']));
  });

  it('加载/挂载失败只 warn，同步路径不抛', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    expect(() => mountSoftSteps([
      { name: 'bad', run: async () => { throw new Error('boom'); } },
    ])).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(warn.mock.calls[0][0]).toContain('bad');
  });
});

describe('soft step 失败登记组件能力状态（/readyz degraded）', () => {
  async function startHttp(): Promise<string> {
    markReady();
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server!.on('listening', resolve));
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    return `http://127.0.0.1:${addr.port}`;
  }

  it('runSoftSteps 失败项写入对应 execution 能力，后续步骤仍执行且就绪保持 200 degraded', async () => {
    resetReadiness();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await runSoftSteps([
      { name: 'EvolutionScheduler', capability: 'evolution', run: () => { throw new Error('evo down'); } },
      { name: 'Auditor', capability: 'audit', run: () => {} },
    ]);
    const baseUrl = await startHttp();
    const res = await fetch(`${baseUrl}/readyz`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('degraded');
    expect(body.capabilities.optional.evolution.status).toBe('failed');
    expect(body.capabilities.optional.evolution.error).toContain('evo down');
    expect(body.capabilities.optional.audit.status).toBe('ok');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('同一能力前一步失败、后一步成功时保留 failed，不被后续 ok 覆盖', async () => {
    resetReadiness();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await runSoftSteps([
      { name: 'KnowledgeExtractionRecovery', capability: 'knowledge', run: () => { throw new Error('extract failed'); } },
      { name: 'KnowledgeOutcomeRecovery', capability: 'knowledge', run: () => {} },
    ]);
    const baseUrl = await startHttp();
    const res = await fetch(`${baseUrl}/readyz`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('degraded');
    expect(body.capabilities.optional.knowledge.status).toBe('failed');
    expect(body.capabilities.optional.knowledge.error).toContain('extract failed');
  });

  it('mountSoftSteps 异步加载失败写入可选能力状态', async () => {
    resetReadiness();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    mountSoftSteps([
      { name: 'knowledge', capability: 'knowledge', run: async () => { throw new Error('rag down'); } },
    ]);
    const baseUrl = await startHttp();
    await vi.waitFor(async () => {
      const res = await fetch(`${baseUrl}/readyz`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('degraded');
      expect(body.capabilities.optional.knowledge.status).toBe('failed');
      expect(body.capabilities.optional.knowledge.error).toContain('rag down');
    });
  });
});
