/**
 * triggers 触发决策埋点出口缝（M4 T1，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 triggers→audit-logs 模块边。
 *
 * 依赖倒置：TriggerDecisionSink 接口与注册口在调用方（triggers 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）把 audit-logs 的 recordAgentDecision 注进来；
 * triggers 不再 import audit-logs。
 *
 * 未注册语义：warn 一次 + 丢弃（与 recordAgentDecision 的 fire-and-forget 口径一致——
 * 埋点失败绝不阻断触发链路）；sink 自身抛错同样吞掉只记日志。
 */
import { logger } from '@dommaker/studio-shared/node';

/** 触发决策埋点的一次投递（audit-logs AgentDecisionRecord 的结构子集，字段契约随其保持一致） */
export interface TriggerDecisionEntry {
  /** 决策动作（trigger 词表：create/execute/update） */
  action: string;
  /** 决策对象类型（trigger 固定 'trigger'） */
  resource: string;
  resourceId?: string;
  /** 手动 fire 为操作人 human；自动触发缺省 = agent 自主决策 */
  actor?: { id: string; type: 'human' | 'agent' };
  status?: 'success' | 'failure';
  /** 依据摘要（triggerName + condition + outcome），不落全 payload */
  details?: Record<string, unknown>;
  /** traceId：与建出 WU metadata.traceId 同值贯穿 */
  requestId?: string;
}

export type TriggerDecisionSink = (entry: TriggerDecisionEntry) => void;

let sink: TriggerDecisionSink | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerTriggerDecisionSink(fn: TriggerDecisionSink | null): void {
  sink = fn;
  warned = false;
}

/** trigger-scheduler.ts / trigger.routes.ts 调用入口；fire-and-forget，绝不抛 */
export function recordTriggerDecision(entry: TriggerDecisionEntry): void {
  if (!sink) {
    if (!warned) {
      warned = true;
      logger.warn('[triggers] TriggerDecisionSink 未注册（bootstrap 装配期应注入 audit-logs recordAgentDecision），决策埋点丢弃');
    }
    return;
  }
  try {
    sink(entry);
  } catch (err) {
    logger.warn({ err, action: entry.action, resource: entry.resource }, '[triggers] decision sink failed (non-blocking)');
  }
}
