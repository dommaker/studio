/**
 * E1 约束进化：提案生成器（generator）。
 *
 * 信号 → 提案，三条链路（全范围，vision §6）：
 *   (a) iron-law/guideline：harness constraints usage report 的退役候选诊断
 *       （#602 D1，buildConstraintsUsageReport 公共导出，harness ≥1.10.1）——
 *       自动提案只留 high_noise 一类映射为 retire 提案（落点 = .harness/config.yml
 *       enabled:false，见 applier）；zero_trigger / unevaluable / zero_intercept
 *       三类候选 report-only（#624：零触发=埋点缺口、不可评估=接线缺口、零拦截对
 *       预防型检查恒歧义，均不构成自动退役判据，诊断面 = `harness constraints report`），
 *       跳过并计入 skipped['report-only-candidate']。人工退役走人工提案通道。
 *       动作集已收敛（M3.2）：词表只剩 retire/disable（config.yml 装得下的唯二
 *       动作），message/exception/new-entry 无生效落点已从类型与生成路径删除。
 *       每轮最多 3 个（保守，候选按 report 排序取前）。
 *   (b) prompt-template：轻量启发式 —— 窗口内任务失败率高（≥50% 且 ≥5 次）且
 *       多个失败任务已注入知识（≥3 个，R1 反馈环数据）→ 说明注入约束未被遵守，
 *       提议强化 knowledge.rules-section 区段文案。每轮最多 1 个。
 *   (c) role-preset：轻量启发式 —— tool:call traces 按 caller 分组，caller 命中
 *       `.agents/roles/<id>.yaml` 且失败 ≥5 次、失败率 ≥30% → 提议在该角色
 *       persona 末尾追加针对高频失败工具的警示。每轮每角色最多 1 个。
 *
 * 保守原则（默认 ON 但安静）：信号不足时零提案；与 pending/approved 提案同目标
 * 或与既有提案（stale 除外）同目标同文案的，跳过（去重防刷屏；constraint 类提案
 * 抑重键改按 targetType:targetId:constraintChange，不受文案统计数字漂移影响，#624）。
 */
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  buildConstraintsUsageReport,
  CANDIDATE_KIND_LABEL,
  CONSTRAINTS,
  type ConstraintsUsageReport,
} from '@dommaker/harness';
import { FileStore } from '@dommaker/studio-shared';
import { logger } from '@dommaker/studio-shared/node';
import { readConstraintCatalogEntries } from './constraint-views.js';
import { appendIncidents, loadIncidentLedger } from './incident-ledger.js';
import {
  collectDisciplineIncidents,
  loadDisciplineSignalConfig,
  summarizeDisciplineViolations,
  type DisciplineCommandRunner,
  type DisciplineViolationCount,
} from './discipline-signals.js';
import { loadWindowSignals, type EvolutionPaths, type WindowSignals } from './signals.js';
import type { EvolutionProposalStore } from './persistence.js';
import {
  formatEvolutionId,
  type EvolutionProposalData,
  type EvolutionTargetType,
} from './persistence-types.js';

/** (b) 启发式阈值 */
const MIN_OUTCOME_FAILURES = 5;
const MIN_OUTCOME_FAIL_RATE = 0.5;
const MIN_INJECTED_FAILURES = 3;
/** (c) 启发式阈值 */
const MIN_ROLE_FAILURES = 5;
const MIN_ROLE_FAIL_RATE = 0.3;

export interface GenerationResult {
  created: EvolutionProposalData[];
  /** 跳过原因 → 计数（unsupported-type / no-op / unknown-constraint / duplicate / open-exists / report-only-candidate） */
  skipped: Record<string, number>;
  /** staled：本轮 TTL 清扫转 stale 的提案 id（#602 D2）；incidents：事故台账条目数（#602 D5） */
  staled: string[];
  scanned: { constraintTraces: number; toolCalls: number; outcomes: number; incidents: number; disciplineSignals: number };
  /** 30 天窗口内纪律条款违规计数（#640 Step 2 起供 runScan 侧阈值判断与晋升提案消费） */
  disciplineCounts: DisciplineViolationCount[];
}

