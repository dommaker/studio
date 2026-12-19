import { describe, expect, it } from 'vitest';
import {
  allowsClaimBy,
  assignedInstanceId,
  assignedRoleId,
  assignmentMatchesInstance,
  assignmentMatchesRole,
  claimAssignment,
  clearedAssignment,
  createAssignmentFields,
  hasDesignatedRole,
  resolveAssignmentProfile,
  resolveAssignmentRoleId,
  updateAssignmentFields,
  type AssignmentIdentityCarrier,
} from '../assignment-identity.js';

describe('assignment-identity', () => {
  it('角色/实例归属按新三字段口径解析', () => {
    const claimed: AssignmentIdentityCarrier = {
      assigneeId: 'profile-a',
      assigneeRoleId: 'profile-a',
      assigneeInstanceId: 'inst-1',
    };
    expect(assignedRoleId(claimed)).toBe('profile-a');
    expect(assignedInstanceId(claimed)).toBe('inst-1');
    expect(assignmentMatchesRole(claimed, 'profile-a')).toBe(true);
    expect(assignmentMatchesRole(claimed, 'inst-1')).toBe(false);
    expect(assignmentMatchesInstance(claimed, 'inst-1')).toBe(true);
    expect(assignmentMatchesInstance(claimed, 'profile-a')).toBe(false);
    expect(hasDesignatedRole(claimed)).toBe(true);
  });

  it('兼容旧数据：assigneeRoleId + assigneeId=实例 id', () => {
    const legacyClaimed: AssignmentIdentityCarrier = { assigneeId: 'inst-1', assigneeRoleId: 'profile-a' };
    expect(assignedRoleId(legacyClaimed)).toBe('profile-a');
    expect(assignedInstanceId(legacyClaimed)).toBe('inst-1');
    expect(assignmentMatchesRole(legacyClaimed, 'profile-a')).toBe(true);
    expect(assignmentMatchesInstance(legacyClaimed, 'inst-1')).toBe(true);
    expect(allowsClaimBy(legacyClaimed, { claimantId: 'inst-1', roleId: 'profile-a' })).toBe(true);
    expect(allowsClaimBy(legacyClaimed, { claimantId: 'inst-2', roleId: 'profile-b' })).toBe(false);
  });

  it('兼容更早旧数据：只有 assigneeId（profile 指名 / 旧实例 id 两种形态）', () => {
    const designated: AssignmentIdentityCarrier = { assigneeId: 'profile-a' };
    expect(assignedRoleId(designated)).toBe('profile-a');
    expect(assignedInstanceId(designated)).toBeNull();
    expect(assignmentMatchesRole(designated, 'profile-a')).toBe(true);
    expect(assignmentMatchesInstance(designated, 'profile-a')).toBe(true);
    expect(hasDesignatedRole(designated)).toBe(true);

    const roleLessClaimed: AssignmentIdentityCarrier = { assigneeId: 'inst-1' };
    expect(assignedRoleId(roleLessClaimed)).toBe('inst-1');
    expect(assignmentMatchesInstance(roleLessClaimed, 'inst-1')).toBe(true);
  });

  it('显式 assigneeInstanceId 为权威：null 时不再把旧 assigneeId 当实例', () => {
    const s = { assigneeId: 'inst-x', assigneeRoleId: 'profile-a', assigneeInstanceId: null };
    expect(assignedInstanceId(s)).toBeNull();
    expect(assignmentMatchesInstance(s, 'inst-x')).toBe(false);
  });

  it('created without instance：assigneeId 只写角色别名，实例字段为 null', () => {
    expect(createAssignmentFields({ assigneeId: 'profile-a' })).toEqual({
      assigneeId: 'profile-a', assigneeRoleId: 'profile-a', assigneeInstanceId: null,
    });
    expect(createAssignmentFields({ assigneeRoleId: 'profile-a', assigneeInstanceId: 'inst-1' })).toEqual({
      assigneeId: 'profile-a', assigneeRoleId: 'profile-a', assigneeInstanceId: 'inst-1',
    });
  });

  it('claim 写角色别名 + 独立实例字段，unclaim 清三字段', () => {
    expect(claimAssignment({ roleId: 'profile-a', instanceId: 'inst-1' })).toEqual({
      assigneeId: 'profile-a', assigneeRoleId: 'profile-a', assigneeInstanceId: 'inst-1',
    });
    expect(claimAssignment({ roleId: null, instanceId: 'inst-1' })).toEqual({
      assigneeId: null, assigneeRoleId: null, assigneeInstanceId: 'inst-1',
    });
    expect(clearedAssignment()).toEqual({ assigneeId: null, assigneeRoleId: null, assigneeInstanceId: null });
  });

  it('update 归一：角色释放连带清实例，角色改写清旧实例，仅改实例保留角色', () => {
    const existing = claimAssignment({ roleId: 'profile-a', instanceId: 'inst-1' });
    expect(updateAssignmentFields(existing, {})).toBeNull();
    expect(updateAssignmentFields(existing, { assigneeId: null })).toEqual(clearedAssignment());
    expect(updateAssignmentFields(existing, { assigneeId: 'profile-b' })).toEqual({
      assigneeId: 'profile-b', assigneeRoleId: 'profile-b', assigneeInstanceId: null,
    });
    expect(updateAssignmentFields(existing, { assigneeInstanceId: 'inst-2' })).toEqual({
      assigneeId: 'profile-a', assigneeRoleId: 'profile-a', assigneeInstanceId: 'inst-2',
    });
    expect(updateAssignmentFields(existing, { assigneeInstanceId: null })).toEqual({
      assigneeId: 'profile-a', assigneeRoleId: 'profile-a', assigneeInstanceId: null,
    });
  });

  it('B6 认领预检只看角色匹配，不因实例字段拒绝', () => {
    const designatedNoInstance = claimAssignment({ roleId: 'profile-a', instanceId: null });
    expect(allowsClaimBy(designatedNoInstance, { claimantId: 'inst-1', roleId: 'profile-a' })).toBe(true);
    expect(allowsClaimBy(designatedNoInstance, { claimantId: 'inst-2', roleId: 'profile-b' })).toBe(false);
    // 同 id 人工 REST 认领保留兼容
    expect(allowsClaimBy(designatedNoInstance, { claimantId: 'profile-a', roleId: null })).toBe(true);
    // 只有实例归属、无角色指名的有效快照不因实例字段拒绝认领（claimable 只看角色匹配）
    const assignedOther = claimAssignment({ roleId: null, instanceId: 'inst-1' });
    expect(allowsClaimBy(assignedOther, { claimantId: 'inst-2', roleId: 'profile-b' })).toBe(true);
    expect(allowsClaimBy({}, { claimantId: 'inst-2', roleId: 'profile-b' })).toBe(true);
  });

  it('批量解析统一取角色候选，失败回退实例候选', () => {
    const resolver = (id: string | null | undefined) => (id === 'inst-1' ? 'profile-a' : id === 'profile-a' ? 'profile-a' : null);
    expect(resolveAssignmentProfile({ assigneeId: 'inst-1', assigneeRoleId: 'profile-a' }, resolver)).toBe('profile-a');
    expect(resolveAssignmentProfile({ assigneeId: 'inst-1' }, resolver)).toBe('profile-a');
    expect(resolveAssignmentProfile({ assigneeId: 'profile-a', assigneeInstanceId: 'inst-1' }, resolver)).toBe('profile-a');
    expect(resolveAssignmentProfile({ assigneeId: 'unknown' }, resolver)).toBeNull();
  });

  it('单 WU 角色解析：profile 直通、旧实例字段反查、未知为 null', async () => {
    const profiles = new Set(['profile-a', 'profile-b']);
    const states = new Map([['inst-1', 'profile-a'], ['inst-orphan', null as string | null]]);
    const lookup = {
      hasProfile: async (id: string) => profiles.has(id),
      getStateRole: async (id: string) => states.get(id) ?? null,
    };
    expect(await resolveAssignmentRoleId({ assigneeId: 'profile-a', assigneeRoleId: 'profile-a' }, lookup)).toBe('profile-a');
    expect(await resolveAssignmentRoleId({ assigneeId: 'inst-1', assigneeRoleId: 'profile-a' }, lookup)).toBe('profile-a');
    expect(await resolveAssignmentRoleId({ assigneeId: 'inst-1' }, lookup)).toBe('profile-a');
    expect(await resolveAssignmentRoleId({ assigneeId: 'profile-a', assigneeInstanceId: 'inst-1' }, lookup)).toBe('profile-a');
    expect(await resolveAssignmentRoleId({ assigneeId: 'unknown' }, lookup)).toBeNull();
    expect(await resolveAssignmentRoleId({ assigneeId: null, assigneeRoleId: null, assigneeInstanceId: 'inst-orphan' }, lookup)).toBeNull();
  });
});
