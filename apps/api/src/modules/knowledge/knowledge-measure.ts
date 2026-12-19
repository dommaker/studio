/**
 * knowledge-measure — Measure 能力实现（flywheel metrics / health / audit）
 *
 * 自 knowledge-service.ts 整块抽出（#669 刀2，纯代码移动不改行为）：
 * KnowledgeService.getFlywheelMetrics / getHealthReport / getAuditReport / getStats
 * 的实现体（实算内核本就在 knowledge-metrics.ts，本模块是 store/事件流数据装配层）。
 * 门面方法为薄封装。
 */

import {
  computeOutcomeMetrics,
  scanKnowledgeEvents,
  computeFlywheelStoreMetrics,
  computeHealthReport,
  emptyHealthReport,
  computeAuditStorePartition,
  deriveOutcomeTrend,
  buildAuditFindings,
} from './knowledge-metrics.js';
import type { FlywheelMetrics, HealthReport, AuditReport } from './knowledge-metrics.js';
import type { KnowledgeServiceDeps } from './knowledge-types.js';

export async function getFlywheelMetricsImpl(deps: KnowledgeServiceDeps, opts?: { eventsFile?: string; windowDays?: number }): Promise<FlywheelMetrics> {
  const timestamp = new Date().toISOString();
  try {
    const entries = deps.store.list({});
    // store 分区（quality/freshness）实算内核在 knowledge-metrics 模块级纯函数
    const { quality, freshness } = computeFlywheelStoreMetrics(entries);

    // R1: hitRate / improvement 从 outcome 事件实算（断点 A 修复，此前硬编码 0）
    // 模块级纯函数；createKnowledgeService 保持原公共方法签名。
    const outcomeMetrics = await computeOutcomeMetrics(opts);

    return { quality, freshness, timestamp, ...outcomeMetrics };
  } catch {
    return {
      quality: 0,
      hitRate: 0,
      improvement: 0,
      withKnowledge: { total: 0, successes: 0, successRate: 0 },
      withoutKnowledge: { total: 0, successes: 0, successRate: 0 },
      retrievalQuality: [],
      freshness: 0,
      timestamp,
      source: 'insufficient-data',
    };
  }
}

export async function getHealthReportImpl(deps: KnowledgeServiceDeps): Promise<HealthReport> {
  try {
    const entries = deps.store.list({});
    return computeHealthReport(entries);
  } catch {
    return emptyHealthReport();
  }
}

/**
 * M1: 实算审计报告（断点 I 修复，此前返回空 stub）。
 * 数据源：studio-events.jsonl 事件流（consumption/outcome/extraction）+ KnowledgeStore。
 * 事件流无数据的分区返回显式 0 + source='insufficient-data'（与 getFlywheelMetrics 同一诚实约定）。
 */
export async function getAuditReportImpl(deps: KnowledgeServiceDeps, opts?: { eventsFile?: string; windowDays?: number }): Promise<AuditReport> {
  const windowDays = opts?.windowDays ?? 30;
  const timestamp = new Date().toISOString();

  // ── store 分区（恒有数据源） ──
  let entries: AuditReport['entries'] = { total: 0, byMaturity: {}, source: 'store' };
  let topReferenced: AuditReport['topReferenced'] = [];
  try {
    const all = deps.store.list({});
    ({ entries, topReferenced } = computeAuditStorePartition(all));
  } catch { /* store 读取失败 → 显式 0 */ }

  // ── 事件流分区 ──
  const stats = await scanKnowledgeEvents(opts);

  // trend / findings 均由 knowledge-metrics 模块级纯函数从实算数据派生，不预造
  const trend = deriveOutcomeTrend(stats.outcomes, windowDays);
  const findings = buildAuditFindings({ entries, stats, windowDays });

  return {
    findings,
    trend,
    timestamp,
    eventCounts: stats.eventCounts,
    entries,
    topReferenced,
    extractionActivity: stats.extractionActivity,
  };
}


/**
 * 知识统计概览 — absorbed from KnowledgeBus.getStats()
 */
export function getStatsImpl(deps: KnowledgeServiceDeps): Record<string, number> {
  try {
    const entries = deps.store.list({});
    const byType: Record<string, number> = {};
    for (const e of entries) {
      const cat = (e as any).tags?.[0] || 'other';
      byType[cat] = (byType[cat] || 0) + 1;
    }
    byType.total = entries.length;
    return byType;
  } catch {
    return { total: 0 };
  }
}
