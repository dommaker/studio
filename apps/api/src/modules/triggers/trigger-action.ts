// Trigger Action — execute trigger actions (3.28c-4, AS-026 extended)
// Supports: CREATE WorkUnit, EXECUTE handler, UPDATE entity
import { FileStore } from '@dommaker/studio-shared';
import type { TriggerAction, TriggerExecuteHandler } from './trigger.types.js';
import { triggerAgentProfileReadPort } from './trigger-agent-profile-port.js';
import { WorkUnitService, workUnitSnapshotReader, assertValidTriggerMetadataPatch, toTriggerMetadataPatch, TriggerExtensionsLedger } from '../workunit/index.js';
import type { UpdateWorkUnitInput } from '../workunit/index.js';
import { getStore } from '../../core/store.js';
import { logger } from '@dommaker/studio-shared/node';

/** Handler registry for EXECUTE actions */
const executeHandlers = new Map<string, TriggerExecuteHandler>();

// ── UPDATE query 匹配（P0 修复：操作符比较 + 基准时间推迟到执行时刻）──

type CompareOp = 'lt' | 'gt' | 'lte' | 'gte';
const COMPARE_OPS: CompareOp[] = ['lt', 'gt', 'lte', 'gte'];

/** '$now' 占位符：在每次执行（tick）时求值为当前 ISO 时间，而不是注册时冻结 */
export const NOW_PLACEHOLDER = '$now';

/**
 * 单字段匹配：期望值是含 lt/gt/lte/gte 键的对象 → 操作符比较（全部满足）；
 * 否则浅层全等（与原行为一致）。操作符比较：任一侧为数值 → 数值比较；
 * 其余按字符串比较（ISO 8601 同格式字典序即时序，适用于 timeoutAt 等时间字段）。
 */
export function matchesQueryValue(actual: unknown, expected: unknown, nowIso: string): boolean {
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    const ops = expected as Record<string, unknown>;
    const opKeys = COMPARE_OPS.filter(op => op in ops);
    if (opKeys.length > 0) {
      return opKeys.every(op => compareValues(actual, resolveNow(ops[op], nowIso), op));
    }
  }
  return actual === resolveNow(expected, nowIso);
}

function resolveNow(value: unknown, nowIso: string): unknown {
  return value === NOW_PLACEHOLDER ? nowIso : value;
}

function compareValues(actual: unknown, expected: unknown, op: CompareOp): boolean {
  if (actual === null || actual === undefined) return false;
  let a: number | string;
  let b: number | string;
  if (typeof actual === 'number' || typeof expected === 'number') {
    a = Number(actual);
    b = Number(expected);
    if (Number.isNaN(a) || Number.isNaN(b)) return false;
  } else {
    a = String(actual);
    b = String(expected);
  }
  switch (op) {
    case 'lt': return a < b;
    case 'gt': return a > b;
    case 'lte': return a <= b;
    case 'gte': return a >= b;
  }
}

/** Register a handler for EXECUTE actions */
export function registerExecuteHandler(target: string, handler: TriggerExecuteHandler): void {
  executeHandlers.set(target, handler);
}

/** Unregister a handler */
export function unregisterExecuteHandler(target: string): void {
  executeHandlers.delete(target);
}

// P2.4：禁 import 期捕获 getStore()——首次调用时才解析进程级单例；
// setTriggerActionFileStore 仍可整体替换（注入后 currentFileStore 恒返回注入实例）。
let fileStore: FileStore | null = null;
function currentFileStore(): FileStore {
  return (fileStore ??= getStore());
}
// P2-c：延迟构造——模块顶层 new WorkUnitService() 会在初始化期解引用 workunit barrel 绑定，
// triggers↔workunit 环序下拿到 undefined（TDZ）。改为首次调用期构造。
let workUnitService: WorkUnitService | null = null;
function getWorkUnitService(): WorkUnitService {
  return (workUnitService ??= new WorkUnitService());
}
// M2（2026-12 公共契约计划）：UPDATE metadata 唯一写口——延迟构造同 workUnitService
//（triggers↔workunit 环序下模块顶层解引用会踩 TDZ）。
let triggerExtensionsLedger: TriggerExtensionsLedger | null = null;
function getTriggerExtensionsLedger(): TriggerExtensionsLedger {
  return (triggerExtensionsLedger ??= new TriggerExtensionsLedger());
}

/** 测试用：替换 FileStore/WorkUnitService 实例（同 getChannelMessageService().setFileStore 模式） */
export function setTriggerActionFileStore(fs: FileStore): void {
  fileStore = fs;
  workUnitService = new WorkUnitService();
  triggerExtensionsLedger = new TriggerExtensionsLedger();
}

/** #163（T8-E2）：暴露当前 FileStore 实例——inspection-scan 冷却闸消费（一处注入全覆盖） */
export function getTriggerActionFileStore(): FileStore {
  return currentFileStore();
}

