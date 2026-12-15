/**
 * KnowledgeService — 统一知识能力入口。
 *
 * 集中持有知识存储、查询、生命周期等依赖，公共方法委托对应实现模块；
 * adapter 注册由 bootstrap 显式完成，导入本模块无注册副作用。
 *
 * 实现按能力分文件（#669 沿能力边界拆分，纯结构移动不改行为）：
 *   Produce  — write knowledge (extract, record)        → knowledge-produce.ts
 *   Consume  — read knowledge (keyword search, inject context) → knowledge-consume.ts
 *   Track    — record consumption + outcomes            → knowledge-track.ts
 *   Lifecycle — promote, demote                         → knowledge-lifecycle.ts
 *   Resolve  — known problem→fix management             → 本文件（动态 import resolution.service，体量为薄封装）
 *   Measure  — flywheel metrics, health, audit           → knowledge-measure.ts
 *
 * 支撑模块（工单 29 既有拆分）：
 *   knowledge-types.ts              — Studio 侧类型 + KnowledgeServiceDeps + ENTRY_TYPE_MAP（#669 刀1 归位正本）
 *   knowledge-metrics.ts            — Measure 纯函数内核 + 度量类型
 *   trend-data.ts                   — trends 数据层（writeTrendData）
 *   knowledge-form-gate.ts          — 知识形态门禁（validateKnowledgeForm）
 *   conversation-extractor.ts       — R3 会话提取管道（提案卡 #355 起归 review-adapter.ts → review-proposal 正本）
 *
 * @see docs/specs/arch/knowledge-service.md
 */

import type { KnowledgeEntry } from '@dommaker/harness';
import type { CreateResolutionInput } from '@dommaker/studio-shared';
import type { UnifiedQueryFilter } from './engine/unified-query.js';
// Measure 类型正本在 knowledge-metrics.ts（工单 29），此处 re-export 保持对外导出语义不变
export type { FlywheelMetrics, HealthReport, AuditReport, AuditFinding } from './knowledge-metrics.js';
// trends 数据层与形态门禁已抽到 trend-data.ts / knowledge-form-gate.ts（工单 29），
// 此处 re-export 保持对外导出语义不变
export { writeTrendData } from './trend-data.js';
export { validateKnowledgeForm } from './knowledge-form-gate.js';
export type { FormValidationResult } from './knowledge-form-gate.js';
// 注入常量正本在 knowledge-consume.ts（#669 刀3），re-export 保持导出面不变
export { INJECT_TOKEN_BUDGET, KNOWLEDGE_QUERY_GUIDANCE } from './knowledge-consume.js';
// #669 拆分：六能力实现体；工厂直接把同一组依赖接到各方法。
import {
  extractFromExecutionImpl,
  extractFromConversationImpl,
  recordPatternImpl,
  recordIncidentImpl,
} from './knowledge-produce.js';
import {
  injectContextImpl,
  searchImpl,
} from './knowledge-consume.js';
import { recordConsumptionImpl, recordOutcomeImpl } from './knowledge-track.js';
import { promoteImpl, demoteImpl } from './knowledge-lifecycle.js';
import {
  getFlywheelMetricsImpl,
  getHealthReportImpl,
  getAuditReportImpl,
  getStatsImpl,
} from './knowledge-measure.js';


// ── Studio-side types：正本 knowledge-types.ts（#669 归位），re-export 保持导出面不变 ──

import type { KnowledgeServiceDeps } from './knowledge-types.js';
export type {
  PatternEntry,
  IncidentEntry,
  ExtractionResult,
  ConversationExtractionCtx,
  ExecutionOutcome,
  InjectContextResult,
  InjectOpts,
  SearchOpts,
  SearchResult,
  KnowledgeServiceDeps,
} from './knowledge-types.js';

// ── KnowledgeService ─────────────────────────────────────────

export function createKnowledgeService(deps: KnowledgeServiceDeps) {
  return {
    eventEmitter: deps.eventEmitter,
    extractFromExecution: extractFromExecutionImpl.bind(null, deps),
    extractFromConversation: extractFromConversationImpl.bind(null, deps),
    recordPattern: recordPatternImpl.bind(null, deps),
    recordIncident: recordIncidentImpl.bind(null, deps),
    injectContext: injectContextImpl.bind(null, deps),
    search: searchImpl.bind(null, deps),
    recordConsumption: recordConsumptionImpl.bind(null, deps),
    recordOutcome: recordOutcomeImpl.bind(null, deps),
    promote: promoteImpl.bind(null, deps),
    demote: demoteImpl.bind(null, deps),
    getFlywheelMetrics: getFlywheelMetricsImpl.bind(null, deps),
    getHealthReport: getHealthReportImpl.bind(null, deps),
    getAuditReport: getAuditReportImpl.bind(null, deps),
    getStats: getStatsImpl.bind(null, deps),

    async list(filter?: UnifiedQueryFilter): Promise<KnowledgeEntry[]> {
      const result = await deps.query.listEntries(filter || {});
      return Array.isArray(result) ? result : (result.entries ?? []);
    },

    async createResolution(input: CreateResolutionInput): Promise<void> {
      try {
        const { resolutionService } = await import('./resolution.service.js');
        await resolutionService.createResolution(input);
      } catch {
        // best-effort：不阻断 triage 调用方。
      }
    },
  };
}

export type KnowledgeService = ReturnType<typeof createKnowledgeService>;

// ── Singleton ────────────────────────────────────────────────

import { EventEmitter } from 'events';
import {
  sharedStore,
  sharedLifecycle,
  sharedIngest,
} from './knowledge-singletons.js';
import { UnifiedQuery } from './engine/unified-query.js';


// R4 修复（生产接线 bug）：query 必须是 UnifiedQuery（injectContext/list 依赖
// queryEntries/getIndexes/count/listEntries），此前误接 harness KnowledgeQuery
// （无这些方法）导致 injectContext 在生产抛 queryEntries is not a function，
// 被 agent-loop try/catch 吞掉 —— 生产实际从未注入知识。
// UnifiedQuery 显式复用 sharedStore（同一 FileKnowledgeStore 实例），
// 保证 dedup/recordReference/成熟度闸门语义一致。
export const knowledgeService = createKnowledgeService({
  store: sharedStore,
  lifecycle: sharedLifecycle,
  ingest: sharedIngest,
  query: new UnifiedQuery(sharedStore),
  eventEmitter: new EventEmitter(),
});
