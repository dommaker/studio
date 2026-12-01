/**
 * MonitorService resilience tests
 *
 * 覆盖：超时 WorkUnit（>2.5h）自动终止（agentRunner.stop + close snapshot）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks (hoisted by vitest) ──────────────────────────────────────────────
const {
  mockGetIndex,
  mockUpsertSnapshot,
  mockCommitSnapshot,
} = vi.hoisted(() => ({
  mockGetIndex: vi.fn(() => Promise.resolve([])),
  mockUpsertSnapshot: vi.fn(() => Promise.resolve()),
  // #170：close 走锁内成对原语
  mockCommitSnapshot: vi.fn(() => Promise.resolve()),
}));

vi.mock('@dommaker/studio-shared/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/studio-shared/node')>();
  return { ...actual, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } };
});

vi.mock('@dommaker/studio-shared', () => ({ stripTrailingSlashes: (s: string) => s,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  // #575：workunit.service 模块级 createSettledTracker()（经 monitor-probes 导入链拉到），wholesale mock 需补齐
  createSettledTracker: () => ({ track: vi.fn(), waitForSettled: vi.fn(() => Promise.resolve()) }),
  // wholesale mock 补出口：历史消费链（原 studio-notification 包单例）需要，#684 下沉后保留以防链上其余模块触碰
  getDefaultFileStore: () => ({}),
  WorkUnitMetadataRepository: class {},
  FileStore: class {
    getIndex = mockGetIndex;
    upsertSnapshot = mockUpsertSnapshot;
    commitSnapshot = mockCommitSnapshot;
    removeSnapshot = vi.fn(() => Promise.resolve());
  },
}));

vi.mock('@dommaker/studio-agent', () => ({
  agentRunner: { stop: vi.fn(), execute: vi.fn() },
}));

vi.mock('../../../core/store.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../core/store.js')>()),
  getWorkUnitStore: () => ({
    getIndex: mockGetIndex,
    commitSnapshot: mockCommitSnapshot,
    removeSnapshot: vi.fn(() => Promise.resolve()),
  }),
}));

vi.mock('@dommaker/harness', () => ({
  // harness 3.0.0：linter/scorer/tracker 面出清 → monitor 走 KnowledgeAudit；
  // validators 单例壳删除 → mock 形态改类（new 可构造）
  KnowledgeAudit: class { run() { return { issues: [], healthScore: { before: 100, after: 100 }, autoFixed: 0 }; } },
  CheckpointValidator: class { validate() { return Promise.resolve({ passed: true, results: [] }); } },
  // #578：goal.hooks.ts 模块级 new CheckCache()，mock 需对齐 harness 1.8.0 导出形态
  CheckCache: class {
    get(_ns: string, _key: string, fn: () => Promise<unknown>) { return fn(); }
    getSync(_ns: string, _key: string, fn: () => unknown) { return fn(); }
    invalidate() {}
  },
}));

vi.mock('../../knowledge/knowledge-singletons.js', () => ({
  sharedStore: { list: vi.fn(() => []), save: vi.fn(), update: vi.fn(), delete: vi.fn() },
  sharedLifecycle: { recordReference: vi.fn() },
  sharedIngest: { ingestEntry: vi.fn() },
  UNIFIED_KNOWLEDGE_DIR: '/tmp/test-knowledge',

}));

vi.mock('../../knowledge/knowledge-service.js', () => ({ knowledgeService: {} }));
vi.mock('../../knowledge/scheduling/knowledge-sync.service.js', () => ({ knowledgeSync: {} }));
vi.mock('../../knowledge/producers/preference-observer.js', () => ({ preferenceObserver: { record: vi.fn() } }));
vi.mock('../../triage/index.js', () => ({ getTriageService: () => ({ handleAlert: vi.fn() }) }));

import { getMonitorService } from '../monitor.service.js';
import { registerWorkUnitReadPorts } from '../../workunit/index.js';
import { agentRunner } from '@dommaker/studio-agent';

/** Create minimal WorkUnitSnapshot for test fixtures */
function makeSnapshot(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'test-wu',
    parentId: null,
    type: 'task',
    scope: '',
    assigneeId: null,
    status: 'done',
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: null,
    projectPath: null,
    metadata: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claimedAt: null,
    completedAt: null,
    ...overrides,
  };
}

// ── Auto-fail time-critical workUnits (>2.5h) ──

describe('MonitorService auto-fail time-critical workUnits', () => {
  beforeEach(() => {
    mockGetIndex.mockReset();
    mockGetIndex.mockResolvedValue([]);
    registerWorkUnitReadPorts({
      snapshots: { list: mockGetIndex, listCurrent: mockGetIndex },
    });
    mockUpsertSnapshot.mockReset();
    mockCommitSnapshot.mockReset();
    vi.mocked(agentRunner.stop).mockReset();
  });

  it('auto-fails workUnit exceeding 2.5h and calls agentRunner.stop', async () => {
    const execId = 'exec-timeout-test';
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    // Simulate workUnit claimed 3h ago (> TIME_CRITICAL_MS = 2.5h)
    mockGetIndex.mockResolvedValue([
      makeSnapshot({ id: execId, status: 'active', parentId: 'parent-1', claimedAt: threeHoursAgo, createdAt: threeHoursAgo }),
    ]);
    vi.mocked(agentRunner.stop).mockResolvedValue(undefined);

    const alerts = await (getMonitorService() as any).checkTotalExecutionTime(await mockGetIndex());

    // Should generate a critical alert
    expect(alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: 'total_time',
        level: 'critical',
      }),
    ]));

    // Should call agentRunner.stop to kill the process
    expect(agentRunner.stop).toHaveBeenCalledWith(execId);

    // Should close snapshot（#170：锁内成对写，completed 事件 + 索引快照）
    expect(mockCommitSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'completed', wuId: execId }),
      expect.objectContaining({ id: execId, status: 'closed' }),
    );
  });

  it('does not auto-fail workUnit under 2.5h', async () => {
    const oneHourAgo = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();
    // Simulate workUnit claimed 1h ago (< TIME_CRITICAL_MS)
    mockGetIndex.mockResolvedValue([
      makeSnapshot({ id: 'exec-ok', status: 'active', parentId: 'parent-1', claimedAt: oneHourAgo, createdAt: oneHourAgo }),
    ]);

    const alerts = await (getMonitorService() as any).checkTotalExecutionTime(await mockGetIndex());

    // Should NOT call agentRunner.stop
    expect(agentRunner.stop).not.toHaveBeenCalled();

    // Should NOT upsert status
    expect(mockUpsertSnapshot).not.toHaveBeenCalled();

    // Should generate info alert (1h < TIME_WARN_MS would be info level)
    const criticalAlerts = alerts.filter((a: any) => a.level === 'critical');
    expect(criticalAlerts.length).toBe(0);
  });
});

