/**
 * monitor-reports — 轨迹评估 / 每日洞察 / 交互模式观察（D18: 统一事件文件）
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const {
  tmpHome, tmpEvents, eventsFile, mockLogger, mockUpdatePref, mockExecFileSync, mockExecFile,
} = vi.hoisted(() => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const tmpEvents = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-reports-events-'));
  const eventsFile = path.join(tmpEvents, 'studio-events.jsonl');
  // D18: 统一事件文件按测试文件隔离（resolveStudioEventsFile 懒读 env）
  process.env.STUDIO_EVENTS_FILE = eventsFile;
  return {
    tmpHome: fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-reports-home-')),
    tmpEvents,
    eventsFile,
    mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    mockUpdatePref: vi.fn(() => Promise.resolve()),
    // git 段 execFileAsync（#374 起）：返回空串 → 0 commit
    mockExecFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, out: string) => void) => cb(null, '')),
    mockExecFileSync: vi.fn(() => ''),
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome };
});

vi.mock('child_process', () => ({ exec: vi.fn(), execFileSync: mockExecFileSync, execFile: mockExecFile }));

// 显式清理：hoisted 里的 require('fs') 走原生模块，mkdtemp-cleanup 补丁登记不到
afterAll(() => {
  for (const d of [tmpHome, tmpEvents]) fs.rmSync(d, { recursive: true, force: true });
});

vi.mock('@dommaker/studio-shared/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/studio-shared/node')>();
  return { ...actual, logger: mockLogger };
});

vi.mock('@dommaker/studio-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/studio-shared')>();
  return { ...actual, logger: mockLogger };
});

vi.mock('../../knowledge/knowledge-service.js', () => ({
  knowledgeService: { getStats: () => ({ total: 5, pattern: 2, fix: 1 }) },
}));

vi.mock('../../knowledge/producers/preference-observer.js', () => ({
  preferenceObserver: { updateFromPatternReport: mockUpdatePref },
}));

vi.mock('../../knowledge/knowledge-singletons.js', () => ({
  sharedStore: { list: vi.fn(() => []) },
  UNIFIED_KNOWLEDGE_DIR: path.join(tmpHome, 'knowledge'),
}));

vi.mock('../../triage/index.js', () => ({
  getTriageService: () => ({ handleAlert: vi.fn(() => Promise.resolve()) }),
}));

vi.mock('@dommaker/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/harness')>();
  return {
    ...actual,
    KnowledgeAudit: class { run() { return { totalEntries: 0 }; } },
    FileKnowledgeStore: class { snapshot() {} },
  };
});

import { evaluateTrajectory, dailyReflection } from '../monitor-reports.js';
import { registerWorkUnitReadPorts } from '../../workunit/index.js';
import { registerChannelConfigReadPort } from '../../../core/channel-config-read-port.js';

function readEventLines(): any[] {
  if (!fs.existsSync(eventsFile)) return [];
  return fs.readFileSync(eventsFile, 'utf-8')
    .split('\n')
    .filter(l => l.trim())
    .map(l => JSON.parse(l));
}

function makeFileStore(overrides: Record<string, unknown> = {}): any {
  const store = {
    getIndex: vi.fn(async () => []),
    readJsonl: vi.fn(async () => []),
    appendJsonl: vi.fn(async () => {}),
    listChannelConfigs: vi.fn(async () => []),
    ...overrides,
  };
  registerChannelConfigReadPort({
    get: vi.fn(async () => null),
    list: store.listChannelConfigs,
  } as any);
  registerWorkUnitReadPorts({
    snapshots: {
      list: store.getIndex,
      listCurrent: store.getIndex,
    },
  });
  return store;
}

beforeEach(() => {
  vi.clearAllMocks();
  if (fs.existsSync(eventsFile)) fs.unlinkSync(eventsFile);
});

describe('evaluateTrajectory (G4)', () => {
  const mkWu = (id: string, status: string, durationMin: number, retryCount = 0) => ({
    id, status, retryCount,
    claimedAt: new Date(Date.now() - (durationMin + 1) * 60_000).toISOString(),
    completedAt: new Date(Date.now() - 60_000).toISOString(),
    createdAt: new Date(Date.now() - (durationMin + 5) * 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
  });

  it('computes efficiency/slowRate and emits monitor:trajectory (+ alert when slowRate > 30)', async () => {
    const fileStore = makeFileStore({
      getIndex: vi.fn(async () => [
        mkWu('wu-fast', 'done', 3),    // efficient
        mkWu('wu-norm', 'done', 10),   // normal
        mkWu('wu-slow', 'closed', 20, 2), // slow + retry + failure
      ]),
    });

    await evaluateTrajectory(fileStore);

    // emitMonitorEvent 是 fire-and-forget —— 等待落盘（D18: StudioEvent 形态，字段在 payload）
    let lines: any[] = [];
    await vi.waitFor(() => {
      lines = readEventLines();
      expect(lines.some(l => l.type === 'monitor:alert')).toBe(true);
    });

    const report = lines.find(l => l.type === 'monitor:trajectory');
    expect(report).toBeDefined();
    expect(JSON.parse(report.payload)).toMatchObject({
      totalWorkUnits: 3,
      efficiency: '67%',  // (1 efficient + 1 normal) / 3 timed
      slowRate: '33%',
      retryCount: 1,
      failureCount: 1,
      verdict: 'good',
    });

    const alert = lines.find(l => l.type === 'monitor:alert' && JSON.parse(l.payload).source === 'trajectory');
    expect(alert).toBeDefined();
    const alertPayload = JSON.parse(alert.payload);
    expect(alertPayload.level).toBe('warning');
    expect(alertPayload.message).toContain('67%');
  });

  it('does nothing when no recent completed workUnits', async () => {
    await evaluateTrajectory(makeFileStore());
    await new Promise(r => setTimeout(r, 50));
    expect(readEventLines()).toHaveLength(0);
  });
});

describe('dailyReflection', () => {
  it('skips when last run was < 24h ago (GAP-15 gate)', async () => {
    const fileStore = makeFileStore();
    const state = { lastDailyReflectionTs: Date.now() };

    await dailyReflection(fileStore, state);

    expect(fileStore.appendJsonl).not.toHaveBeenCalled();
    expect(fileStore.readJsonl).not.toHaveBeenCalled();
  });

  it('runs on fresh state: aggregates sources and records daily_reflection event', async () => {
    const fileStore = makeFileStore();
    const state = { lastDailyReflectionTs: 0 };

    await dailyReflection(fileStore, state);

    expect(state.lastDailyReflectionTs).toBeGreaterThan(0);
    // D18: daily_reflection 经统一入口落盘（fire-and-forget —— 等待）
    await vi.waitFor(() => {
      const lines = readEventLines();
      const evt = lines.find(l => l.type === 'daily_reflection' && l.source === 'monitor');
      expect(evt).toBeDefined();
    });
    // listChannelConfigs → [] → 不发频道卡片；DISCORD_DAILY_CHANNEL 未设置 → 不发 Discord
    expect(fileStore.listChannelConfigs).toHaveBeenCalledWith({ name: '#系统' });
  });

  it('读方一致（D18 裂口修复）：session:summary / knowledge:consumption 从统一文件可读', async () => {
    // 会话活动 + 知识消费事件写在统一文件（session-summary-generator 同款 StudioEvent 形态）
    const now = Date.now();
    const rows = [
      {
        type: 'session:summary', source: 'claude',
        payload: JSON.stringify({
          sessionId: 's1', agentId: 'claude', filesChanged: ['a.ts'], toolsUsed: ['Bash'],
          patternType: 'ci_fix', eventCount: 42, durationMs: 600_000,
        }),
        createdAt: new Date(now - 3600_000).toISOString(),
      },
      {
        type: 'knowledge:consumption', source: 'prompt-inject',
        payload: JSON.stringify({ entryId: 'k1', timestamp: new Date(now - 3600_000).toISOString() }),
        createdAt: new Date(now - 3600_000).toISOString(),
      },
    ];
    fs.writeFileSync(eventsFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    const posted: string[] = [];
    const fileStore = makeFileStore({
      listChannelConfigs: vi.fn(async () => [{ id: 'ch-sys', name: '#系统' }]),
    });
    vi.doMock('../../channels/channel-message.service.js', () => ({
      getChannelMessageService: () => ({
        createAgentMessage: vi.fn(async (_ch: string, _sender: string, content: string) => {
          posted.push(content);
        }),
      }),
    }));
    vi.resetModules();
    const { registerChannelConfigReadPort: register } = await import('../../../core/channel-config-read-port.js');
    register({ get: vi.fn(), list: fileStore.listChannelConfigs } as any);
    const { dailyReflection: dr } = await import('../monitor-reports.js');

    await dr(fileStore, { lastDailyReflectionTs: 0 });

    // 频道卡片内容包含会话活动（此前读 studio.jsonl 永远读不到）
    expect(posted.length).toBeGreaterThan(0);
    expect(posted[0]).toContain('会话活动');
    expect(posted[0]).toContain('会话: 1 次');
    expect(posted[0]).toContain('知识消费');
  });

  it('交互模式（7天）：≥5 个同型 session:summary → 模式行 + pattern_report 落盘 + 偏好更新', async () => {
    const now = Date.now();
    const rows = Array.from({ length: 5 }, (_, i) => ({
      type: 'session:summary', source: 'claude',
      payload: JSON.stringify({
        sessionId: `p${i}`, agentId: 'claude', filesChanged: [], toolsUsed: ['Bash'],
        patternType: 'ci_fix', eventCount: 10,
      }),
      createdAt: new Date(now - 3600_000).toISOString(),
    }));
    fs.writeFileSync(eventsFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    const posted: string[] = [];
    const fileStore = makeFileStore({
      listChannelConfigs: vi.fn(async () => [{ id: 'ch-sys', name: '#系统' }]),
    });
    vi.doMock('../../channels/channel-message.service.js', () => ({
      getChannelMessageService: () => ({
        createAgentMessage: vi.fn(async (_ch: string, _sender: string, content: string) => {
          posted.push(content);
        }),
      }),
    }));
    vi.resetModules();
    const { registerChannelConfigReadPort: register } = await import('../../../core/channel-config-read-port.js');
    register({ get: vi.fn(), list: fileStore.listChannelConfigs } as any);
    const { dailyReflection: dr } = await import('../monitor-reports.js');

    await dr(fileStore, { lastDailyReflectionTs: 0 });

    expect(posted.length).toBeGreaterThan(0);
    expect(posted[0]).toContain('### 交互模式（7天）');
    expect(posted[0]).toContain('**ci_fix**: 5 次, 成功率 100%');
    expect(posted[0]).toContain('建议创建 Skill 自动化此模式');
    // B9-025: pattern_report 落盘（fire-and-forget —— 等待）+ 偏好更新调用
    await vi.waitFor(() => {
      expect(readEventLines().some(l => l.type === 'pattern_report' && l.source === 'monitor')).toBe(true);
    });
    expect(mockUpdatePref).toHaveBeenCalledWith(
      { ci_fix: 5 },
      [{ type: 'ci_fix', count: 5, successRate: 1, lastSeen: expect.any(String) }],
    );
  });

  // #559 / harness#134①：审计段定点测试——绕开文件级 harness mock（其 stub 的
  // KnowledgeAudit 构造器忽略入参，掩盖构造形状），用真实 KnowledgeAudit +
  // 真实 FileKnowledgeStore 验证「store 首参」契约：签名漂移回 {baseDir} 旧形态
  // 时 run() 必抛 → 审计段静默消失 → 本测试转红。
  it('#559: 知识质量审计段走真实 KnowledgeAudit（store 首参），真出数', async () => {
    const harness = await vi.importActual<typeof import('@dommaker/harness')>('@dommaker/harness');
    const kaDir = fs.mkdtempSync(path.join(tmpEvents, 'ka-559-'));
    const realStore = new harness.FileKnowledgeStore({ baseDir: kaDir });
    realStore.save({
      id: 'ka-559-entry', type: 'pattern', title: 'smoke', content: 'x'.repeat(60),
      // harness 1.11.0 起 save() 有 maturity/layer 枚举写入闸（E1 复盘修正 M1），夹具须给声明值
      maturity: 'active', layer: 'project',
      tags: ['smoke'], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } as any);

    vi.doMock('@dommaker/harness', async (importOriginal) => importOriginal());
    vi.doMock('../../knowledge/knowledge-singletons.js', () => ({
      sharedStore: realStore,
      UNIFIED_KNOWLEDGE_DIR: kaDir,
    }));
    const posted: string[] = [];
    vi.doMock('../../channels/channel-message.service.js', () => ({
      getChannelMessageService: () => ({
        createAgentMessage: vi.fn(async (_ch: string, _sender: string, content: string) => {
          posted.push(content);
        }),
      }),
    }));
    vi.resetModules();
    const { registerChannelConfigReadPort: register } = await import('../../../core/channel-config-read-port.js');
    const { dailyReflection: dr } = await import('../monitor-reports.js');

    const fileStore = makeFileStore({
      listChannelConfigs: vi.fn(async () => [{ id: 'ch-sys', name: '#系统' }]),
    });
    register({ get: vi.fn(), list: fileStore.listChannelConfigs } as any);
    await dr(fileStore, { lastDailyReflectionTs: 0 });

    expect(posted.length).toBeGreaterThan(0);
    expect(posted[0]).toContain('### 知识质量审计');
    expect(posted[0]).toContain('总条目: 1');
    expect(posted[0]).toMatch(/健康分: \d+→\d+\/100/);
    expect(posted[0]).toContain('维度:');
  });
});
