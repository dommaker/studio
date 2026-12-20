/**
 * evolution→channels 出口缝（M4 T7，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 evolution→channels 模块边。
 *
 * 依赖倒置：EvolutionChannelPoster 接口与注册口在调用方（evolution 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）注入 channels 的
 * ChannelMessageService.createAgentMessage 实现；evolution 不再 import channels
 * （constraint-adapter 原函数内动态 import 躲循环的临时招随之退役）。
 *
 * 消费面：约束升级材料回帖 #系统（constraint-adapter postUpgradeMaterialNote），
 * 本就非阻断（调用方 try/catch，频道缺失/发信失败静默）。
 * 未注册语义：warn 一次 + 丢弃（no-op resolve）。
 */
import { logger } from '@dommaker/studio-shared/node';

/** #系统 回帖的一次投递（channels createAgentMessage 的三参形态，无 meta 选项） */
export interface EvolutionChannelPost {
  channelId: string;
  author: string;
  content: string;
}

export type EvolutionChannelPoster = (post: EvolutionChannelPost) => Promise<unknown>;

let poster: EvolutionChannelPoster | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerEvolutionChannelPoster(fn: EvolutionChannelPoster | null): void {
  poster = fn;
  warned = false;
}

/** constraint-adapter 调用入口；未注册时 warn 一次后静默丢弃（no-op resolve） */
export function postEvolutionChannelNote(post: EvolutionChannelPost): Promise<unknown> {
  if (!poster) {
    if (!warned) {
      warned = true;
      logger.warn('[evolution] EvolutionChannelPoster 未注册（bootstrap 装配期应注入 channels createAgentMessage），回帖丢弃');
    }
    return Promise.resolve();
  }
  return poster(post);
}
