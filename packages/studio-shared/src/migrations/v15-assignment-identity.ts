import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createFileStoreCore } from '../file-io';
import type { MigrationHooks } from './v12-run-state';

/**
 * v14 → v15（greenfield M5-1）：归属字段去双语义显式迁移。
 *
 * 旧快照把执行实例 id 写进 `assigneeId`（claim 后），让 `assigneeId` 同时承担角色与实例两种语义。
 * v15 按 `agents/<id>/profile.json`（角色登记表）与 `agents/<id>/state.json`（实例 → roleId）
 * 把旧 `assigneeId` 映射为规范三字段：`assigneeRoleId` = 角色正本、`assigneeId` = 兼容角色别名、
 * `assigneeInstanceId` = 执行实例归属。
 *
 * - 只改当前快照（与未处理 outbox 里的 `payload.snapshot`），不改 revision/updatedAt、历史活动日志、
 *   已处理 activity（历史事件按事件时语义只读，由 assignment-identity 的 legacy 解释器读取）。
 * - 无法判定（既非已登记 profile 也非已登记实例，或角色冲突）拒绝抬版并报出 WU ID，不静默丢数据。
 * - 幂等探针：快照已带 `assigneeInstanceId` 字段（新写路径产物）直接跳过；全部写完后逐项对账。
 */
interface RawOutboxEntry {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
  attempts?: number;
  processedAt?: string;
}

interface RawRunState {
  schemaVersion: number;
  runId: string;
  revision: number;
  updatedAt: string;
  snapshot: Record<string, unknown>;
  outbox: RawOutboxEntry[];
  history?: Record<string, { offset: number; count: number }>;
}

interface AgentRegistry {
  profiles: Set<string>;
  instanceRoles: Map<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseRawState(filePath: string, raw: unknown): RawRunState {
  if (!isRecord(raw)
    || raw.schemaVersion !== 1
    || typeof raw.runId !== 'string' || raw.runId.length === 0
    || !isNonNegativeInt(raw.revision) || raw.revision < 1
    || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))
    || !isRecord(raw.snapshot)
    || !Array.isArray(raw.outbox)) {
    throw new Error(`v15 迁移：非法或损坏的 Run state（${filePath}），拒绝抬版`);
  }
  for (const entry of raw.outbox as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.kind !== 'string'
      || !isRecord(entry.payload) || typeof entry.createdAt !== 'string'
      || (entry.attempts !== undefined && !isNonNegativeInt(entry.attempts))
      || (entry.processedAt !== undefined && (typeof entry.processedAt !== 'string' || !Number.isFinite(Date.parse(entry.processedAt))))) {
      throw new Error(`v15 迁移：outbox 条目非法（${filePath}），拒绝抬版`);
    }
  }
  return raw as unknown as RawRunState;
}

async function readJsonFile(filePath: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    throw new Error(`v15 迁移：${label}读取失败（${filePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`v15 迁移：${label}非法 JSON（${filePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 只读 agents 登记表：profile id 集合 + 实例 id → 角色 id 映射。 */
async function loadAgentRegistry(dataRoot: string): Promise<AgentRegistry> {
  const registry: AgentRegistry = { profiles: new Set<string>(), instanceRoles: new Map<string, string>() };
  const agentsDir = path.join(dataRoot, 'agents');
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(agentsDir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return registry;
    throw error;
  }

  const registerInstance = (id: string, roleId: string, filePath: string): void => {
    const existing = registry.instanceRoles.get(id);
    if (existing !== undefined && existing !== roleId) {
      throw new Error(`v15 迁移：实例登记冲突（instance=${id}，role=${existing}/${roleId}，${filePath}），拒绝抬版`);
    }
    registry.instanceRoles.set(id, roleId);
  };

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(agentsDir, entry.name);
    const statePath = path.join(dir, 'state.json');
    if (fs.existsSync(statePath)) {
      const state = await readJsonFile(statePath, 'agent state');
      if (!isRecord(state)) {
        throw new Error(`v15 迁移：agent state 非法（${statePath}），拒绝抬版`);
      }
      const roleId = nonEmpty(state.roleId);
      if (roleId === null) {
        throw new Error(`v15 迁移：agent state 缺 roleId（${statePath}），拒绝抬版`);
      }
      registerInstance(entry.name, roleId, statePath);
      const stateId = nonEmpty(state.id);
      if (stateId !== null) registerInstance(stateId, roleId, statePath);
    }

    const profilePath = path.join(dir, 'profile.json');
    if (fs.existsSync(profilePath)) {
      const profile = await readJsonFile(profilePath, 'agent profile');
      if (!isRecord(profile)) {
        throw new Error(`v15 迁移：agent profile 非法（${profilePath}），拒绝抬版`);
      }
      registry.profiles.add(entry.name);
      const profileId = nonEmpty(profile.id);
      if (profileId !== null) registry.profiles.add(profileId);
    }
  }
  return registry;
}

function readOptionalStringField(
  snapshot: Record<string, unknown>,
  field: 'assigneeId' | 'assigneeRoleId' | 'assigneeInstanceId',
  wuId: string,
  filePath: string,
): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(snapshot, field)) return undefined;
  const value = snapshot[field];
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.length > 0 ? value : null;
  throw new Error(`v15 迁移：非法归属字段 ${field}（WU ID=${wuId}，${filePath}），拒绝抬版`);
}

