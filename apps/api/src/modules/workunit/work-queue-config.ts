/**
 * M6：统一 WorkQueue 容量配置。
 *
 * 环境变量 `STUDIO_WORK_QUEUE_MAX_DEPTH`：正整数，默认 10000。
 * 读取集中在 bootstrap/config.ts 的 initConfig（启动校验，非法值 fail-fast）；
 * 测试可用 setWorkQueueMaxDepth 注入小值并在 afterEach 重置回默认。
 * 持久事实仍是 RunState / WorkUnit current 投影，本模块只保存内存配置，不落盘。
 */

export const WORK_QUEUE_MAX_DEPTH_ENV = 'STUDIO_WORK_QUEUE_MAX_DEPTH';
export const DEFAULT_WORK_QUEUE_MAX_DEPTH = 10000;

let configuredMaxDepth: number | undefined;

/** 解析容量：空/未设置 → 默认；非正整数或非十进制整数 → 抛错（启动校验）。 */
export function parseWorkQueueMaxDepth(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_WORK_QUEUE_MAX_DEPTH;
  const text = raw.trim();
  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error(`${WORK_QUEUE_MAX_DEPTH_ENV} must be a positive integer, got: ${JSON.stringify(raw)}`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${WORK_QUEUE_MAX_DEPTH_ENV} must be a positive safe integer, got: ${JSON.stringify(raw)}`);
  }
  return value;
}

/** 启动/测试注入容量；传 undefined 恢复默认。 */
export function setWorkQueueMaxDepth(value: number | undefined): void {
  if (value === undefined) {
    configuredMaxDepth = undefined;
    return;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${WORK_QUEUE_MAX_DEPTH_ENV} must be a positive safe integer, got: ${JSON.stringify(value)}`);
  }
  configuredMaxDepth = value;
}

export function getWorkQueueMaxDepth(): number {
  return configuredMaxDepth ?? DEFAULT_WORK_QUEUE_MAX_DEPTH;
}
