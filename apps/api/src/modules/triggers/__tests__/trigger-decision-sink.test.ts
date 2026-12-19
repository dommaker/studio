/**
 * M4 T1：triggers→audit-logs 出口缝（trigger-decision-sink.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * - 注册后 recordTriggerDecision 原样委托注入的 recordAgentDecision
 * - 未注册：warn 一次 + 丢弃（fire-and-forget 不抛）
 * - sink 自身抛错：吞掉只记日志（埋点失败绝不阻断触发链路）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerTriggerDecisionSink,
  recordTriggerDecision,
} from '../trigger-decision-sink';
import { logger } from '@dommaker/studio-shared/node';

const ENTRY = { action: 'create', resource: 'trigger', resourceId: 'trig-1', requestId: 'trace-1' };

describe('trigger-decision-sink（M4 T1 出口缝）', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    registerTriggerDecisionSink(null);
    warn.mockRestore();
  });

  it('注册后决策埋点原样委托到注入 sink', () => {
    const sink = vi.fn();
    registerTriggerDecisionSink(sink);

    recordTriggerDecision(ENTRY);
    expect(sink).toHaveBeenCalledWith(ENTRY);
    expect(warn).not.toHaveBeenCalled();
  });

  it('未注册：warn 一次 + 丢弃（fire-and-forget 不抛）', () => {
    expect(() => recordTriggerDecision(ENTRY)).not.toThrow();
    expect(() => recordTriggerDecision(ENTRY)).not.toThrow();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('TriggerDecisionSink 未注册'));
  });

  it('sink 抛错：吞掉只记日志，绝不阻断触发链路', () => {
    registerTriggerDecisionSink(() => { throw new Error('boom'); });

    expect(() => recordTriggerDecision(ENTRY)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), action: 'create', resource: 'trigger' }),
      expect.stringContaining('decision sink failed'),
    );
  });
});
