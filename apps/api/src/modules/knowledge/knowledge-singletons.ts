/**
 * knowledge-singletons — 知识子系统共享单例的唯一所有者 (R4 收敛, 断点 H)
 *
 * #343 / PERF-04：sharedStore 已包 MtimeMemoKnowledgeStore（manifest generation 聚合 memo，
 * 缓存 seam ADR「外部包存储栈」条款）；原 @deprecated KnowledgeBus 兼容壳
 * （knowledge-bus.service.ts）已删除，消费者直连本模块。
 * 本模块接管所有权：
 *   - 统一存储路径 UNIFIED_KNOWLEDGE_DIR（运行时知识库唯一 = ~/.studio/knowledge）
 *   - sharedStore / sharedLifecycle / sharedIngest / sharedQuery / sharedInjector
 *   - 消费事件链（recordReference → knowledge:consumption 事件）
 *   - ingestWithQualityGate — 全系统唯一的 recordPattern 质量门（R4 收敛：
 *     消除 KnowledgeBus ingest gate vs knowledgeService.recordPattern 双路径，
 *     统一走 harness KnowledgeIngest 内置 KnowledgeAudit 门禁）。
 *
 * 本模块只允许依赖 harness / studio-shared / node 内置模块，
 * 不得 import 任何 studio 业务模块（防止循环依赖）。
 */

import { FileKnowledgeStore, KnowledgeIngest, KnowledgeLifecycle, KnowledgeQuery } from '@dommaker/harness';
import type { KnowledgeEntry, KnowledgeOrigin, KnowledgeStore, KnowledgeSubsystem, MaturityLevel } from '@dommaker/harness';
import type { LearningMetadata } from './learning-metadata.js';
import { withLearningMetadata } from './learning-metadata.js';
import { KnowledgeInjector } from './knowledge-injector.js';
import { eventBus } from '@dommaker/studio-shared';
import { wrapWithSegmentSpan } from '@dommaker/studio-shared/read-metrics';
// #665（ADR 2026-08-24 落地）：knowledge.entry_changed SSE 负载与 studio-contract 同源
// （import type 编译期擦除，不入运行时依赖图，与本文件头依赖纪律不冲突）
import type { KnowledgeEntryChangedPayload } from '@dommaker/studio-contract';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import { resolveStudioEventsFile } from '@dommaker/studio-shared';
import { readStudioEventsSince } from '../../utils/studio-events-tail.js';
import { MtimeMemoKnowledgeStore } from './knowledge-store-memo.js';
import { getStore } from '../../core/store.js';
import { logger } from '@dommaker/studio-shared/node';

// #654：事件文件路径一律调用时 resolveStudioEventsFile() 解析，不做加载期钉死常量

// KE-002 P0: unified absolute path for knowledge storage
export const UNIFIED_KNOWLEDGE_DIR = studioPath('knowledge');

// Singleton store + lifecycle + ingest — shared by all knowledge consumers
// #343 / PERF-04：sharedStore 包 manifest generation 聚合 memo（缓存 seam ADR「外部包存储栈」条款）。
// 底层 FileKnowledgeStore 的 list() = readIndex + 逐条目 readFileSync（N+1 同步读），
// injectContext 每执行步四连扫（queryEntries×2 + getIndexes + count）；memo 后
// 稳态每步读口 = 4 次 memo 查 + 4 次单点 index.json stat（无目录扫描/文件重读）。
//
// #411：harness 段计时（bench 分段归因 读口/harness/exec/其他）——调用侧包装，harness 包
// 本体不动。包装点 = 装配层的 rawKnowledgeStore（memo 之下，仅写方法 + 直通方法）+ 五个
// facade 单例方法面；嵌套（facade 内 store 调用）只记顶层，且 span 上报自耗时（扣除嵌套
// 读口）。sink 关闭（默认）时仅多一层直调，行为零变化。注意 memo 自身开销（manifest
// stat/clone）与其 miss 穿透的磁读都已在读口 knowledgeRead 事件内，故不包 memo 实例、
// 也不包 raw store 的 get/list/readIndex——避免与读口段双重计入（详见测试锁定的口径）。
const HARNESS_SPAN_STORE_METHODS = [
  'save', 'delete', 'update', 'rebuildIndex',
  // 直通方法（不经 memo readThrough，无读口事件）——span 即净增量
  'readEntriesFromDisk', 'snapshot', 'getSnapshot', 'getSurvivalRate',
  // get/list/readIndex 不包：三者只可能经 memo readThrough 的 load() 触达，其时长已
  // 完整计入 knowledgeRead 的 readParseMs（读口段），包了必然双重计入（实测 auditor/
  // decay 残差为负）；getBaseDir 不包：纯路径拼接且被 memo 每次读调用
] as const;
const HARNESS_SPAN_LIFECYCLE_METHODS = [
  'recordReference', 'checkPromotion', 'checkEntryDecay', 'runDecayCycle', 'tryPromote',
  'checkSkillCandidate', 'checkSkillCandidateRevocation', 'getExecutionSuccessRate', 'getHumanSuccessRate',
  // onReference 不包：启动期一次性回调注册，非调用级热路径
] as const;
const HARNESS_SPAN_INGEST_METHODS = ['ingestEntry', 'ingestBatch', 'ingestExternal'] as const;
const HARNESS_SPAN_QUERY_METHODS = ['query', 'search', 'queryByMode', 'consume'] as const;
const HARNESS_SPAN_INJECTOR_METHODS = ['inject'] as const;

