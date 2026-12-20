/**
 * bootstrap/agent-loop 测试（P2-a）：
 * - enabled：ensureStudioProfile → scheduler.start → registerDefaultTriggers →
 *   registry.subscribeToEvents → 事件订阅（bridges）→ mount，顺序与原 index.ts 一致；
 * - standby（STUDIO_AGENT_LOOP_ENABLED=false）：不启动 scheduler、不注册触发器、
 *   不挂 loop，且不执行会写运行态的事件订阅（仅保留纯内存 WorkunitEventsBridge）；
 * - sweepEmptyAgentDirs 幂等清扫（#363）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Server } from 'http';
import { app } from '../../app.js';
import { markReady, resetReadiness } from '../readiness.js';

const calls = vi.hoisted(() => [] as string[]);
const state = vi.hoisted(() => ({
  profiles: [{ name: 'pm' }, { name: 'dev' }] as Array<{ name: string }>,
  sweptRemoved: 0,
}));

vi.mock('@dommaker/studio-shared', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  FileStore: class {
    listProfiles = vi.fn(async () => { calls.push('listProfiles'); return state.profiles; });
    sweepEmptyAgentDirs = vi.fn(async () => ({ removed: state.sweptRemoved }));
  },
}));
vi.mock('../../core/store.js', () => ({
  getAgentStore: () => ({
    listProfiles: vi.fn(async () => { calls.push('listProfiles'); return state.profiles; }),
  }),
  getStore: () => ({}),
}));
vi.mock('../../modules/agent-loop/index.js', () => ({
  agentLoopRegistry: {
    subscribeToEvents: () => calls.push('registry.subscribeToEvents'),
    mount: vi.fn(async (p: { name: string }) => { calls.push(`mount:${p.name}`); return { status: 'running' }; }),
    get: vi.fn(),
  },
  getReviewDispatcher: () => ({ subscribeToEvents: () => calls.push('review-dispatcher') }),
}));
vi.mock('../../modules/agents/default-triggers.js', () => ({
  registerDefaultTriggers: () => calls.push('registerDefaultTriggers'),
}));
vi.mock('../../modules/triggers/trigger-registry.js', () => ({
  getTriggerScheduler: () => ({
    start: () => calls.push('scheduler.start'),
    getStates: () => [],
  }),
}));
vi.mock('../../modules/agents/agent-profile.service.js', () => ({
  ensureStudioProfile: vi.fn(async () => { calls.push('ensureStudioProfile'); }),
}));
vi.mock('../../modules/agents/default-provider.js', () => ({
  backfillProfileProviders: vi.fn(async () => 0),
}));
vi.mock('../../modules/agents/index.js', async () => ({
  ensureStudioProfile: (await import('../../modules/agents/agent-profile.service.js')).ensureStudioProfile,
  backfillProfileProviders: (await import('../../modules/agents/default-provider.js')).backfillProfileProviders,
  registerDefaultTriggers: (await import('../../modules/agents/default-triggers.js')).registerDefaultTriggers,
  agentDirectoryMaintenancePort: async () => ({
    sweepEmptyAgentDirs: async () => { calls.push('sweepEmptyAgentDirs'); return { removed: 0 }; },
  }),
}));
vi.mock('../../modules/triggers/trigger-assignee-check.js', () => ({
  checkTriggerAssignees: vi.fn(async () => []),
}));
vi.mock('../../modules/knowledge/index.js', () => ({
  getKnowledgeExtractionEffects: () => ({ recoverPending: async () => { calls.push('knowledge-extraction-recovery'); } }),
  getKnowledgeOutcomeEffects: () => ({ recoverPending: async () => { calls.push('knowledge-outcome-recovery'); } }),
}));
vi.mock('../../modules/events/workunit-events-bridge.js', () => ({
  initWorkunitEventsBridge: () => calls.push('workunit-events-bridge'),
}));
vi.mock('../../modules/ops/index.js', () => ({
  initLockEventsBridge: () => calls.push('lock-events-bridge'),
}));
vi.mock('../../modules/pmo/analysis-handoff.js', () => ({
  initAnalysisHandoff: () => calls.push('analysis-handoff'),
}));
vi.mock('../../modules/workunit/in-review-inbox.js', () => ({
  initInReviewInbox: () => calls.push('in-review-inbox'),
}));
vi.mock('../../modules/pmo/decision-resolution.js', () => ({
  initDecisionResolution: () => calls.push('decision-resolution'),
}));
vi.mock('../../modules/pmo/map-opening.js', () => ({
  initMapOpening: () => calls.push('map-opening'),
}));
vi.mock('../../modules/pmo/spec-materialization.js', () => ({
  initSpecMaterialization: () => calls.push('spec-materialization'),
}));
vi.mock('../../modules/role-memory/index.js', () => ({
  initWuCompletionExtraction: () => calls.push('completion-extraction'),
  roleMemoryMaintenance: { recoverPending: async () => { calls.push('role-memory-maintenance-recovery'); } },
  initRoleMemoryUsageScan: () => calls.push('role-memory-usage-scan'),
}));
vi.mock('../../modules/skills/index.js', () => ({
  recoverSkillPublications: async () => { calls.push('skill-publication-recovery'); },
  initSkillUsageScan: () => calls.push('skill-usage-scan'),
  initSessionPatternSuggest: () => calls.push('session-pattern-suggest'),
}));
vi.mock('../../modules/skills/skill-usage-scan.js', () => ({
  initSkillUsageScan: () => calls.push('skill-usage-scan'),
}));
vi.mock('../../modules/skills/session-pattern-suggest.js', () => ({
  initSessionPatternSuggest: () => calls.push('session-pattern-suggest'),
}));
vi.mock('../../modules/distill/distill-runtime.js', () => ({
  initDistillLoop: () => calls.push('distill-loop'),
}));

import { startAgentLoops, sweepEmptyAgentDirs } from '../agent-loop.js';

const savedFlag = process.env.STUDIO_AGENT_LOOP_ENABLED;
let server: Server | undefined;

beforeEach(() => {
  calls.length = 0;
  resetReadiness();
  delete process.env.STUDIO_AGENT_LOOP_ENABLED;
});

afterEach(async () => {
  resetReadiness();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  if (savedFlag === undefined) delete process.env.STUDIO_AGENT_LOOP_ENABLED;
  else process.env.STUDIO_AGENT_LOOP_ENABLED = savedFlag;
});

describe('startAgentLoops', () => {
  it('enabled：按原 index.ts 顺序完成装配并挂载全部 active profile', async () => {
    await startAgentLoops();
    expect(calls).toEqual([
      'ensureStudioProfile',
      'listProfiles',
      'scheduler.start',
      'registerDefaultTriggers',
      'registry.subscribeToEvents',
      'knowledge-extraction-recovery',
      'knowledge-outcome-recovery',
      'review-dispatcher',
      'workunit-events-bridge',
      'lock-events-bridge',
      'analysis-handoff',
      'in-review-inbox',
      'decision-resolution',
      'map-opening',
      'spec-materialization',
      'completion-extraction',
      'role-memory-maintenance-recovery',
      'role-memory-usage-scan',
      'skill-publication-recovery',
      'skill-usage-scan',
      'session-pattern-suggest',
      'distill-loop',
      'mount:pm',
      'mount:dev',
    ]);
  });

  it('standby：不启动 scheduler、不注册触发器、不挂 loop、不执行写运行态订阅，/readyz 仍 ready', async () => {
    process.env.STUDIO_AGENT_LOOP_ENABLED = 'false';
    await startAgentLoops();
    markReady();

    expect(calls).toEqual([
      'ensureStudioProfile',
      'listProfiles',
      'workunit-events-bridge',
    ]);
    expect(calls).not.toContain('scheduler.start');
    expect(calls).not.toContain('registerDefaultTriggers');
    expect(calls).not.toContain('registry.subscribeToEvents');
    expect(calls.filter(c => c.startsWith('mount:'))).toEqual([]);

    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server!.on('listening', resolve));
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('no addr');
    const res = await fetch(`http://127.0.0.1:${addr.port}/readyz`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ready');
    expect(body.ready).toBe(true);
  });
});

describe('sweepEmptyAgentDirs', () => {
  it('活动实例幂等清扫；standby 不删除共享数据根上的空实例目录', async () => {
    await expect(sweepEmptyAgentDirs()).resolves.toBeUndefined();
    expect(calls).toContain('sweepEmptyAgentDirs');

    calls.length = 0;
    await expect(sweepEmptyAgentDirs({ standby: true })).resolves.toBeUndefined();
    expect(calls).not.toContain('sweepEmptyAgentDirs');
  });
});