/** 人审 TTL：pending/approved 超期未审自动转 stale，放行同目标新提案（#602 D2，EP-0002 自锁修复） */
export const EVOLUTION_PROPOSAL_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** 提案是否超期未审（仅 pending/approved 参与判定；createdAt 不可解析视为未超期） */
export function isProposalExpired(p: EvolutionProposalData): boolean {
  if (p.status !== 'pending' && p.status !== 'approved') return false;
  const created = Date.parse(p.createdAt);
  return Number.isFinite(created) && Date.now() - created > EVOLUTION_PROPOSAL_TTL_MS;
}

interface RawProposal {
  targetType: EvolutionTargetType;
  targetId: string;
  action: 'add' | 'amend';
  constraintChange?: EvolutionProposalData['constraintChange'];
  targetProfileIds?: string[];
  currentText: string;
  proposedText: string;
  rationale: string;
  source: string;
  evidence: EvolutionProposalData['evidence'];
}

export interface GeneratorDeps {
  fileStore: FileStore;
  proposalStore: EvolutionProposalStore;
  paths: EvolutionPaths;
  windowHours: number;
  /** 每个角色需经人审的既有 AgentProfile 显式目标；缺省只改 preset。 */
  roleProfileTargets?: Readonly<Record<string, string[]>>;
  /** 纪律代理信号的命令执行口子（测试注入；缺省 spawn git/gh） */
  disciplineRunner?: DisciplineCommandRunner;
}

/** (a) 启发式阈值：每轮最多产生的约束类提案数（保守原则） */
const MAX_CONSTRAINT_PROPOSALS_PER_RUN = 3;

/**
 * (a) harness 约束链路（#602 D1）—— 吃 constraints usage report 的退役候选。
 * 自动提案只留 high_noise（#624）：zero_trigger / unevaluable / zero_intercept
 * 三类候选 report-only，跳过并计数返回（诊断面 = `harness constraints report`，
 * CLI 已有，不动 harness 侧）。config.yml `constraints.<id>.enabled:false` 是
 * 唯一真实生效落点（M3.2 动作集收敛：disable 保留在词表供人工/API 提案，启发式
 * 不自动产出），message/exception/new-entry 无消费端、不生成。
 * report 为全周期统计（非窗口）；读不到 traces → 零提案（保守安静）。
 */
async function constraintProposals(deps: GeneratorDeps): Promise<{ proposals: RawProposal[]; reportOnly: number }> {
  // 依赖钉版守卫：harness <1.10.1（导出未发布）时 named import 为 undefined——
  // 显式告警而非 TypeError 撞 catch（静默零提案正是本票要修的死法）
  if (typeof buildConstraintsUsageReport !== 'function') {
    logger.warn('[Evolution] harness usage report 未导出（需 harness ≥1.10.1，#602 ship 前 bump 依赖），(a) 链路跳过');
    return { proposals: [], reportOnly: 0 };
  }
  let report: ConstraintsUsageReport;
  try {
    report = buildConstraintsUsageReport(deps.paths.repoRoot);
  } catch (err) {
    logger.warn('[Evolution] constraints usage report failed', { error: String(err) });
    return { proposals: [], reportOnly: 0 };
  }
  if (!report.traceFileExists || report.candidates.length === 0) return { proposals: [], reportOnly: 0 };

  // #624：只有 high_noise 构成自动退役判据；其余三类 report-only（防护栏误伤）
  const actionable = report.candidates.filter(c => c.kind === 'high_noise');
  const reportOnly = report.candidates.length - actionable.length;

  const out: RawProposal[] = [];
  for (const c of actionable.slice(0, MAX_CONSTRAINT_PROPOSALS_PER_RUN)) {
    const builtin = (CONSTRAINTS as Record<string, { message?: string; description?: string } | undefined>)[c.id];
    if (!builtin) continue; // 非内置 id（config.yml 未知项）不由 E1 动
    out.push({
      targetType: c.stats.severity === 'error' ? 'iron-law' : 'guideline',
      targetId: c.id,
      action: 'amend',
      constraintChange: 'retire',
      currentText: builtin.message ?? builtin.description ?? c.id,
      // 稳定表述不带统计数字（数字在 evidence.eventCounts）：抑重键与卡面文案不随每日统计漂移（#624）
      proposedText: `退役（${CANDIDATE_KIND_LABEL[c.kind]}）：fail 率持续超阈值，疑似误报源（统计见证据区）`,
      rationale: `harness constraints usage report 诊断候选（${CANDIDATE_KIND_LABEL[c.kind]}）：fail 率持续超阈值，疑似误报源。` +
        `落点 = .harness/config.yml（enabled:false + retired 墓碑），恢复 = 删该段。统计数字见 evidence.eventCounts。`,
      source: 'harness:usage-report',
      evidence: {
        // report 是全周期统计（非窗口口径），windowHours 字段沿用本轮扫描窗口仅作记录
        windowHours: deps.windowHours,
        eventCounts: {
          total: c.stats.total,
          evaluated: c.stats.evaluated,
          fail: c.stats.fail,
          failRate: Math.round(c.stats.failRate * 1000) / 1000,
        },
        samples: [c.kind],
      },
    });
  }
  return { proposals: out, reportOnly };
}

