/**
 * WorkUnit 归属身份唯一口径（M5-1）。
 *
 * 三个字段各司其职：
 * - `assigneeRoleId`：角色归属正本（profile id；人工 REST 认领时为用户角色别名）
 * - `assigneeId`：只读/兼容角色别名，写路径与 `assigneeRoleId` 同值，不再写实例 id
 * - `assigneeInstanceId`：执行实例归属；claim 成功后非空，unclaim / release / 超时释放 / requeue 清空
 *
 * 历史数据兼容（v14 及更早）：旧快照认领后可能把实例 id 写进 `assigneeId`，
 * 同时把 roleId 冗余在 `assigneeRoleId`（更早版本甚至只有 `assigneeId`）。
 * 读取判定统一经本模块 helper 解释，迁移 v15 显式落盘为三字段规范形态。
 * 本模块是零运行时依赖叶子，跨模块经 workunit/index.ts 导出消费。
 */

export interface AssignmentIdentityCarrier {
  assigneeId?: string | null;
  assigneeRoleId?: string | null;
  assigneeInstanceId?: string | null;
}

export interface AssignmentFields {
  assigneeId: string | null;
  assigneeRoleId: string | null;
  assigneeInstanceId: string | null;
}

export interface AssignmentPatchInput {
  assigneeId?: string | null;
  assigneeRoleId?: string | null;
  assigneeInstanceId?: string | null;
}

