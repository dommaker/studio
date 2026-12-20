/**
 * bootstrap/services 测试（P2-a）：核心服务启动顺序与原 index.ts 一致——
 * monitor → auditor → RequirementRollup → PmoProgressRollup → OpsService → EvolutionScheduler；
 * 单项失败不阻断后续。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Server } from 'http';
import { app } from '../../app.js';
import { markReady, resetReadiness } from '../readiness.js';

const calls = vi.hoisted(() => [] as string[]);
const flags = vi.hoisted(() => ({ failOnMonitor: false }));

// #683：monitorService 与 createOpsService 同归 ops barrel，合并为一个 mock
vi.mock('../../modules/ops/index.js', () => ({
  getMonitorService: () => ({
    start: () => {
      if (flags.failOnMonitor) throw new Error('monitor boom');
      calls.push('monitor');
    },
    stop: vi.fn(),
  }),
  createOpsService: () => ({ start: () => calls.push('ops') }),
}));
vi.mock('../../modules/agent-auditor/index.js', () => ({
  getAuditorService: () => ({ start: () => calls.push('auditor'), stop: vi.fn() }),
}));
vi.mock('../../modules/requirements/rollup.js', () => ({
  initRequirementRollup: () => calls.push('requirement-rollup'),
}));
vi.mock('../../modules/pmo/progress-rollup.js', () => ({
  initPmoProgressRollup: () => calls.push('pmo-rollup'),
}));
vi.mock('../../modules/knowledge/scheduling/evolution-scheduler.js', () => ({
  startEvolutionScheduler: () => calls.push('evolution-scheduler'),
  stopEvolutionScheduler: vi.fn(),
}));
vi.mock('../../modules/workunit/index.js', () => ({
  WorkUnitService: class {},
  migrateLegacyWorkUnits: async () => { calls.push('legacy-migration'); },
  recoverWorktreeMerges: async () => { calls.push('merge-recovery'); },
}));
vi.mock('../../modules/channels/index.js', () => ({
  recoverExternalReplies: async () => { calls.push('external-reply-recovery'); },
}));

import { startCoreServices } from '../services.js';

let server: Server | undefined;

beforeEach(() => {
  calls.length = 0;
  flags.failOnMonitor = false;
  resetReadiness();
});

afterEach(async () => {
  resetReadiness();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

describe('startCoreServices', () => {
  it('按原 index.ts 顺序启动全部核心服务', async () => {
    await startCoreServices();
    expect(calls).toEqual([
      'monitor', 'auditor', 'requirement-rollup', 'pmo-rollup', 'ops', 'legacy-migration', 'merge-recovery', 'external-reply-recovery', 'evolution-scheduler',
    ]);
  });

  it('monitor 启动失败只 warn 不拒启，后续服务照常启动（#686 纪律固化）', async () => {
    flags.failOnMonitor = true;
    await expect(startCoreServices()).resolves.toBeUndefined();
    expect(calls).toEqual([
      'auditor', 'requirement-rollup', 'pmo-rollup', 'ops', 'legacy-migration', 'merge-recovery', 'external-reply-recovery', 'evolution-scheduler',
    ]);
  });

  it('monitor 启动失败登记 optional.notifications，/readyz 为 200 degraded 且 Delivery 能力正常', async () => {
    flags.failOnMonitor = true;
    await startCoreServices();
    markReady();

    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server!.on('listening', resolve));
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const res = await fetch(`http://127.0.0.1:${addr.port}/readyz`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('degraded');
    expect(body.capabilities.optional.notifications.status).toBe('failed');
    expect(body.capabilities.optional.notifications.error).toContain('monitor boom');
    expect(body.capabilities.optional.audit.status).toBe('ok');
    expect(body.capabilities.optional.evolution.status).toBe('ok');
    expect(body.capabilities.execution.delivery.status).toBe('ok');
  });

  it('standby：不启动任何核心写者/看门狗/外部副作用，能力记 standby 且 /readyz 不 degraded', async () => {
    await startCoreServices({ standby: true });
    expect(calls).toEqual([]);
    markReady();

    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server!.on('listening', resolve));
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const res = await fetch(`http://127.0.0.1:${addr.port}/readyz`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ready');
    expect(body.capabilities.execution.delivery.status).toBe('standby');
    expect(body.capabilities.optional.notifications.status).toBe('standby');
    expect(body.capabilities.optional.audit.status).toBe('standby');
    expect(body.capabilities.optional.evolution.status).toBe('standby');
  });
});
