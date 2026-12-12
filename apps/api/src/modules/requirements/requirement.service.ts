/**
 * Requirement Service — REQ 需求编号体系（vision §5.3）
 *
 * Requirement 是一组 WorkUnit 的父实体：编号 REQ-<seq> 在频道首次
 * @mention 派发时自动分配（best-effort，见 req-binding.ts），也可手动创建。
 * 存储：本域 RequirementStore `~/.studio/data/requirements/{id}.json` + index.json 序号计数器；
 * WU 快照经 WorkUnit provider-owned snapshot reader 读取。
 *
 * B3a 工程归属链（决策 D2）：Requirement 可挂 PMO 项目（projectId），
 * 创建/更新时校验项目存在；WU 归属解析经此继承 PMO 项目 gitRepo（见 ownership-resolver.ts）。
 *
 * PMO-a 别名层（2026-07-28 分析文档，决策 4）：REQ 退化为 PMO 的只读别名——
 * get/list 先查统一编号 PMO（reqAlias 命中 → 投影为 REQ 视图，projectId = PMO 自身 id），
 * 查不到才回落 legacy REQ 记录；update/maybeRollUpToDone 对别名视图只读跳过
 * （PMO 状态由 progress-rollup 拥有）。createFromDispatch：#636（#632 Q7 域缝隙，A′ 裁决）
 * 无 token 派单先派生频道当前 PMO 第一级（最近挂接 REQ 所属非杂务 PMO），命中 → 新 REQ
 * 挂接其 projectId；派生落杂务/无结果/失败 → 频道已登记杂务 PMO（决策 2）时小活归集到
 * 杂务 PMO 别名；未登记 → legacy 孤儿新建（归类判断在入口澄清环节做）。
 */
import {
  eventBus,
  deriveDisplayState,
  type FileStore,
} from '@dommaker/studio-shared';
import {
  projectSnapshotMetadata,
  toApprovalSummary,
  toDeliverySummary,
  toTaskSummary,
  workUnitSnapshotReader,
  type WorkUnitApprovalSummary,
  type WorkUnitDeliverySummary,
  type WorkUnitSnapshot,
} from '../workunit/index.js';
import { logger } from '@dommaker/studio-shared/node';
import { projectReadPort, type ProjectReadData } from './project-read-port.js';
import { parseWuPmoId } from './wu-pmo-attribution.js';
import { deriveChannelReqPmo } from './channel-req-pmo.js';
import { formatRequirementId, type RequirementData, type RequirementStatus } from './persistence-types.js';
import type { RequirementStore } from './persistence.js';
import { getRequirementStore } from '../../core/store.js';


export const REQUIREMENT_STATUSES: RequirementStatus[] = ['open', 'in-progress', 'done', 'archived'];

/**
 * B3a 工程归属链（决策 D2）：Requirement 可挂 PMO 项目（projectId，工程归属锚点）。
 * 本域 persistence-types.ts 的 RequirementData 不加该字段，
 * RequirementStore 读写原样透传 JSON —— 本地扩展类型承载，运行时无差异。
 */
export type RequirementWithProject = RequirementData & {
  projectId?: string | null; // B3a: 挂接的 PMO 项目 id（WU 经此继承工程 gitRepo）
};

/** RequirementService 可注入依赖（测试用 stub 隔离 PMO 依赖） */
export interface RequirementServiceDeps {
  projectExists?: (projectId: string) => Promise<boolean>;
  /** 决策 4 别名层：REQ id → 统一编号 PMO（默认 ProjectReadPort.getByReqAlias） */
  getProjectByAlias?: (reqId: string) => Promise<ProjectReadData | null>;
  /** 决策 2：频道杂务 PMO 只查不建（默认 ProjectReadPort.findChoreProject；零副作用） */
  findChoreProject?: (channelId: string) => Promise<ProjectReadData | null>;
  /** 决策 4：全量别名对象扫描（默认 ProjectReadPort.list 大页；list 合并用） */
  listAliasProjects?: () => Promise<ProjectReadData[]>;
  /** 决策 4：#PMO-n token 解析（默认 ProjectReadPort.getByPmoNumber；req-binding 用） */
  getProjectByPmoNumber?: (pmoNumber: string) => Promise<ProjectReadData | null>;
  /** #636：频道当前 PMO 第一级派生（默认 deriveChannelReqPmo 查本频道最近挂接 REQ 所属 PMO；只查不建、零副作用） */
  deriveChannelProject?: (channelId: string) => Promise<ProjectReadData | null>;
}