/**
 * 规范化单个 WorkUnit 快照的归属三字段。
 * 返回新对象（未变更时返回原对象引用）。
 */
function normalizeSnapshot(
  snapshot: Record<string, unknown>,
  wuId: string,
  registry: AgentRegistry,
  filePath: string,
): Record<string, unknown> {
  const alias = readOptionalStringField(snapshot, 'assigneeId', wuId, filePath);
  const roleField = readOptionalStringField(snapshot, 'assigneeRoleId', wuId, filePath);
  const instanceField = readOptionalStringField(snapshot, 'assigneeInstanceId', wuId, filePath);

  // 没有任何归属字段可迁移（非 WorkUnit 形状的历史测试夹具）→ 保持原样。
  if (alias === undefined && roleField === undefined && instanceField === undefined) return snapshot;

  // 幂等探针：新写路径已落 `assigneeInstanceId`（含 null），视为已迁移；只做一致性校验。
  if (instanceField !== undefined) {
    const role = roleField === undefined ? null : roleField;
    const aliasValue = alias === undefined ? null : alias;
    if (aliasValue !== null && role !== null && aliasValue !== role) {
      throw new Error(`v15 迁移：角色归属冲突（assigneeId=${aliasValue}，assigneeRoleId=${role}，WU ID=${wuId}，${filePath}），拒绝抬版`);
    }
    if (aliasValue === null && role !== null) {
      throw new Error(`v15 迁移：角色归属不一致（assigneeRoleId=${role} 无 assigneeId，WU ID=${wuId}，${filePath}），拒绝抬版`);
    }
    return snapshot;
  }

  const oldAlias = alias === undefined ? null : alias;
  const oldRole = roleField === undefined ? null : roleField;

  let role: string | null;
  let instance: string | null;
  if (oldAlias === null && oldRole === null) {
    role = null;
    instance = null;
  } else if (oldAlias === null) {
    role = oldRole;
    instance = null;
  } else {
    const isProfile = registry.profiles.has(oldAlias);
    const isInstance = registry.instanceRoles.has(oldAlias);
    if (isProfile && isInstance) {
      throw new Error(`v15 迁移：归属无法判定（${oldAlias} 同时命中 profile 与实例登记，WU ID=${wuId}，${filePath}），拒绝抬版`);
    }
    if (isProfile) {
      if (oldRole !== null && oldRole !== oldAlias) {
        throw new Error(`v15 迁移：角色归属冲突（assigneeId=${oldAlias} 为 profile，assigneeRoleId=${oldRole}，WU ID=${wuId}，${filePath}），拒绝抬版`);
      }
      role = oldAlias;
      instance = null;
    } else if (isInstance) {
      const mappedRole = registry.instanceRoles.get(oldAlias)!;
      if (oldRole !== null && oldRole !== mappedRole) {
        throw new Error(`v15 迁移：角色归属冲突（assigneeId=${oldAlias} 实例映射角色=${mappedRole}，assigneeRoleId=${oldRole}，WU ID=${wuId}，${filePath}），拒绝抬版`);
      }
      role = oldRole ?? mappedRole;
      instance = oldAlias;
    } else {
      throw new Error(`v15 迁移：归属无法判定（assigneeId=${oldAlias} 不在 agents 登记表，WU ID=${wuId}，${filePath}），拒绝抬版`);
    }
  }

  return {
    ...snapshot,
    assigneeId: role,
    assigneeRoleId: role,
    assigneeInstanceId: instance,
  };
}

