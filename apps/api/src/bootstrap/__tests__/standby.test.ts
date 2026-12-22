/**
 * M4 standby 单活动控制面写者装配测试（走 bootstrap() 公开 seam + /readyz HTTP）：
 * - standby（STUDIO_AGENT_LOOP_ENABLED=false）：保留只读 HTTP / SSE 转发 / 健康检查，
 *   不启动核心写者、看门狗、merge/外部回复/进化恢复、学习提取、日志/消息轮转、
 *   Workspace 注册、scheduler、scan handlers 与写运行态事件订阅；
 * - 活动实例：上述入口全部照常调用，行为不变。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Server } from 'http';
import { app } from '../../app.js';
import { getReadinessSnapshot, resetReadiness } from '../readiness.js';

const sideEffects = vi.hoisted(() => [] as string[]);
const lifecycleCalls = vi.hoisted(() => [] as string[]);
// M6-2：standby 只读观察，既有/新增 store 写入口全零（FileStore/RunState/WorkUnit/Agent/Channel）。
const storeWrites = vi.hoisted(() => [] as string[]);

vi.mock('../config.js', () => ({
  initConfig: () => lifecycleCalls.push('initConfig'),
  getPort: () => 0,
  getHost: () => '127.0.0.1',
}));
vi.mock('../migrations.js', () => ({
  runDataMigrations: vi.fn(async () => {}),
  reconcileWorkUnitIndex: vi.fn(async () => {}),
}));
vi.mock('../seed.js', () => ({
  seedBuiltinSkillsStep: vi.fn(async () => { sideEffects.push('seedBuiltinSkills'); }),
}));
vi.mock('../module-sinks.js', () => ({
  registerModuleSinks: () => lifecycleCalls.push('registerModuleSinks'),
}));
vi.mock('../knowledge.js', () => ({
  registerKnowledgeAdapters: () => lifecycleCalls.push('registerKnowledgeAdapters'),
}));
vi.mock('../lifecycle.js', () => ({
  createHttpServer: () => ({ close: (cb: () => void) => cb() }),
  installErrorHandlers: () => lifecycleCalls.push('installErrorHandlers'),
  listen: () => lifecycleCalls.push('listen'),
  registerShutdown: () => lifecycleCalls.push('registerShutdown'),
}));
vi.mock('../tunnel.js', () => ({
  startTunnelIfEnabled: () => lifecycleCalls.push('startTunnelIfEnabled'),
}));
vi.mock('../../route-registry.js', () => ({
  buildRouteTable: async () => [],
}));
vi.mock('../../openapi/index.js', () => ({
  mountApiDocs: () => {},
}));
vi.mock('../../core/store.js', () => ({
  initStore: () => ({}),
  getStore: () => ({
    writeFile: async () => { storeWrites.push('FileStore.writeFile'); },
    deleteFile: async () => { storeWrites.push('FileStore.deleteFile'); },
    writeJson: async () => { storeWrites.push('FileStore.writeJson'); },
  }),
  getWorkUnitStore: () => ({
    commitSnapshot: async () => { storeWrites.push('WorkUnitStore.commitSnapshot'); },
    claimWorkUnit: async () => { storeWrites.push('WorkUnitStore.claimWorkUnit'); return false; },
    transitionStatus: async () => { storeWrites.push('WorkUnitStore.transitionStatus'); return false; },
    querySummaries: async () => { storeWrites.push('WorkUnitStore.querySummaries'); return { items: [], total: 0 }; },
    getIndex: async () => { storeWrites.push('WorkUnitStore.getIndex'); return []; },
  }),
  getAgentStore: () => ({
    listProfiles: async () => [{ name: 'dev' }],
    createProfile: async () => { storeWrites.push('AgentStore.createProfile'); },
    updateProfile: async () => { storeWrites.push('AgentStore.updateProfile'); },
  }),
  getChannelMessageStore: () => ({
    archiveChannelMessages: async () => { sideEffects.push('archiveChannelMessages'); return { archivedMessages: 0 }; },
    appendMessage: async () => { storeWrites.push('ChannelMessageStore.appendMessage'); },
  }),
}));

vi.mock('../../modules/ops/index.js', () => ({
  getMonitorService: () => ({ start: () => { sideEffects.push('monitor.start'); }, stop: () => {} }),
  createOpsService: () => ({
    start: () => { sideEffects.push('ops.start'); },
    ensureDefaults: async () => ({ channels: 0, admin: false }),
  }),
  initLockEventsBridge: () => { sideEffects.push('initLockEventsBridge'); },
}));
vi.mock('../../modules/agent-auditor/index.js', () => ({
  getAuditorService: () => ({ start: () => { sideEffects.push('auditor.start'); }, stop: () => {} }),
}));
vi.mock('../../modules/requirements/index.js', () => ({
  initRequirementRollup: () => { sideEffects.push('initRequirementRollup'); },
}));
vi.mock('../../modules/pmo/index.js', () => ({
  initPmoProgressRollup: () => { sideEffects.push('initPmoProgressRollup'); },
  initAnalysisHandoff: () => { sideEffects.push('initAnalysisHandoff'); },
  initDecisionResolution: () => { sideEffects.push('initDecisionResolution'); },
  initMapOpening: () => { sideEffects.push('initMapOpening'); },
  initSpecMaterialization: () => { sideEffects.push('initSpecMaterialization'); },
}));
vi.mock('../../modules/knowledge/index.js', () => ({
  startEvolutionScheduler: () => { sideEffects.push('startEvolutionScheduler'); },
  verifyConsumptionChain: async () => { sideEffects.push('verifyConsumptionChain'); },
  resolutionService: { ensureSeedResolutions: async () => { sideEffects.push('ensureSeedResolutions'); } },
  ruleScanner: { fullScan: async () => { sideEffects.push('ruleScanner.fullScan'); } },
  getEnvSnapper: () => ({ startPeriodicSnapshots: () => { sideEffects.push('startPeriodicSnapshots'); } }),
  getKnowledgeExtractionEffects: () => ({ recoverPending: async () => { sideEffects.push('knowledgeExtraction.recoverPending'); } }),
  getKnowledgeOutcomeEffects: () => ({ recoverPending: async () => { sideEffects.push('knowledgeOutcome.recoverPending'); } }),
}));
vi.mock('../../modules/agent-knowledge/index.js', () => ({
  getKnowledgeCurator: () => ({ coldStartAll: async () => { sideEffects.push('coldStartAll'); } }),
}));
vi.mock('../../modules/events/index.js', () => ({
  initSessionSummaryGenerator: () => { sideEffects.push('initSessionSummaryGenerator'); },
  initWorkunitEventsBridge: () => { lifecycleCalls.push('initWorkunitEventsBridge'); },
}));
vi.mock('../../modules/workspaces/index.js', () => ({
  ensureLocalWorkspace: async () => { sideEffects.push('ensureLocalWorkspace'); },
}));
vi.mock('../studio-events-rotation.js', () => ({
  rotateStudioEvents: async () => { sideEffects.push('rotateStudioEvents'); },
}));
vi.mock('../studio-log-rotation.js', () => ({
  rotateStudioLogFiles: async () => { sideEffects.push('rotateStudioLogFiles'); },
  archiveLegacyStudioLogs: async () => { sideEffects.push('archiveLegacyStudioLogs'); },
}));
vi.mock('../../modules/workunit/index.js', () => ({
  WorkUnitService: class {},
  migrateLegacyWorkUnits: async () => { sideEffects.push('migrateLegacyWorkUnits'); },
  recoverWorktreeMerges: async () => { sideEffects.push('recoverWorktreeMerges'); },
  initInReviewInbox: () => { sideEffects.push('initInReviewInbox'); },
}));
vi.mock('../../modules/channels/index.js', () => ({
  recoverExternalReplies: async () => { sideEffects.push('recoverExternalReplies'); },
  ensureDefaultChannels: async () => { lifecycleCalls.push('ensureDefaultChannels'); },
}));
vi.mock('../../modules/agent-loop/index.js', () => ({
  agentLoopRegistry: {
    subscribeToEvents: () => { sideEffects.push('agentLoopRegistry.subscribeToEvents'); },
    mount: async () => { sideEffects.push('agentLoopRegistry.mount'); return { status: 'running' }; },
    get: () => undefined,
  },
  getReviewDispatcher: () => ({ subscribeToEvents: () => { sideEffects.push('reviewDispatcher.subscribeToEvents'); } }),
}));
vi.mock('../../modules/agents/index.js', () => ({
  ensureStudioProfile: async () => { lifecycleCalls.push('ensureStudioProfile'); },
  backfillProfileProviders: async () => 0,
  registerDefaultTriggers: () => { sideEffects.push('registerDefaultTriggers'); },
  agentDirectoryMaintenancePort: async () => ({
    sweepEmptyAgentDirs: async () => { sideEffects.push('sweepEmptyAgentDirs'); return { removed: 0 }; },
  }),
}));
vi.mock('../../modules/triggers/index.js', () => ({
  getTriggerScheduler: () => ({
    start: () => { sideEffects.push('scheduler.start'); },
    getStates: () => [],
  }),
  checkTriggerAssignees: async () => [],
  registerExecuteHandler: (name: string) => { sideEffects.push(`registerExecuteHandler:${name}`); },
}));
vi.mock('../../modules/evolution/index.js', () => ({
  getEvolutionService: () => ({ runScan: async () => ({ created: [] }) }),
}));
vi.mock('../../modules/role-memory/index.js', () => ({
  initWuCompletionExtraction: () => { sideEffects.push('initWuCompletionExtraction'); },
  roleMemoryMaintenance: { recoverPending: async () => { sideEffects.push('roleMemory.recoverPending'); } },
  initRoleMemoryUsageScan: () => { sideEffects.push('initRoleMemoryUsageScan'); },
}));
vi.mock('../../modules/skills/index.js', () => ({
  recoverSkillPublications: async () => { sideEffects.push('recoverSkillPublications'); },
  initSkillUsageScan: () => { sideEffects.push('initSkillUsageScan'); },
  initSessionPatternSuggest: () => { sideEffects.push('initSessionPatternSuggest'); },
}));
vi.mock('../../modules/distill/index.js', () => ({
  initDistillLoop: () => { sideEffects.push('initDistillLoop'); },
}));

import { bootstrap } from '../index.js';

const savedFlag = process.env.STUDIO_AGENT_LOOP_ENABLED;
let server: Server | undefined;

beforeEach(() => {
  sideEffects.length = 0;
  lifecycleCalls.length = 0;
  resetReadiness();
  vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetReadiness();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  if (savedFlag === undefined) delete process.env.STUDIO_AGENT_LOOP_ENABLED;
  else process.env.STUDIO_AGENT_LOOP_ENABLED = savedFlag;
});

describe('bootstrap() standby 写边界', () => {
  it('standby：不调用任何运行态写者/外部副作用入口，/readyz 200 ready 且能力为 standby', async () => {
    process.env.STUDIO_AGENT_LOOP_ENABLED = 'false';
    await bootstrap();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sideEffects).toEqual([]);
    expect(storeWrites).toEqual([]);
    expect(lifecycleCalls).toContain('listen');
    expect(lifecycleCalls).toContain('initWorkunitEventsBridge');

    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server!.on('listening', resolve));
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const res = await fetch(`http://127.0.0.1:${addr.port}/readyz`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ready');
    expect(body.ready).toBe(true);
    for (const tier of ['execution', 'optional'] as const) {
      for (const capability of Object.values(body.capabilities[tier]) as Array<{ status: string }>) {
        expect(capability.status).toBe('standby');
      }
    }
  });

  it('活动实例：所有核心写者、warmup、handlers、调度与订阅入口照常调用', async () => {
    delete process.env.STUDIO_AGENT_LOOP_ENABLED;
    await bootstrap();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(getReadinessSnapshot().status).toBe('ready');
    expect(sideEffects).toEqual(expect.arrayContaining([
      'seedBuiltinSkills',
      'verifyConsumptionChain',
      'ensureSeedResolutions',
      'ruleScanner.fullScan',
      'startPeriodicSnapshots',
      'initSessionSummaryGenerator',
      'coldStartAll',
      'ensureLocalWorkspace',
      'monitor.start',
      'auditor.start',
      'initRequirementRollup',
      'initPmoProgressRollup',
      'ops.start',
      'migrateLegacyWorkUnits',
      'recoverWorktreeMerges',
      'recoverExternalReplies',
      'startEvolutionScheduler',
      'scheduler.start',
      'registerDefaultTriggers',
      'agentLoopRegistry.subscribeToEvents',
      'reviewDispatcher.subscribeToEvents',
      'agentLoopRegistry.mount',
      'sweepEmptyAgentDirs',
      'registerExecuteHandler:workunit-timeout-scan',
      'registerExecuteHandler:dispatch-reconciliation-scan',
    ]));
  });
});