/**
 * B3 触发器幂等（2026-08-03 token-burn issue）：同一 triggerId 在同一分钟内已创建过 WU 则跳过。
 * 跨进程/重启兜底（in-memory lastFiredAt 挡不住）：两个实例共享数据根时第二个进程在此被拦。
 * 判定依据是 executeCreateAction 自己写入的 metadata.triggerId + triggeredAt。
 */
async function findTriggerWorkUnitInMinute(triggerId: string, now: Date): Promise<boolean> {
  const minuteStart = new Date(now).setSeconds(0, 0);
  const snapshots = await (await workUnitSnapshotReader()).list();
  for (const s of snapshots) {
    // 快速预筛：metadata 串不含该 triggerId 直接跳过（避免全量 JSON.parse）
    if (!s.metadata || !s.metadata.includes(`"triggerId":"${triggerId}"`)) continue;
    try {
      const meta = JSON.parse(s.metadata) as { triggerId?: unknown; triggeredAt?: unknown };
      if (meta.triggerId !== triggerId || typeof meta.triggeredAt !== 'string') continue;
      const t = new Date(meta.triggeredAt).getTime();
      if (Number.isFinite(t) && t >= minuteStart && t <= now.getTime()) return true;
    } catch { /* metadata 损坏跳过 */ }
  }
  return false;
}

/**
 * Execute a CREATE action — creates a WorkUnit from trigger payload.
 * @param action - The trigger action definition
 * @param triggerId - The trigger ID (stored in WorkUnit metadata for traceability)
 * @param opts.dedupeWithinMinute - B3 幂等：提供时按「同 triggerId 同分钟」去重（SCHEDULE 触发专用），命中返回 null
 * @returns The created WorkUnit; 去重命中时返回 null
 */
export async function executeCreateAction(
  action: TriggerAction,
  triggerId: string,
): Promise<{ id: string; type: string; scope: string; status: string; channelId: string | null; metadata: string | null }>;
export async function executeCreateAction(
  action: TriggerAction,
  triggerId: string,
  opts: { dedupeWithinMinute?: Date; traceId?: string },
): Promise<{ id: string; type: string; scope: string; status: string; channelId: string | null; metadata: string | null } | null>;
export async function executeCreateAction(
  action: TriggerAction,
  triggerId: string,
  opts?: { dedupeWithinMinute?: Date; traceId?: string },
): Promise<{ id: string; type: string; scope: string; status: string; channelId: string | null; metadata: string | null } | null> {
  if (action.type !== 'CREATE') {
    throw new Error(`Unknown action type: ${action.type}`);
  }

  if (opts?.dedupeWithinMinute) {
    if (await findTriggerWorkUnitInMinute(triggerId, opts.dedupeWithinMinute)) {
      logger.info(`[TriggerAction] CREATE deduped: trigger "${triggerId}" already created a WorkUnit this minute`);
      return null;
    }
  }

  const { type, scope, channelId, metadata, assigneeRole } = action.payload;

  // 系统维护类任务点名角色（如 'studio'）：解析为 profile id 写入 assigneeId，
  // 认领语义为独占（仅该 profile 的 loop 可见），消除「谁抢到谁执行」的不确定性。
  // 角色不存在时回退 unassigned（频道竞争认领的老行为），不阻塞创建。
  let assigneeId: string | undefined;
  if (assigneeRole) {
    const profiles = await (await triggerAgentProfileReadPort()).list();
    const role = profiles.find(p => p.name === assigneeRole);
    if (role) {
      assigneeId = role.id;
    } else {
      logger.warn(`[TriggerAction] assigneeRole "${assigneeRole}" not found, falling back to unassigned`, { triggerId });
    }
  }

  const mergedMetadata = {
    ...(metadata || {}),
    triggerId,
    triggerSource: 'trigger-registry',
    triggeredAt: new Date().toISOString(),
    // #591：触发埋点的 traceId 落 WU metadata（与频道链路的 traceId/requestId 同值口径）
    ...(opts?.traceId ? { traceId: opts.traceId } : {}),
  };

  const workUnit = await getWorkUnitService().create({
    type,
    scope,
    channelId: channelId || null,
    assigneeId,
    // #162（T8-E1，#130 决策 8）：触发器建单显式 pending 人闸——无人在环的自动触发
    // （定时/事件/手动 fire）模型调用单，执行前一律过人确认（pending → unassigned 才
    // 可认领）。按来源不按类型：不动 PENDING_CONFIRM_TYPES，机制派生单不误伤；
    // 落在 T4「显式 status 优先」既有语义上（resolveInitialStatus 唯一入口）。
    status: 'pending',
    metadata: mergedMetadata,
  });

  return {
    id: workUnit.id,
    type: workUnit.type,
    scope: workUnit.scope,
    status: workUnit.status,
    channelId: workUnit.channelId,
    metadata: workUnit.metadata,
  };
}

/**
 * Execute an EXECUTE action — calls a registered handler.
 * @param action - The trigger action definition (must be EXECUTE type)
 * @param context - Context passed to the handler (e.g. event payload)
 */