const rawKnowledgeStore = wrapWithSegmentSpan(
  new FileKnowledgeStore({ baseDir: UNIFIED_KNOWLEDGE_DIR }),
  'FileKnowledgeStore',
  HARNESS_SPAN_STORE_METHODS,
);
export const sharedStore = new MtimeMemoKnowledgeStore(rawKnowledgeStore);
export const sharedLifecycle = wrapWithSegmentSpan(
  // harness 3.0.0（ADR-0041）：shouldAutoPromote/autoPromoteSources 死面出清（AS-021 起生产调用已拆），
  // DecayConfig 仅余衰减字段，无 studio 侧覆写需求 → 构造缺省配置。
  new KnowledgeLifecycle(sharedStore),
  'KnowledgeLifecycle',
  HARNESS_SPAN_LIFECYCLE_METHODS,
);
export const sharedIngest = wrapWithSegmentSpan(new KnowledgeIngest(sharedStore), 'KnowledgeIngest', HARNESS_SPAN_INGEST_METHODS);
// KE-002 P3: budget-aware query + injector (replaces naive store.list)
// 注意：KnowledgeQuery 仅提供 query/queryByMode/consume 预算查询，
// 注入链路（queryEntries/getIndexes/count/listEntries）请使用
// engine/unified-query.ts 的 UnifiedQuery（见 knowledge-service.ts 单例装配）。
export const sharedQuery = wrapWithSegmentSpan(
  new KnowledgeQuery(sharedStore, sharedLifecycle),
  'KnowledgeQuery',
  HARNESS_SPAN_QUERY_METHODS,
);
export const sharedInjector = wrapWithSegmentSpan(
  new KnowledgeInjector(sharedQuery),
  // 段名保持 'KnowledgeInjector' 不变（指标消费方兼容）；类本体已收口为
  // studio 本地 knowledge-injector.ts（harness 侧 KnowledgeInjector 移除，见该文件头注释）
  'KnowledgeInjector',
  HARNESS_SPAN_INJECTOR_METHODS,
);
// GAP-01: 摄入前校验保种落点 = KnowledgeIngest.validateEntry（harness 3.0.0 随
// KnowledgeLinter/ReferenceTracker 出清删除，原 sharedLinter 装配整体移除；
// 消费方见 conversation-extractor.ts）。

// D6 flywheel: emit consumption events on every recordReference() call
// (same-day dedup already handled by lifecycle, so max 1 event per contributor per entry per day)
// Cast needed: onReference added in harness 0.13.4+, npm version may lag
let _consumptionCallbackRegistered = false;
(sharedLifecycle as any).onReference?.((event: { entryId: string; contributor: string; timestamp: string }) => {
  getStore().appendJsonl(resolveStudioEventsFile(), {
    type: 'knowledge:consumption',
    source: event.contributor,
    payload: JSON.stringify({ entryId: event.entryId, timestamp: event.timestamp }),
    createdAt: new Date().toISOString(),
  }).catch((e: any) => {
    logger.warn('[Knowledge] consumption event failed', { error: String(e) });
  });
});
_consumptionCallbackRegistered = typeof (sharedLifecycle as any).onReference === 'function';
if (!_consumptionCallbackRegistered) {
  logger.error('[Knowledge] onReference callback NOT registered — consumption events will not be emitted. Check harness version (need >=0.13.4)');
}

/**
 * GAP-16: Verify consumption event chain integrity.
 * Call once at startup to confirm recordReference → onReference → StudioEvent works.
 *
 * #611 去假绿：旧实现只直写一条 knowledge:probe 事件（不经 recordReference），
 * 链断数月 probe 仍恒绿。现真走 recordReference（哨兵条目）并验证
 * knowledge:consumption 事件落盘；任一环断裂 → false + error 出声。
 */
