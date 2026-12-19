/**
 * M4 T11：pmo→ops 出口缝（monitor-alert-sink.ts）行为测试
 *
 * 覆盖（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * - 注册后 dispatchAnalysisConfirmAlerts 原样委托注入的 ops dispatchMonitorAlerts
 * - 未注册：warn 一次 + 丢弃（fire-and-forget 不抛）
 * - sink 自身抛错：吞掉只记日志（提示投递绝不影响人闸主链路）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerMonitorAlertSink,
  dispatchAnalysisConfirmAlerts,
  type AnalysisConfirmAlert,
} from '../monitor-alert-sink';
import { logger } from '@dommaker/studio-shared/node';

const ALERTS: AnalysisConfirmAlert[] = [{
  source: 'analysis_confirm',
  level: 'warning',
  relatedTaskIds: ['wu-1'],
  message: 'm',
}];

describe('monitor-alert-sink（M4 T11 出口缝）', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    registerMonitorAlertSink(null);
    warn.mockRestore();
  });

  it('注册后告警载荷原样委托到注入 sink', () => {
    const sink = vi.fn();
    registerMonitorAlertSink(sink);

    dispatchAnalysisConfirmAlerts(ALERTS);
    expect(sink).toHaveBeenCalledWith(ALERTS);
    expect(warn).not.toHaveBeenCalled();
  });

  it('未注册：warn 一次 + 丢弃（fire-and-forget 不抛）', () => {
    dispatchAnalysisConfirmAlerts(ALERTS);
    dispatchAnalysisConfirmAlerts(ALERTS);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('MonitorAlertSink 未注册'));
  });

  it('sink 抛错：吞掉只记日志，不向上抛', () => {
    registerMonitorAlertSink(() => { throw new Error('boom'); });

    expect(() => dispatchAnalysisConfirmAlerts(ALERTS)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('dispatchMonitorAlerts failed'),
    );
  });
});