/** PMO 状态 → REQ 状态视图映射（别名层只读投影） */
function projectStatusToReqStatus(status: string): RequirementStatus {
  switch (status) {
    case 'active':
    case 'in_review':
      return 'in-progress';
    case 'completed':
      return 'done';
    case 'cancelled':
      return 'archived';
    default:
      return 'open'; // pending
  }
}

/** 决策 4：统一编号 PMO → REQ 只读别名视图（projectId = PMO 自身 id，归属/回写链不变） */
export function toRequirementAliasView(p: ProjectReadData): RequirementWithProject {
  return {
    id: p.reqAlias!,
    seq: parseInt(p.reqAlias!.slice(4), 10),
    title: p.title,
    status: projectStatusToReqStatus(p.status),
    channelId: p.channelId ?? null,
    createdAt: p.createdAt,
    createdBy: 'pmo-alias',
    projectId: p.id,
    ...(p.description ? { description: p.description } : {}),
    ...(p.requirementsDocId ? { docs: [p.requirementsDocId] } : {}),
  };
}

/**
 * WorkUnit 终态集合 — 全部到达时 Requirement 汇总为 done。
 * #703：in_review 不再视同完成（merge queued/running 与人工确认均未收口）；
 * completed/failed 兼容外部写入的状态值。
 */
export const TERMINAL_WORKUNIT_STATUSES = ['done', 'completed', 'failed', 'closed'];

/** #457：maybeRollUpToDone 的 memo 直供快照最小字段集（rollup.ts 事件负载喂入，按 reqId 预 scope） */
export type ReqRollupSnapshot = Pick<WorkUnitSnapshot, 'id' | 'status' | 'reqId'>;

export interface CreateRequirementInput {
  title: string;
  channelId?: string | null;
  createdBy?: string;
  status?: RequirementStatus;
  description?: string;
  docs?: string[];
  projectId?: string | null; // B3a: 挂接 PMO 项目（给定且非 null 时校验项目存在）
}

export interface UpdateRequirementInput {
  title?: string;
  status?: RequirementStatus;
  description?: string;
  docs?: string[];
  projectId?: string | null; // B3a: 挂接/更换 PMO 项目；null = 清除挂接
}

/** getChain 返回的 WorkUnit 摘要（UI 全链路视图用） */
export interface RequirementChainWorkUnit {
  id: string;
  title: string;
  status: string;
  assigneeId: string | null;
  assigneeRoleId?: string | null;  // 认领时的 roleId 快照（旧快照无此字段 → null）
  metadata: string | null;   // F6-b：链路节点徽章走 deriveDisplayState，需要台账
  /** M2：additive 公开读模型分区（与 workunit 域 snapshotToData 同投影；Web 消费方不再解析 metadata）。 */
  task?: { ac?: string[]; blockedBy?: string[] };
  approval?: WorkUnitApprovalSummary;
  delivery?: WorkUnitDeliverySummary;
  /** 2026-07-31 PMO-flow UX §10：管道/动态直接消费，消前端 N+1 详情补全 */
  type: string;
  createdAt: string;
  claimedAt: string | null;
  completedAt: string | null;
}

export interface RequirementChain {
  requirement: RequirementData;
  workunits: RequirementChainWorkUnit[];
}

/** 从派发消息推导需求标题：压缩空白后取前 ~80 字符 */
export function deriveTitle(message: string): string {
  const cleaned = message.replace(/\s+/g, ' ').trim();
  return cleaned.length > 80 ? cleaned.slice(0, 80).trimEnd() : cleaned;
}

export class RequirementService {
  private requirementStore: RequirementStore;
  private projectExists: (projectId: string) => Promise<boolean>;
  private getProjectByAlias: (reqId: string) => Promise<ProjectReadData | null>;
  private findChoreProject: (channelId: string) => Promise<ProjectReadData | null>;
  private listAliasProjects: () => Promise<ProjectReadData[]>;
  private getProjectByPmoNumber: (pmoNumber: string) => Promise<ProjectReadData | null>;
  private deriveChannelProject: (channelId: string) => Promise<ProjectReadData | null>;