export const CONSUMPTION_PROBE_ENTRY_ID = '__consumption_chain_probe__';
const CONSUMPTION_PROBE_CONTRIBUTOR = 'startup-probe';
const CONSUMPTION_PROBE_TIMEOUT_MS = 5_000;
const CONSUMPTION_PROBE_POLL_MS = 100;

export async function verifyConsumptionChain(): Promise<boolean> {
  try {
    if (!_consumptionCallbackRegistered) return false;
    // 哨兵条目每次重建（删旧存新）：recordReference 同日同 contributor 去重会跳过
    // onReference 回调，重建保证每次 probe 必触发回调。maturity=archived 使其不进
    // 默认 list（excludeArchived）/注入面，get 按 id 不受影响。
    sharedStore.delete(CONSUMPTION_PROBE_ENTRY_ID);
    const now = new Date().toISOString();
    sharedStore.save({
      id: CONSUMPTION_PROBE_ENTRY_ID,
      type: 'process',
      title: 'Consumption chain probe sentinel',
      content: 'Startup probe sentinel for verifyConsumptionChain (#611). Not real knowledge.',
      maturity: 'archived',
      layer: 'system',
      created: now,
      lastReferenced: now,
      contributors: [],
      projects: [],
      tags: ['probe'],
      applicablePhases: [],
      sourceReferences: [],
      referencedBy: [],
      executionResults: [],
      consumptionMode: 'signal',
      origin: 'system',
    });
    const referenced = sharedLifecycle.recordReference(CONSUMPTION_PROBE_ENTRY_ID, CONSUMPTION_PROBE_CONTRIBUTOR);
    if (!referenced) {
      logger.error('[Knowledge] Consumption chain probe FAILED — recordReference returned undefined (sentinel store broken?)');
      return false;
    }
    // onReference 回调内 appendJsonl 是 fire-and-forget——轮询事件落盘，超时判失败
    const deadline = Date.now() + CONSUMPTION_PROBE_TIMEOUT_MS;
    for (;;) {
      const events = await readStudioEventsSince({ sinceMs: Date.now() - 60_000 });
      const hit = events.some(e => {
        if (e.type !== 'knowledge:consumption') return false;
        try {
          const p = typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload;
          return p?.entryId === CONSUMPTION_PROBE_ENTRY_ID;
        } catch { return false; }
      });
      if (hit) {
        logger.info('[Knowledge] Consumption chain probe OK', { entryId: CONSUMPTION_PROBE_ENTRY_ID });
        return true;
      }
      if (Date.now() >= deadline) break;
      await new Promise(r => setTimeout(r, CONSUMPTION_PROBE_POLL_MS));
    }
    logger.error('[Knowledge] Consumption chain probe FAILED — consumption event not persisted within timeout', {
      timeoutMs: CONSUMPTION_PROBE_TIMEOUT_MS,
    });
    return false;
  } catch (e: any) {
    logger.error('[Knowledge] Consumption chain probe FAILED', { error: String(e) });
    return false;
  }
}

// ── 统一质量门（R4：单一路径） ──

export interface QualityGateIngestInput {
  /** 映射后的知识类型（guideline/pitfall/process/...） */
  type: KnowledgeSubsystem;
  title: string;
  content: string;
  tags: string[];
  /** 生产者来源（monitor/triage/evolution/...），用于 source 归因与 triage 业务门 */
  source: string;
  /** 原始条目类型（pattern/failure/triage/...），用于事件 payload；缺省 = type */
  entryType?: string;
  layer?: 'system' | 'project' | 'tech';
  maturity?: MaturityLevel;
  consumptionMode?: KnowledgeEntry['consumptionMode'];
  /**
   * 条目来源（#371）：缺省 'system'（fail-closed）。蒸馏 topic 信号只认
   * agent/human origin（#366 白名单），机器流漏标来源不得再借 harness ingest
   * 的 'agent' 兜底挤进「会话沉淀」；真会话沉淀（session-summary）由调用方
   * 显式声明 origin:'agent'。
   */
  origin?: KnowledgeOrigin;
  learning?: LearningMetadata;
}