function normalizeOutbox(
  outbox: RawOutboxEntry[],
  runId: string,
  registry: AgentRegistry,
  filePath: string,
): RawOutboxEntry[] {
  let changed = false;
  const next = outbox.map(entry => {
    const snapshot = entry.payload.snapshot;
    if (!isRecord(snapshot)) return entry;
    const wuId = nonEmpty(snapshot.id) ?? runId;
    const normalized = normalizeSnapshot(snapshot, wuId, registry, filePath);
    if (normalized === snapshot) return entry;
    changed = true;
    return { ...entry, payload: { ...entry.payload, snapshot: normalized } };
  });
  return changed ? next : outbox;
}

/**
 * v15 归属三字段显式迁移：持 workunits/lock 逐 Run 规范化并逐项对账，通过后才由 runner 抬 manifest。
 */
export async function applyV15AssignmentIdentityMigration(rootDir: string, hooks?: MigrationHooks): Promise<void> {
  const dataRoot = process.env.STUDIO_DATA_DIR ?? path.join(rootDir, 'data');
  const wuDir = path.join(dataRoot, 'workunits');
  const core = createFileStoreCore(dataRoot);

  await core.base.withLock(path.join(wuDir, 'lock'), async () => {
    const registry = await loadAgentRegistry(dataRoot);
    const runsDir = path.join(wuDir, 'runs');
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(runsDir, { withFileTypes: true });
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    }

    const migrated = new Map<string, { statePath: string; expected: RawRunState; before: RawRunState }>();

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(runsDir, entry.name);
      const statePath = path.join(dir, 'state.json');
      if (!fs.existsSync(statePath)) continue;

      let raw: unknown;
      try {
        raw = JSON.parse(await fs.promises.readFile(statePath, 'utf8'));
      } catch (error) {
        throw new Error(`v15 迁移：损坏的 Run state（${statePath}），拒绝抬版：${error instanceof Error ? error.message : String(error)}`);
      }
      const state = parseRawState(statePath, raw);
      const snapshotId = nonEmpty(state.snapshot.id) ?? state.runId;
      const snapshot = normalizeSnapshot(state.snapshot, snapshotId, registry, statePath);
      const outbox = normalizeOutbox(state.outbox, state.runId, registry, statePath);
      if (snapshot === state.snapshot && outbox === state.outbox) continue;

      const next: RawRunState = { ...state, snapshot, outbox };
      await core.base.writeJsonAtomic(statePath, next, { hooks: hooks?.state });
      migrated.set(state.runId, { statePath, expected: next, before: state });
    }

    if (migrated.size === 0) return;

    // 逐项对账：重读并核对 envelope 未变、归属字段为规范三字段、outbox 只改 payload.snapshot。
    for (const [runId, source] of migrated) {
      const raw = await readJsonFile(source.statePath, '迁移后 Run state');
      const actual = parseRawState(source.statePath, raw);
      if (actual.revision !== source.before.revision || actual.updatedAt !== source.before.updatedAt) {
        throw new Error(`v15 迁移对账失败：envelope revision/updatedAt 被改写（runId=${runId}）`);
      }
      if (!isDeepStrictEqual(actual, source.expected)) {
        throw new Error(`v15 迁移对账失败：state 与预期不一致（runId=${runId}）`);
      }
      const snapshot = actual.snapshot;
      if (!Object.prototype.hasOwnProperty.call(snapshot, 'assigneeInstanceId')
        || !Object.prototype.hasOwnProperty.call(snapshot, 'assigneeRoleId')
        || !Object.prototype.hasOwnProperty.call(snapshot, 'assigneeId')) {
        throw new Error(`v15 迁移对账失败：归属三字段不完整（runId=${runId}）`);
      }
    }
  });
}