  constructor(_fileStore?: FileStore, deps?: RequirementServiceDeps, requirementStore?: RequirementStore) {
    this.requirementStore = requirementStore ?? getRequirementStore();
    // ARCH-04：缺省读路径仅经已装配端口；deps 注入口与既有测试签名不变。
    this.projectExists = deps?.projectExists ?? (async id => (await (await projectReadPort()).get(id)) !== null);
    this.getProjectByAlias = deps?.getProjectByAlias ?? (async id => (await projectReadPort()).getByReqAlias(id));
    this.findChoreProject = deps?.findChoreProject ?? (async id => (await projectReadPort()).findChoreProject(id));
    this.listAliasProjects = deps?.listAliasProjects ?? (async () => (await projectReadPort()).list({ limit: 100000 }));
    this.getProjectByPmoNumber = deps?.getProjectByPmoNumber ?? (async n => (await projectReadPort()).getByPmoNumber(n));
    this.deriveChannelProject = deps?.deriveChannelProject
      ?? (async id => deriveChannelReqPmo(id, { requirementStore: this.requirementStore }));
  }

  /** 决策 4：#PMO-n token → REQ 别名（仅统一编号对象可解析；存量无别名 → null） */
  async resolveReqAliasByPmoNumber(pmoNumber: string): Promise<string | null> {
    const project = await this.getProjectByPmoNumber(pmoNumber);
    return project?.reqAlias ?? null;
  }

