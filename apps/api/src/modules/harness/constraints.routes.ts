/**
 * constraints.routes — Harness 约束清单与质量门子路由（T-002 / M2）
 *
 * 从 routes.ts 提取（T3 大文件拆分），harness 0.17.0 适配（ADR-0001 决策 8）：
 * - GET  /constraints                 列出生效约束集（getEffectiveConstraints）
 * - GET  /constraints/stats           生效集统计（注册于 /constraints/:id 之前）
 * - GET  /constraints/retired         已退役约束元数据（listRetiredConstraints 公共读口，#657）
 * - GET  /constraints/:id             约束详情（生效集内查找）
 * - POST /constraints/:id/rollback    撤销 retire：harness reactivateConstraint 库函数直调（#766）
 * - POST /constraints/propose-upgrade 升级提案发起（ADR-0033 子项 8）：校验应用层约束 →
 *   建 constraint kind 提案卡（action='upgrade'）；approve 后 pack-proposal 打包脱敏材料
 * - POST /check-constraints           M2 质量门：RunFacts 接线（collectConstraintFacts
 *   source=http：harness ≥6 直采事实报告，<6 legacy 归一化），响应带 facts/结构化 incomplete（2026-12）
 *
 * 0.17.0 移除：ConstraintRegistry（layer/deprecationStatus/permanent 概念随之删除）、
 * POST /constraints/:id/degrade、POST /constraints/:id/schedule（deprecationSchedule 删除）。
 * 响应字段说明（harness 1.10.0 / ADR-0029）：原 layer/deprecationStatus/permanent 不存在；
 * 三层 level 命名废弃，条目带显式 severity（error/warning/info）；kind 收窄为单值 'check'。
 * custom-constraints.yml 装载机制已随 harness 1.10.0 退役（studio#606），本仓的
 * custom 落点通道（retired 清单 source:custom / rollback 删 retired 段 / customConstraintsPath）
 * 已随 #617 拆除——retired/rollback 恒为 config.yml 单落点。
 * #646（.harness/ 所有权裁定）起 rollback 写操作归 harness；#766 起由 spawn CLI 改为
 * 直调 reactivateConstraint 库函数（openKnowledgeStore 注入 FileKnowledgeStore），
 * 前置/写后复查读取走 listRetiredConstraints 公共读口（#657），不再直读 config.yml。
 *
 * 契约驱动迁移（2026-10 批次 6/7）：走 core/http.ts defineRoute——
 * propose-upgrade constraintId 合法字符集与 check-constraints operation 必填收进 zod
 * （原手写 400 退役）；列表壳内层 data 键改名词键进 `{ data }` 壳
 * （constraints/retired；stats 内层 data 剥掉直进壳形状不变）；propose-upgrade
 * `{ success, data }` success 标志退役；rollback `{ data, rolledBack }` 兄弟键与
 * check-constraints 的 strippedEvidenceFlags 标注收进 data 内（#748 删除 violationPartialView）；
 * 错误统一 `{ error: { code, message } }`（503 SERVICE_UNAVAILABLE；
 * 500 message 由固定串变为实际错误消息）。
 */

import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  FileKnowledgeStore,
  buildConstraintsUsageReport,
  listRetiredConstraints,
  reactivateConstraint,
} from '@dommaker/harness';

import { defineRoute, HttpError } from '../../core/http.js';
import { collectConstraintFacts, toCheckConstraintsWire } from './run-facts.js';
import {
  constraintIdParamsSchema,
  proposeUpgradeBodySchema,
  checkConstraintsBodySchema,
  constraintListResponseSchema,
  constraintStatsResponseSchema,
  retiredConstraintListResponseSchema,
  constraintGetResponseSchema,
  proposeUpgradeResponseSchema,
  rollbackConstraintResponseSchema,
  checkConstraintsResponseSchema,
} from '@dommaker/studio-contract';
import { loadHarness, harnessModule } from './runtime.js';
import { sanitizeConstraintContext, downgradeAnnotation } from './sanitize-context.js';
import {
  getConstraintReviewAdapter,
  submitConstraintUpgradeProposal,
} from '../evolution/index.js';
import { UNIFIED_KNOWLEDGE_DIR } from '../knowledge/index.js';
import { formatConstraintStats } from '../evolution/index.js';
import { logger } from '@dommaker/studio-shared/node';

export const constraintsRoutes = Router();

const HARNESS_UNAVAILABLE = () => new HttpError(503, 'SERVICE_UNAVAILABLE', 'Harness not available');

/** 项目根（harness 配置 .harness/ 所在目录）：与 harness CLI 一致，缺省 process.cwd() */
function projectRoot(): string {
  return process.cwd();
}

// ─── Constraint Lifecycle (T-002) ───

/**
 * GET /api/v1/harness/constraints
 * 列出当前生效约束集（内置 → preset → config.yml 禁用，带 severity）。
 * harness 3.0.0（ADR-0041）：Constraint.kind 出清（ADR-0029 起恒 'check' 的仪式字段），投影随之删除。
 */
