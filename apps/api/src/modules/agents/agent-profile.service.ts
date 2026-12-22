/**
 * AgentProfile Service — 简化 Agent 身份 CRUD
 *
 * AS-025 Phase 2: name + description + channels
 * Storage: AgentStore（Profile）+ caller-owned channel port（Channel config）
 * 决策 9: create 支持 preset——从 `.agents/roles/<preset>.yaml` 带入
 * description/persona/acceptedTypes（显式传入字段优先于预设）。
 */

import { randomUUID } from 'crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { eventBus, FileStore } from '@dommaker/studio-shared';
import { parseChannels } from '../../core/persistence/string-array-codec.js';
import type { AgentProfileData } from './persistence-types.js';
import { agentChannelPort, type AgentChannelConfig } from './agent-read-ports.js';
import type { AgentStore } from './persistence.js';
import { getAgentStore } from '../../core/store.js';
import { clearCache } from '../../middleware/api-cache.js';
import { resolveDefaultProviderAsync } from './default-provider.js';
import { summarizeRoleStates } from './agent-instance.service.js';
import { isSystemRole, STUDIO_ROLE_NAME } from '../../core/system-role.js';

/** B4a: studio 角色定位描述（种子默认值；用户自定义后不覆盖） */
export const STUDIO_ROLE_DESCRIPTION = '系统角色：系统维护任务执行身份（挂 loop，仅消费指名给它的 WU）+ 平台维护性 LLM 直调与系统提醒署名';

/** 旧默认文案（2026-09-10 前「不执行任务」定位）——ensureStudioProfile 据此迁移存量，不碰用户自定义 */
export const STUDIO_ROLE_LEGACY_DESCRIPTION = '系统角色：平台维护性 LLM 调用与系统提醒署名，不执行任务';

/**
 * L2（2026-07-28）：studio 角色缺省 provider（种子默认值；用户显式配置后不覆盖）。
 *
 * 决策 D8：studio 是系统级 LLM 调用身份，配便宜模型档——按架构原则「模型归算力
 * 提供方」，具体模型由 CLI 自身配置决定（本机 claude → DeepSeek anthropic 兼容端点，
 * ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_HAIKU_MODEL 决定档位，见 ~/.claude/settings.json）。
 * 选 claude 的依据：① 与 AgentLoop 的 provider 缺省（profile.provider || 'claude'）同口径；
 * ② SystemExecutor 经 stdin 投递 prompt，内建 provider 模板里仅 claude/codex
 * promptViaStdin=true，而 codex 本机与 DeepSeek wire_api 不兼容（见 cli-adapter 头部注释）。
 */
export const STUDIO_ROLE_DEFAULT_PROVIDER = 'claude';

export interface CreateAgentProfileInput {
  name: string;
  description?: string;
  /**
   * @deprecated M3（2026-12-12）停写：兼容窗口内接受但忽略（成员关系唯一事实源 =
   * channel.members）；公开契约字段随 M5 兼容窗口结束删除，届时此入参一并移除。
   */
  channels?: string[];
  provider?: string;
  status?: string;
  /** 决策 9: 角色预设名（.agents/roles/<preset>.yaml）——带入 description/persona/acceptedTypes */
  preset?: string;
  /** 角色自述（prompt「## 你的角色」段内容）；显式传入优先于预设 */
  persona?: string;
  /** 显式职能域（阶段词表）；显式传入优先于预设 */
  acceptedTypes?: string[];
  /** #462: 显式 skill 声明（进注入索引，与 +skill 点名同权）；显式传入优先于预设（传 [] 覆盖预设） */
  skills?: string[];
}

/** 角色预设 yaml 中可预填的字段 */
export interface RolePreset {
  description?: string;
  persona?: string;
  acceptedTypes?: string[];
  /** #91: skill 声明（prompt「## 你的角色」段消费） */
  skills?: string[];
  /** #91: 工具声明（prompt「## 你的角色」段消费） */
  tools?: string[];
  /** #91: 约束声明（键值对；prompt「## 你的角色」段消费） */
  constraints?: Record<string, unknown>;
}

/**
 * .agents/roles 目录。
 * 优先级：STUDIO_ROLES_DIR（测试/显式覆盖）→ 当前项目 .agents/roles →
 * npm 包自带的 roles/ → 从模块位置向上找 monorepo 的 .agents/roles。
 */
