/**
 * merge 生命周期唯一投影（greenfield M5-4）。
 *
 * 正本：`snapshot.effects` 中对应当前 `mergeIntent.id` 的 `EffectRecord(kind='merge')` 状态
 * + `mergeReceipt`（最终结果 / verification / failure）。`mergeIntent` 只承载交付意图，
 * 不再持久化 `state` / `startedAt`。
 *
 * 旧快照（极少见，迁移 v17 前的只读回退）里可能残留 `mergeIntent.state` 且没有对应 Effect：
 * 该兼容读取只集中在本文件，写路径一律不写，公开形状通过 `publicDelivery` 投影出 deprecated 的
 * `mergeIntent.state` 给旧客户端。
 */

import type { EffectRecord, WorkUnitSnapshot } from './persistence-types.js';
import { parseSnapshotMetadata } from './run-partitions.js';
import { parseWuMetadata } from './wu-metadata.js';
import type { WorkUnitMetadata, WorkUnitMergeIntent, WorkUnitMergeReceipt } from './workunit.types.js';
import { isAcceptedMergeReceipt } from './workunit.types.js';

export type MergeStage = 'none' | 'queued' | 'running' | 'succeeded' | 'failed' | 'conflict';

export type LegacyMergeIntentState = 'queued' | 'running' | 'failed' | 'succeeded';

/** 公开 delivery 的 mergeIntent：保留旧 state 字段（deprecated，投影得出，不落盘）。 */
export type PublicMergeIntent = WorkUnitMergeIntent & { state: LegacyMergeIntentState };

export interface PublicMergeDelivery {
  mergeStage: MergeStage;
  mergeIntent?: PublicMergeIntent;
  mergeReceipt?: WorkUnitMergeReceipt;
}

export interface MergeProjection {
  stage: MergeStage;
  /** 持久化意图元数据（可能带旧 state 只读残留）。 */
  intent?: WorkUnitMergeIntent & { state?: unknown; startedAt?: unknown };
  intentId?: string;
  /** 对应当前 intent.id 的 merge Effect（若存在）。 */
  effect?: EffectRecord;
  receipt?: WorkUnitMergeReceipt;
  /** 旧快照只读回退得到的 intent.state。 */
  legacyState?: LegacyMergeIntentState;
}

type SnapshotLike = Pick<WorkUnitSnapshot, 'id' | 'metadata' | 'effects'> & Partial<Pick<WorkUnitSnapshot, 'delivery' | 'status'>>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isSnapshotLike(value: unknown): value is SnapshotLike {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && 'metadata' in record;
}

function legacyState(value: unknown): LegacyMergeIntentState | undefined {
  return value === 'queued' || value === 'running' || value === 'failed' || value === 'succeeded'
    ? value
    : undefined;
}

function metadataOf(input: SnapshotLike | WorkUnitMetadata | string | null | undefined): WorkUnitMetadata {
  if (typeof input === 'string') return parseWuMetadata(input);
  if (typeof input === 'object' && input !== null && typeof (input as SnapshotLike).id === 'string' && 'metadata' in input) {
    return parseSnapshotMetadata(input as SnapshotLike);
  }
  if (typeof input === 'object' && input !== null && Array.isArray((input as SnapshotLike).effects)) {
    return parseSnapshotMetadata(input as SnapshotLike);
  }
  return (input ?? {}) as WorkUnitMetadata;
}

function effectsOf(input: SnapshotLike | WorkUnitMetadata | string | null | undefined): EffectRecord[] {
  if (typeof input === 'object' && input !== null && Array.isArray((input as SnapshotLike).effects)) {
    return (input as SnapshotLike).effects ?? [];
  }
  return [];
}

function workUnitIdOf(input: SnapshotLike | WorkUnitMetadata | string | null | undefined): string | undefined {
  if (typeof input === 'object' && input !== null && typeof (input as SnapshotLike).id === 'string') {
    return (input as SnapshotLike).id;
  }
  return undefined;
}

function receiptStage(receipt: WorkUnitMergeReceipt | undefined): MergeStage | null {
  if (!receipt) return null;
  if (receipt.merged === true) return 'succeeded';
  if (receipt.failure?.kind === 'conflict') return 'conflict';
  if (receipt.merged === false || receipt.failure) return 'failed';
  return null;
}

function effectStage(effect: EffectRecord): MergeStage {
  switch (effect.status) {
    case 'queued': return 'queued';
    case 'running':
    case 'needs_reconciliation': return 'running';
    case 'succeeded': return 'succeeded';
    case 'failed':
    case 'cancelled': return 'failed';
    default: return 'queued';
  }
}

function legacyStage(state: LegacyMergeIntentState | undefined): MergeStage {
  switch (state) {
    case 'queued': return 'queued';
    case 'running': return 'running';
    case 'succeeded': return 'succeeded';
    case 'failed': return 'failed';
    default: return 'none';
  }
}

function stageToLegacyState(stage: MergeStage): LegacyMergeIntentState {
  switch (stage) {
    case 'running': return 'running';
    case 'succeeded': return 'succeeded';
    case 'failed':
    case 'conflict': return 'failed';
    default: return 'queued';
  }
}