constraintsRoutes.get('/constraints', defineRoute({ response: constraintListResponseSchema }, async () => {
  const loaded = await loadHarness();
  if (!loaded || !harnessModule) throw HARNESS_UNAVAILABLE();

  const constraints = harnessModule.getEffectiveConstraints(projectRoot()).map(c => ({
    id: c.id,
    severity: c.severity,
    trigger: c.trigger,
    rule: c.rule,
    message: c.message,
    enforcement: c.enforcement,
  }));
  return { constraints, total: constraints.length };
}));

/**
 * GET /api/v1/harness/constraints/stats
 * 生效集统计。0.17.0 语义变化：原按 layer（safety/quality）聚合 → 现按 kind/severity 聚合；
 * harness 3.0.0（ADR-0041）kind 出清 → 仅按 severity 聚合。
 */
constraintsRoutes.get('/constraints/stats', defineRoute({ response: constraintStatsResponseSchema }, async () => {
  const loaded = await loadHarness();
  if (!loaded || !harnessModule) throw HARNESS_UNAVAILABLE();

  const constraints = harnessModule.getEffectiveConstraints(projectRoot());
  const bySeverity: Record<string, number> = {};
  for (const c of constraints) {
    bySeverity[c.severity] = (bySeverity[c.severity] ?? 0) + 1;
  }
  return { total: constraints.length, bySeverity };
}));

/**
 * GET /api/v1/harness/constraints/retired
 * 已退役约束元数据：config.yml constraints.<id>.retired（唯一落点）。
 */
constraintsRoutes.get('/constraints/retired', defineRoute({ response: retiredConstraintListResponseSchema }, async () => {
  const retired = listRetiredConstraints(projectRoot()).map(entry => ({ ...entry, source: 'config' as const }));
  return { retired, total: retired.length };
}));

/**
 * GET /api/v1/harness/constraints/:id
 * 约束详情（生效集内查找）
 */
constraintsRoutes.get('/constraints/:id', defineRoute(
  { params: constraintIdParamsSchema, response: constraintGetResponseSchema },
  async (_req, _res, { params }) => {
    const loaded = await loadHarness();
    if (!loaded || !harnessModule) throw HARNESS_UNAVAILABLE();

    const constraint = harnessModule.getEffectiveConstraints(projectRoot())
      .find(c => c.id === params.id);
    if (!constraint) throw new HttpError(404, 'NOT_FOUND', 'Constraint not found');
    return constraint;
  },
));

/**
 * POST /api/v1/harness/constraints/propose-upgrade
 * 子项 8（ADR-0033 决策 4）：应用层约束 → 通用层升级提案发起。
 * body: { constraintId, repoRoot? }（repoRoot 缺省 process.cwd()）。
 * 校验该 id 是应用层约束（<repoRoot>/.harness/constraints.yml 里有定义）→ 建 constraint
 * kind 提案卡（action='upgrade'，卡面带条文 + checker 配置 + traces 统计白话）发 #系统。
 * approve 后的 pack-proposal 落点归 constraint-adapter；本端点只发起。不自动开 issue。
 */
constraintsRoutes.post('/constraints/propose-upgrade', defineRoute(
  { body: proposeUpgradeBodySchema, response: proposeUpgradeResponseSchema },
  async (_req, _res, { body }) => {
    const constraintId = body.constraintId!;
    const repoRoot = body.repoRoot ? body.repoRoot : projectRoot();
    if (!path.isAbsolute(repoRoot) || !fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
      throw new HttpError(400, 'BAD_REQUEST', `invalid repoRoot: ${repoRoot}（必须是存在的绝对路径目录）`);
    }

    // 校验是应用层约束（constraints.yml 定义正本，id 强制 app_ 前缀由 harness 加载期保证）
    const file = path.join(repoRoot, '.harness', 'constraints.yml');
    const raw = fs.existsSync(file)
      ? ((yaml.load(fs.readFileSync(file, 'utf-8')) as { constraints?: Array<Record<string, unknown>> } | null) ?? {})
      : {};
    const entry = (raw.constraints ?? []).find(e => e?.id === constraintId);
    if (!entry || typeof entry.rule !== 'string') {
      throw new HttpError(404, 'NOT_FOUND', `not-an-app-constraint: ${constraintId}（.harness/constraints.yml 无此条目；内置约束升级请直接联系 harness 仓）`);
    }

    // traces 统计白话（report 读不到 = 零记录口径，不阻断发起；子项 9：统一过 formatConstraintStats）
    let statsText = '暂无使用统计（traces 缺失或零记录）';
    if (typeof buildConstraintsUsageReport === 'function') {
      try {
        const s = buildConstraintsUsageReport(repoRoot).stats.find(x => x.id === constraintId);
        if (s) statsText = formatConstraintStats(s);
      } catch (err) {
        logger.warn('[Harness] propose-upgrade usage report failed', { error: String(err) });
      }
    }

    let adapter;
    try {
      adapter = getConstraintReviewAdapter();
    } catch {
      throw new HttpError(503, 'SERVICE_UNAVAILABLE', 'constraint review adapter not registered（EvolutionService 未装配）');
    }
    const { proposalId, posted } = await submitConstraintUpgradeProposal(adapter, {
      repoRoot,
      entry: {
        id: constraintId,
        rule: entry.rule,
        ...(typeof entry.checker === 'string' ? { checker: entry.checker } : {}),
        ...(entry.params && typeof entry.params === 'object' ? { params: entry.params as Record<string, unknown> } : {}),
        ...(typeof entry.severity === 'string' ? { severity: entry.severity } : {}),
        ...(typeof entry.message === 'string' ? { message: entry.message } : {}),
      },
      statsText,
    });
    return { proposalId, posted };
  },
));