export interface AssignmentRoleLookup {
  /** id 是否为已登记角色（profile） */
  hasProfile(id: string): Promise<boolean>;
  /** id 是否对应运行实例；是则返回其 roleId（无角色返回 null），非实例返回 null */
  getStateRole(id: string): Promise<string | null>;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** 角色归属正本：优先 assigneeRoleId，缺失时回退旧 assigneeId 角色别名。 */
export function assignedRoleId(s: AssignmentIdentityCarrier): string | null {
  return nonEmpty(s.assigneeRoleId) ?? nonEmpty(s.assigneeId);
}

/**
 * 实例归属：显式字段存在即权威（null = 无实例）；旧数据在已记录角色且
 * assigneeId 与角色不同时，assigneeId 即旧认领写入的实例 id。
 */
export function assignedInstanceId(s: AssignmentIdentityCarrier): string | null {
  if (s.assigneeInstanceId !== undefined) return nonEmpty(s.assigneeInstanceId);
  const role = nonEmpty(s.assigneeRoleId);
  const alias = nonEmpty(s.assigneeId);
  if (role !== null && alias !== null && alias !== role) return alias;
  return null;
}

/** 是否已显式指名角色（认领适任判断与 B6 指名预检只看角色归属）。 */
export function hasDesignatedRole(s: AssignmentIdentityCarrier): boolean {
  return assignedRoleId(s) !== null;
}

/** 查询/可见性：按角色匹配（忽略实例字段；旧数据兼容 assigneeRoleId 缺失时回退 assigneeId）。 */
export function assignmentMatchesRole(s: AssignmentIdentityCarrier, roleId: string | null | undefined): boolean {
  const target = nonEmpty(roleId);
  if (!target) return false;
  const role = nonEmpty(s.assigneeRoleId);
  if (role !== null) return role === target;
  return nonEmpty(s.assigneeId) === target;
}

/** 查询/租约/可见性：按实例匹配（新数据只看 assigneeInstanceId，不因 assigneeId 是角色而误判）。 */
export function assignmentMatchesInstance(s: AssignmentIdentityCarrier, instanceId: string | null | undefined): boolean {
  const target = nonEmpty(instanceId);
  if (!target) return false;
  if (s.assigneeInstanceId !== undefined) return nonEmpty(s.assigneeInstanceId) === target;
  const role = nonEmpty(s.assigneeRoleId);
  const alias = nonEmpty(s.assigneeId);
  if (alias === null) return false;
  if (role !== null) return alias === target && alias !== role;
  // 更早的历史快照没有 assigneeRoleId，认领后 assigneeId 可能就是实例 id。
  return alias === target;
}

/**
 * B6 指名认领校验：仅看角色归属，不因实例字段拒绝。
 * 指名角色只许同角色认领方（其实例 roleId 命中）或同 id 认领方（人工 REST / 旧快照）。
 */
export function allowsClaimBy(
  s: AssignmentIdentityCarrier,
  opts: { claimantId: string; roleId?: string | null },
): boolean {
  const designated = assignedRoleId(s);
  if (designated === null) return true;
  if (designated === opts.claimantId) return true;
  const roleId = nonEmpty(opts.roleId);
  return roleId !== null && designated === roleId;
}

/** claim 成功后写路径唯一的归属三元组：assigneeId 只写角色别名，实例写独立字段。 */
export function claimAssignment(opts: { roleId: string | null; instanceId: string | null }): AssignmentFields {
  const role = nonEmpty(opts.roleId);
  const instance = nonEmpty(opts.instanceId);
  return { assigneeId: role, assigneeRoleId: role, assigneeInstanceId: instance };
}

/**
 * 认领写入三元组：claimant 有运行实例状态时区分角色与实例；无状态（人工 REST 认领，
 * claimantId=用户 id）保留旧契约：assigneeId 写用户角色别名，不伪造实例归属。
 */
export function claimAssignmentForClaimant(opts: {
  claimantId: string;
  /** 运行实例 state.roleId；undefined = claimant 不是已登记运行实例 */
  instanceRoleId?: string | null;
  isInstance: boolean;
}): AssignmentFields {
  if (opts.isInstance) return claimAssignment({ roleId: opts.instanceRoleId ?? null, instanceId: opts.claimantId });
  return { assigneeId: nonEmpty(opts.claimantId), assigneeRoleId: null, assigneeInstanceId: null };
}

/** unclaim / release / 超时释放 / requeue 清空三字段。 */
export function clearedAssignment(): AssignmentFields {
  return { assigneeId: null, assigneeRoleId: null, assigneeInstanceId: null };
}

/** 创建输入归一：旧 assigneeId 输入按角色兼容；显式 role/instance 为 additive。 */
export function createAssignmentFields(input: AssignmentPatchInput): AssignmentFields {
  const explicitRole = input.assigneeRoleId !== undefined ? nonEmpty(input.assigneeRoleId) : undefined;
  const role = explicitRole !== undefined ? explicitRole : nonEmpty(input.assigneeId);
  const instance = nonEmpty(input.assigneeInstanceId);
  return { assigneeId: role, assigneeRoleId: role, assigneeInstanceId: instance };
}

/**
 * 更新输入归一：未提归属字段返回 null（保留原值）；显式角色为空视为释放并连带清实例；
 * 角色更新清空旧实例；仅更新实例时保留既有角色。
 */
export function updateAssignmentFields(
  existing: AssignmentIdentityCarrier,
  input: AssignmentPatchInput,
): AssignmentFields | null {
  const hasRoleInput = input.assigneeId !== undefined || input.assigneeRoleId !== undefined;
  const hasInstanceInput = input.assigneeInstanceId !== undefined;
  if (!hasRoleInput && !hasInstanceInput) return null;
  if (hasRoleInput) {
    const roleSource = input.assigneeRoleId !== undefined ? input.assigneeRoleId : input.assigneeId;
    const role = nonEmpty(roleSource);
    if (role === null) return clearedAssignment();
    const instance = hasInstanceInput ? nonEmpty(input.assigneeInstanceId) : null;
    return { assigneeId: role, assigneeRoleId: role, assigneeInstanceId: instance };
  }
  const role = assignedRoleId(existing);
  return { assigneeId: role, assigneeRoleId: role, assigneeInstanceId: nonEmpty(input.assigneeInstanceId) };
}

/**
 * 批量解析器（buildAssigneeProfileResolver）入口统一取角色候选，失败再回退实例候选，
 * 兼容旧数据 role 缺失把实例 id 写在 assigneeId 的形态。
 */
export function resolveAssignmentProfile(
  s: AssignmentIdentityCarrier,
  resolve: (id: string | null | undefined) => string | null,
): string | null {
  return resolve(assignedRoleId(s)) ?? resolve(assignedInstanceId(s));
}

/**
 * 单 WU 角色解析：优先角色正本（profile 直通），否则按实例反查 state.roleId。
 * 与旧 buildAssigneeProfileResolver / review-dispatcher resolveProfileId 同口径。
 */
export async function resolveAssignmentRoleId(
  s: AssignmentIdentityCarrier,
  lookup: AssignmentRoleLookup,
): Promise<string | null> {
  const roleCandidate = assignedRoleId(s);
  if (roleCandidate !== null) {
    if (await lookup.hasProfile(roleCandidate)) return roleCandidate;
    const fromState = await lookup.getStateRole(roleCandidate);
    if (fromState) return fromState;
  }
  const instance = assignedInstanceId(s);
  if (instance !== null) {
    const fromState = await lookup.getStateRole(instance);
    if (fromState) return fromState;
  }
  return null;
}

/** 旧活动事件里的 assigneeId 兼容：新活动写角色别名，旧活动可能是实例 id。 */
export function activityAssigneeCarrier(
  assigneeId: string | null | undefined,
  extras?: { assigneeRoleId?: string | null; assigneeInstanceId?: string | null },
): AssignmentIdentityCarrier {
  return {
    assigneeId: nonEmpty(assigneeId),
    ...(extras?.assigneeRoleId !== undefined ? { assigneeRoleId: extras.assigneeRoleId } : {}),
    ...(extras?.assigneeInstanceId !== undefined ? { assigneeInstanceId: extras.assigneeInstanceId } : {}),
  };
}
