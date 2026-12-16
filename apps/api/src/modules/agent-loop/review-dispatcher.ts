/**
 * ReviewDispatcher - AC-4.1 ~ AC-4.5: 状态机驱动的 review 系统代派
 *
 * 订阅 workunit.status_changed：
 *   路径 A：父 WU -> in_review -> 创建 review 子 WU（未指派，走 claim 涌现；绕过 DelegationGate）
 *   路径 B：子 WU（type=review）-> done -> 解析 metadata.reviewReport -> 父 WU reviewPassed/reviewRejected
 *     （reviewReport 由评审方的 AgentLoop 在子 WU complete 时解析 REVIEW_RESULT 写入；
 *       缺失/无法解析 -> 不默认拒绝，频道发系统消息转人工，父 WU 保持 in_review）
 *
 * F4 reviewer 解锚（2026-07-28 分析文档，决策 5）：
 *   不再按 description 含 'reviewer' 找具名角色（字符串锚点已废除）——评审子 WU
 *   assigneeId=null 未指派，任何频道成员可认领；metadata.excludeAssignee=实现者 profile id
 *   保证"不许自己审自己"（agent-loop observe 过滤）。频道内除实现者外无其他 active 成员时
 *   自评兜底：不加排除、metadata.selfReview=true、频道发系统消息提醒人工复核。
 *
 * 设计决策（design.md §1.2）：
 *   D5: 状态机驱动，不走 agent DELEGATE 协议
 *   D6: 绕过 DelegationGate（系统代派不是 agent 主动 DELEGATE）
 *   D7: 旧 reviewAgent.review() 已删除（2026-07-28，逾期收尾）；review.service/review-report
 *   （/review/diff 管理端点链路）已于 2026-08-06 整体删除——端点零真实调用方
 */

import { randomUUID } from 'node:crypto';
import { eventBus, deriveDisplayState, createSettledTracker, type FileStore } from '@dommaker/studio-shared';
import { parseChannels } from '../../core/persistence/string-array-codec.js';
import { agentProfileReadPort, agentStateReadPort, type AgentProfileData } from '../agents/index.js';
import {
  WorkUnitService,
  EffectService,
  assignedRoleId,
  resolveAssignmentRoleId,
  snapshotToData,
  workUnitSnapshotReader,
  type EffectHandlerContext,
  type EffectRecord,
  type WorkUnitData,
  type WorkUnitMetadata,
  type AssignmentIdentityCarrier,
  type WorkUnitSnapshot,
} from '../workunit/index.js';
import { MANUAL_GATE_TYPES } from '../workunit/index.js';
import { postWuSystemMessage } from '../workunit/index.js';
import { currentWorktree, parseSnapshotMetadata, clearSessionBookkeeping, parseWuMetadata } from '../workunit/index.js';
import { channelConfigReadPort, resolveOrNotice } from '../channels/index.js';
import { dispatchMonitorAlerts } from '../ops/index.js';
import { isSystemRole } from '../../core/system-role.js';
import { REVIEW_RESULT_CONTRACT, type ParsedReviewReport } from './review-contract.js';
import { getStore } from '../../core/store.js';
import { logger } from '@dommaker/studio-shared/node';

/**
 * P7（2026-09-16 perf 实测）：自动评审总开关，默认开。无凭证/fake-provider 环境
 * 置 `STUDIO_AUTO_REVIEW=false` 停建评审子 WU——否则子单被真实 CLI 角色认领空转
 * （无凭证 exit 1 ×3 → blocked + 频道刷屏「执行失败」）。
 * 闸事件、对账与启动恢复的自动路径；人工补派 dispatchReviewNow 不闸（人显式发起）。
 */
function autoReviewEnabled(): boolean {
  return process.env.STUDIO_AUTO_REVIEW !== 'false';
}

/** #707：Effect 的持久重试间隔；最多三次，进程重启后由磁盘恢复续跑。 */
export const REVIEW_DISPATCH_RETRY_DELAY_MS = 30_000;

export class ReviewDispatcher {
  private subscribed = false;
  /** #228 测试可观测性（纯增量）：在途事件链登记，见 waitForSettled */
  private readonly settled = createSettledTracker();
  /** 同 WU 只挂一次重试（防事件风暴叠加定时器） */
  private readonly pendingDispatchRetries = new Set<string>();

  private readonly effects: EffectService;

  constructor(
    private fileStore: FileStore,
    private workUnitService: WorkUnitService,
    private pmoReview?: { recoverEffects(): Promise<unknown> },
  ) {
    this.effects = new EffectService();
  }

  private async recoverPmoReviewEffects(): Promise<void> {
    const service = this.pmoReview
      ?? (await import('../pmo/index.js')).getCandidateReviewService(this.fileStore);
    await service.recoverEffects();
  }

