/**
 * skills→channels 出口缝（M4 T5，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 skills→channels 模块边。
 *
 * 依赖倒置：SkillCardMetaSink 接口与注册口在调用方（skills 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）注入 channels 的
 * ChannelMessageService.updateMessageMeta 实现；skills 不再 import channels。
 *
 * 消费面：retract/decide 端点回写人审卡 meta.status（#278/#524 P1-1）。
 * 未注册语义：warn 一次 + 丢弃（no-op resolve）——调用方本就 try/catch 非阻断，
 * 注册缺失同属装配错误，按同级口径处理。
 */
import { logger } from '../../utils/logger.js';

/** 卡片 meta 回写的一次投递（channels updateMessageMeta 的参数子集，字段契约随其保持一致） */
export interface SkillCardMetaPost {
  messageId: string;
  meta: Record<string, unknown>;
  /** #524 P1-1：提供时按频道直查免全频道扇出 */
  channelId?: string;
}

export type SkillCardMetaSink = (post: SkillCardMetaPost) => Promise<unknown>;

let sink: SkillCardMetaSink | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerSkillCardMetaSink(fn: SkillCardMetaSink | null): void {
  sink = fn;
  warned = false;
}

/** routes.ts 调用入口；未注册时 warn 一次后静默丢弃（no-op resolve） */
export function updateSkillCardMeta(post: SkillCardMetaPost): Promise<unknown> {
  if (!sink) {
    if (!warned) {
      warned = true;
      logger.warn('[skills] SkillCardMetaSink 未注册（bootstrap 装配期应注入 channels updateMessageMeta），卡片回写丢弃');
    }
    return Promise.resolve();
  }
  return sink(post);
}
