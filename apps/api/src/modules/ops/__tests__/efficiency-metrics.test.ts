/**
 * #120 验证指标三件套之 1、2：输入缓存命中率（步/WU/角色/天）+ 段 trim 率（按段）。
 * aggregateCacheHitRate / aggregateSectionTrim 纯函数 + MetricsService.getEfficiencyMetrics 文件注入。
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { aggregateCacheHitRate, aggregateContextComparison, aggregateSectionTrim, MetricsService } from '../metrics.service.js';
import {
  buildAssigneeProfileResolver,
  registerWorkUnitReadPorts,
  type WorkUnitSnapshot,
} from '../../workunit/index.js';
import { registerAgentReadPorts } from '../../agents/agent-read-ports.js';

const T = new Date('2026-07-27T12:00:00.000Z').getTime();
const H = 3600_000;
const D = 24 * H;
const iso = (t: number) => new Date(t).toISOString();

function makeWu(id: string, assigneeId: string | null): WorkUnitSnapshot {
  return {
    id, parentId: null, type: 'feature', scope: 's', assigneeId,
    status: 'done', failureType: null, retryCount: 0, timeoutAt: null,
    channelId: null, projectPath: null, metadata: null,
    createdAt: iso(T - 5 * D), updatedAt: iso(T - 1 * D),
    claimedAt: null, completedAt: null,
  };
}

function makeCacheInput() {
  const snapshots: WorkUnitSnapshot[] = [
    makeWu('wu-a', 'inst-1'),
    makeWu('wu-b', 'inst-2'),
    makeWu('wu-c', null), // 未认领 → 角色维度不归因
  ];
  const resolveAssigneeProfile = buildAssigneeProfileResolver({
    states: [{ id: 'inst-1', roleId: 'dev' }, { id: 'inst-2', roleId: 'reviewer' }],
    profileIds: new Set(['dev', 'reviewer']),
  });
  const profileNames = new Map([['dev', '开发'], ['reviewer', '评审']]);

  const events: Array<Record<string, unknown>> = [
    // T-1d：wu-a 两次执行（两步）
    { type: 'workunit:tokens', source: 'agent-loop', payload: JSON.stringify({ workUnitId: 'wu-a', executionId: 'e1', inputTokens: 400, cacheReadTokens: 300, cacheCreationTokens: 100 }), createdAt: iso(T - 1 * D) },
    { type: 'workunit:tokens', source: 'agent-loop', payload: JSON.stringify({ workUnitId: 'wu-a', executionId: 'e2', inputTokens: 600, cacheReadTokens: 200 }), createdAt: iso(T - 1 * D) },
    // T-2d
    { type: 'workunit:tokens', source: 'agent-loop', payload: JSON.stringify({ workUnitId: 'wu-b', executionId: 'e3', inputTokens: 100, cacheReadTokens: 900 }), createdAt: iso(T - 2 * D) },
    { type: 'workunit:tokens', source: 'agent-loop', payload: JSON.stringify({ workUnitId: 'wu-c', executionId: 'e4', inputTokens: 500, cacheReadTokens: 0 }), createdAt: iso(T - 2 * D) },
    // 无缓存字段（CLI 未回报 usage）→ 不计命中率，只进覆盖率分母
    { type: 'workunit:tokens', source: 'agent-loop', payload: JSON.stringify({ workUnitId: 'wu-a', executionId: 'e5', injectedTokens: 100, executionTokens: 900 }), createdAt: iso(T - 1 * D) },
    // 窗口外
    { type: 'workunit:tokens', source: 'agent-loop', payload: JSON.stringify({ workUnitId: 'wu-old', inputTokens: 10, cacheReadTokens: 10 }), createdAt: iso(T - 10 * D) },
  ];

  return { snapshots, events, resolveAssigneeProfile, profileNames, now: T, windowDays: 7 };
}

describe('aggregateCacheHitRate (#120 输入缓存命中率)', () => {
  it('全局 + 步 + WU + 角色 + 天 四维度聚合（口径 cacheRead/(input+cacheRead)）', () => {
    const m = aggregateCacheHitRate(makeCacheInput());

    // 全局：ΣcacheRead=1400, Σinput=1600 → 1400/3000 = 46.67 → 47%
    expect(m.overall.cacheReadTokens).toBe(1400);
    expect(m.overall.inputTokens).toBe(1600);
    expect(m.overall.hitRatePct).toBe(47);
    expect(m.overall.events).toBe(4);
    expect(m.overall.workUnits).toBe(3); // wu-a / wu-b / wu-c
    // 覆盖率：4 个带缓存字段 / 5 个窗口内 workunit:tokens 事件 = 80%
    expect(m.coveragePct).toBe(80);

    // 步：每个带缓存字段的事件一个数据点（4 步）
    expect(m.steps).toHaveLength(4);
    expect(m.steps[0]).toMatchObject({ executionId: 'e1', workUnitId: 'wu-a', inputTokens: 400, cacheReadTokens: 300, hitRatePct: 43 });
    expect(m.steps[3]).toMatchObject({ executionId: 'e4', workUnitId: 'wu-c', inputTokens: 500, cacheReadTokens: 0, hitRatePct: 0 });

    // 天：T-2d（900/1500=60%）、T-1d（500/1500=33%），时间升序
    expect(m.byDay.map(d => d.day)).toEqual(['2026-07-25', '2026-07-26']);
    expect(m.byDay[0]).toMatchObject({ cacheReadTokens: 900, inputTokens: 600, hitRatePct: 60, events: 2 });
    expect(m.byDay[1]).toMatchObject({ cacheReadTokens: 500, inputTokens: 1000, hitRatePct: 33, events: 2 });

    // WU：wu-a 2 次、wu-b 1、wu-c 1（事件数降序）
    expect(m.byWorkUnit.map(w => w.workUnitId)).toEqual(['wu-a', 'wu-b', 'wu-c']);
    expect(m.byWorkUnit[0]).toMatchObject({ workUnitId: 'wu-a', cacheReadTokens: 500, inputTokens: 1000, hitRatePct: 33, events: 2 });
    expect(m.byWorkUnit[1]).toMatchObject({ workUnitId: 'wu-b', cacheReadTokens: 900, inputTokens: 100, hitRatePct: 90, events: 1 });

    // 角色：dev（wu-a）=33%、reviewer（wu-b）=90%；wu-c 未认领不归因
    expect(m.byRole.map(r => r.profileId)).toEqual(['dev', 'reviewer']);
    expect(m.byRole[0]).toMatchObject({ profileId: 'dev', profileName: '开发', cacheReadTokens: 500, inputTokens: 1000, hitRatePct: 33, events: 2 });
    expect(m.byRole[1]).toMatchObject({ profileId: 'reviewer', profileName: '评审', cacheReadTokens: 900, inputTokens: 100, hitRatePct: 90, events: 1 });
    expect(m.byRole.find(r => r.profileId === 'reviewer')?.events).toBe(1);

    expect(m.description).toBeTruthy();
  });

  it('空输入 → source=insufficient-data，比率 null（不编造）', () => {
    const m = aggregateCacheHitRate({
      snapshots: [], events: [],
      resolveAssigneeProfile: buildAssigneeProfileResolver({ states: [], profileIds: new Set() }),
      profileNames: new Map(), now: T, windowDays: 7,
    });
    expect(m.source).toBe('insufficient-data');
    expect(m.overall.hitRatePct).toBeNull();
    expect(m.overall.events).toBe(0);
    expect(m.steps).toHaveLength(0);
    expect(m.byDay).toHaveLength(0);
    expect(m.byWorkUnit).toHaveLength(0);
    expect(m.byRole).toHaveLength(0);
    expect(m.coveragePct).toBe(0);
  });

  it('窗口外事件不计入（windowDays=1）', () => {
    const input = makeCacheInput();
    input.windowDays = 1;
    const m = aggregateCacheHitRate(input);
    // 只剩 T-1d 的 3 个窗口内事件（e1/e2 带缓存、e5 无缓存）
    expect(m.overall.events).toBe(2);
    expect(m.overall.cacheReadTokens).toBe(500);
    expect(m.overall.inputTokens).toBe(1000);
    expect(m.overall.hitRatePct).toBe(33);
    expect(m.byDay.map(d => d.day)).toEqual(['2026-07-26']);
  });
});

describe('aggregateSectionTrim (#120 段 trim 率)', () => {
  it('按段计数 + 平均尺寸 + 平均裁减比例（事件 payload.section 动态分桶）', () => {
    const events: Array<Record<string, unknown>> = [
      { type: 'prompt:section_trimmed', source: 'prompt-composer', payload: JSON.stringify({ section: 'knowledge', originalTokens: 1000, trimmedTokens: 600, quota: 1000 }), createdAt: iso(T - 1 * D) },
      { type: 'prompt:section_trimmed', source: 'prompt-composer', payload: JSON.stringify({ section: 'knowledge', originalTokens: 800, trimmedTokens: 700, quota: 800 }), createdAt: iso(T - 1 * D) },
      { type: 'prompt:section_trimmed', source: 'prompt-composer', payload: JSON.stringify({ section: 'map', originalTokens: 900, trimmedTokens: 450, quota: 800 }), createdAt: iso(T - 2 * D) },
      // 非 trim 事件应忽略
      { type: 'workunit:tokens', source: 'agent-loop', payload: JSON.stringify({ workUnitId: 'wu-a' }), createdAt: iso(T - 1 * D) },
    ];

    const m = aggregateSectionTrim({ events, now: T, windowDays: 7 });

    expect(m.totals.trimEvents).toBe(3);
    expect(m.totals.totalOriginalTokens).toBe(2700);
    expect(m.totals.totalTrimmedTokens).toBe(1750);

    // knowledge: trim 2 次，avgOriginal 900，avgTrimmed 650，avgTrimPct (40+12.5)/2=26.25→26
    expect(m.bySection.map(s => s.section)).toEqual(['knowledge', 'map']);
    expect(m.bySection[0]).toMatchObject({
      section: 'knowledge', trimCount: 2, avgOriginalTokens: 900, avgTrimmedTokens: 650, avgTrimPct: 26,
    });
    expect(m.bySection[1]).toMatchObject({
      section: 'map', trimCount: 1, avgOriginalTokens: 900, avgTrimmedTokens: 450, avgTrimPct: 50,
    });

    expect(m.description).toBeTruthy();
  });

  it('空输入 → source=insufficient-data', () => {
    const m = aggregateSectionTrim({ events: [], now: T, windowDays: 7 });
    expect(m.source).toBe('insufficient-data');
    expect(m.totals.trimEvents).toBe(0);
    expect(m.bySection).toHaveLength(0);
  });
});

describe('aggregateContextComparison (#714 full/delta 对照)', () => {
  const contextEvent = (
    executionId: string,
    mode: 'full' | 'delta',
    overrides: Record<string, unknown> = {},
  ) => ({
    type: 'workunit:execution_step',
    source: 'agent-loop',
    payload: JSON.stringify({
      executionId, step: 1, status: 'success', action: 'complete', sessionResumed: true,
      context: { mode, presentedTokens: 1000, repeatedTokens: 0, humanInputs: 0 },
      ...overrides,
    }),
    createdAt: iso(T - 1 * D),
  });

  it('按模式对照重复内容、溢出、恢复、人类恢复后输入与任务质量', () => {
    const events = [
      contextEvent('full-1', 'full'),
      contextEvent('full-2', 'full', { status: 'failed', action: 'failed', contextOverflow: true }),
      contextEvent('delta-1', 'delta', {
        context: { mode: 'delta', presentedTokens: 100, repeatedTokens: 800, humanInputs: 0 },
      }),
      contextEvent('delta-2', 'delta', {
        action: 'progress',
        context: { mode: 'delta', presentedTokens: 120, repeatedTokens: 800, humanInputs: 0 },
      }),
      contextEvent('delta-overflow', 'delta', { status: 'failed', action: 'failed', contextOverflow: true }),
      contextEvent('recovery-1', 'full', {
        step: 3, sessionResumed: false, recoveredFrom: 'delta', action: 'progress',
        context: { mode: 'full', presentedTokens: 1000, repeatedTokens: 0, humanInputs: 1 },
      }),
    ];

    const m = aggregateContextComparison({ events, now: T, windowDays: 7 });
    expect(m.full).toMatchObject({ steps: 3, overflows: 1, succeededSteps: 2, successRatePct: 67 });
    expect(m.delta).toMatchObject({
      steps: 3, presentedTokens: 1220, repeatedTokens: 1600, repeatedTokenPct: 57,
      overflows: 1, recoveryAttempts: 1, recoverySucceeded: 1, humanInputsAfterRecovery: 1,
      succeededSteps: 2, successRatePct: 67,
    });
    expect(m.qualityNotRegressed).toBe(true);
    expect(m.rolloutEligible).toBe(true);
  });

  it('delta 执行质量低于 full 时关闭扩大启用资格', () => {
    const events = [
      contextEvent('full', 'full'),
      contextEvent('delta', 'delta', { status: 'failed', action: 'failed' }),
    ];
    const m = aggregateContextComparison({ events, now: T, windowDays: 7 });
    expect(m.delta.successRatePct).toBe(0);
    expect(m.qualityNotRegressed).toBe(false);
    expect(m.rolloutEligible).toBe(false);
  });

  it('任一模式缺完成质量样本时不放行扩大启用', () => {
    const events = [
      contextEvent('full', 'full', { action: 'progress' }),
      contextEvent('delta', 'delta', { action: 'progress' }),
    ];
    const m = aggregateContextComparison({ events, now: T, windowDays: 7 });
    expect(m.qualityNotRegressed).toBeNull();
    expect(m.rolloutEligible).toBe(false);
  });

  it('恢复只认显式 recovery 或 recoveredFrom，不按新会话步号猜测', () => {
    const ordinary = contextEvent('ordinary', 'full', { step: 3, sessionResumed: false, action: 'progress' });
    const recovered = contextEvent('recovered', 'full', {
      action: 'progress',
      context: { mode: 'full', presentedTokens: 1000, repeatedTokens: 0, humanInputs: 1, recovery: true },
    });
    const m = aggregateContextComparison({ events: [ordinary, recovered], now: T, windowDays: 7 });
    expect(m.full.recoveryAttempts).toBe(1);
    expect(m.full.recoverySucceeded).toBe(1);
    expect(m.full.humanInputsAfterRecovery).toBe(1);
  });

  it('无对照事件时显式数据不足', () => {
    const m = aggregateContextComparison({ events: [], now: T, windowDays: 7 });
    expect(m.source).toBe('insufficient-data');
    expect(m.qualityNotRegressed).toBeNull();
    expect(m.rolloutEligible).toBe(false);
  });
});

// ─── MetricsService.getEfficiencyMetrics：文件注入 ───

describe('MetricsService.getEfficiencyMetrics', () => {
  it('从文件聚合出与纯函数一致的结果', async () => {
    const input = makeCacheInput();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'efficiency-'));
    try {
      const eventsFile = path.join(dir, 'studio-events.jsonl');
      const trimEvents = [
        { type: 'prompt:section_trimmed', source: 'prompt-composer', payload: JSON.stringify({ section: 'knowledge', originalTokens: 1000, trimmedTokens: 600, quota: 1000 }), createdAt: iso(T - 1 * D) },
      ];
      // #335：窗口读口依赖文件时间单调（生产 = append-only 单调）——
      // 按 createdAt 排序落盘，与生产文件形态一致（原拼接顺序把 T-10d 窗口外行夹在中间）
      const allEvents = [...input.events, ...trimEvents]
        .sort((a, b) => Date.parse(a.createdAt as string) - Date.parse(b.createdAt as string));
      fs.writeFileSync(eventsFile, allEvents.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

      const fileStoreStub = {
        getIndex: vi.fn(async () => input.snapshots),
        listStates: vi.fn(async () => [{ id: 'inst-1', roleId: 'dev' }, { id: 'inst-2', roleId: 'reviewer' }]),
        listProfiles: vi.fn(async () => [{ id: 'dev', name: '开发' }, { id: 'reviewer', name: '评审' }]),
      };

      registerAgentReadPorts({
        profile: { get: async () => null, list: fileStoreStub.listProfiles },
        state: { get: async () => null, list: fileStoreStub.listStates },
        directoryMaintenance: { sweepEmptyAgentDirs: async () => ({ removed: 0 }) },
      });
      registerWorkUnitReadPorts({
        snapshots: { list: fileStoreStub.getIndex, listCurrent: fileStoreStub.getIndex },
      });
      const svc = new MetricsService(fileStoreStub as never);
      const m = await svc.getEfficiencyMetrics({ eventsFile, now: T });
      expect(m.cacheHitRate.source).toBe('events');
      expect(m.cacheHitRate.overall.hitRatePct).toBe(47);
      expect(m.cacheHitRate.byRole.find(r => r.profileId === 'reviewer')?.hitRatePct).toBe(90);
      expect(m.sectionTrim.source).toBe('events');
      expect(m.sectionTrim.bySection[0]).toMatchObject({ section: 'knowledge', trimCount: 1 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('事件文件不存在 → source=insufficient-data，不抛出', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'efficiency-empty-'));
    try {
      const empty = vi.fn(async () => [] as WorkUnitSnapshot[]);
      registerWorkUnitReadPorts({ snapshots: { list: empty, listCurrent: empty } });
      const svc = new MetricsService({
        listStates: vi.fn(async () => []),
        listProfiles: vi.fn(async () => []),
      } as never);
      const m = await svc.getEfficiencyMetrics({ eventsFile: path.join(dir, 'none.jsonl'), now: T });
      expect(m.cacheHitRate.source).toBe('insufficient-data');
      expect(m.sectionTrim.source).toBe('insufficient-data');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