  /** 订阅只负责即时唤醒；启动恢复直接读取持久 Effect。幂等。 */
  subscribeToEvents(): void {
    if (this.subscribed) return;
    this.subscribed = true;

    eventBus.subscribe('workunit.status_changed', (payload: { workunit: WorkUnitData }) => {
      this.settled.track(this.handleStatusChanged(payload.workunit));
    });
    this.settled.track(this.recoverEffects());
  }

  private async handleStatusChanged(wu: WorkUnitData): Promise<void> {
    // 路径 A：父 WU 进入 in_review -> 尝试创建 review 子 WU
    // （跳过 type='review'：review 子 WU 不需要再被 review；
    //   跳过 MANUAL_GATE_TYPES（analysis 分析结论 / #108 decision/spec / #471 plan 一脉会话
    //   规划单）：人工验收类工单，验收闸 = 人工确认（F6 l3），diff-only 契约
    //   对非代码产物恒 needs-info 转人工纯噪声；接力提示与派工见 pmo/analysis-handoff.ts）
    const merge = parseWuMetadata(wu.metadata);
    const hasMergeDelivery = merge.mergeIntent !== undefined || merge.mergeReceipt !== undefined;
    if (wu.status === 'in_review' && !hasMergeDelivery && wu.type !== 'review' && !MANUAL_GATE_TYPES.has(wu.type)) {
      await this.handleParentInReview(wu).catch(err => {
        logger.warn('[ReviewDispatcher] handleParentInReview failed', { wuId: wu.id, error: String(err) });
      });
    }
    // 路径 B：普通评审回写父 WU；#720 整体评审只走自己的持久结果 Effect。
    if (wu.status === 'done' && wu.type === 'review' && wu.parentId) {
      if (parseWuMetadata(wu.metadata).pmoCandidateReview) {
        await this.recoverPmoReviewEffects().catch(err =>
          logger.warn('[ReviewDispatcher] PMO candidate result recovery failed', { childId: wu.id, error: String(err) }),
        );
      } else {
        await this.handleReviewChildDone(wu).catch(err =>
          logger.warn('[ReviewDispatcher] handleReviewChildDone failed', { childId: wu.id, error: String(err) }),
        );
      }
    }
  }

  /**
   * 等待本实例已触发的全部事件链落定（测试用确定性信号，替代盲等）。
   * publish 在 transitionStatus await 链内同步发射（eventBus emit 同步），故
   * await transitionStatus 返回时在途链必已登记，await 本方法即等到链路真正完成。
   * （事件订阅是 fire-and-forget，全量负载下盲等会吃不满链路落盘——#228 F4
   * 自评兜底频道提醒曾因此近确定性红。实现经 studio-shared createSettledTracker。）
   */
  async waitForSettled(): Promise<void> {
    await this.settled.waitForSettled();
  }

  /** 频道 active 成员（不含 studio）；members 未回填（历史频道）返回 null = 成员未知 */
  private async getChannelActiveMembers(channelId: string): Promise<AgentProfileData[] | null> {
    const channel = await (await channelConfigReadPort()).get(channelId);
    // P0 修复：安全解析 members —— 损坏 JSON / 非数组 / 双重编码一律按无成员处理
    const memberIds = parseChannels(channel?.members);
    if (memberIds.length === 0) return null;

    const allProfiles = await (await agentProfileReadPort()).list({ status: 'active' });
    return allProfiles.filter(p => memberIds.includes(p.id) && !isSystemRole(p));
  }

  /**
   * assigneeId 有两种形态——指名未认领时是 profile id，
   * 已认领后被 claim 改写为 instance id（instance.state.roleId 才是 profile id）。
   * 排除约束/台账归属必须落在 profile id 上（agent-loop observe 按 this.role.id 比对）。
   * 单 WU 变体（按 id 点查 getProfile → getState）；批量场景用
   * workunit/assignee-resolver.ts 的 buildAssigneeProfileResolver（一次建 map，
   * 同语义、map-first，仅当某 id 同时为 profile id 与 instance id 时顺序不同——实际不存在）。
   */
  private async resolveProfileId(carrier: AssignmentIdentityCarrier): Promise<string | null> {
    return resolveAssignmentRoleId(carrier, {
      hasProfile: async id => Boolean(await (await agentProfileReadPort()).get(id)),
      getStateRole: async id => (await (await agentStateReadPort()).get(id).catch(() => null))?.roleId ?? null,
    });
  }

