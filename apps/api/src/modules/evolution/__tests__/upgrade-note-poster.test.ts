/**
 * M4 T7：evolution→channels 出口缝（upgrade-note-poster.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md M4 第七票）：
 * - 注册后 post 原样委托到注入实现（constraint-adapter 升级材料回帖单点消费）
 * - 未注册：warn 一次 + 静默丢弃（no-op resolve）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerEvolutionChannelPoster, postEvolutionChannelNote } from '../upgrade-note-poster';
import { logger } from '@dommaker/studio-shared/node';

describe('upgrade-note-poster（M4 T7 出口缝）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    registerEvolutionChannelPoster(null);
  });

  it('注册后 post 原样委托到注入实现', async () => {
    const poster = vi.fn().mockResolvedValue({ id: 'msg-1' });
    registerEvolutionChannelPoster(poster);

    await postEvolutionChannelNote({ channelId: 'ch-sys', author: 'Evolution', content: '材料已生成' });

    expect(poster).toHaveBeenCalledWith({ channelId: 'ch-sys', author: 'Evolution', content: '材料已生成' });
  });

  it('未注册：warn 一次 + 静默丢弃（no-op resolve）', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(postEvolutionChannelNote({ channelId: 'ch-sys', author: 'Evolution', content: 'c' })).resolves.toBeUndefined();
    await postEvolutionChannelNote({ channelId: 'ch-sys', author: 'Evolution', content: 'c' });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EvolutionChannelPoster 未注册'));
    warn.mockRestore();
  });
});