/**
 * POST /api/v1/harness/constraints/:id/rollback
 * 撤销 retire（#646 → #766）：直调 harness `reactivateConstraint` 库函数
 * （config.yml 写操作归 harness，不再 spawn CLI）。
 * reactivate 只认 retired 墓碑（enabled:false + retired），裸 disable / 无条目 → 前置
 * listRetiredConstraints 检查定 404；unknown_id / not_retired 同样 404；库函数抛异常 → 500。
 * 接受其 knowledge 沉淀副作用（constraint-reactivated-<id>，与 retire 对称的治理留痕）——
 * 经 openKnowledgeStore 注入 FileKnowledgeStore(UNIFIED_KNOWLEDGE_DIR)，与 applier retire
 * 路径同纪律钉唯一正本，否则沉淀落 harness 缺省 ~/.harness/knowledge（ADR-0034）。
 * 写后经 listRetiredConstraints 公共读口复查墓碑已摘除，未摘除（如内部 skip）→ 500 不冒报。
 */
constraintsRoutes.post('/constraints/:id/rollback', defineRoute(
  { params: constraintIdParamsSchema, response: rollbackConstraintResponseSchema },
  async (_req, _res, { params }) => {
    const root = projectRoot();
    if (!listRetiredConstraints(root).some(entry => entry.id === params.id)) {
      throw new HttpError(404, 'NOT_FOUND', `No retired entry for constraint: ${params.id}`);
    }

    let reactivated;
    try {
      reactivated = reactivateConstraint(root, params.id, {
        openKnowledgeStore: () => new FileKnowledgeStore({ baseDir: UNIFIED_KNOWLEDGE_DIR }),
      });
    } catch (err) {
      logger.error('harness reactivateConstraint failed', { id: params.id, error: String(err) });
      throw new HttpError(500, 'INTERNAL', 'Failed to rollback constraint (harness error)');
    }
    if (reactivated.status === 'unknown_id' || reactivated.status === 'not_retired') {
      throw new HttpError(404, 'NOT_FOUND', `No retired entry for constraint: ${params.id}`);
    }

    // 写后复查：墓碑仍在 = reactivate 未真正生效（如内部 skip），不冒报成功
    if (listRetiredConstraints(root).some(entry => entry.id === params.id)) {
      logger.error('harness reactivateConstraint skipped (tombstone still present)', { id: params.id });
      throw new HttpError(500, 'INTERNAL', `Failed to rollback constraint: ${params.id}（reactivate 未生效）`);
    }

    // 回滚后若重新进入生效集，返回其定义
    let restored = null;
    const loaded = await loadHarness();
    if (loaded && harnessModule) {
      restored = harnessModule.getEffectiveConstraints(root)
        .find(c => c.id === params.id) ?? null;
    }
    return { restored, rolledBack: true };
  },
));

// ─── Quality Gate (M2) ───

/**
 * POST /api/v1/harness/check-constraints
 * M2: RequirementsDoc quality gate — run non-throwing constraint check for UI.
 * RunFacts 接线（2026-12 Phase 0b）：经 collectConstraintFacts(source=http) 统一取五轴事实
 * （harness ≥6 直采报告 + 结构化 incomplete 投影；<6 legacy 归一化），
 * 响应带 schemaVersion/facts/结构化 incomplete；incomplete 非空 ⇒ passed=false，
 * 未评估项绝不投影 satisfied:true（反假绿，架构评估 §3.2/§8.6）。
 */
constraintsRoutes.post('/check-constraints', defineRoute(
  { body: checkConstraintsBodySchema, response: checkConstraintsResponseSchema },
  async (_req, _res, { body }) => {
    const loaded = await loadHarness();
    if (!loaded) throw HARNESS_UNAVAILABLE();

    // #641：证据标志不可由调用方自报——hasRequirement 在入口剥离，绝不进 harness context。
    // harness 3.0.0（ADR-0041）已把这些死标志出清类型面，剥离管道保留为 studio 侧 wire 卫生
    // （入参类型见 sanitize-context.ts 注释）。
    const sanitized = sanitizeConstraintContext({
      operation: body.operation!,
      taskDescription: body.taskDescription,
      projectPath: body.projectPath,
      hasRequirement: body.hasRequirement,
    });
    const facts = await collectConstraintFacts(sanitized.context, 'http');
    return { ...toCheckConstraintsWire(facts), ...downgradeAnnotation(sanitized.strippedFlags) };
  },
));