export async function executeExecuteAction(
  action: TriggerAction,
  context: unknown,
): Promise<void> {
  if (action.type !== 'EXECUTE') {
    throw new Error(`Expected EXECUTE action, got: ${action.type}`);
  }

  const handler = executeHandlers.get(action.target);
  if (!handler) {
    logger.warn(`[TriggerAction] No handler registered for execute target: ${action.target}`);
    return;
  }

  await handler(context);
}

/**
 * #538（ADR 2026-09-15 决策 6）：UPDATE 可写字段白名单——与 service.update 的
 * UpdateWorkUnitInput 一一对应（patchSnapshot 白名单）。status 不在列：
 * 状态机归 WorkUnitService，UPDATE 禁改（注册校验 + 执行守卫双保险）。
 */
const UPDATE_FIELD_WHITELIST = [
  'type', 'scope', 'assigneeId', 'channelId', 'parentId', 'projectPath',
  'reqId', 'failureType', 'retryCount', 'timeoutAt', 'completedAt',
] as const;

/** YAML/JSON 配置里的日期是 ISO 字符串；UpdateWorkUnitInput 要 Date（patchSnapshot 调 toISOString） */
function coerceDateField(value: unknown): Date | null {
  if (value === null) return null;
  if (value instanceof Date) return value;
  return new Date(String(value));
}

/**
 * Execute an UPDATE action — updates entity via semantic commands.
 * #538：workunit 目标禁改 status（执行守卫）；其余字段走 patchSnapshot 白名单
 * （service.update），metadata 走 TriggerExtensionsLedger 命名命令（M2 起替代 deprecated
 * updateMetadata）：溯源键 triggerId/triggeredAt/triggerSource 保留可写，自定义扩展
 * 只进受校验 triggerExtensions 命名空间，命名空间外键 fail-closed 拒绝。
 * @param action - The trigger action definition (must be UPDATE type)
 */
export async function executeUpdateAction(
  action: TriggerAction,
  _context: unknown,
): Promise<void> {
  if (action.type !== 'UPDATE') {
    throw new Error(`Expected UPDATE action, got: ${action.type}`);
  }

  const query = action.config.query;
  const update = action.config.update;

  // Only support workunit entity for MVP
  if (action.target === 'workunit') {
    // 先完整校验 update，再执行任何写入：避免 fields 已落盘、metadata 才 fail-closed 的半次动作。
    if ('status' in update) {
      throw new Error('UPDATE action must not modify workunit status (state machine owned by WorkUnitService)');
    }
    const { metadata, ...fields } = update as Record<string, unknown> & { metadata?: unknown };
    if (metadata !== undefined) {
      // M2 fail-closed：只允许 triggerId/triggeredAt/triggerSource 溯源键 + triggerExtensions
      // 受校验扩展命名空间；命名空间外键（含 Execution/Wait/Approval/Delivery 领域键与未确认
      // 业务键）一律拒绝，不静默丢弃。在循环写入前完整校验，杜绝半次动作。
      assertValidTriggerMetadataPatch(metadata);
    }
    const unknownKeys = Object.keys(fields).filter(k => !(UPDATE_FIELD_WHITELIST as readonly string[]).includes(k));
    if (unknownKeys.length > 0) {
      logger.warn(`[TriggerAction] UPDATE workunit: dropping non-whitelisted fields: ${unknownKeys.join(', ')}`);
    }

    const input: UpdateWorkUnitInput = {};
    for (const key of UPDATE_FIELD_WHITELIST) {
      if (!(key in fields)) continue;
      const raw = (fields as Record<string, unknown>)[key];
      const value = (key === 'timeoutAt' || key === 'completedAt') ? coerceDateField(raw) : raw;
      if ((key === 'timeoutAt' || key === 'completedAt') && value !== null && !(value instanceof Date && Number.isFinite(value.getTime()))) {
        throw new Error(`UPDATE action ${key} must be a valid ISO date or null`);
      }
      (input as Record<string, unknown>)[key] = value;
    }

    const snapshots = await (await workUnitSnapshotReader()).list();
    const now = new Date().toISOString();

    for (const s of snapshots) {
      // Match snapshot against query（浅层全等 + { lt, gt, lte, gte } 操作符；
      // '$now' 占位符在执行时刻求值 —— 基准时间不冻结在注册时）
      let matches = true;
      for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
        if (!matchesQueryValue((s as unknown as Record<string, unknown>)[key], value, now)) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;

      if (Object.keys(input).length > 0) {
        await getWorkUnitService().update(s.id, input);
      }
      if (metadata !== undefined) {
        // 锁内原子合并：溯源键并入 metadata 顶层，扩展并入 triggerExtensions 命名空间。
        await getTriggerExtensionsLedger().apply(s.id, toTriggerMetadataPatch(metadata));
      }
    }
  } else {
    logger.warn(`[TriggerAction] Unknown UPDATE target: ${action.target}`);
  }
}
