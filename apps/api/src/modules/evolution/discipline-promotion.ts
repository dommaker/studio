/**
 * 纪律条款晋升机制（#640 Step 2，默认 report-only）：
 * docs/plans/2026-12-discipline-proxy-counting.md「闸门与证据模型」「设计决定 10」。
 *
 * 链路：30 天计数（discipline-signals）→ 阈值判断 → 证据四样 → review-proposal
 * 正本 kind='constraint' 卡（action='promote'）。阈值由治理人在仓内映射文件配置
 * （promoteThreshold），机制不代选：缺省无阈值 = 永不提案。
 *
 * report/on（EVOLUTION_DISCIPLINE_PROMOTE，缺省 report）：report 只出诊断
 * （runScan 返回值 / 日志），零提案零卡片零写入；显式 on 才立案发卡。抑重键
 * `promote:<ruleId>`——同 ruleId 已有任意状态（含 rejected）的 promote 提案不再提，
 * 重提须携新证据（#624 口径；重提通道本步未实现）。
 *
 * 证据四样（缺就显式标缺，不编数字）：
 *   1. 频率 = 窗口计数；
 *   2. 标注精确率 = discipline-labels 聚合；无标注 → null（「待采集」）。口径：取全量
 *      最新裁定、不按窗口截断——人工标注是稀缺的耐久信号，样本本身固定；
 *   3. 后果相关性 = 违规事件后 followHours 内的 ci-red/review-reject 对照；
 *      违规或后果样本 < MIN_SAMPLES → null（「待采集」）；
 *   4. 目标 checker dry-run 误拦评估 = 固定 'pending-step3'（毕业换装依赖 harness#223，
 *      本步不产出假数据）。
 *
 * 毕业写入归 Step 3：本模块产出的卡 approve 在 constraint-adapter 一律 aborted，
 * 不写任何配置文件。
 */
import { randomUUID } from 'node:crypto';
import { submitProposal, type ReviewProposalAdapter } from '../review-proposal/index.js';
import { readConstraintCatalogEntries } from './constraint-views.js';
import type { IncidentEntry } from './incident-ledger.js';
import {
  DISCIPLINE_COUNT_WINDOW_DAYS,
  type DisciplineSignalConfig,
  type DisciplineViolationCount,
} from './discipline-signals.js';
import { summarizeDisciplinePrecision, type DisciplineLabelEntry } from './discipline-labels.js';
import type {
  ConstraintProposal,
  DisciplinePromotionConsequence,
  DisciplinePromotionPrecision,
} from './constraint-adapter.js';

/** 模式开关 env：仅显式 'on' 开卡；缺省 report（诊断只读） */
export const DISCIPLINE_PROMOTE_ENV = 'EVOLUTION_DISCIPLINE_PROMOTE';

export type DisciplinePromoteMode = 'report' | 'on';

export function resolveDisciplinePromoteMode(raw: string | undefined | null): DisciplinePromoteMode {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'on' ? 'on' : 'report';
}

/** 后果相关性回看窗口：违规事件后 followHours 内出现的 ci-red / review-reject */
export const DISCIPLINE_CONSEQUENCE_FOLLOW_HOURS = 48;

/** 后果相关性最小样本数（违规与后果各需达到；不足 → null「待采集」） */
export const DISCIPLINE_CONSEQUENCE_MIN_SAMPLES = 3;

export interface DisciplinePromotionCandidate {
  repo: string;
  ruleId: string;
  threshold: number;
  count: number;
  detectors: string[];
}

/**
 * 阈值判断（纯函数）：有效阈值 = 同 ruleId 映射条目中最小的 promoteThreshold
 * （一条规则多检测器时按最积极阈值触发）；无阈值配置 → 永不提案。
 * 边界口径：count ≥ threshold 即达标。
 */