/** (b) prompt-template 启发式：注入了知识仍高失败 → 注入约束区段强调不足 */
function promptTemplateProposals(signals: WindowSignals, deps: GeneratorDeps): RawProposal[] {
  const total = signals.outcomes.length;
  if (total === 0) return [];
  const failures = signals.outcomes.filter(o => !o.success);
  const injectedFailures = failures.filter(o => o.consumedKnowledge.length > 0);
  if (failures.length < MIN_OUTCOME_FAILURES) return [];
  if (failures.length / total < MIN_OUTCOME_FAIL_RATE) return [];
  if (injectedFailures.length < MIN_INJECTED_FAILURES) return [];

  return [{
    targetType: 'prompt-template',
    targetId: 'knowledge.rules-section',
    action: 'amend',
    currentText: '## 系统约束\n{content}',
    proposedText: '## 系统约束\n以下约束必须逐条遵守——近期多个任务在注入约束后仍失败，违反约束是主要嫌疑：\n{content}',
    rationale: `窗口 ${deps.windowHours}h 内 ${failures.length}/${total} 个任务失败，其中 ${injectedFailures.length} 个已注入知识仍失败——注入约束未被有效遵守，建议强化「## 系统约束」区段文案。（{content} 为渲染期动态条目占位符）`,
    source: 'heuristic:prompt-failure',
    evidence: {
      windowHours: deps.windowHours,
      eventCounts: { outcomes: total, failures: failures.length, injectedFailures: injectedFailures.length },
    },
  }];
}

/** (c) role-preset 启发式：角色 caller 高频工具失败 → persona 追加警示 */
async function rolePresetProposals(signals: WindowSignals, deps: GeneratorDeps): Promise<RawProposal[]> {
  let roleIds: string[] = [];
  try {
    roleIds = fs.readdirSync(deps.paths.rolesDir)
      .filter(f => f.endsWith('.yaml'))
      .map(f => f.replace(/\.yaml$/, ''));
  } catch {
    return [];
  }
  if (roleIds.length === 0) return [];

  const byCaller = new Map<string, { total: number; failures: string[] }>();
  for (const e of signals.toolCalls) {
    const caller = (e.caller ?? '').trim();
    if (!caller) continue;
    const bucket = byCaller.get(caller) ?? { total: 0, failures: [] };
    bucket.total++;
    if (e.success === false) bucket.failures.push(e.tool ?? 'unknown');
    byCaller.set(caller, bucket);
  }

  const out: RawProposal[] = [];
  for (const roleId of roleIds) {
    const bucket = byCaller.get(roleId);
    if (!bucket || bucket.failures.length < MIN_ROLE_FAILURES) continue;
    if (bucket.failures.length / bucket.total < MIN_ROLE_FAIL_RATE) continue;
    // 高频失败工具（众数）
    const counts = new Map<string, number>();
    for (const t of bucket.failures) counts.set(t, (counts.get(t) ?? 0) + 1);
    const topTool = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];

    let currentPersona = '';
    try {
      const parsed = yaml.load(fs.readFileSync(path.join(deps.paths.rolesDir, `${roleId}.yaml`), 'utf-8')) as { persona?: string } | null;
      currentPersona = typeof parsed?.persona === 'string' ? parsed.persona : '';
    } catch { /* 读不到则以空 persona 为底 */ }

    const guidance = `近期执行中 \`${topTool}\` 工具多次失败（${deps.windowHours}h 窗口内 ${bucket.failures.length} 次）。调用该工具前先验证参数与前置条件；连续失败两次后停止重试，改用替代方案或上报。`;
    out.push({
      targetType: 'role-preset',
      targetId: roleId,
      ...(deps.roleProfileTargets?.[roleId]?.length ? { targetProfileIds: [...new Set(deps.roleProfileTargets[roleId])] } : {}),
      action: 'amend',
      currentText: currentPersona,
      proposedText: `${currentPersona.replace(/\s+$/, '')}\n${guidance}`,
      rationale: `角色 ${roleId} 窗口内工具失败 ${bucket.failures.length}/${bucket.total} 次（${Math.round((bucket.failures.length / bucket.total) * 100)}%），高频失败工具 ${topTool}——建议在 persona 追加针对性警示。`,
      source: 'heuristic:role-failure',
      evidence: {
        windowHours: deps.windowHours,
        eventCounts: { toolCalls: bucket.total, failures: bucket.failures.length },
        samples: [...new Set(bucket.failures)].slice(0, 5),
      },
    });
  }
  return out;
}