/**
 * 全系统唯一的 recordPattern 质量门（R4 收敛，断点 H）。
 *
 * 门禁顺序：
 *   1. Triage 业务门（studio 规则）：source/entryType 为 triage 的条目必须含
 *      root_cause + fix_action，否则跳过并发 knowledge:quality_gate 事件。
 *   2. Harness ingest 门（被维护方）：KnowledgeIngest.ingestEntry 内置
 *      KnowledgeAudit —— reject 级问题不入库（返回 { status: 'rejected', reasons }），
 *      flag 级问题入库后自动打 low_quality 标签。studio 侧不再另起 linter 预检。
 *   3. 成功入库 → knowledge:entry_created 事件 + SSE 广播，不启动外部索引进程。
 *
 * 返回保存的条目；被任一门禁跳过时返回 null。
 */
export function ingestWithQualityGate(
  deps: { ingest: KnowledgeIngest; store?: KnowledgeStore },
  input: QualityGateIngestInput,
): KnowledgeEntry | null {
  const entryType = input.entryType ?? input.type;
  const tags = input.tags;

  // 1. Triage 业务门
  if (input.source === 'triage' || entryType === 'triage') {
    const content = (input.content || '').toLowerCase();
    if (!content.includes('root_cause') || !content.includes('fix_action')) {
      const msg = 'Triage entry must include root_cause and fix_action';
      logger.warn(`[Knowledge] ${msg}`, { title: input.title });
      appendKnowledgeEvent('knowledge:quality_gate', { skipped: true, reason: msg, entryType });
      return null;
    }
  }

  // 2. Harness ingest 门（KnowledgeAudit：reject → status 'rejected'；flag → low_quality 标签）
  const saved = deps.ingest.ingestEntry(
    { type: input.type, title: input.title, content: input.content, tags },
    {
      source: `pattern:${input.source}`,
      layer: input.layer ?? 'project',
      maturity: input.maturity ?? 'active',
      tags,
      consumptionMode: input.consumptionMode ?? 'signal',
      origin: input.origin ?? 'system',
    },
  );

  if (saved.status === 'rejected') {
    const reason = saved.reasons.join('; ') || 'rejected by harness ingest audit';
    logger.warn('[Knowledge] Entry rejected by ingest quality gate', { title: input.title, reason });
    appendKnowledgeEvent('knowledge:quality_gate', { skipped: true, reason, entryType });
    return null;
  }

  if (input.learning && deps.store) {
    const refs = saved.entry.sourceReferences ?? [];
    if (refs.length > 0) {
      deps.store.update(saved.entry.id, {
        sourceReferences: [withLearningMetadata({ ...refs[0] }, input.learning), ...refs.slice(1)],
      });
    }
  }

  // 3. 成功：entry_created 事件 + SSE 广播；Markdown 落盘即可由 Grep/Read 检索。
  appendKnowledgeEvent('knowledge:entry_created', { entryType, title: input.title });
  publishKnowledgeEntryChanged('created', { entryId: saved.entry.id, entryType, title: input.title });
  return saved.entry;
}

/** 知识事件写入（best-effort，不阻塞主流程）。source 保持 'knowledge-bus' 以兼容既有指标查询。 */
export function appendKnowledgeEvent(type: string, payload: Record<string, unknown>): void {
  getStore().appendJsonl(resolveStudioEventsFile(), {
    type,
    source: 'knowledge-bus',
    payload: JSON.stringify(payload),
    createdAt: new Date().toISOString(),
  }).catch((e: any) => {
    logger.warn(`[Knowledge] ${type} event failed`, { error: String(e) });
  });
}

// ── 知识条目变更 SSE 广播（2026-09 web-ux-optional-fixes Step 2） ──

export type KnowledgeEntryChangeAction = 'created' | 'updated' | 'promoted' | 'demoted';

/**
 * 知识条目创建/成熟度变更 → SSE 广播（event_type: knowledge.entry_changed，
 * 经 sse.routes topic 前缀映射进 knowledge topic，KnowledgePage 订阅后重拉当前 tab）。
 * 载荷只带轻量元信息（消费方当「重拉信号」用，不做就地拼接）；不带 event_id
 * （同 initKnowledgeEventBridge 惯例，sse.routes 容忍缺省）。
 * best-effort：eventBus.publish 为同步 emit（订阅侧异常向上抛），try/catch 护住写路径主流程。
 */
export function publishKnowledgeEntryChanged(
  action: KnowledgeEntryChangeAction,
  info: { entryId?: string; entryType?: string; title?: string },
): void {
  try {
    eventBus.publish('events', {
      event_type: 'knowledge.entry_changed',
      timestamp: new Date().toISOString(),
      data: { action, ...info } satisfies KnowledgeEntryChangedPayload,
    });
  } catch (e: any) {
    logger.warn('[Knowledge] entry_changed SSE publish failed', { error: String(e) });
  }
}