/**
 * 投影优先级：receipt 终态（merged/failure）> 当前 intent.id 对应 Effect 状态
 * > 旧快照 intent.state 只读回退（迁移 v17 前）> none。
 */
export function projectMerge(input: SnapshotLike | WorkUnitMetadata | string | null | undefined): MergeProjection {
  const metadata = metadataOf(input);
  const intentRaw = asRecord(metadata.mergeIntent) as (WorkUnitMergeIntent & { state?: unknown; startedAt?: unknown }) | null;
  const receiptRaw = asRecord(metadata.mergeReceipt) as WorkUnitMergeReceipt | null;
  // 与公开读模型同口径：畸形 intent/receipt 直接省略，不参与阶段派生。
  const intent = intentRaw
    && typeof intentRaw.id === 'string' && intentRaw.id.length > 0
    ? intentRaw
    : undefined;
  const receipt = receiptRaw
    && typeof receiptRaw.id === 'string' && receiptRaw.id.length > 0
    && typeof receiptRaw.merged === 'boolean'
    ? receiptRaw
    : undefined;
  const storedState = legacyState(intent?.state);
  const effects = effectsOf(input);
  const workUnitId = workUnitIdOf(input);
  const intentKey = intent?.id ?? (workUnitId ? `merge:${workUnitId}` : undefined);
  const effect = intentKey
    ? effects.find(item => item.kind === 'merge' && item.idempotencyKey === intentKey)
    : undefined;

  const base: MergeProjection = {
    stage: 'none',
    ...(intent ? { intent } : {}),
    ...(intent?.id ? { intentId: intent.id } : {}),
    ...(effect ? { effect } : {}),
    ...(receipt ? { receipt } : {}),
    ...(storedState ? { legacyState: storedState } : {}),
  };

  const fromReceipt = receiptStage(receipt);
  if (fromReceipt) return { ...base, stage: fromReceipt };
  if (effect) return { ...base, stage: effectStage(effect) };
  if (intent) {
    const fromLegacy = legacyStage(storedState);
    return { ...base, stage: fromLegacy === 'none' ? 'queued' : fromLegacy };
  }
  return base;
}

export function mergeStage(snapshot: WorkUnitSnapshot): MergeStage {
  return projectMerge(snapshot).stage;
}

/** merge 是否仍在前台进行（queued/running）。 */
export function isMergeInFlight(snapshot: WorkUnitSnapshot): boolean {
  const stage = mergeStage(snapshot);
  return stage === 'queued' || stage === 'running';
}

/** merge 阶段是否已收敛：none（无交付意图）或 receipt/effect 给出终态。 */
export function isMergeSettled(snapshot: WorkUnitSnapshot): boolean {
  const stage = mergeStage(snapshot);
  return stage === 'none' || stage === 'succeeded' || stage === 'failed' || stage === 'conflict';
}

/** 代码 WU 完成可接受口径（receipt 完整 + passed/unavailable 规则）；与 stage 正交。 */
export function isMergeAccepted(snapshot: WorkUnitSnapshot, requiredChecks?: readonly string[]): boolean {
  return isAcceptedMergeReceipt(parseSnapshotMetadata(snapshot), requiredChecks);
}

/**
 * 恢复补建判据：有 intent、没有已结算 receipt、且没有任何对应当前 intent.id 的 settlement Effect。
 * 真实 Git 对账与 leg lock 仍是最终防重，这里只负责发现缺失的 merge Effect。
 */
export function needsMergeRecovery(snapshot: WorkUnitSnapshot): boolean {
  const projection = projectMerge(snapshot);
  if (!projection.intent) return false;
  if (projection.receipt) return false;
  return projection.effect === undefined;
}

/**
 * 恢复与最终交付共用：merge 仍在途，或已合并但验证/最终 settle 尚未完成。
 * 对快照输入查 effects/receipt（旧快照的 intent.state 只读回退经 merge-projection）；
 * 对纯 metadata 输入（旧调用/测试夹具）走同一投影逻辑。
 */
export function hasUnsettledMergeEffect(input: SnapshotLike | WorkUnitMetadata | string | null | undefined): boolean {
  const projection = projectMerge(input);
  if (projection.stage === 'queued' || projection.stage === 'running') return true;
  const receipt = projection.receipt;
  const verification = asRecord(receipt?.verification)?.status;
  return receipt?.merged === true && (verification === 'not-run' || verification === 'passed');
}

/**
 * 公开 delivery 投影：原 mergeReceipt 原样透传；mergeIntent 保留原元数据并投影出 deprecated 的
 * `state`（旧客户端兼容），新增 additive `mergeStage`。
 */
export function publicDelivery(snapshot: WorkUnitSnapshot): PublicMergeDelivery | undefined {
  const projection = projectMerge(snapshot);
  const { intent, receipt, stage } = projection;
  if (!intent && !receipt && stage === 'none') return undefined;
  const delivery: PublicMergeDelivery = { mergeStage: stage };
  if (intent) {
    const { state: _state, startedAt: _startedAt, ...intentMeta } = intent;
    delivery.mergeIntent = { ...intentMeta, state: stageToLegacyState(stage) } as PublicMergeIntent;
  }
  if (receipt) delivery.mergeReceipt = receipt;
  return delivery;
}