/**
 * #640：纪律条款违规代理信号——采集 → 记账 → 30 天计数。
 * 配置缺失 / 无 discipline 条款 / 命令失败 → 零信号。阈值判断与晋升提案在
 * runScan 侧（discipline-promotion，默认 report-only），本函数只出数。
 */
async function disciplineSignalCounts(
  deps: GeneratorDeps,
): Promise<{ collected: number; counts: DisciplineViolationCount[] }> {
  const config = await loadDisciplineSignalConfig(deps.paths.repoRoot);
  if (!config || config.signals.length === 0) return { collected: 0, counts: [] };
  const disciplineRuleIds = new Set(
    // catalog 视图全量（含 discipline 登记条目）——只读可执行面会让 discipline
    // 从进化视野消失（§8.9）；5.1 降级 getEffectiveConstraints 同口径
    (await readConstraintCatalogEntries(deps.paths.repoRoot))
      .filter(e => e.channel === 'discipline')
      .map(e => e.id),
  );
  if (disciplineRuleIds.size === 0) return { collected: 0, counts: [] };

  const collected = await collectDisciplineIncidents({
    repoRoot: deps.paths.repoRoot,
    config,
    disciplineRuleIds,
    windowHours: deps.windowHours,
    ...(deps.disciplineRunner ? { runner: deps.disciplineRunner } : {}),
  });
  const { appended } = await appendIncidents(deps.fileStore, collected.entries);
  const counts = summarizeDisciplineViolations(await loadIncidentLedger(deps.fileStore), {
    repoRoot: deps.paths.repoRoot,
    disciplineRuleIds,
  });
  if (collected.entries.length > 0 || counts.length > 0) {
    logger.info('[Evolution] discipline signals', {
      collected: collected.entries.length,
      appended,
      skipped: collected.skipped,
      counts: counts.map(c => ({ ruleId: c.ruleId, count: c.count })),
    });
  }
  return { collected: appended, counts };
}

/**
 * 跑一轮提案生成：读信号 → 三条链路 → 去重 → 落盘（pending）。
 * 绝不生效任何提案 —— 生效只在人类 approve 后由 applier 执行。
 */
