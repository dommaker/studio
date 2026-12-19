/**
 * agent-knowledge→knowledge 出口缝（M4 T3，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 agent-knowledge→knowledge 模块边。
 *
 * 依赖倒置：注册口在调用方（agent-knowledge 本模块），bootstrap/module-sinks.ts 装配期注入
 * knowledge 的 sharedStore（harness KnowledgeStore，knowledge-singletons 单例唯一所有者）；
 * agent-knowledge 不再 import knowledge。
 *
 * 消费面两路：
 * - 每日维护（knowledge-maintenance.ts 四操作）只用 list/get/update 窄口——未注册语义
 *   warn 一次 + 按空库空转（list=[] / get=undefined / update=noop），维护路径幂等跳过；
 * - 冷启动（knowledge-cold-start.ts）要把整库交给 harness ColdStartImporter——未注册
 *   warn 一次 + 返回 null，调用方跳过本次导入。
 */
import type { KnowledgeEntry, KnowledgeStore } from '@dommaker/harness';
import { logger } from '@dommaker/studio-shared/node';

/** 每日维护实际消费的同步读写窄口（harness KnowledgeStore 的结构子集） */
export interface CuratorMaintenanceStorePort {
  list(filter?: { excludeArchived?: boolean }): KnowledgeEntry[];
  get(id: string): KnowledgeEntry | undefined;
  update(id: string, partial: Partial<KnowledgeEntry>): unknown;
}

let port: KnowledgeStore | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerKnowledgeCuratorStorePort(next: KnowledgeStore | null): void {
  port = next;
  warned = false;
}

function warnUnregistered(): void {
  if (warned) return;
  warned = true;
  logger.warn('[agent-knowledge] KnowledgeCuratorStorePort 未注册（bootstrap 装配期应注入 knowledge sharedStore）');
}

const EMPTY_MAINTENANCE: CuratorMaintenanceStorePort = {
  list: () => [],
  get: () => undefined,
  update: () => undefined,
};

/** 每日维护窄口；未注册 → warn 一次 + 空库空转对象 */
export function curatorMaintenanceStore(): CuratorMaintenanceStorePort {
  if (!port) {
    warnUnregistered();
    return EMPTY_MAINTENANCE;
  }
  return port;
}

/** 冷启动全库口（整库交 harness ColdStartImporter）；未注册 → warn 一次 + null（跳过本次导入） */
export function curatorColdStartStore(): KnowledgeStore | null {
  if (!port) {
    warnUnregistered();
    return null;
  }
  return port;
}