  /**
   * 创建需求（flock 原子分配 seq）。
   * 发布 requirement.created（best-effort）。
   * B3a: 给定 projectId 时校验 PMO 项目存在，不存在抛错（不落档）。
   */
  async create(input: CreateRequirementInput): Promise<RequirementWithProject> {
    if (input.projectId) await this.assertProjectExists(input.projectId);
    const seq = await this.requirementStore.allocateSeq();
    const requirement: RequirementWithProject = {
      id: formatRequirementId(seq),
      seq,
      title: input.title,
      status: input.status ?? 'open',
      channelId: input.channelId ?? null,
      createdAt: new Date().toISOString(),
      createdBy: input.createdBy ?? 'manual',
      projectId: input.projectId ?? null,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.docs !== undefined ? { docs: input.docs } : {}),
    };
    await this.requirementStore.create(requirement);
    this.publish('requirement.created', requirement);
    return requirement;
  }

  /**
   * 派发路径自动创建：
   * #636（A′ 裁决）：先派生频道当前 PMO 第一级（最近挂接 REQ 所属 PMO），命中且非杂务
   * → 新 REQ 挂接其 projectId（B3a 既有挂接机制）；派生落杂务/无结果 → 频道已登记杂务
   * PMO（决策 2）时小活归集到杂务 PMO 的 REQ 别名（只查不建，热路径零副作用）；
   * 未登记 → legacy 孤儿新建（title 取消息前 ~80 字符，status=in-progress，channelId 落档）。
   * 派生查询抛错 → 记日志降级既有路径，绝不阻断派单（与 current-pmo 派生同原则）。
   * 需求级工作单建 PMO 的归类判断在入口澄清环节做，不在本函数。
   */
  async createFromDispatch(message: string, channelId: string | null, createdBy: string): Promise<RequirementData> {
    if (channelId) {
      let derived: ProjectReadData | null = null;
      try {
        derived = await this.deriveChannelProject(channelId);
      } catch (err) {
        logger.warn('[Requirement] Current-PMO derivation failed, falling back to chore/orphan path', {
          channelId, error: String(err),
        });
      }
      if (derived && !derived.isChore) {
        return this.create({
          title: deriveTitle(message),
          status: 'in-progress',
          channelId,
          createdBy,
          projectId: derived.id,
        });
      }
      const chore = await this.findChoreProject(channelId);
      if (chore?.reqAlias) return toRequirementAliasView(chore);
    }
    return this.create({
      title: deriveTitle(message),
      status: 'in-progress',
      channelId,
      createdBy,
    });
  }

  /** 决策 4 别名层：REQ id 先查统一编号 PMO（命中 → 只读别名视图），否则 legacy 记录 */
  async get(id: string): Promise<RequirementWithProject | null> {
    if (/^REQ-\d+$/i.test(id)) {
      const alias = await this.getProjectByAlias(id.toUpperCase());
      if (alias) return toRequirementAliasView(alias);
    }
    return (await this.requirementStore.get(id)) as RequirementWithProject | null;
  }

  /** 决策 4：legacy REQ + 别名视图合并（按 id 去重，别名优先；过滤在合并后应用） */
  async list(filter?: { status?: string; channelId?: string }): Promise<RequirementWithProject[]> {
    const legacy = (await this.requirementStore.list(filter)) as RequirementWithProject[];
    const aliasProjects = await this.listAliasProjects();
    const legacyIds = new Set(legacy.map(r => r.id));
    const aliasViews = aliasProjects
      .filter(p => typeof p.reqAlias === 'string' && p.reqAlias && !legacyIds.has(p.reqAlias))
      .map(p => toRequirementAliasView(p))
      .filter(r => (!filter?.status || r.status === filter.status)
        && (!filter?.channelId || r.channelId === filter.channelId));
    return [...legacy, ...aliasViews];
  }

  /**
   * 更新需求（status/title/docs/description/projectId）。
   * 发布 requirement.updated（best-effort）。
   * B3a: projectId 非 null 时校验 PMO 项目存在；null = 清除挂接。
   * 决策 4：别名视图只读——命中统一编号 PMO 的 REQ id 不可经 REQ 通道更新（请改 PMO）。
   */
  async update(id: string, input: UpdateRequirementInput): Promise<RequirementWithProject> {
    if (/^REQ-\d+$/i.test(id) && (await this.getProjectByAlias(id.toUpperCase()))) {
      throw new Error(`Requirement ${id} is a read-only PMO alias — update the PMO project instead`);
    }
    // #402 解绑兜底提示：解绑后 reqId→REQ 绑定路径即断，无 pmoId 戳的关联 WU 将从
    // 项目台账消失——记 warn 供对账，不拦截（解绑 = 解除挂接语义；有戳 WU 经戳兜底
    // 仍归属原项目，逐 WU 归属口径见 pmo/evidence-summary.ts）
    if (input.projectId === null) {
      const existing = (await this.requirementStore.get(id)) as RequirementWithProject | null;
      if (existing?.projectId) {
        const unattributed = (await (await workUnitSnapshotReader()).list())
          .filter(s => s.reqId === id && !parseWuPmoId(s.metadata));
        if (unattributed.length > 0) {
          logger.warn('[Requirement] Project unbind leaves reqId-linked WUs without attribution', {
            reqId: id,
            projectId: existing.projectId,
            affectedWorkUnits: unattributed.length,
          });
        }
      }
    }
    const patch: Partial<RequirementWithProject> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.status !== undefined) patch.status = input.status;
    if (input.description !== undefined) patch.description = input.description;
    if (input.docs !== undefined) patch.docs = input.docs;
    if (input.projectId !== undefined) {
      if (input.projectId) await this.assertProjectExists(input.projectId);
      patch.projectId = input.projectId;
    }
    const updated = (await this.requirementStore.update(id, patch)) as RequirementWithProject;
    this.publish('requirement.updated', updated);
    return updated;
  }

  /** 关联文档（去重追加） */
  async addDoc(id: string, docPath: string): Promise<RequirementWithProject> {
    const existing = await this.requirementStore.get(id);
    if (!existing) throw new Error(`Requirement not found: ${id}`);
    const docs = [...new Set([...(existing.docs ?? []), docPath])];
    return this.update(id, { docs });
  }

  /** B3a: 校验 PMO 项目存在（挂接 projectId 前置检查） */
  private async assertProjectExists(projectId: string): Promise<void> {
    if (!(await this.projectExists(projectId))) {
      throw new Error(`Project not found: ${projectId}`);
    }
  }

  /**
   * 全链路数据：需求 + 其 WorkUnit 摘要列表（id/title/status/assignee/metadata + type/时间戳）。
   * 需求不存在返回 null。决策 4：别名视图经 get() 单点解析，同样可出链路。
   */
  async getChain(id: string): Promise<RequirementChain | null> {
    const requirement = await this.get(id);
    if (!requirement) return null;
    const snapshots = (await (await workUnitSnapshotReader()).list()).filter(s => s.reqId === id);
    snapshots.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    return {
      requirement,
      workunits: snapshots.map(s => {
        const task = toTaskSummary(s);
        const approval = toApprovalSummary(s);
        const delivery = toDeliverySummary(s);
        return {
          id: s.id,
          title: extractWorkUnitTitle(s.metadata, s.scope),
          status: s.status,
          assigneeId: s.assigneeId,
          assigneeRoleId: s.assigneeRoleId ?? null,
          metadata: projectSnapshotMetadata(s),
          // M2：链路条目带公开读模型分区（与 workunit 域 snapshotToData 同投影），
          // Web 链路徽章/泳道/依赖图消费 typed 分区，不再解析 metadata
          task: { ...(task.ac !== undefined ? { ac: task.ac } : {}), ...(task.blockedBy !== undefined ? { blockedBy: task.blockedBy } : {}) },
          ...(approval ? { approval } : {}),
          ...(delivery ? { delivery } : {}),
          type: s.type,
          createdAt: s.createdAt,
          claimedAt: s.claimedAt,
          completedAt: s.completedAt,
        };
      }),
    };
  }

  /**
   * #387 批量徽章统计（PMO 卡片「任务 x/y」）：每需求 { finished, total }。
   * finished 口径 = deriveDisplayState().workFinished（F6 铁律：指标只经唯一派生函数，
   * 与前端原口径同源）。一次索引读取替掉前端逐项目 getChain 的 N+1；别名经一次
   * 全量扫描解析。查无此需求 → 结果不含该 key（前端徽章静默缺省，同原 404 口径）。
   */
  async getChainStats(reqIds: readonly string[]): Promise<Record<string, { finished: number; total: number }>> {
    const snapshots = await (await workUnitSnapshotReader()).list();
    const aliasProjects = await this.listAliasProjects();
    const aliases = new Set(
      aliasProjects
        .map(p => p.reqAlias)
        .filter((a): a is string => typeof a === 'string' && a.length > 0)
        .map(a => a.toUpperCase()),
    );
    const result: Record<string, { finished: number; total: number }> = {};
    for (const reqId of reqIds) {
      const own = snapshots.filter(s => s.reqId === reqId);
      if (own.length === 0) {
        const exists = aliases.has(reqId.toUpperCase())
          || (await this.requirementStore.get(reqId)) !== null;
        if (!exists) continue;
      }
      result[reqId] = {
        finished: own.filter(s => deriveDisplayState({ status: s.status, metadata: projectSnapshotMetadata(s) }).workFinished).length,
        total: own.length,
      };
    }
    return result;
  }

  /**
   * 状态汇总（vision §5.3）：需求的全部 WorkUnit 到达终态 → status = done。
   * 幂等；无 WorkUnit / 已 done / 已 archived 时不动作。返回是否发生了汇总。
   * 决策 4：别名视图跳过——PMO 状态由 progress-rollup 拥有（REQ 汇总不写别名）。
   * #457：knownSnapshots 直供（rollup.ts 事件 memo，调用方按 reqId 预 scope）时
   * 跳过全量索引读；缺省回源全量读（直调路径，语义 = 原实现）。Requirement 自身
   * 状态判定恒新鲜 get（done/archived/别名跳过不受快照来源影响）。
   */
  async maybeRollUpToDone(reqId: string, knownSnapshots?: ReqRollupSnapshot[]): Promise<boolean> {
    const requirement = await this.get(reqId);
    if (!requirement || requirement.status === 'done' || requirement.status === 'archived') return false;
    if (requirement.createdBy === 'pmo-alias') return false;
    const snapshots = knownSnapshots ?? (await (await workUnitSnapshotReader()).list()).filter(s => s.reqId === reqId);
    if (snapshots.length === 0) return false;
    if (!snapshots.every(s => TERMINAL_WORKUNIT_STATUSES.includes(s.status))) return false;
    await this.update(reqId, { status: 'done' });
    logger.info('[Requirement] Rolled up to done', { reqId, workUnitCount: snapshots.length });
    return true;
  }

  /**
   * #457 消费侧冷启动回源（rollup.ts memo 专用）：某需求全部关联 WU 的最新快照，
   * 一次索引读取。事件路径只在 memo 冷启动时调用一次，稳态零调用。
   */
  async listWorkUnitSnapshots(reqId: string): Promise<WorkUnitSnapshot[]> {
    return (await (await workUnitSnapshotReader()).list()).filter(s => s.reqId === reqId);
  }

  private publish(event: 'requirement.created' | 'requirement.updated', requirement: RequirementData): void {
    try {
      eventBus.publish(event, { requirement });
    } catch (err) {
      logger.warn(`[Requirement] Failed to publish ${event} (non-blocking)`, {
        reqId: requirement.id,
        error: String(err),
      });
    }
  }
}

/** WorkUnit 标题：优先 metadata.title，否则 scope 截断 */
function extractWorkUnitTitle(metadata: string | null, scope: string): string {
  if (metadata) {
    try {
      const meta = JSON.parse(metadata) as { title?: unknown };
      if (typeof meta.title === 'string' && meta.title) return meta.title;
    } catch { /* fall through to scope */ }
  }
  return scope.length > 80 ? scope.slice(0, 80) : scope;
}
