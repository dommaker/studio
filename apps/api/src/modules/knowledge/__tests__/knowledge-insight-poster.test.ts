/**
 * M4 T6：knowledge→channels 出口缝（knowledge-insight-poster.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md M4 第六票）：
 * - 注册后 post 原样委托到注入实现（eval-case-generator / pattern-miner 两路 insight 上报共用）
 * - 未注册：warn 一次 + 静默丢弃（no-op resolve），重复调用不重复 warn
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerKnowledgeInsightPoster, postKnowledgeInsight } from '../knowledge-insight-poster';
import { logger } from '@dommaker/studio-shared/node';

describe('knowledge-insight-poster（M4 T6 出口缝）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    registerKnowledgeInsightPoster(null);
  });

  it('注册后 post 原样委托到注入实现', async () => {
    const poster = vi.fn().mockResolvedValue({ id: 'msg-1' });
    registerKnowledgeInsightPoster(poster);

    await postKnowledgeInsight({
      channelId: 'ch-sys',
      author: 'PatternMiner',
      content: '发现 2 个高置信度模式',
      meta: { cardType: 'pattern_insight', count: 2 },
    });

    expect(poster).toHaveBeenCalledWith({
      channelId: 'ch-sys',
      author: 'PatternMiner',
      content: '发现 2 个高置信度模式',
      meta: { cardType: 'pattern_insight', count: 2 },
    });
  });

  it('未注册：warn 一次 + 静默丢弃（no-op resolve）', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(postKnowledgeInsight({ channelId: 'ch-sys', author: 'Auditor', content: 'c' })).resolves.toBeUndefined();
    await postKnowledgeInsight({ channelId: 'ch-sys', author: 'Auditor', content: 'c' });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('KnowledgeInsightPoster 未注册'));
    warn.mockRestore();
  });
});