export function evaluateDisciplinePromotionThresholds(
  counts: readonly DisciplineViolationCount[],
  config: DisciplineSignalConfig | null,
): DisciplinePromotionCandidate[] {
  if (!config) return [];
  const thresholds = new Map<string, number>();
  for (const signal of config.signals) {
    const threshold = signal.promoteThreshold;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0) continue;
    const prev = thresholds.get(signal.ruleId);
    if (prev === undefined || threshold < prev) thresholds.set(signal.ruleId, threshold);
  }
  if (thresholds.size === 0) return [];

  const candidates: DisciplinePromotionCandidate[] = [];
  for (const count of counts) {
    const threshold = thresholds.get(count.ruleId);
    if (threshold === undefined || count.count < threshold) continue;
    candidates.push({
      repo: count.repo,
      ruleId: count.ruleId,
      threshold,
      count: count.count,
      detectors: [...count.detectors],
    });
  }
  return candidates.sort((a, b) => a.ruleId.localeCompare(b.ruleId));
}

export interface DisciplineConsequenceOptions {
  repoRoot: string;
  ruleId: string;
  sinceMs: number;
  nowMs: number;
  followHours?: number;
  minSamples?: number;
}

/**
 * 后果相关性（确定性、可复现）：窗口内本仓的违规事件（带 ruleId 的计数条目）
 * 与后果事件（无 ruleId 的 ci-red / review-reject 历史台账条目）对照——
 * 落在某条违规之后 followHours 内的后果计为「已关联」。
 * 违规或后果事件数低于最小样本 → null（待采集）；他仓/旧格式无 repo 条目不计。
 */
export function summarizeDisciplineConsequence(
  incidents: readonly IncidentEntry[],
  options: DisciplineConsequenceOptions,
): DisciplinePromotionConsequence | null {
  const followHours = options.followHours ?? DISCIPLINE_CONSEQUENCE_FOLLOW_HOURS;
  const minSamples = options.minSamples ?? DISCIPLINE_CONSEQUENCE_MIN_SAMPLES;
  const followMs = followHours * 3600_000;

  const violationTimes: number[] = [];
  const consequenceTimes: number[] = [];
  for (const entry of incidents) {
    if (entry.repo !== options.repoRoot) continue;
    const ts = Date.parse(entry.date);
    if (!Number.isFinite(ts) || ts < options.sinceMs || ts > options.nowMs) continue;
    if (entry.ruleId === options.ruleId) {
      violationTimes.push(ts);
    } else if (!entry.ruleId && (entry.kind === 'ci-red' || entry.kind === 'review-reject')) {
      consequenceTimes.push(ts);
    }
  }
  if (violationTimes.length < minSamples || consequenceTimes.length < minSamples) return null;

  let linked = 0;
  for (const ts of consequenceTimes) {
    if (violationTimes.some(v => ts >= v && ts - v <= followMs)) linked++;
  }
  return {
    followHours,
    violationEvents: violationTimes.length,
    consequenceEvents: consequenceTimes.length,
    linked,
  };
}

/**
 * 标注精确率聚合（按 repo+ruleId 跨 detector 求和；全量最新裁定，不按窗口截断）。
 * 无任何标注 → null（卡面标「待采集」）。
 */
export function aggregateDisciplinePromotionPrecision(
  labels: readonly DisciplineLabelEntry[],
  incidents: readonly IncidentEntry[],
  options: { repoRoot: string; ruleId: string },
): DisciplinePromotionPrecision | null {
  const stats = summarizeDisciplinePrecision([...labels], [...incidents])
    .filter(s => s.repo === options.repoRoot && s.ruleId === options.ruleId);
  const labeled = stats.reduce((n, s) => n + s.labeled, 0);
  if (labeled === 0) return null;
  const violations = stats.reduce((n, s) => n + s.violations, 0);
  return {
    labeled,
    violations,
    falsePositives: labeled - violations,
    precision: Math.round((violations / labeled) * 1000) / 1000,
  };
}

/** 阈值达标候选的诊断（report 模式输出；证据缺失分支显式为 null） */
export interface DisciplinePromotionDiagnostic {
  repo: string;
  ruleId: string;
  threshold: number;
  count: number;
  precision: DisciplinePromotionPrecision | null;
  consequence: DisciplinePromotionConsequence | null;
}

