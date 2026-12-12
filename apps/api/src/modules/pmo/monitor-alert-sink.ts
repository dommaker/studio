/**
 * pmo→ops 出口缝（M4 T11，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 pmo→ops 模块边（跨模块 SCC 清零的最后一刀）。
 *
 * 依赖倒置：MonitorAlertSink 接口与注册口在调用方（pmo 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）注入 ops 的 dispatchMonitorAlerts；
 * pmo 不再 import ops（analysis-handoff 原方法内动态 import 躲循环的临时招随之退役）。
 *
 * 消费面：analysis-handoff 决议 2——无频道 analysis 确认提示投 Web「需要处理」收件箱
 * （#186/#167 决议 2），fire-and-forget。
 * 未注册语义：warn 一次 + 丢弃；sink 自身抛错只记日志——与原 .catch 口径一致，
 * 提示投递绝不影响人闸主链路。
 */
import { logger } from '@dommaker/studio-shared/node';

/** analysis_confirm 告警的一次投递（ops MonitorAlert 的结构子集，字段契约随其保持一致） */
export interface AnalysisConfirmAlert {
  source: 'analysis_confirm';
  level: 'warning';
  relatedTaskIds: string[];
  message: string;
}

export type MonitorAlertSink = (alerts: AnalysisConfirmAlert[]) => void;

let sink: MonitorAlertSink | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerMonitorAlertSink(fn: MonitorAlertSink | null): void {
  sink = fn;
  warned = false;
}

/** analysis-handoff 调用入口（fire-and-forget）；未注册 → warn 一次 + 丢弃 */
export function dispatchAnalysisConfirmAlerts(alerts: AnalysisConfirmAlert[]): void {
  if (!sink) {
    if (!warned) {
      warned = true;
      logger.warn('[pmo] MonitorAlertSink 未注册（bootstrap 装配期应注入 ops dispatchMonitorAlerts），确认提示丢弃');
    }
    return;
  }
  try {
    sink(alerts);
  } catch (err) {
    logger.warn({ err }, '[pmo] dispatchMonitorAlerts failed');
  }
}
