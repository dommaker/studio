/** M6：WorkQueue 容量配置解析与注入。 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WORK_QUEUE_MAX_DEPTH,
  getWorkQueueMaxDepth,
  parseWorkQueueMaxDepth,
  setWorkQueueMaxDepth,
  WORK_QUEUE_MAX_DEPTH_ENV,
} from '../work-queue-config.js';

afterEach(() => setWorkQueueMaxDepth(undefined));

describe('work-queue-config', () => {
  it('未设置/空白回退默认深度 10000', () => {
    expect(parseWorkQueueMaxDepth(undefined)).toBe(DEFAULT_WORK_QUEUE_MAX_DEPTH);
    expect(parseWorkQueueMaxDepth('')).toBe(DEFAULT_WORK_QUEUE_MAX_DEPTH);
    expect(parseWorkQueueMaxDepth('   ')).toBe(DEFAULT_WORK_QUEUE_MAX_DEPTH);
  });

  it('解析正整数并裁剪空白', () => {
    expect(parseWorkQueueMaxDepth('42')).toBe(42);
    expect(parseWorkQueueMaxDepth(' 7 ')).toBe(7);
  });

  it.each(['0', '-1', '1.5', 'abc', '01', '1e3'])('非法值 %s fail-fast', raw => {
    expect(() => parseWorkQueueMaxDepth(raw)).toThrow(WORK_QUEUE_MAX_DEPTH_ENV);
  });

  it('超出安全整数范围 fail-fast', () => {
    expect(() => parseWorkQueueMaxDepth('9007199254740992')).toThrow(/positive integer|positive safe integer/);
  });

  it('setWorkQueueMaxDepth 注入、重置并校验', () => {
    expect(getWorkQueueMaxDepth()).toBe(DEFAULT_WORK_QUEUE_MAX_DEPTH);
    setWorkQueueMaxDepth(12);
    expect(getWorkQueueMaxDepth()).toBe(12);
    expect(() => setWorkQueueMaxDepth(0)).toThrow(WORK_QUEUE_MAX_DEPTH_ENV);
    expect(() => setWorkQueueMaxDepth(1.5)).toThrow(WORK_QUEUE_MAX_DEPTH_ENV);
    setWorkQueueMaxDepth(undefined);
    expect(getWorkQueueMaxDepth()).toBe(DEFAULT_WORK_QUEUE_MAX_DEPTH);
  });
});