export interface DisciplinePromotionScanOptions {
  adapter: ReviewProposalAdapter<ConstraintProposal>;
  repoRoot: string;
  counts: readonly DisciplineViolationCount[];
  config: DisciplineSignalConfig | null;
  labels: readonly DisciplineLabelEntry[];
  incidents: readonly IncidentEntry[];
  mode: DisciplinePromoteMode;
  /** on 模式：true 发卡；false 只落提案（测试口径同 postCard） */
  postCard: boolean;
  windowDays?: number;
  nowMs?: number;
}

export interface DisciplinePromotionScanResult {
  mode: DisciplinePromoteMode;
  /** 阈值达标诊断（report 与 on 都返回，供 runScan 日志 / 返回值） */
  candidates: DisciplinePromotionDiagnostic[];
  created: ConstraintProposal[];
  /** 跳过原因 → 计数（already-proposed / rule-not-found） */
  skipped: Record<string, number>;
  posted: number;
}

/**
 * 晋升扫描：阈值 → 证据四样 → （仅 on 模式）立案发卡。
 * report：纯诊断，不读提案库、不写文件、不发卡；on：同 ruleId 任意状态提案即抑重。
 */
export async function scanDisciplinePromotions(
  options: DisciplinePromotionScanOptions,
): Promise<DisciplinePromotionScanResult> {
  const nowMs = options.nowMs ?? Date.now();
  const windowDays = options.windowDays ?? DISCIPLINE_COUNT_WINDOW_DAYS;
  const sinceMs = nowMs - windowDays * 86_400_000;

  const candidates: DisciplinePromotionDiagnostic[] = evaluateDisciplinePromotionThresholds(
    options.counts,
    options.config,
  ).map(candidate => ({
    repo: candidate.repo,
    ruleId: candidate.ruleId,
    threshold: candidate.threshold,
    count: candidate.count,
    precision: aggregateDisciplinePromotionPrecision(options.labels, options.incidents, {
      repoRoot: candidate.repo,
      ruleId: candidate.ruleId,
    }),
    consequence: summarizeDisciplineConsequence(options.incidents, {
      repoRoot: candidate.repo,
      ruleId: candidate.ruleId,
      sinceMs,
      nowMs,
    }),
  }));

  if (options.mode === 'report') {
    return { mode: 'report', candidates, created: [], skipped: {}, posted: 0 };
  }

  const skipped: Record<string, number> = {};
  const skip = (reason: string): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  const existing = await options.adapter.store.listProposals();
  const consumed = new Set(
    existing.filter(p => p.action === 'promote' && p.constraintId).map(p => p.constraintId),
  );
  // catalog 视图全量（含 discipline 登记条目）——只读可执行面会让 discipline
  // 从晋升视野消失（§8.9）；5.1 降级 getEffectiveConstraints 同口径
  const effective = await readConstraintCatalogEntries(options.repoRoot);
  const created: ConstraintProposal[] = [];
  let posted = 0;

  for (const candidate of candidates) {
    if (consumed.has(candidate.ruleId)) { skip('already-proposed'); continue; }
    const constraint = effective.find(
      c => c.id === candidate.ruleId && (c.channel ?? 'gate') === 'discipline',
    );
    if (!constraint?.rule) { skip('rule-not-found'); continue; }

    const mapping = options.config?.signals.find(s => s.ruleId === candidate.ruleId);
    const proposal: ConstraintProposal = {
      id: randomUUID(),
      createdAt: new Date(nowMs).toISOString(),
      action: 'promote',
      repoRoot: options.repoRoot,
      constraintId: candidate.ruleId,
      rule: constraint.rule,
      checker: null,
      params: {},
      severity: 'warning',
      message: constraint.message || `违反纪律：${constraint.rule}`,
      ...(mapping ? { detector: { id: mapping.detector, params: mapping.params ?? {} } } : {}),
      dedupeKey: `promote:${candidate.ruleId}`,
      promotionEvidence: {
        windowDays,
        frequency: candidate.count,
        precision: candidate.precision,
        consequence: candidate.consequence,
        checkerDryRun: 'pending-step3',
      },
    };
    if (options.postCard) {
      const result = await submitProposal(options.adapter, proposal);
      if (result.posted) posted++;
    } else {
      await options.adapter.store.appendProposal(proposal);
    }
    consumed.add(candidate.ruleId);
    created.push(proposal);
  }

  return { mode: 'on', candidates, created, skipped, posted };
}
