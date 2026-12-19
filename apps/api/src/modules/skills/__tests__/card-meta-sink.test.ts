/**
 * M4 T5：skills→channels 出口缝（card-meta-sink.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * - 注册后 updateSkillCardMeta 原样委托注入 sink 并回传其结果
 * - 未注册：warn 一次 + no-op resolve（调用方非阻断口径）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerSkillCardMetaSink,
  updateSkillCardMeta,
} from '../card-meta-sink';
import { logger } from '@dommaker/studio-shared/node';

const POST = { messageId: 'msg-1', meta: { status: 'deprecated' }, channelId: 'ch-1' };

describe('card-meta-sink（M4 T5 出口缝）', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    registerSkillCardMetaSink(null);
    warn.mockRestore();
  });

  it('注册后 post 原样委托到注入 sink 并回传其结果', async () => {
    const sink = vi.fn().mockResolvedValue({ id: 'msg-1' });
    registerSkillCardMetaSink(sink);

    await expect(updateSkillCardMeta(POST)).resolves.toEqual({ id: 'msg-1' });
    expect(sink).toHaveBeenCalledWith(POST);
    expect(warn).not.toHaveBeenCalled();
  });

  it('未注册：no-op resolve + warn-once（不触碰注入面）', async () => {
    await expect(updateSkillCardMeta(POST)).resolves.toBeUndefined();
    await expect(updateSkillCardMeta(POST)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SkillCardMetaSink 未注册'));
  });
});
