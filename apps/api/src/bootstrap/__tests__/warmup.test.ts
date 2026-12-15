/**
 * bootstrap/warmup 测试（P2-a）：冷启动异步任务全部 fire-and-forget 挂载，
 * startWarmupTasks / startPostRoutesWarmup 同步返回不抛错，各任务模块被触达。
 */
import { describe, it, expect, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  verifyConsumptionChain: vi.fn(async () => {}),
  ensureSeedResolutions: vi.fn(async () => {}),
  rotateStudioEvents: vi.fn(async () => {}),
  rotateStudioLogFiles: vi.fn(async () => {}),
  archiveLegacyStudioLogs: vi.fn(async () => {}),
  archiveChannelMessages: vi.fn(async () => ({ archivedMessages: 0 })),
  fullScan: vi.fn(async () => {}),
  startPeriodicSnapshots: vi.fn(),
  coldStartAll: vi.fn(async () => {}),
  ensureLocalWorkspace: vi.fn(async () => {}),
}));

// P2-c：warmup.ts 全部走模块根 barrel 动态 import——mock 目标同步改到 barrel
// （深路径 mock 挡不住 barrel 拉起的兄弟文件炸链，mock 边界模块才能阻断整条真 chain）
vi.mock('../../modules/knowledge/index.js', () => ({
  verifyConsumptionChain: spies.verifyConsumptionChain,
  resolutionService: { ensureSeedResolutions: spies.ensureSeedResolutions },
  ruleScanner: { fullScan: spies.fullScan },
  getEnvSnapper: () => ({ startPeriodicSnapshots: spies.startPeriodicSnapshots }),
}));
vi.mock('../../modules/agent-knowledge/index.js', () => ({
  getKnowledgeCurator: () => ({ coldStartAll: spies.coldStartAll }),
}));
vi.mock('../studio-events-rotation.js', () => ({
  rotateStudioEvents: spies.rotateStudioEvents,
}));
vi.mock('../studio-log-rotation.js', () => ({
  rotateStudioLogFiles: spies.rotateStudioLogFiles,
  archiveLegacyStudioLogs: spies.archiveLegacyStudioLogs,
}));
vi.mock('@dommaker/studio-shared', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  FileStore: class { archiveChannelMessages = spies.archiveChannelMessages; },
}));
vi.mock('../../modules/workspaces/index.js', () => ({
  ensureLocalWorkspace: spies.ensureLocalWorkspace,
}));
vi.mock('../../core/store.js', () => ({
  getChannelMessageStore: () => ({ archiveChannelMessages: spies.archiveChannelMessages }),
}));

import { startWarmupTasks, startPostRoutesWarmup } from '../warmup.js';
import { logger } from '@dommaker/studio-shared/node';

describe('warmup 冷启动任务挂载', () => {
  it('startWarmupTasks：同步返回，各异步任务被触达（fire-and-forget）', async () => {
    expect(() => startWarmupTasks()).not.toThrow();
    await vi.waitFor(() => expect(spies.verifyConsumptionChain).toHaveBeenCalled());
    await vi.waitFor(() => expect(spies.ensureSeedResolutions).toHaveBeenCalled());
    await vi.waitFor(() => expect(spies.fullScan).toHaveBeenCalled());
    await vi.waitFor(() => expect(spies.startPeriodicSnapshots).toHaveBeenCalled());
    await vi.waitFor(() => expect(spies.coldStartAll).toHaveBeenCalled());
  });

  it('verifyConsumptionChain 失败有 warn 落日志（#686 修复静默吞异常）', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    spies.verifyConsumptionChain.mockRejectedValueOnce(new Error('boom'));
    startWarmupTasks();
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(warn.mock.calls.some(([msg]) => String(msg).includes('ConsumptionChain'))).toBe(true);
    warn.mockRestore();
  });

  it('message-archive 经 Channels 域 store 挂载并执行', async () => {
    vi.useFakeTimers();
    spies.archiveChannelMessages.mockClear();
    startWarmupTasks();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(spies.archiveChannelMessages).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('startPostRoutesWarmup：本地 workspace 注册被触达', async () => {
    expect(() => startPostRoutesWarmup()).not.toThrow();
    await vi.waitFor(() => expect(spies.ensureLocalWorkspace).toHaveBeenCalled());
  });

  it('standby：不挂载任何写知识/学习提取/日志轮转/消息归档/Workspace 注册任务', async () => {
    vi.useFakeTimers();
    try {
      for (const spy of Object.values(spies)) spy.mockClear();
      expect(() => startWarmupTasks({ standby: true })).not.toThrow();
      expect(() => startPostRoutesWarmup({ standby: true })).not.toThrow();
      await vi.advanceTimersByTimeAsync(60_000);
      for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
