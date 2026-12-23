/**
 * bootstrap/index 装配测试（P2-a；2026-10-03 listen 前移）：
 * - 装配顺序：迁移先于对账、warmup 跨 registerRoutes 两段、listen 前移到
 *   registerRoutes/createHttpServer 之后（端口可服务/全量就绪两口径分离）、
 *   核心服务等后台初始化在 listen 之后，markReady（/readyz 翻 200）在初始化链尾；
 * - 数据区迁移失败 = 拒启：catch 落错误日志 + process.exit(1)，后续步骤不再执行。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const calls = vi.hoisted(() => [] as string[]);
const state = vi.hoisted(() => ({
  migrationsError: null as Error | null,
  reconcileError: null as Error | null,
  fakeServer: { fake: true },
}));

vi.mock('../config.js', () => ({
  initConfig: () => calls.push('initConfig'),
  getPort: () => 3001,
  getHost: () => '127.0.0.1',
}));
vi.mock('../migrations.js', () => ({
  runDataMigrations: vi.fn(async () => {
    calls.push('runDataMigrations');
    if (state.migrationsError) throw state.migrationsError;
  }),
  reconcileWorkUnitIndex: vi.fn(async () => {
    calls.push('reconcileWorkUnitIndex');
    if (state.reconcileError) throw state.reconcileError;
  }),
}));
vi.mock('../seed.js', () => ({
  seedBuiltinSkillsStep: vi.fn(async () => { calls.push('seedBuiltinSkillsStep'); }),
}));
vi.mock('../warmup.js', () => ({
  startWarmupTasks: () => calls.push('startWarmupTasks'),
  startPostRoutesWarmup: () => calls.push('startPostRoutesWarmup'),
}));
vi.mock('../services.js', () => ({
  startCoreServices: vi.fn(async () => { calls.push('startCoreServices'); }),
}));
vi.mock('../agent-loop.js', () => ({
  startAgentLoops: vi.fn(async () => { calls.push('startAgentLoops'); }),
  sweepEmptyAgentDirs: vi.fn(async () => { calls.push('sweepEmptyAgentDirs'); }),
}));
vi.mock('../channels.js', () => ({
  initChannels: vi.fn(async () => { calls.push('initChannels'); }),
}));
vi.mock('../handlers.js', () => ({
  registerScanHandlers: vi.fn(async () => { calls.push('registerScanHandlers'); }),
}));
vi.mock('../lifecycle.js', () => ({
  createHttpServer: () => { calls.push('createHttpServer'); return state.fakeServer; },
  installErrorHandlers: () => calls.push('installErrorHandlers'),
  listen: () => calls.push('listen'),
  registerShutdown: () => calls.push('registerShutdown'),
}));
vi.mock('../tunnel.js', () => ({
  startTunnelIfEnabled: () => calls.push('startTunnelIfEnabled'),
}));
vi.mock('../readiness.js', () => ({
  markReady: () => calls.push('markReady'),
  reportCapabilityStatus: (name: string, status: string, error?: unknown) =>
    calls.push(`capability:${name}:${status}${error ? `:${String(error)}` : ''}`),
}));
vi.mock('../module-sinks.js', () => ({
  registerModuleSinks: () => calls.push('registerModuleSinks'),
}));
vi.mock('../../modules/ops/index.js', () => ({
  createOpsService: () => ({
    ensureDefaults: async () => {
      calls.push('ensureDefaults');
      return { channels: 7, admin: true };
    },
  }),
}));
vi.mock('../knowledge.js', () => ({
  registerKnowledgeAdapters: () => calls.push('registerKnowledgeAdapters'),
}));
vi.mock('../../app.js', () => ({
  app: { fake: true },
  registerRoutes: vi.fn(async () => { calls.push('registerRoutes'); }),
}));

import { bootstrap } from '../index.js';
import { runDataMigrations } from '../migrations.js';

let processExitSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  calls.length = 0;
  state.migrationsError = null;
  state.reconcileError = null;
  vi.clearAllMocks();
  processExitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  processExitSpy.mockRestore();
  consoleErrorSpy.mockRestore();
});

describe('bootstrap 装配', () => {
  it('按装配顺序启动：listen 前移到路由注册后，后台初始化在 listen 之后', async () => {
    await bootstrap();
    expect(calls).toEqual([
      'initConfig',
      'capability:coreWrite:ok',
      'registerKnowledgeAdapters',
      'registerModuleSinks',
      'ensureDefaults',
      'runDataMigrations',
      'capability:migrations:ok',
      'reconcileWorkUnitIndex',
      'capability:runRecovery:ok',
      'seedBuiltinSkillsStep',
      'startWarmupTasks',
      'registerRoutes',
      'startPostRoutesWarmup',
      'createHttpServer',
      'installErrorHandlers',
      'listen',
      'startTunnelIfEnabled',
      'registerShutdown',
      'startCoreServices',
      'startAgentLoops',
      'initChannels',
      'sweepEmptyAgentDirs',
      'registerScanHandlers',
      'markReady',
    ]);
    expect(calls).toContain('capability:coreWrite:ok');
    expect(calls).toContain('capability:migrations:ok');
    expect(calls).toContain('capability:runRecovery:ok');
    expect(processExitSpy).not.toHaveBeenCalled();
  });

  it('数据区迁移失败 = 拒启：登记必需能力失败 + exit(1)，后续步骤不执行', async () => {
    state.migrationsError = new Error('MigrationError: boom');
    await bootstrap();
    expect(calls).toEqual([
      'initConfig',
      'capability:coreWrite:ok',
      'registerKnowledgeAdapters',
      'registerModuleSinks',
      'ensureDefaults',
      'runDataMigrations',
      'capability:migrations:failed:Error: MigrationError: boom',
    ]);
    expect(processExitSpy).toHaveBeenCalledWith(1);
    expect(runDataMigrations).toHaveBeenCalledOnce();
  });

  it('RunState 启动扫描/恢复失败 = 拒启：登记必需能力失败 + exit(1)，不注册路由、不 listen、不开放写', async () => {
    state.reconcileError = new Error('[WorkUnit] RunState 启动扫描/恢复失败，拒绝启动: corrupt state.json');
    await bootstrap();
    expect(calls).toEqual([
      'initConfig',
      'capability:coreWrite:ok',
      'registerKnowledgeAdapters',
      'registerModuleSinks',
      'ensureDefaults',
      'runDataMigrations',
      'capability:migrations:ok',
      'reconcileWorkUnitIndex',
      'capability:runRecovery:failed:Error: [WorkUnit] RunState 启动扫描/恢复失败，拒绝启动: corrupt state.json',
    ]);
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });
});
