/**
 * M6-2 角色公平游标（进程内、仅内存、不落盘）。
 *
 * 只有一个逻辑 Shared 池：未指定角色、未指名实例的 unassigned 候选。已被角色指派或实例指名的
 * 候选不进共享池、不受门控限制（仍走 WorkQueue.claimableView 的归属过滤）。
 *
 * 公平规则：活跃角色按最少服务次数（served）获得共同候选可见性——角色 served <= 活跃角色
 * 最小值时可见共同候选；共同候选认领 CAS 成功后调用 recordServed 推进计数，CAS 失败不推进。
 * 同 served 的角色并列可见，最终归属仍由 store CAS 单赢家裁决；一个角色抢占后其 served 上升，
 * 自动让出共同候选给尚未服务/服务更少的角色，避免高产角色持续抢空。
 *
 * 活跃窗口：角色每次 observe 通过 touch 刷新 seenAt；超过 ROLE_FAIRNESS_TTL_MS 未观察的角色
 * 不参与最小值计算（故障/退出角色不会长期卡住其它角色）。进程重启游标清零（可接受）——权威
 * 状态全部来自 RunState / WorkUnit 快照，这里只影响选择顺序与可见性配额，不改任何 WU 字段。
 */
import { assignedInstanceId, hasDesignatedRole, type AssignmentIdentityCarrier } from '../../workunit/index.js';

export const ROLE_FAIRNESS_TTL_MS = 60_000;

interface RoleFairnessEntry {
  served: number;
  lastServedAt: number;
  seenAt: number;
  /** 该角色当前视图里是否有共同（共享）池候选；被频道/排除名单过滤掉的角色不参与配额。 */
  sharedEligible: boolean;
}

export interface RoleFairnessSnapshot {
  readonly served: number;
  readonly lastServedAt: number;
  readonly seenAt: number;
}

/** 共同（共享）池候选判定：既没有角色指派、也没有实例指名。 */
export function isSharedPoolCandidate(candidate: AssignmentIdentityCarrier): boolean {
  return !hasDesignatedRole(candidate) && assignedInstanceId(candidate) === null;
}

export class RoleFairnessCursor {
  private readonly roles = new Map<string, RoleFairnessEntry>();

  /** 角色本轮观察登记/续活；过期条目按 TTL 清理。sharedEligible 表示过滤后仍有共同候选。 */
  touch(roleId: string, now: number = Date.now(), sharedEligible: boolean = true): void {
    this.prune(now);
    const existing = this.roles.get(roleId);
    if (existing) {
      existing.seenAt = now;
      existing.sharedEligible = sharedEligible;
      return;
    }
    this.roles.set(roleId, { served: 0, lastServedAt: 0, seenAt: now, sharedEligible });
  }

  /** 该角色当前是否允许看见/竞争共同候选。没有共同候选的角色不参与最小值、也不会卡住别人。 */
  canServeShared(roleId: string, now: number = Date.now()): boolean {
    const entry = this.roles.get(roleId);
    if (!entry) return true;
    this.prune(now);
    const active = this.roles.get(roleId);
    if (!active || !active.sharedEligible) return true;
    let min = Number.POSITIVE_INFINITY;
    for (const candidate of this.roles.values()) {
      if (candidate.sharedEligible && candidate.served < min) min = candidate.served;
    }
    if (!Number.isFinite(min)) return true;
    return active.served <= min;
  }

  /** 共同候选 CAS 成功后推进服务计数；失败路径不得调用。 */
  recordServed(roleId: string, now: number = Date.now()): void {
    const entry = this.roles.get(roleId);
    if (entry) {
      entry.served += 1;
      entry.lastServedAt = now;
      entry.seenAt = now;
      return;
    }
    this.roles.set(roleId, { served: 1, lastServedAt: now, seenAt: now, sharedEligible: true });
  }

  /** 测试/重启诊断：当前进程内游标快照。 */
  snapshot(roleId: string): RoleFairnessSnapshot | null {
    const entry = this.roles.get(roleId);
    return entry ? { ...entry } : null;
  }

  reset(): void {
    this.roles.clear();
  }

  private prune(now: number): void {
    for (const [roleId, entry] of this.roles) {
      if (now - entry.seenAt > ROLE_FAIRNESS_TTL_MS) this.roles.delete(roleId);
    }
  }
}