  /** 持久重试到点唤醒；进程丢失定时器后由启动恢复接管。 */
  private scheduleEffectRetry(workUnitId: string, effectId: string, nextAttemptAt?: string): void {
    if (this.pendingDispatchRetries.has(effectId)) return;
    this.pendingDispatchRetries.add(effectId);
    const delay = Math.max(0, (nextAttemptAt ? Date.parse(nextAttemptAt) : Date.now()) - Date.now());
    const timer = setTimeout(() => {
      this.pendingDispatchRetries.delete(effectId);
      this.settled.track(this.runEffect(workUnitId, effectId).catch(err =>
        logger.warn('[ReviewDispatcher] persistent effect retry failed', { workUnitId, effectId, error: String(err) }),
      ));
    }, delay);
    timer.unref?.();
  }

  private async ensureAutomaticEffect(parent: WorkUnitData) {
    const projection = await this.effects.getProjection(parent.id);
    const existing = projection.effects.filter(effect => effect.kind === 'review-dispatch').at(-1);
    if (existing) return existing;
    return this.effects.enqueue(parent.id, {
      kind: 'review-dispatch',
      idempotencyKey: `review-dispatch:${parent.id}:${parent.updatedAt.toISOString()}`,
      trigger: 'automatic',
    });
  }

  private async notifyRecovered(parent: WorkUnitData, childId: string): Promise<void> {
    await postWuSystemMessage(
      parent,
      `任务「${parent.scope.slice(0, 50)}」评审派单断链已恢复（#${childId.slice(0, 8)}）`,
      { fileStore: this.fileStore },
    ).catch(error => logger.warn('[ReviewDispatcher] Post recovery notice failed (non-blocking)', {
      parentId: parent.id, childId, error: String(error),
    }));
  }

