/**
 * channels→pmo 出口缝（M4 T9，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 channels→pmo 模块边。
 *
 * 依赖倒置：ChannelPmoProjectReadPort 接口与注册口在调用方（channels 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）注入 pmo 的 projectService.get /
 * findChoreProject；channels 不再 import pmo。
 *
 * 消费面三处「默认 projectService」动态兜底（T9 前已核对全部生产调用方）：
 * - file-ref-vocabulary.ts computeCandidateReposFresh（候选集 REQ 挂接/杂务 PMO 两来源）
 * - current-pmo.ts deriveChannelCurrentPmo（频道当前 PMO chip 派生）
 * - pmo-candidates.ts deriveChannelPmoCandidates（候选 PMO 列表）
 * 三处生产调用方（channel.routes.ts / message-routing.ts）均不传 deps，兜底即生产路径，
 * 故删动态 import 前必须经本口显式装配。deps 注入（测试）优先于注册口，保持既有测试姿态。
 *
 * 未注册语义：warn 一次 + null 对象（两路查询返回 null）——与三处调用方既有
 * 「读取失败记日志并跳过该来源」容错同级，不阻断消息/派生主链路。
 */
import type { CurrentPmoProject } from './current-pmo.js';
import { logger } from '@dommaker/studio-shared/node';

/** PMO 项目读窄口（只查不建；热路径零副作用；返回 chip 派生所需的 CurrentPmoProject 形状） */
export interface ChannelPmoProjectReadPort {
  get(projectId: string): Promise<CurrentPmoProject | null>;
  findChoreProject(channelId: string): Promise<CurrentPmoProject | null>;
}

let port: ChannelPmoProjectReadPort | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerChannelPmoProjectReadPort(next: ChannelPmoProjectReadPort | null): void {
  port = next;
  warned = false;
}

const NULL_PORT: ChannelPmoProjectReadPort = {
  get: async () => null,
  findChoreProject: async () => null,
};

/** 三处派生/候选调用入口；未注册 → warn 一次 + null 对象（调用方按既有容错跳过该来源） */
export function channelPmoProjectReadPort(): ChannelPmoProjectReadPort {
  if (!port) {
    if (!warned) {
      warned = true;
      logger.warn('[channels] ChannelPmoProjectReadPort 未注册（bootstrap 装配期应注入 pmo projectService），PMO 派生来源按缺失跳过');
    }
    return NULL_PORT;
  }
  return port;
}
