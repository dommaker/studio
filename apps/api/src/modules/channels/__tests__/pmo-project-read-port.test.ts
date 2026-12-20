/**
 * M4 T9：channels→pmo 出口缝（pmo-project-read-port.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md M4 第九票）：
 * - 注册后 get/findChoreProject 原样委托（file-ref-vocabulary / current-pmo / pmo-candidates
 *   三处「默认 projectService」动态兜底的显式装配替代）
 * - 未注册：warn 一次 + null 对象（两路查询返回 null → 调用方按既有容错跳过该来源）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerChannelPmoProjectReadPort,
  channelPmoProjectReadPort,
} from '../pmo-project-read-port';
import { logger } from '@dommaker/studio-shared/node';

describe('pmo-project-read-port（M4 T9 出口缝）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    registerChannelPmoProjectReadPort(null);
  });

  it('注册后 get/findChoreProject 原样委托到注入实现', async () => {
    const port = {
      get: vi.fn().mockResolvedValue({ id: 'PMO-1', gitRepo: '/repo/a' }),
      findChoreProject: vi.fn().mockResolvedValue(null),
    };
    registerChannelPmoProjectReadPort(port as never);

    await expect(port.get).toBe(port.get);
    await expect(channelPmoProjectReadPort().get('PMO-1')).resolves.toEqual({ id: 'PMO-1', gitRepo: '/repo/a' });
    await expect(channelPmoProjectReadPort().findChoreProject('ch-1')).resolves.toBeNull();
    expect(port.get).toHaveBeenCalledWith('PMO-1');
    expect(port.findChoreProject).toHaveBeenCalledWith('ch-1');
  });

  it('未注册：warn 一次 + 两路查询返回 null（调用方按既有容错跳过）', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const port = channelPmoProjectReadPort();

    await expect(port.get('PMO-9')).resolves.toBeNull();
    await expect(port.findChoreProject('ch-9')).resolves.toBeNull();
    // 二次获取不重复 warn
    channelPmoProjectReadPort();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ChannelPmoProjectReadPort 未注册'));
    warn.mockRestore();
  });
});
