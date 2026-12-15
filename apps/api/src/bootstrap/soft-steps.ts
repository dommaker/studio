import { logger } from '@dommaker/studio-shared/node';
import { reportCapabilityStatus, type CapabilityName } from './readiness.js';
// ── 「失败只 log 不拒启」装配纪律的唯一固化点（#686）──
// listen 前移（ff546ba9）后，listen 后各初始化步一律失败只 warn 不拒启——
// 否则 throw 经 bootstrap catch 落到 process.exit(1)，发生在端口可服务之后
// （deploy 判绿后进程死亡、回滚不触发）。bridges/services/handlers/warmup
// 四处装配表共用本模块的单循环，新增步骤只需在对应表里加一行。
// M4：声明 capability 的步骤在成功/失败时同步登记组件能力状态，供 /readyz 分层展示。

export interface SoftStep {
  /** warn 日志前缀用名 */
  readonly name: string;
  readonly run: () => unknown | Promise<unknown>;
  /** 对应组件能力；失败登记为 failed（/readyz degraded），成功登记为 ok */
  readonly capability?: CapabilityName;
  /** standby 实例是否仍执行（仅纯内存/SSE 桥为 true；会写运行态的订阅默认 false） */
  readonly standbySafe?: boolean;
}

function warnStepFailed(name: string, e: unknown): void {
  logger.warn(`[Bootstrap] ${name} failed (non-blocking)`, { error: String(e) });
}

function recordStepOk(step: SoftStep): void {
  if (step.capability) reportCapabilityStatus(step.capability, 'ok');
}

function recordStepFailed(step: SoftStep, e: unknown): void {
  if (step.capability) reportCapabilityStatus(step.capability, 'failed', e);
  warnStepFailed(step.name, e);
}

/** 顺序执行装配步骤：单项失败只 warn，不阻断后续、不外抛。 */
export async function runSoftSteps(steps: readonly SoftStep[]): Promise<void> {
  for (const step of steps) {
    try {
      await step.run();
      recordStepOk(step);
    } catch (e) {
      recordStepFailed(step, e);
    }
  }
}

/** fire-and-forget 挂载：同步返回，加载/挂载失败只 warn。 */
export function mountSoftSteps(steps: readonly SoftStep[]): void {
  for (const step of steps) {
    Promise.resolve()
      .then(() => step.run())
      .then(() => recordStepOk(step))
      .catch((e) => recordStepFailed(step, e));
  }
}