function resolveRolesDir(): string {
  if (process.env.STUDIO_ROLES_DIR) return process.env.STUDIO_ROLES_DIR;
  const cwdRoles = path.join(process.cwd(), '.agents', 'roles');
  if (fs.existsSync(cwdRoles)) return cwdRoles;

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const bundledRoles = path.resolve(moduleDir, '..', 'roles');
  if (fs.existsSync(bundledRoles)) return bundledRoles;

  let dir = moduleDir;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, '.agents', 'roles');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return cwdRoles;
}

/**
 * 决策 9: 读取角色预设 `.agents/roles/<preset>.yaml` 的 description/persona/acceptedTypes
 * （#91 补 skills/tools/constraints——此前读取即丢弃，prompt 组装无从消费）。
 * preset 名含路径字符（防目录穿越）、文件不存在或解析失败 → 返回 null。
 */
export function loadRolePreset(preset: string, rolesDir: string = resolveRolesDir()): RolePreset | null {
  if (!/^[\w-]+$/.test(preset)) return null;
  try {
    const file = path.join(rolesDir, `${preset}.yaml`);
    if (!fs.existsSync(file)) return null;
    const parsed = yaml.load(fs.readFileSync(file, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const p = parsed as Record<string, unknown>;
    const asStringArray = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string' && t.length > 0) : undefined;
    return {
      description: typeof p.description === 'string' ? p.description : undefined,
      persona: typeof p.persona === 'string' ? p.persona : undefined,
      acceptedTypes: asStringArray(p.acceptedTypes),
      skills: asStringArray(p.skills),
      tools: asStringArray(p.tools),
      constraints: p.constraints && typeof p.constraints === 'object' && !Array.isArray(p.constraints)
        ? p.constraints as Record<string, unknown>
        : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * #633（ADR 2026-09-23-role-preset-surface）：`.agents/roles/` 下可用 preset 清单——
 * RoleFormModal「从模板开始」入口的数据源。只回 name + description 摘要；
 * templates/capabilities 死字段不浮出（ADR 决策 3）。目录不可读返回 []；
 * 单个 yaml 解析失败跳过，不拖垮整个清单。
 */
export interface RolePresetSummary {
  name: string;
  description?: string;
}

export function listRolePresets(rolesDir: string = resolveRolesDir()): RolePresetSummary[] {
  let files: string[];
  try {
    files = fs.readdirSync(rolesDir).filter(f => /\.ya?ml$/.test(f));
  } catch {
    return [];
  }
  const presets: RolePresetSummary[] = [];
  for (const file of files) {
    const name = file.replace(/\.ya?ml$/, '');
    // 与 loadRolePreset 同口径：不可装载的 preset 不列（列了也创建不了）
    const preset = loadRolePreset(name, rolesDir);
    if (!preset) continue;
    presets.push({ name, ...(preset.description ? { description: preset.description } : {}) });
  }
  return presets.sort((a, b) => a.name.localeCompare(b.name));
}

export interface UpdateAgentProfileInput {
  name?: string;
  description?: string | null;
  /** @deprecated M3（2026-12-12）停写：接受但忽略，不写入也不进 changedFields 追踪 */
  channels?: string[];
  provider?: string | null;
  status?: string;
  /** #462: 显式 skill 声明（传 [] 清空）；undefined = 不动既有值 */
  skills?: string[];
  /** #633: 角色自述（prompt「## 你的角色」段内容）；null/空白串 = 清空，undefined = 不动 */
  persona?: string | null;
  /** #633: 职能域（阶段词表）；[] = 清空，undefined = 不动 */
  acceptedTypes?: string[];
}

export type AgentProfileWithOnline = AgentProfileData & {
  isOnline: boolean;
  /** F2: 最近一次启动失败原因（health probe 等），来自 runtime state */
  lastError: string | null;
  lastErrorAt: string | null;
};

/**
 * AC-1.1: 幂等创建内置 studio 角色。
 *
 * studio 角色是系统任务执行身份（systemExecutor 读其 provider；2026-09-10 起挂 loop
 * 消费指名给它的系统维护 WU——trigger assigneeRole 独占认领语义要求目标角色必须有 loop），
 * 不通过 AgentProfileService.create 走事件流（避免触发 agentLoopRegistry mount 时序竞争），
 * 直接 fileStore.createProfile。已存在则按需补齐。
 *
 * B4a: description 定位为系统角色说明——新建直接写入；
 * 存量在 description 为空（旧默认）或等于旧默认文案（STUDIO_ROLE_LEGACY_DESCRIPTION）
 * 时迁移，用户自定义不覆盖。
 * L2: provider 同口径——新建写入 STUDIO_ROLE_DEFAULT_PROVIDER；
 * 存量 provider 为空（未配置）时回填，用户显式配置的 provider 不覆盖。
 */
export async function ensureStudioProfile(
  agentStore: Pick<AgentStore, 'listProfiles' | 'updateProfile' | 'createProfile'>,
): Promise<AgentProfileData> {
  const all = await agentStore.listProfiles();
  const existing = all.find(p => p.name === STUDIO_ROLE_NAME);
  if (existing) {
    const patch: Partial<AgentProfileData> = {};
    // #631: 存量无 kind 记录回填 system（读取侧 isSystemRole 也有兜底，此处落盘固化）
    if (existing.kind === undefined) {
      patch.kind = 'system';
    }
    if (!existing.description || !existing.description.trim() || existing.description === STUDIO_ROLE_LEGACY_DESCRIPTION) {
      patch.description = STUDIO_ROLE_DESCRIPTION;
    }
    if (!existing.provider) {
      patch.provider = STUDIO_ROLE_DEFAULT_PROVIDER;
    }
    if (Object.keys(patch).length === 0) {
      return existing;
    }
    await agentStore.updateProfile(existing.id, patch);
    return { ...existing, ...patch };
  }

  const now = new Date().toISOString();
  const data: AgentProfileData = {
    id: randomUUID(),
    name: STUDIO_ROLE_NAME,
    kind: 'system',
    description: STUDIO_ROLE_DESCRIPTION,
    channels: '[]',
    provider: STUDIO_ROLE_DEFAULT_PROVIDER,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  };
  await agentStore.createProfile(data);
  // 故意不发 agent-profile.created 事件：mount 由启动批量挂载统一负责（index.ts），
  // 走事件流会抢在批量挂载前单独 mount，事件语义也不对（不是用户创建）。
  return data;
}

export class AgentProfileService {
  constructor(
    private fileStore: FileStore,
    private agentStore: AgentStore = getAgentStore(),
  ) {}

  async create(input: CreateAgentProfileInput): Promise<AgentProfileData> {
    // AC-1.2: 保留名拒绝
    if (input.name === STUDIO_ROLE_NAME) {
      throw new Error(`name "${STUDIO_ROLE_NAME}" is reserved for system role`);
    }

    // Check name uniqueness by scanning all profiles
    const all = await this.agentStore.listProfiles();
    if (all.some(p => p.name === input.name)) {
      throw new Error(`Unique constraint: AgentProfile with name "${input.name}" already exists`);
    }

    // 决策 9: preset 预填（显式传入字段优先于预设）；preset 提供了但读不到 → 拒绝创建（防手误静默丢配置）
    let preset: RolePreset | null = null;
    if (input.preset) {
      preset = loadRolePreset(input.preset);
      if (!preset) {
        throw new Error(`Role preset not found or invalid: ${input.preset}（.agents/roles/${input.preset}.yaml）`);
      }
    }

    const now = new Date().toISOString();
    const data: AgentProfileData = {
      id: randomUUID(),
      name: input.name,
      kind: 'user',
      description: input.description ?? preset?.description ?? null,
      // M3 停写：不再读取输入 channels，恒写 '[]' 保公开响应旧形状（成员关系唯一事实源 =
      // channel.members；存量磁盘旧值不动不迁移，M5 窗口结束后字段删除）
      channels: '[]',
      // F1: provider 缺省时打戳为本机扫描到的默认 CLI（不再留 null 靠运行时隐式兜底）；
      // 一个都没扫到 → null + warning（resolveDefaultProviderAsync 内部），启动健康探测会显性失败；
      // 2026-10-03：换 async 扫描变体——请求路径上 sync 全扫会冻结事件循环（见 default-provider.ts）
      provider: input.provider || await resolveDefaultProviderAsync(),
      status: input.status ?? 'active',
      createdAt: now,
      updatedAt: now,
      // 决策 9/13: persona/acceptedTypes 显式字段（显式传入 > 预设；皆无则不写）
      ...(input.persona ?? preset?.persona ? { persona: input.persona ?? preset?.persona } : {}),
      ...(input.acceptedTypes ?? preset?.acceptedTypes
        ? { acceptedTypes: input.acceptedTypes ?? preset?.acceptedTypes }
        : {}),
      // #91: preset 的 skills/tools/constraints 落盘（prompt 组装消费；皆无则不写）
      // #462: skills 显式传入优先于预设（注入索引消费，selectSkillsForInjection）
      ...(input.skills ?? preset?.skills ? { skills: input.skills ?? preset?.skills } : {}),
      ...(preset?.tools?.length ? { tools: preset.tools } : {}),
      ...(preset?.constraints ? { constraints: preset.constraints } : {}),
    };
    await this.agentStore.createProfile(data);
    // F1: notify AgentLoopRegistry (mounts a loop when created already active)
    eventBus.publish('agent-profile.created', { profile: data });
    return data;
  }

  async getById(id: string): Promise<AgentProfileData | null> {
    return this.agentStore.getProfile(id);
  }


  async list(options?: {
    status?: string;
    channelId?: string;
    provider?: string;
    page?: number;
    limit?: number;
    /** AC-1.4: 默认排除 studio 角色；true 时包含 */
    includeSystem?: boolean;
  }): Promise<{ data: AgentProfileWithOnline[]; total: number }> {
    const { status, channelId, provider, page = 1, limit = 20, includeSystem = false } = options ?? {};

    let profiles = await this.agentStore.listProfiles(status ? { status } : undefined);

    // AC-1.4: 默认排除系统角色（不面向用户）；#631 起按 kind 判定（历史记录由 isSystemRole 兜底）
    if (!includeSystem) {
      profiles = profiles.filter(p => !isSystemRole(p));
    }

    // When filtering by channelId, fetch all (no pagination) to avoid missing members across pages
    const fetchAll = !!channelId;

    // Filter by channelId (Channel.members contains AgentProfile IDs; empty = no members, #699)
    if (channelId) {
      const channel = await (await agentChannelPort()).get(channelId);
      const memberIds: string[] = channel?.members ? JSON.parse(channel.members) : [];
      profiles = profiles.filter(p => memberIds.includes(p.id));
    }

    // Filter by provider (exact match; null matches only null-provider profiles)
    if (provider !== undefined) {
      profiles = profiles.filter(p => p.provider === provider);
    }

    // isOnline + 每角色最新启动失败：实例态聚合收口在 agent-instance.service（一次 listStates 产出双聚合）
    const roleIds = profiles.map(p => p.id);
    const { onlineRoleIds, latestErrorByRole } = await summarizeRoleStates(this.agentStore, roleIds);

    const data: AgentProfileWithOnline[] = profiles.map(p => ({
      ...p,
      isOnline: onlineRoleIds.has(p.id),
      lastError: latestErrorByRole.get(p.id)?.lastError ?? null,
      lastErrorAt: latestErrorByRole.get(p.id)?.lastErrorAt ?? null,
    }));

    // Sort by createdAt descending (same as Prisma orderBy: { createdAt: 'desc' })
    data.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const total = channelId ? data.length : profiles.length;

    // Apply pagination
    if (!fetchAll) {
      const start = (page - 1) * limit;
      const paged = data.slice(start, start + limit);
      return { data: paged, total };
    }

    return { data, total };
  }

  async update(id: string, input: UpdateAgentProfileInput): Promise<AgentProfileData> {
    const existing = await this.agentStore.getProfile(id);
    if (!existing) throw new Error(`AgentProfile not found: ${id}`);

    // AC-1.2: 拒绝改名到 studio
    if (input.name === STUDIO_ROLE_NAME) {
      throw new Error(`name "${STUDIO_ROLE_NAME}" is reserved for system role`);
    }

    // 2026-09-10：studio 转为系统维护 WU 执行角色（挂 loop），停用 = 系统任务死单生产线
    // 复活（trigger 指名单仅其 loop 可见）。保留名保护扩展到停用；其余字段（provider 等）可改。
    // #631: 身份判定改读 kind（历史无 kind 记录由 isSystemRole 兜底）
    if (isSystemRole(existing) && input.status !== undefined && input.status !== 'active') {
      throw new Error(`studio role cannot be deactivated (system workunit executor)`);
    }

    // #298: 名字唯一性校验（与 create 同口径；排除自身 id 以支持改名为自己当前名=幂等）。
    // 不分 status：inactive profile 占用名字也拒绝，与 create 一致。
    if (input.name !== undefined && input.name !== existing.name) {
      const all = await this.agentStore.listProfiles();
      if (all.some(p => p.name === input.name && p.id !== id)) {
        throw new Error(`Unique constraint: AgentProfile with name "${input.name}" already exists`);
      }
    }

    const patch: Partial<AgentProfileData> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.description !== undefined) patch.description = input.description;
    // M3 停写：update 不再读取/写入输入 channels，存量磁盘旧值保持原样
    if (input.provider !== undefined) patch.provider = input.provider;
    if (input.status !== undefined) patch.status = input.status;
    // #462: 显式 skill 声明（[] = 清空）
    if (input.skills !== undefined) patch.skills = input.skills;
    // #633: persona（null/空白串 = 清空——patch 置 undefined，FileStore 写盘 JSON 序列化丢 undefined 键）
    if (input.persona !== undefined) {
      const persona = typeof input.persona === 'string' ? input.persona.trim() : '';
      (patch as Record<string, unknown>).persona = persona ? input.persona : undefined;
    }
    // #633: acceptedTypes（[] = 清空，与 skills 同口径）
    if (input.acceptedTypes !== undefined) patch.acceptedTypes = input.acceptedTypes;

    await this.agentStore.updateProfile(id, patch);
    const updated = await this.agentStore.getProfile(id);
    if (!updated) throw new Error(`AgentProfile not found: ${id}`);

    // F1 + #634: 任何字段实际变更都发 agent-profile.updated（payload 带 changedFields），
    // 不再只限 status 迁移——provider 变更静默落盘导致已挂载 loop 一直用构造期快照旧 CLI。
    // registry 消费口径：status 迁移 → mount/unmount（既有行为不变）；
    // active→active 且 changedFields 含 provider → 重挂（停旧 loop 等退出后以 store 现值重挂）。
    const tracked = ['name', 'description', 'provider', 'status', 'skills', 'persona', 'acceptedTypes'] as const;
    const changedFields = tracked.filter(f =>
      JSON.stringify(existing[f as keyof AgentProfileData] ?? null) !== JSON.stringify(updated[f as keyof AgentProfileData] ?? null));
    if (changedFields.length > 0) {
      eventBus.publish('agent-profile.updated', { profile: updated, previousStatus: existing.status, changedFields });
    }
    return updated;
  }

  async delete(id: string): Promise<void> {
    // AC-1.5: 拒绝删除系统角色（#631 起按 kind 判定，历史记录由 isSystemRole 兜底）
    const existing = await this.agentStore.getProfile(id);
    if (existing && isSystemRole(existing)) {
      throw new Error(`studio role cannot be deleted`);
    }

    await this.agentStore.deleteProfile(id);
    // 清理 channel.members 中的悬空引用（channel.members 是成员关系唯一事实源）
    // #497: 同步收敛 channel.routing 中指名该 profile 的档（归一化为 null，其他档不动）——
    // 否则悬空指名此后每次派生单都触发 fallback 提醒，配置漂移无人修。
    const channelPort = await agentChannelPort();
    const channels = await channelPort.list();
    let channelTouched = false;
    for (const ch of channels) {
      const ids = parseChannels(ch.members);
      const memberHit = ids.includes(id);
      const routing = ch.routing;
      const routingHit = routing != null && Object.values(routing).some(v => v === id);
      if (!memberHit && !routingHit) continue;
      await channelPort.updateChannel(ch.id, {
        ...(memberHit ? { members: JSON.stringify(ids.filter(m => m !== id)) } : {}),
        ...(routingHit
          ? { routing: Object.fromEntries(Object.entries(routing!).map(([k, v]) => [k, v === id ? null : v])) as AgentChannelConfig['routing'] }
          : {}),
      });
      channelTouched = true;
    }
    // 直写 channel port 绕过 channel.service 的写后失效——补同款失效，
    // 否则 GET /channels 30s apiCache 继续服务旧 members/routing（键同 invalidateListCache）
    if (channelTouched) await clearCache('/api/v1/channels');
    // F1: notify AgentLoopRegistry (unmounts the loop)
    eventBus.publish('agent-profile.deleted', { profileId: id });
  }
}