  private async performReviewEffect(
    context: EffectHandlerContext,
    opts: { silent?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const { effect, recovery } = context;
    const parent = snapshotToData(context.workUnit);
    const snapshots = await (await workUnitSnapshotReader()).list();
    const existing = snapshots.find(snapshot => snapshot.parentId === parent.id && snapshot.type === 'review'
      && parseSnapshotMetadata(snapshot).effectId === effect.id);
    if (existing) {
      if (recovery) await this.notifyRecovered(parent, existing.id);
      return { reviewWorkUnitId: existing.id, duplicatePrevented: true };
    }

    const child = await this.createReviewChildFor(parent, { silent: recovery || opts.silent, effectId: effect.id });
    if (child) {
      if (recovery) await this.notifyRecovered(parent, child.id);
      return { reviewWorkUnitId: child.id };
    }

    // 并发人工请求保留原有拒绝语义；自动恢复则可认养旧链路的在途子单。
    if (effect.trigger === 'manual' && !recovery) {
      throw new Error('Review child already in flight — 已有未完结的评审子 WU');
    }
    // createGuarded 拒绝后复读：同 Effect 已建单或旧链路的在途子单都可认养，绝不补建第二个。
    const latest = await (await workUnitSnapshotReader()).list();
    const adopted = latest.find(snapshot => snapshot.parentId === parent.id && snapshot.type === 'review'
      && (parseSnapshotMetadata(snapshot).effectId === effect.id
        || (snapshot.status !== 'done' && snapshot.status !== 'closed')));
    if (adopted) {
      if (recovery) await this.notifyRecovered(parent, adopted.id);
      return { reviewWorkUnitId: adopted.id, duplicatePrevented: true };
    }
    throw new Error('Review child creation guard rejected without an existing child');
  }

  private alertPermanentFailure(effect: EffectRecord): void {
    dispatchMonitorAlerts([{
      source: 'review_redispatch',
      level: 'critical',
      subject: effect.id,
      relatedTaskIds: [effect.workUnitId],
      message: `评审派单 Effect ${effect.id} 已连续 ${effect.attempts} 次失败并停止重试，请人工介入；${effect.lastError ?? ''}`,
    }]);
  }

  private async runEffect(
    workUnitId: string,
    effectId: string,
    opts: { silent?: boolean; throwOnError?: boolean } = {},
  ): Promise<WorkUnitData | null> {
    const [parent, before] = await Promise.all([
      this.workUnitService.getById(workUnitId),
      this.effects.getProjection(workUnitId),
    ]);
    const effect = before.effects.find(item => item.id === effectId);
    if (!parent || !effect) return null;
    if (effect.trigger === 'automatic' && parent.status !== 'in_review') {
      await this.effects.cancel(workUnitId, effectId, `Parent WorkUnit left in_review: ${parent.status}`);
      return null;
    }
    const executed = await this.effects.execute(workUnitId, effectId, context => this.performReviewEffect(context, opts));
    if (executed?.status === 'queued') this.scheduleEffectRetry(workUnitId, effectId, executed.nextAttemptAt);
    if (executed?.status === 'failed' && effect.status !== 'failed' && !opts.throwOnError) {
      this.alertPermanentFailure(executed);
    }
    if (opts.throwOnError && (executed?.status === 'queued' || executed?.status === 'failed')
      && executed.attempts > effect.attempts) {
      throw new Error(executed.lastError ?? 'Review dispatch effect failed');
    }
    if (executed?.status !== 'succeeded') return null;
    const projection = await this.effects.getProjection(workUnitId);
    const receipt = projection.receipts.filter(item => item.effectId === effectId && item.outcome === 'succeeded').at(-1);
    const childId = receipt?.result?.reviewWorkUnitId;
    return typeof childId === 'string' ? this.workUnitService.getById(childId) : null;
  }

  /** 进程启动恢复入口：不依赖 EventBus 是否收到过状态事件。 */
  async recoverEffects() {
    const snapshots = await (await workUnitSnapshotReader()).list();
    for (const snapshot of snapshots) {
      if (snapshot.status === 'in_review') continue;
      for (const effect of snapshot.effects ?? []) {
        if (effect.kind === 'review-dispatch' && effect.trigger === 'automatic' && effect.status === 'queued') {
          await this.effects.cancel(snapshot.id, effect.id, `Parent WorkUnit left in_review: ${snapshot.status}`);
        }
      }
    }
    const result = await this.effects.recover(context => this.performReviewEffect(context), {
      include: (snapshot, effect) => effect.kind === 'review-dispatch'
        && (effect.trigger === 'manual' || (autoReviewEnabled() && snapshot.status === 'in_review')),
    });
    // recover 不执行未到期的意图，但必须重建其进程内唤醒定时器。
    const latest = await (await workUnitSnapshotReader()).list();
    for (const snapshot of latest) {
      const before = snapshots.find(item => item.id === snapshot.id);
      for (const effect of snapshot.effects ?? []) {
        if (effect.kind !== 'review-dispatch') continue;
        const previous = before?.effects?.find(item => item.id === effect.id);
        if (effect.status === 'failed' && previous?.status !== 'failed') {
          this.alertPermanentFailure(effect);
        }
        if (effect.status !== 'queued') continue;
        if (effect.trigger === 'manual' || (autoReviewEnabled() && snapshot.status === 'in_review')) {
          this.scheduleEffectRetry(snapshot.id, effect.id, effect.nextAttemptAt);
        }
      }
    }
    await this.recoverPmoReviewEffects();
    return result;
  }

  /** 父 WU 进入 in_review 后执行同事务已落盘的派单意图。 */
  private async handleParentInReview(parent: WorkUnitData): Promise<void> {
    if (!parent.channelId || !autoReviewEnabled()) return;
    const effect = await this.ensureAutomaticEffect(parent);
    await this.runEffect(parent.id, effect.id);
  }

  /** 对账只唤醒持久 Effect；成功与重试次数由 Effect/Receipt 投影提供。 */
  async redispatchReview(parent: WorkUnitData): Promise<WorkUnitData | null> {
    if (!parent.channelId) return null;
    const merge = parseWuMetadata(parent.metadata);
    if (merge.mergeIntent !== undefined || merge.mergeReceipt !== undefined) return null;
    if (!autoReviewEnabled()) return null;
    const effect = await this.ensureAutomaticEffect(parent);
    return this.runEffect(parent.id, effect.id, { silent: true, throwOnError: true });
  }

  /** 同父唯一性守卫（createGuarded 的锁内 guard + dispatchReviewNow 的友好预检共用） */
  private hasNoUnfinishedReviewChild(parentId: string): (snapshots: WorkUnitSnapshot[]) => boolean {
    return snapshots => !snapshots.some(s =>
      s.parentId === parentId
      && s.type === 'review'
      && s.status !== 'done'
      && s.status !== 'closed',
    );
  }

  /** 同父唯一性：已有未完结 review 子 WU（锁外预检——友好报错用；原子保证在锁内 guard） */
  private async hasUnfinishedReviewChild(parentId: string): Promise<boolean> {
    const snapshots = await (await workUnitSnapshotReader()).list();
    return !this.hasNoUnfinishedReviewChild(parentId)(snapshots);
  }

  /**
   * 建评审子 WU + 自评兜底频道提醒（路径 A 事件链与 F6-c 人工补派共用）。
   * F4: 评审子 WU 未指派走涌现；排除实现者（决策 5 衔接顺序）：
   * 成员已知且除实现者外无他人 → 自评兜底（不加排除 + selfReview 标记 + 频道提醒）；
   * 成员未知（历史频道未回填 members）同样保守处理为自评兜底。
   * #466: 频道路由表 review 档优先于涌现——配置了且路由角色可用且非实现者时
   * 指名评审（assigneeId 硬约束，D4 的「换 provider 审」由 role.provider 自然承载）；
   * 路由角色=实现者（评审独立性不允许自评指名）/ inactive / 已移出频道 →
   * 回池涌现（现状涌现 + excludeAssignee 语义不变）+ 频道出声提醒。
   * #170（决策 #65-2）：建单走 createGuarded 锁内 check-then-create——
   * 并发下另一实例已抢建时返回 null（调用方按「已在途」处理）。
   * #523（#516 决议①）：建单成功即在父 WU 线程出声「已派评审」——建单与出声同一动作，
   * 消除 happy path 静默段；认领播报照旧不合并（一条说「活派了」，一条说「人接了」）。
   * opts.silent：对账重跑路径压掉本条，由调用方发「断链已自愈」，避免双发。
   */
  private async createReviewChildFor(parent: WorkUnitData, opts?: { silent?: boolean; effectId?: string }): Promise<WorkUnitData | null> {
    const members = await this.getChannelActiveMembers(parent.channelId!);
    const implementerId = await this.resolveProfileId(parent);

    // #466: 解析 review 档路由（不可用/指到实现者 → 回池涌现 + 提醒）
    let pinnedReviewer: string | null = null;
    // #477：解析 + fallback 判定 + 文案收口到 resolveOrNotice；
    // 「路由角色=实现者」专属文案为本点差异，留调用侧
    const { resolution: routing, notice: fallbackNotice } = await resolveOrNotice(this.fileStore, parent.channelId!, 'review');
    let routingNotice: string | null = null;
    if (routing.profileId) {
      if (routing.profileId === implementerId) {
        routingNotice = `工单路由提醒：本频道「评审」阶段路由到 @${routing.profileName ?? routing.profileId}，但其正是本单实现者（不许自己审自己），本单已回池涌现——请到频道设置调整路由表`;
      } else {
        pinnedReviewer = routing.profileId;
      }
    } else {
      routingNotice = fallbackNotice;
    }

    const eligible = members?.filter(p => p.id !== implementerId) ?? null;
    const selfReview = !pinnedReviewer && (!eligible || eligible.length === 0);

    const child = await this.createReviewWorkUnit(parent, {
      excludeAssignee: selfReview || pinnedReviewer ? null : implementerId,
      selfReview,
      assigneeId: pinnedReviewer,
      effectId: opts?.effectId,
    });
    if (!child) return null; // 并发抢建被锁内 guard 拦截

    if (!opts?.silent) {
      // #523（#516 决议①）：派评审出声——非里程碑、不带 atHuman（正常推进告知，不催人）
      await postWuSystemMessage(
        parent,
        `任务「${(parent.scope ?? '').slice(0, 50)}」已派评审（#${child.id.slice(0, 8)}）`,
        { fileStore: this.fileStore },
      ).catch(err =>
        logger.warn('[ReviewDispatcher] Post dispatch notice failed (non-blocking)', {
          parentId: parent.id, error: String(err),
        })
      );
    }

    if (routingNotice) {
      await this.postSystemMessage(parent, routingNotice).catch(err =>
        logger.warn('[ReviewDispatcher] Post routing fallback notice failed (non-blocking)', {
          parentId: parent.id, error: String(err),
        })
      );
    }

    if (selfReview) {
      // 决策 5：提醒是给人看的（建议人工复核/加成员），自评是保流转的——二者不冲突
      await this.postSystemMessage(
        parent,
        `任务「${(parent.scope ?? '').slice(0, 50)}」已进入评审（#${child.id.slice(0, 8)}）：频道内无其他可评审成员，未排除实现者，可能由实现者自评——建议人工复核或为频道添加成员`,
      ).catch(err =>
        logger.warn('[ReviewDispatcher] Post self-review notice failed (non-blocking)', {
          parentId: parent.id, error: String(err),
        })
      );
    }

    return child;
  }

  /**
   * F6-c（断点 3）：人工补派评审（POST /api/v1/workunits/:id/dispatch-review 的服务层，同步调用）。
   * 复用路径 A 的建单逻辑（excludeAssignee/自评兜底/同父唯一性不变）。守卫：
   *   type=review/analysis → 拒绝（设计如此：review 不再被评审；analysis 验收闸是人工 L3）；
   *   type=decision/spec（#108）→ 拒绝（人工验收类工单，同 analysis 先例）；
   *   status 不在 in_review/done → 拒绝（active/blocked 等应先走正常收口）；
   *   deriveDisplayState 判定 l2 已达成 → 拒绝（无需补派；rejected 留痕不算达成，允许重派）；
   *   无频道 → 拒绝（评审子 WU 经频道涌现认领，无频道必卡死）；
   *   已有未完结评审子 WU → 拒绝（同父唯一性）。
   * 返回新建的 review 子 WU。
   */
  async dispatchReviewNow(parentWuId: string): Promise<WorkUnitData> {
    const parent = await this.workUnitService.getById(parentWuId);
    if (!parent) throw new Error(`WorkUnit ${parentWuId} not found`);
    if (parent.type === 'review' || MANUAL_GATE_TYPES.has(parent.type)) {
      throw new Error(`WorkUnit type ${parent.type} is not reviewable (review 不再被评审；analysis/decision/spec/plan 验收闸是人工 L3)`);
    }
    if (parent.status !== 'in_review' && parent.status !== 'done') {
      throw new Error(`Cannot dispatch review: current status is ${parent.status}, expected in_review/done`);
    }
    const merge = parseWuMetadata(parent.metadata);
    if (parent.status === 'in_review' && (merge.mergeIntent !== undefined || merge.mergeReceipt !== undefined)) {
      throw new Error('Cannot dispatch review while merge delivery is in review');
    }
    if (deriveDisplayState({ status: parent.status, metadata: parent.metadata }).evidence.l2) {
      throw new Error('L2 review evidence already present — 无需补派');
    }
    if (!parent.channelId) {
      throw new Error('WorkUnit has no channel — 评审子 WU 无法经频道涌现认领');
    }
    if (await this.hasUnfinishedReviewChild(parent.id)) {
      throw new Error('Review child already in flight — 已有未完结的评审子 WU');
    }

    const effect = await this.effects.enqueue(parent.id, {
      kind: 'review-dispatch',
      idempotencyKey: `review-dispatch:${parent.id}:manual:${randomUUID()}`,
      trigger: 'manual',
    });
    const child = await this.runEffect(parent.id, effect.id);
    if (!child) {
      throw new Error('Review child already in flight — 已有未完结的评审子 WU');
    }
    logger.info('[ReviewDispatcher] Review re-dispatched manually', { parentId: parent.id, childId: child.id, parentStatus: parent.status });
    return child;
  }

  /** 创建 review 子 WU（默认未指派走 claim 涌现；#466 路由指名时带 assigneeId；绕过 DelegationGate，design.md D6）。
   *  #170（决策 #65-2）：hasUnfinishedReviewChild 检查 + create 收进同一把 workunits flock
   *  （createGuarded 锁内 check-then-create，照抄 claimWorkUnit 锁内复查模式）——
   *  并发/多实例下不重复建单。guard 拒绝返回 null。 */
  private async createReviewWorkUnit(
    parent: WorkUnitData,
    opts: { excludeAssignee: string | null; selfReview: boolean; assigneeId?: string | null; effectId?: string },
  ): Promise<WorkUnitData | null> {
    const parentMeta = parseWuMetadata(parent.metadata);
    const parentCollab = parentMeta.collab ?? {
      rootId: parent.id,
      depth: 0,
      chain: [],
      delegationCount: 0,
    };

    const childMetaRaw: WorkUnitMetadata = {
      ...parentMeta,
      collab: {
        rootId: parentCollab.rootId,
        depth: parentCollab.depth + 1,
        // 评审人未知（涌现认领），chain 不含评审者；认领后由 loop 侧谱系自证
        chain: [...parentCollab.chain],
        delegatedBy: { profileId: assignedRoleId(parent) ?? '', workUnitId: parent.id },
        delegationCount: 0,
      },
      ...(opts.excludeAssignee ? { excludeAssignee: opts.excludeAssignee } : {}),
      ...(opts.selfReview ? { selfReview: true } : {}),
      ...(opts.effectId ? { effectId: opts.effectId } : {}),
      // R3: 评审输入契约落档（审计用——台账可追溯本评审的输入形态）
      reviewInput: { mode: 'diff-only', skill: 'code-review' },
    };

    // 会话/执行簿记绝不继承到子 WU：19 字段权威清单与 2026-07-30 事故实录已收敛到
    // workunit/wu-metadata.ts 的 clearSessionBookkeeping（返回浅拷贝，不改 childMetaRaw）——
    // 包含 Claude sessionId 与其他 provider 的 cliSessionId；新增簿记字段必须同步清单与测试
    const childMeta = clearSessionBookkeeping(childMetaRaw);

    // M3 评审输出契约（正本在 review-contract.ts REVIEW_RESULT_CONTRACT，scope 与
    // 解析器共用同一份）：输出最后一行且仅此一行严格 JSON，verdict 只认三值。
    // 独立性保障：只给代码差异，不给实现叙述当判断依据（父 scope 仅作背景定位）；
    // 上下文失效（diff 取不到/变更无法定位）→ verdict=needs-info 结构化转人工。
    // 行缺失 / JSON 损坏 / verdict 非法 → parseReviewReport 返回 null → ReviewDispatcher
    // 转人工（不猜不硬判、不按关键词兜底）。
    const parentWorktreeBase = currentWorktree(parent).worktreeBaseBranch;
    const baseBranch = typeof parentWorktreeBase === 'string' && parentWorktreeBase.length > 0
      ? parentWorktreeBase
      : null;
    const diffHint = baseBranch
      ? `git log ${baseBranch}..HEAD --oneline 看提交清单，git diff ${baseBranch}...HEAD 看全部变更`
      : 'git log 看提交清单，git diff 看全部变更（先确认相对哪个基线分支）';
    const scope = `审查代码变更（diff-only 输入契约）+code-review

你只审查代码差异本身——实现者的任务描述仅作背景定位，不作为通过依据。
1. 在工作区执行 ${diffHint}；
2. 按 code-review skill 的标准逐文件审查差异；
3. 上下文失效（diff 取不到/仓库状态异常/变更无法定位）时不要猜测——verdict 报 "needs-info" 转人工；
4. 背景（仅供定位）：${parent.scope?.slice(0, 200) ?? ''}

完成审查后，必须在输出的最后一行且仅此一行给出严格 JSON 结构化结论（verdict 只认 "pass"/"reject"/"needs-info" 三值之一）：
${REVIEW_RESULT_CONTRACT}
（pass=通过 / reject=打回返工 / needs-info=上下文不足转人工；summary 与 issues 可省略；issues 元素 severity 只认 "error"|"warn"|"info"、message 必填。）
该行缺失、JSON 损坏或 verdict 非法时一律转人工评审——系统不按输出里的关键词猜测结论。`;

    const child = await this.workUnitService.createGuarded({
      type: 'review',
      // P0 修复（reviewReport 回传断链）：scope 写入 REVIEW_RESULT 输出约定 ——
      // 评审方 AgentLoop complete 时据此解析结构化结论写入 metadata.reviewReport
      scope,
      // F4: 默认未指派 —— 任何频道成员可认领（排除实现者由 metadata.excludeAssignee 约束）；
      // #466: 频道路由 review 档命中时指名评审角色（assigneeId 硬约束）
      assigneeId: opts.assigneeId ?? undefined,
      status: 'unassigned',
      channelId: parent.channelId,
      parentId: parent.id,
      // #700：REQ 是 WU 一等列；metadata.reqId 仅作 legacy 数据回退。
      reqId: parent.reqId ?? (typeof parentMeta.reqId === 'string' ? parentMeta.reqId : null),
      metadata: childMeta,
    }, this.hasNoUnfinishedReviewChild(parent.id));

    if (!child) {
      // 锁内 guard 拦截：并发下另一实例/事件链已抢建（同父唯一性）
      logger.info('[ReviewDispatcher] Review child creation skipped (concurrent creation won the lock)', { parentId: parent.id });
      return null;
    }

    logger.info('[ReviewDispatcher] Created review child WU', {
      parentId: parent.id,
      childId: child.id,
      assigneeId: opts.assigneeId ?? null,
      excludeAssignee: opts.excludeAssignee,
      selfReview: opts.selfReview,
    });

    return child;
  }

  /** 子 WU done 时的处理：解析 reviewReport -> 父 WU reviewPassed/reviewRejected */
  private async handleReviewChildDone(child: WorkUnitData): Promise<void> {
    const parent = await this.workUnitService.getById(child.parentId!);
    if (!parent) return;
    // F6-c（断点 3）：父 status==='in_review' 正常收口（现状）；
    // 父已被人工直推 done 且 l2 缺失（approved 口径）→ 走 reviewPassed 的幂等补写把迟到结论落账；
    // 其余情况（done 已有 l2 / active 等）仍跳过。
    const parentDoneMissingL2 = parent.status === 'done'
      && !deriveDisplayState({ status: parent.status, metadata: parent.metadata }).evidence.l2;
    if (parent.status !== 'in_review' && !parentDoneMissingL2) return; // 父已被手动处理 -> 跳过

    const childMeta = parseWuMetadata(child.metadata);
    // 落档形状由 review-contract.ts 定义（与 WorkUnitMetadata.reviewReport 结构一致）
    const report = childMeta.reviewReport as ParsedReviewReport | undefined;

    if (!report) {
      // 父已 done：无可补写的结论，静默跳过（转人工提醒对一个已收口的 WU 是纯噪声）
      if (parent.status !== 'in_review') {
        logger.warn('[ReviewDispatcher] Review child done without reviewReport; parent already done — 跳过', {
          childId: child.id,
          parentId: parent.id,
        });
        return;
      }
      // P0 修复：reviewer 输出无法解析 → 不再默认 reviewRejected（误杀）。
      // 父 WU 保持 in_review 不动，频道发系统消息转人工裁决。
      logger.warn('[ReviewDispatcher] Review child done without parseable reviewReport — 转人工', {
        childId: child.id,
        parentId: parent.id,
      });
      await this.postSystemMessage(
        parent,
        `任务「${(parent.scope ?? '').slice(0, 50)}」的审查结论无法解析（reviewer 未输出 REVIEW_RESULT），已转人工评审，请人工处理`,
      );
      return;
    }

    // M3：needs-info 是结构化转人工语义（评审上下文不足），不是 reject 打回——
    // 父 WU 保持 in_review 等人工补充上下文或自行裁决，不走 reviewRejected 返工。
    if (report.verdict === 'needs-info') {
      const reason = typeof report.reason === 'string' && report.reason
        ? report.reason
        : '评审者未给出结论摘要';
      logger.warn('[ReviewDispatcher] Review child reported needs-info — 转人工', {
        childId: child.id,
        parentId: parent.id,
      });
      await this.postSystemMessage(
        parent,
        `任务「${(parent.scope ?? '').slice(0, 50)}」的审查结论为 needs-info（${reason.slice(0, 200)}）：评审上下文不足，已转人工评审，请人工处理`,
      );
      return;
    }

    // F6（决策 1）：评审结论同时落父 WU 台账 l2——by 取评审者 profile id，
    // selfReview 透传子 WU 标记（人类待办/指标据此捞自评），ref 指回评审子 WU。
    const reviewerProfileId = await this.resolveProfileId(child);
    const attestation = {
      by: reviewerProfileId ?? assignedRoleId(child) ?? child.id,
      kind: 'agent-review' as const,
      ...(childMeta.selfReview === true ? { selfReview: true } : {}),
      ref: child.id,
      ...(typeof report.reason === 'string' ? { summary: report.reason.slice(0, 200) } : {}),
    };

    if (report.approved) {
      // 父 in_review → 正常 reviewPassed 收口；父 done 缺 l2 → F6-c 幂等补写 l2（不动状态）
      await this.workUnitService.reviewPassed(parent.id, attestation);
    } else {
      // 父已 done：迟到的 reject 不打回人工已收口的 WU（验收权只在人，A2A §4.4），
      // 频道发系统消息请人工复核；l2 保持缺失，可由 dispatch-review 重派或人工处置
      if (parent.status === 'done') {
        const reason = report.reason
          ?? report.issues?.filter(i => i.severity === 'error').map(i => i.message).join('; ')
          ?? 'reviewer 拒绝';
        logger.warn('[ReviewDispatcher] Late review rejected but parent already done — 转人工复核', {
          childId: child.id,
          parentId: parent.id,
        });
        await this.postSystemMessage(
          parent,
          `任务「${(parent.scope ?? '').slice(0, 50)}」的迟到审查结论为 reject（${reason.slice(0, 200)}），但任务已由人工收口 done，请人工复核是否需要返工`,
        );
        return;
      }
      const reason = report.reason
        ?? report.issues?.filter(i => i.severity === 'error').map(i => i.message).join('; ')
        ?? 'reviewer 拒绝';
      await this.workUnitService.reviewRejected(parent.id, reason, attestation);
      // 打回出声：返工里程碑告知频道（非里程碑的「已派评审」出声只能覆盖派单瞬间）
      await this.postSystemMessage(
        parent,
        `任务「${(parent.scope ?? '').slice(0, 50)}」评审未通过：${reason.slice(0, 200)}，已退回返工`,
      ).catch(err =>
        logger.warn('[ReviewDispatcher] Post review-rejected notice failed (non-blocking)', {
          parentId: parent.id, error: String(err),
        })
      );
    }
  }

  /**
   * 向父 WU 所在频道发系统消息（转人工通知；经 wu-messenger 统一出口：eventBus + SSE）。
   * 2026-07 PMO-flow UX（§6-3）：评审结果类转人工里程碑 —— meta 带 pmoId（可解析时）+ atHuman
   * （NotificationBell 监听 meta.atHuman 的 SSE 消息，pmoId 供跳转 PMO 详情）。
   */
  private async postSystemMessage(parent: WorkUnitData, content: string): Promise<void> {
    await postWuSystemMessage(parent, content, { milestone: true, fileStore: this.fileStore });
  }
}

// 单例（懒初始化）
let _reviewDispatcher: ReviewDispatcher | null = null;

export function getReviewDispatcher(): ReviewDispatcher {
  if (!_reviewDispatcher) {
    const fileStore = getStore();
    const workUnitService = new WorkUnitService(fileStore);
    _reviewDispatcher = new ReviewDispatcher(fileStore, workUnitService);
  }
  return _reviewDispatcher;
}
