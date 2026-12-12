/**
 * knowledge→channels 出口缝（M4 T6，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 knowledge→channels 模块边。
 *
 * 依赖倒置：KnowledgeInsightPoster 接口与注册口在调用方（knowledge 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）注入 channels 的
 * ChannelMessageService.createAgentMessage 实现；knowledge 不再 import channels
 * （pattern-miner 原函数内动态 import 躲循环的临时招随之退役）。
 *
 * 消费面：#系统 频道 insight/报告上报两路（eval-case-generator 的 eval 分布报告、
 * pattern-miner 的高置信度模式洞察），两路本就非阻断（调用方 try/catch）。
 * 未注册语义：warn 一次 + 丢弃（no-op resolve），注册缺失不阻断分析主链路。
 */
import { logger } from '@dommaker/studio-shared/node';

/** insight/报告上报的一次投递（channels createAgentMessage 的参数子集，字段契约随其保持一致） */
export interface KnowledgeInsightPost {
  channelId: string;
  author: string;
  content: string;
  meta?: Record<string, unknown>;
}

export type KnowledgeInsightPoster = (post: KnowledgeInsightPost) => Promise<unknown>;

let poster: KnowledgeInsightPoster | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerKnowledgeInsightPoster(fn: KnowledgeInsightPoster | null): void {
  poster = fn;
  warned = false;
}

/** producers 调用入口；未注册时 warn 一次后静默丢弃（no-op resolve） */
export function postKnowledgeInsight(post: KnowledgeInsightPost): Promise<unknown> {
  if (!poster) {
    if (!warned) {
      warned = true;
      logger.warn('[knowledge] KnowledgeInsightPoster 未注册（bootstrap 装配期应注入 channels createAgentMessage），insight 上报丢弃');
    }
    return Promise.resolve();
  }
  return poster(post);
}
