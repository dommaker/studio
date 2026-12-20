/**
 * monitor-system-probes — 系统/知识级探测与自修复
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const {
  tmpWorktrees, tmpRepo, mockLoadavg, mockCpus, mockExecSync, mockExec,
  mockReadDiskUsage, mockReadMemoryUsage, mockCountZombies,
  mockLogger, mockHandleAlert, mockEmitEvent, mockAuditRun,
  mockRunDecayCycle, mockTryPromote, mockStoreList, mockRunSyncCycle, mockRunDailyMaintenance,
  mockReadStudioEventsSince,
} = vi.hoisted(() => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const tmpWorktrees = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-sysprobes-wt-'));
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-sysprobes-repo-'));
  // WORKTREES_DIR/REPO_DIR 按调用时解析（#409），hoisted 注入仍保留以隔离真实目录
  process.env.WORKTREES_DIR = tmpWorktrees;
  process.env.REPO_DIR = tmpRepo; // 无 .git → 跳过 git worktree prune
  return {
    tmpWorktrees, tmpRepo,
    mockLoadavg: vi.fn<[number, number, number]>(() => [0, 0, 0]),
    mockCpus: vi.fn(() => Array(2).fill({ model: 'test' })),
    mockExecSync: vi.fn(() => ''),
    // #374: gcStaleWorktrees / checkKnowledgeHealth 已改异步 exec，回调式 mock
    mockExec: vi.fn((_cmd: string, _opts: unknown, cb: (err: Error | null, stdout: string) => void) => cb(null, '')),
    mockReadDiskUsage: vi.fn(),
    mockReadMemoryUsage: vi.fn(),
    mockCountZombies: vi.fn(() => 0),
    mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    mockHandleAlert: vi.fn(() => Promise.resolve()),
    mockEmitEvent: vi.fn(),
    mockAuditRun: vi.fn(() => ({ healthScore: { before: 100, after: 100 }, issues: [] as any[], autoFixed: 0 })),
    mockRunDecayCycle: vi.fn(() => [] as any[]),
    mockTryPromote: vi.fn((): any => null),
    mockStoreList: vi.fn(() => [] as any[]),
    mockRunSyncCycle: vi.fn(async () => ({ stale: [] as any[], unmonitored: [] as any[], healed: 0 })),
    mockRunDailyMaintenance: vi.fn(async () => ({})),
    mockReadStudioEventsSince: vi.fn(async () => [] as any[]),
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, loadavg: mockLoadavg, cpus: mockCpus };
});

vi.mock('child_process', () => ({ execSync: mockExecSync, exec: mockExec }));

// B4 #344: 系统探测委托 ops proc-probes 单出口，mock 掉 /proc 读取
vi.mock('../../../core/proc-probes.js', () => ({
  readDiskUsage: mockReadDiskUsage,
  readMemoryUsage: mockReadMemoryUsage,
  countZombieProcesses: mockCountZombies,
}));

// 显式清理：hoisted 里的 require('fs') 走原生模块，mkdtemp-cleanup 补丁登记不到
afterAll(() => {
  for (const d of [tmpWorktrees, tmpRepo]) fs.rmSync(d, { recursive: true, force: true });
});

vi.mock('@dommaker/studio-shared/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/studio-shared/node')>();
  return { ...actual, logger: mockLogger };
});

vi.mock('@dommaker/studio-shared', () => ({ stripTrailingSlashes: (s) => s, createSettledTracker: () => ({ track: () => {}, waitForSettled: async () => {} }), FileStore: class {}, logger: mockLogger }));

vi.mock('@dommaker/harness', () => ({
  // harness 3.0.0（ADR-0041）：健康分/修复改判 KnowledgeAudit 唯一正本
  KnowledgeAudit: class {
    run() { return mockAuditRun(); }
  },
}));

vi.mock('../../knowledge/knowledge-singletons.js', () => ({ sharedIngest: vi.fn(),
  UNIFIED_KNOWLEDGE_DIR: '/tmp/knowledge',
  sharedStore: { list: mockStoreList },
  sharedLifecycle: { tryPromote: mockTryPromote, runDecayCycle: mockRunDecayCycle },
}));

vi.mock('../../knowledge/scheduling/knowledge-sync.service.js', () => ({
  knowledgeSync: { runSyncCycle: mockRunSyncCycle },
}));

vi.mock('../../triage/index.js', () => ({
  getTriageService: () => ({ handleAlert: mockHandleAlert }),
}));

vi.mock('../monitor-alerts.js', () => ({
  emitMonitorEvent: mockEmitEvent,
}));

vi.mock('../../../utils/studio-events-tail.js', () => ({
  readStudioEventsSince: mockReadStudioEventsSince,
}));

vi.mock('../../agent-knowledge/index.js', () => ({
  getKnowledgeCurator: () => ({ runDailyMaintenance: mockRunDailyMaintenance }),
}));

import {
  systemHealthCheck,
  systemTriageCheck,
  checkKnowledgeHealth,
  runCircuitCheckAndRepair,
  gcStaleWorktrees,
  knowledgeMaintenanceEnabled,
} from '../monitor-system-probes.js';

function stubProbes(diskUsePercent: number) {
  mockReadDiskUsage.mockReturnValue({
    totalBytes: 100 * 1024 ** 3,
    availBytes: 100 * 1024 ** 3 * (1 - diskUsePercent / 100),
    usedBytes: 100 * 1024 ** 3 * (diskUsePercent / 100),
    usePercent: diskUsePercent,
  });
  mockReadMemoryUsage.mockReturnValue({ totalKb: 16_000_000, freeKb: 8_000_000, usedKb: 8_000_000 });
  mockCountZombies.mockReturnValue(0);
  // #374: checkKnowledgeHealth 的用户模型更新走异步 exec（24h 一次，非本轮探测；#459 起走 studio 自家 CLI）
  mockExec.mockImplementation((_cmd: string, _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
    cb(null, '{}');
  });
}

beforeAll(() => {
  // systemHealthCheck 存储探测会真实写 ~/.studio/data/_monitor_probe
  fs.mkdirSync(path.join(require('os').homedir(), '.studio', 'data'), { recursive: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mockLoadavg.mockReturnValue([0, 0, 0]);
  mockCpus.mockReturnValue(Array(2).fill({ model: 'test' }));
  stubProbes(50);
});

describe('systemHealthCheck', () => {
  it('returns no CPU anomaly when load is normal', async () => {
    mockLoadavg.mockReturnValue([1.0, 0.8, 0.5]);
    const anomalies = await systemHealthCheck();
    expect(anomalies.filter(a => a.message?.includes('CPU'))).toHaveLength(0);
  });

  it('returns warning when load > cores×2 and critical when > cores×4', async () => {
    mockLoadavg.mockReturnValue([5.0, 3.0, 2.0]); // 2 cores → warn threshold 4
    let anomalies = await systemHealthCheck();
    let cpu = anomalies.filter(a => a.message?.includes('CPU'));
    expect(cpu).toHaveLength(1);
    expect(cpu[0]).toMatchObject({ type: 'resource_critical', severity: 'warning' });

    mockLoadavg.mockReturnValue([9.0, 5.0, 3.0]); // 2 cores → crit threshold 8
    anomalies = await systemHealthCheck();
    cpu = anomalies.filter(a => a.message?.includes('CPU'));
    expect(cpu).toHaveLength(1);
    expect(cpu[0].severity).toBe('critical');
  });

  it('flags disk usage > 90% as resource_critical warning', async () => {
    stubProbes(95);
    const anomalies = await systemHealthCheck();
    const disk = anomalies.filter(a => a.message?.includes('Disk usage'));
    expect(disk).toHaveLength(1);
    expect(disk[0]).toMatchObject({ type: 'resource_critical', severity: 'warning' });
    expect(disk[0].message).toContain('95%');
  });

  it('flags memory usage > 95% as resource_critical critical', async () => {
    mockReadMemoryUsage.mockReturnValue({ totalKb: 16_000_000, freeKb: 400_000, usedKb: 15_600_000 });
    const anomalies = await systemHealthCheck();
    const mem = anomalies.filter(a => a.message?.includes('Memory usage'));
    expect(mem).toHaveLength(1);
    expect(mem[0]).toMatchObject({ type: 'resource_critical', severity: 'critical' });
    expect(mem[0].message).toContain('98%');
  });

  it('flags zombie processes as zombie warning', async () => {
    mockCountZombies.mockReturnValue(2);
    const anomalies = await systemHealthCheck();
    expect(anomalies).toContainEqual(expect.objectContaining({
      type: 'zombie',
      severity: 'warning',
      message: '2 zombie processes detected',
      details: { zombieCount: 2 },
    }));
  });

  it('AC #344: systemHealthCheck 全程零同步子进程（不触碰 child_process）', async () => {
    await systemHealthCheck();
    expect(mockExecSync).not.toHaveBeenCalled();
  });
});

describe('systemTriageCheck confirm window', () => {
  it('escalates to Triage only after 3 consecutive confirmations', async () => {
    stubProbes(95); // persistent resource_critical (disk) anomaly
    mockLoadavg.mockReturnValue([0, 0, 0]); // avoid CPU contributing resource_critical

    await systemTriageCheck(); // count 1
    await systemTriageCheck(); // count 2
    expect(mockHandleAlert.mock.calls.filter(c => c[0]?.type === 'resource_critical')).toHaveLength(0);

    await systemTriageCheck(); // count 3 → escalate（确认后计数器即删除）
    expect(mockHandleAlert).toHaveBeenCalledWith(expect.objectContaining({
      type: 'resource_critical',
      severity: 'warning',
      message: expect.stringContaining('Disk usage'),
    }));
  });

  it('logs "resolved" and does not escalate when anomaly disappears before 3 confirmations', async () => {
    mockLoadavg.mockReturnValue([0, 0, 0]);
    stubProbes(95);
    await systemTriageCheck(); // count 1（未达确认阈值）

    stubProbes(50); // anomaly resolved
    await systemTriageCheck();

    expect(mockLogger.info).toHaveBeenCalledWith(
      '[MonitorService] System anomaly resolved',
      expect.objectContaining({ type: 'resource_critical', wasSeen: 1 }),
    );
    expect(mockHandleAlert.mock.calls.filter(c => c[0]?.type === 'resource_critical')).toHaveLength(0);
  });
});

describe('checkKnowledgeHealth', () => {
  it('score < 60 escalates to Triage + emits monitor:alert, and runs daily decay cycle', async () => {
    mockAuditRun.mockReturnValue({ healthScore: { before: 50, after: 50 }, issues: ['d1'], autoFixed: 0 });
    const state = { lastDecayRun: 0, lastPromotionRun: 0 };

    await checkKnowledgeHealth(state);

    expect(mockHandleAlert).toHaveBeenCalledWith(expect.objectContaining({
      type: 'knowledge_health_degraded',
      severity: 'warning',
      message: '知识库健康评分: 50/100',
    }));
    expect(mockEmitEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'monitor:alert',
      source: 'knowledge_health',
      level: 'warning',
    }));
    // state.lastDecayRun = 0 → 触发 24h 衰减循环
    expect(mockRunDecayCycle).toHaveBeenCalledTimes(1);
    expect(state.lastDecayRun).toBeGreaterThan(0);
  });

  it('B7: LLM daily maintenance is OFF by default (token burn guard)', async () => {
    delete process.env.STUDIO_KNOWLEDGE_MAINTENANCE;
    const state = { lastDecayRun: 0, lastPromotionRun: 0 };

    await checkKnowledgeHealth(state);

    expect(mockRunDecayCycle).toHaveBeenCalledTimes(1); // 本地衰减照常
    expect(mockRunDailyMaintenance).not.toHaveBeenCalled(); // LLM 维护默认停用
  });

  it('B7: STUDIO_KNOWLEDGE_MAINTENANCE=on re-enables LLM daily maintenance', async () => {
    vi.stubEnv('STUDIO_KNOWLEDGE_MAINTENANCE', 'on');
    const state = { lastDecayRun: 0, lastPromotionRun: 0 };

    await checkKnowledgeHealth(state);

    expect(mockRunDailyMaintenance).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });

  it('score ≥ 60 does not escalate; decay cycle skipped when ran < 24h ago', async () => {
    mockAuditRun.mockReturnValue({ healthScore: { before: 90, after: 90 }, issues: [], autoFixed: 0 });
    const state = { lastDecayRun: Date.now(), lastPromotionRun: Date.now() };

    await checkKnowledgeHealth(state);

    expect(mockHandleAlert).not.toHaveBeenCalled();
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(mockRunDecayCycle).not.toHaveBeenCalled();
  });
});

describe('consumption 归零告警（#611：probe 去假绿后补观测）', () => {
  it('日级门控内 knowledge:consumption 连续 3 天为 0 → monitor:alert warning 出声', async () => {
    mockReadStudioEventsSince.mockResolvedValueOnce([]);
    const state = { lastDecayRun: 0, lastPromotionRun: Date.now() };

    await checkKnowledgeHealth(state);

    expect(mockEmitEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'monitor:alert',
      level: 'warning',
      source: 'knowledge_consumption_silence',
    }));
  });

  it('窗口内有 knowledge:consumption 事件 → 不出声', async () => {
    mockReadStudioEventsSince.mockResolvedValueOnce([
      { type: 'knowledge:consumption', createdAt: new Date().toISOString() },
    ]);
    const state = { lastDecayRun: 0, lastPromotionRun: Date.now() };

    await checkKnowledgeHealth(state);

    expect(mockEmitEvent.mock.calls.filter(c => c[0]?.source === 'knowledge_consumption_silence')).toHaveLength(0);
  });

  it('日级门控未到期 → 不读事件、不出声', async () => {
    const state = { lastDecayRun: Date.now(), lastPromotionRun: Date.now() };

    await checkKnowledgeHealth(state);

    expect(mockReadStudioEventsSince).not.toHaveBeenCalled();
  });
});

describe('知识晋升节奏 (#408: promotion 从 5min 循环拆到日级门控)', () => {
  it('稳态轮（晋升闸未到期）不做全库扫描，tryPromote 零调用', async () => {
    const state = { lastDecayRun: Date.now(), lastPromotionRun: Date.now() };

    await checkKnowledgeHealth(state);

    expect(mockStoreList).not.toHaveBeenCalled();
    expect(mockTryPromote).not.toHaveBeenCalled();
  });

  it('晋升闸到期 → draft 正常检查，verified 必须有成功交付结果才允许 proven', async () => {
    const eligible = {
      scope: { kind: 'global' }, extractionVersion: '1', revision: 1,
      outcome: { execution: 'succeeded', verification: 'passed', delivery: 'merged' },
    };
    mockStoreList.mockReturnValueOnce([
      { id: 'e-draft', maturity: 'draft' },
      { id: 'e-verified', maturity: 'verified', sourceReferences: [{ timestamp: '2026-11-07T00:00:00Z', learning: eligible }] },
      { id: 'e-unmerged', maturity: 'verified' },
      { id: 'e-active', maturity: 'active' },
    ] as any[]);
    mockTryPromote.mockReturnValueOnce({ entryId: 'e-draft', from: 'draft', to: 'verified', reason: 'Promotion: draft → verified' });
    const state = { lastDecayRun: Date.now(), lastPromotionRun: 0 };

    await checkKnowledgeHealth(state);

    expect(mockStoreList).toHaveBeenCalledWith({ excludeArchived: false });
    expect(mockTryPromote).toHaveBeenCalledTimes(2);
    expect(mockTryPromote).toHaveBeenNthCalledWith(1, 'e-draft');
    expect(mockTryPromote).toHaveBeenNthCalledWith(2, 'e-verified');
    expect(state.lastPromotionRun).toBeGreaterThan(0);
    expect(mockLogger.info).toHaveBeenCalledWith('[MonitorService] Knowledge promoted', expect.objectContaining({
      entryId: 'e-draft', from: 'draft', to: 'verified',
    }));
    expect(mockLogger.info).toHaveBeenCalledWith('[MonitorService] Knowledge promotion cycle completed', { promoted: 1, scanned: 3 });
  });

  it('晋升扫描后 24h 内的下一轮不重扫（稳态不再每轮全库归约）', async () => {
    mockStoreList.mockReturnValueOnce([{ id: 'e-draft', maturity: 'draft' }] as any[]);
    const state = { lastDecayRun: Date.now(), lastPromotionRun: 0 };

    await checkKnowledgeHealth(state);
    expect(mockTryPromote).toHaveBeenCalledTimes(1);

    await checkKnowledgeHealth(state);
    expect(mockTryPromote).toHaveBeenCalledTimes(1);
    expect(mockStoreList).toHaveBeenCalledTimes(1);
  });
});

describe('knowledgeMaintenanceEnabled (B7 开关)', () => {
  it('默认关闭；=on 开启；其他值关闭', () => {
    expect(knowledgeMaintenanceEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(knowledgeMaintenanceEnabled({ STUDIO_KNOWLEDGE_MAINTENANCE: 'on' } as NodeJS.ProcessEnv)).toBe(true);
    expect(knowledgeMaintenanceEnabled({ STUDIO_KNOWLEDGE_MAINTENANCE: 'off' } as NodeJS.ProcessEnv)).toBe(false);
    expect(knowledgeMaintenanceEnabled({ STUDIO_KNOWLEDGE_MAINTENANCE: '1' } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe('runCircuitCheckAndRepair', () => {
  it('warns when KnowledgeSync detects stale/unmonitored scopes', async () => {
    mockRunSyncCycle.mockResolvedValueOnce({
      stale: [{ scope: 'apps/api', changedFiles: 3, stalenessHours: 5 }],
      unmonitored: [{ scope: 'packages/x', reason: 'no watcher' }],
      healed: 1,
    });

    await runCircuitCheckAndRepair();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      '[MonitorService] KnowledgeSync detected issues',
      expect.objectContaining({ healed: 1 }),
    );
  });

  it('is silent on a clean cycle and tolerates sync failure', async () => {
    await runCircuitCheckAndRepair();
    expect(mockLogger.warn).not.toHaveBeenCalled();

    mockRunSyncCycle.mockRejectedValueOnce(new Error('boom'));
    await expect(runCircuitCheckAndRepair()).resolves.toBeUndefined();
    expect(mockLogger.warn).toHaveBeenCalledWith('[MonitorService] KnowledgeSync check failed', expect.anything());
  });
});

describe('gcStaleWorktrees', () => {
  it('removes worktree dirs older than 7d and keeps fresh ones', async () => {
    const oldDir = path.join(tmpWorktrees, 'old-wt');
    const freshDir = path.join(tmpWorktrees, 'fresh-wt');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });
    // 8 天前 mtime（超过 7d 阈值）
    const oldSec = (Date.now() - 8 * 24 * 3600_000) / 1000;
    fs.utimesSync(oldDir, oldSec, oldSec);

    await gcStaleWorktrees();

    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(freshDir)).toBe(true);
    // REPO_DIR 无 .git → 不执行 git worktree prune
    expect(mockExec.mock.calls.filter(c => String(c[0]).includes('worktree prune'))).toHaveLength(0);
  });

  // #409 阈值裁决：7d（24h 有误删暂停中 WU worktree 的风险，取更稳的值）
  it('keeps worktree dirs younger than 7d（不误删暂停中的 WU worktree）', async () => {
    const pausedDir = path.join(tmpWorktrees, 'paused-wt');
    fs.mkdirSync(pausedDir, { recursive: true });
    const twoDaysAgoSec = (Date.now() - 2 * 24 * 3600_000) / 1000;
    fs.utimesSync(pausedDir, twoDaysAgoSec, twoDaysAgoSec);

    await gcStaleWorktrees();

    expect(fs.existsSync(pausedDir)).toBe(true);
  });

  it('AC #374: REPO_DIR 含 .git 时异步执行 git worktree prune（cwd/timeout 语义不变）', async () => {
    const gitDir = path.join(tmpRepo, '.git');
    fs.mkdirSync(gitDir);
    try {
      await gcStaleWorktrees();
      expect(mockExec).toHaveBeenCalledWith('git worktree prune', { cwd: tmpRepo, timeout: 5000 }, expect.any(Function));
      expect(mockExecSync).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }
  });

  it('AC #374: prune 失败不阻塞 monitor 循环，warn 日志不变', async () => {
    const gitDir = path.join(tmpRepo, '.git');
    fs.mkdirSync(gitDir);
    mockExec.mockImplementation((_cmd: string, _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      cb(new Error('git boom'), '');
    });
    try {
      await expect(gcStaleWorktrees()).resolves.toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith('[MonitorService] gcStaleWorktrees failed', expect.anything());
    } finally {
      fs.rmSync(gitDir, { recursive: true, force: true });
      mockExec.mockImplementation((_cmd: string, _opts: unknown, cb: (err: Error | null, stdout: string) => void) => cb(null, ''));
    }
  });
});
