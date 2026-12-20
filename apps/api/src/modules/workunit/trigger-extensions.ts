// M2（docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
// Trigger UPDATE 自定义 metadata 唯一语义写口。扩展键收进独立命名空间 metadata.triggerExtensions，
// 与 Execution/Wait/Approval/Delivery typed 分区及任务静态键结构分离；fail-closed 保守设计——
// 仓内无真实 UPDATE 扩展配置样例，不发明未确认业务键，命名空间外一律拒绝。
import { getWorkUnitStore } from '../../core/store.js';
import { WorkUnitMetadataRepository } from './persistence/metadata-repository.js';
import type { WorkUnitSnapshot } from './persistence-types.js';
import { findDomainMetadataKeys } from './run-partitions.js';

/** Trigger 扩展命名空间在开放 metadata 里的落点（单一保留键，值为一层扁平 JSON 对象） */
export const TRIGGER_EXTENSIONS_METADATA_KEY = 'triggerExtensions';

/** 触发溯源键：UPDATE 侧保留 triggerId/triggeredAt/triggerSource 可写（既有行为） */
export const TRIGGER_METADATA_PROVENANCE_KEYS = ['triggerId', 'triggeredAt', 'triggerSource'] as const;

export const TRIGGER_METADATA_PATCH_INVALID = 'TRIGGER_METADATA_PATCH_INVALID';

/** Trigger UPDATE metadata 校验失败（fail-closed，执行任何写入前抛出） */
export class TriggerMetadataPatchError extends Error {
  readonly code = TRIGGER_METADATA_PATCH_INVALID;
  constructor(message: string) {
    super(`Trigger UPDATE metadata rejected: ${message}`);
    this.name = 'TriggerMetadataPatchError';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertJsonSafe(value: unknown, path: string, seen: Set<object>): void {
  if (value === null) return;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return;
    case 'number':
      if (!Number.isFinite(value)) throw new TriggerMetadataPatchError(`${path} must be a finite number`);
      return;
    case 'object': {
      if (seen.has(value)) throw new TriggerMetadataPatchError(`${path} must be JSON-serializable (cycle detected)`);
      seen.add(value);
      if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) assertJsonSafe(item, `${path}[${index}]`, seen);
      } else if (isPlainRecord(value)) {
        const domainKeys = findDomainMetadataKeys(value);
        if (domainKeys.length > 0) {
          throw new TriggerMetadataPatchError(
            `${path} must not carry domain state keys (${domainKeys.join(', ')}) inside the extension namespace`);
        }
        for (const [key, entry] of Object.entries(value)) assertJsonSafe(entry, `${path}.${key}`, seen);
      } else {
        throw new TriggerMetadataPatchError(`${path} must be plain JSON data (no class instances/Dates)`);
      }
      seen.delete(value);
      return;
    }
    default:
      throw new TriggerMetadataPatchError(`${path} must be JSON-serializable (no ${typeof value} values)`);
  }
}

export interface TriggerMetadataPatch {
  triggerId?: string;
  triggeredAt?: string;
  triggerSource?: string;
  extensions?: Record<string, unknown>;
}

const ALLOWED_METADATA_KEYS = new Set<string>([
  ...TRIGGER_METADATA_PROVENANCE_KEYS,
  TRIGGER_EXTENSIONS_METADATA_KEY,
]);

/**
 * fail-closed 校验 Trigger UPDATE metadata 载荷：
 * 顶层只允许 triggerId/triggeredAt/triggerSource（字符串溯源）与 triggerExtensions（JSON 安全扩展命名空间，
 * 内层拒载领域状态键）；命名空间外键一律拒绝，不静默丢弃。
 */
export function assertValidTriggerMetadataPatch(patch: unknown): asserts patch is Record<string, unknown> {
  if (!isPlainRecord(patch)) {
    throw new TriggerMetadataPatchError('metadata must be a plain object');
  }
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) {
      throw new TriggerMetadataPatchError(
        `metadata key "${key}" is outside the validated namespace ` +
        `(${TRIGGER_METADATA_PROVENANCE_KEYS.join('/')}/triggerExtensions); unknown keys are rejected, not dropped`);
    }
  }
  for (const key of TRIGGER_METADATA_PROVENANCE_KEYS) {
    if (patch[key] !== undefined && typeof patch[key] !== 'string') {
      throw new TriggerMetadataPatchError(`${key} must be a string`);
    }
  }
  const extensions = patch[TRIGGER_EXTENSIONS_METADATA_KEY];
  if (extensions !== undefined) {
    assertJsonSafe(extensions, TRIGGER_EXTENSIONS_METADATA_KEY, new Set());
  }
}

/** 把校验过的 metadata 载荷收成语义命令入参（溯源键直通，triggerExtensions → extensions） */
export function toTriggerMetadataPatch(patch: Record<string, unknown>): TriggerMetadataPatch {
  const { [TRIGGER_EXTENSIONS_METADATA_KEY]: extensions, ...provenance } = patch;
  const result: TriggerMetadataPatch = { ...provenance } as TriggerMetadataPatch;
  if (isPlainRecord(extensions)) result.extensions = extensions;
  return result;
}

/**
 * Trigger 扩展命名空间唯一写口：溯源键并入开放 metadata 顶层，自定义扩展并入
 * metadata.triggerExtensions（保留既有扩展键的增量合并）；经 WorkUnitMetadataRepository
 * 锁内原子 patch 原语提交，mutator 基于锁内最新值求值。
 */
export class TriggerExtensionsLedger {
  constructor(
    private readonly repository: WorkUnitMetadataRepository = new WorkUnitMetadataRepository(
      getWorkUnitStore(), 'trigger-extensions'),
  ) {}

  apply(wuId: string, patch: TriggerMetadataPatch): Promise<WorkUnitSnapshot | null> {
    const { extensions, ...provenance } = patch;
    return this.repository.mutate(wuId, latest => ({
      ...latest,
      ...provenance,
      ...(extensions !== undefined
        ? {
            [TRIGGER_EXTENSIONS_METADATA_KEY]: {
              ...(isPlainRecord(latest[TRIGGER_EXTENSIONS_METADATA_KEY])
                ? latest[TRIGGER_EXTENSIONS_METADATA_KEY] as Record<string, unknown>
                : {}),
              ...extensions,
            },
          }
        : {}),
    }), { commandType: 'trigger-extensions' });
  }
}