export async function generateEvolutionProposals(deps: GeneratorDeps): Promise<GenerationResult> {
  const { fileStore } = deps;
  const signals = await loadWindowSignals(deps.paths, deps.windowHours);
  // #640 影子期：代理信号采集 + 计数（只记账，不产提案；配置缺失保守安静）
  const discipline = await disciplineSignalCounts(deps).catch(err => {
    logger.warn('[Evolution] discipline signal collection failed', { error: String(err) });
    return { collected: 0, counts: [] as DisciplineViolationCount[] };
  });
  // #602 D5：事故台账条目计数（只观测进 scanned，不进启发式——纪律事故与注入失败语义不同源）
  const incidents = (await loadIncidentLedger(fileStore).catch(() => [])).length;
  const skipped: Record<string, number> = {};

  const constraintResult = await constraintProposals(deps).catch(err => {
    logger.warn('[Evolution] constraint proposal generation failed', { error: String(err) });
    return { proposals: [] as RawProposal[], reportOnly: 0 };
  });
  if (constraintResult.reportOnly > 0) skipped['report-only-candidate'] = constraintResult.reportOnly;

  const raw: RawProposal[] = [
    ...constraintResult.proposals,
    ...promptTemplateProposals(signals, deps),
    ...(await rolePresetProposals(signals, deps).catch(err => {
      logger.warn('[Evolution] role preset proposal generation failed', { error: String(err) });
      return [] as RawProposal[];
    })),
  ];

  // 去重：同目标已有 pending/approved（未闭环）→ 跳过；同目标已提过（历史任意状态，stale 除外）→ 跳过
  const existing = await deps.proposalStore.list();
  // TTL 清扫（#602 D2）：超期未审的 pending/approved 惰性转 stale —— 不开定时器，
  // 随每轮生成顺手做；stale 不再占 open 位，也未被人审过，允许同文案重提（不占 duplicate 位）。
  const staled: string[] = [];
  for (const p of existing) {
    if (!isProposalExpired(p)) continue;
    await deps.proposalStore.update(p.id, { status: 'stale', staledAt: new Date().toISOString() });
    p.status = 'stale';
    staled.push(p.id);
  }
  // 抑重键（#624）：constraint 类提案（带 constraintChange）按 `targetType:targetId:constraintChange`
  // 判重——proposedText 内嵌统计数字每日漂移会让 rejected 提案换数字复现；其余类型维持
  // `targetType:targetId:proposedText` 原口径。
  const duplicateKeyOf = (p: Pick<EvolutionProposalData, 'targetType' | 'targetId' | 'proposedText'> & { targetRepo?: string; constraintChange?: EvolutionProposalData['constraintChange'] }): string =>
    p.constraintChange
      ? `${p.targetRepo ?? ''}:${p.targetType}:${p.targetId}:${p.constraintChange}`
      : `${p.targetRepo ?? ''}:${p.targetType}:${p.targetId}:${p.proposedText}`;
  const openTargets = new Set(
    existing.filter(p => p.status === 'pending' || p.status === 'approved').map(p => `${p.targetRepo ?? ''}:${p.targetType}:${p.targetId}`),
  );
  const exactKeys = new Set(
    existing.filter(p => p.status !== 'stale').map(duplicateKeyOf),
  );

  const created: EvolutionProposalData[] = [];
  for (const rawProposal of raw) {
    const r = { ...rawProposal, targetRepo: deps.paths.repoRoot };
    const targetKey = `${r.targetRepo}:${r.targetType}:${r.targetId}`;
    if (openTargets.has(targetKey)) { skipped['open-exists'] = (skipped['open-exists'] ?? 0) + 1; continue; }
    if (exactKeys.has(duplicateKeyOf(r))) { skipped['duplicate'] = (skipped['duplicate'] ?? 0) + 1; continue; }

    const seq = await deps.proposalStore.allocateSeq();
    const proposal: EvolutionProposalData = {
      id: formatEvolutionId(seq),
      seq,
      targetType: r.targetType,
      targetRepo: r.targetRepo,
      targetId: r.targetId,
      action: r.action,
      ...(r.constraintChange ? { constraintChange: r.constraintChange } : {}),
      ...(r.targetProfileIds ? { targetProfileIds: r.targetProfileIds } : {}),
      currentText: r.currentText,
      proposedText: r.proposedText,
      rationale: r.rationale,
      evidence: r.evidence,
      status: 'pending',
      source: r.source,
      createdAt: new Date().toISOString(),
    };
    await deps.proposalStore.create(proposal);
    created.push(proposal);
  }

  return {
    created,
    skipped,
    staled,
    scanned: {
      constraintTraces: signals.constraintTraces.length,
      toolCalls: signals.toolCalls.length,
      outcomes: signals.outcomes.length,
      incidents,
      disciplineSignals: discipline.collected,
    },
    disciplineCounts: discipline.counts,
  };
}
