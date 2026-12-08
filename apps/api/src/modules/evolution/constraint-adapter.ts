/**
 * constraint-adapter（ADR-0033 块 3 子项 7/8）— 约束生命周期提案 adapter
 * （review-proposal 正本新 kind `constraint`，cardType `constraint_proposal`）。
 *
 * 与 kind='evolution'（review-adapter.ts，退休/调参等存量约束演进）分工：
 * evolution 管「既有内置约束的退休/禁用」；本 adapter 管「两层约束」的三个动作：
 *   - action='new'（子项 7）：知识→约束。runScan 查知识库带 `constraintCandidate`
 *     标签的条目（harness ≥1.12.0 升 proven 时自动打标），产「新约束提案」卡；
 *     approve → 追加进目标仓 `.harness/constraints.yml`（append，不动既有条目）
 *     + git commit 留痕（trailer `Governance-Approved: <提案号>`，同退休 applier 口径）。
 *   - action='upgrade'（子项 8）：应用层→通用层升级提案，见 propose-upgrade 端点
 *     （harness/constraints.routes.ts）；approve → 调 harness `packProposal` 库函数。
 *   - action='register'（#640 Step 1.5 入池人闸）：纪律条款经提案 + 人审登记入池。
 *     立案时对检测器目录做 dry-run（证据 = 窗口/命中数/样本 ref），approve 只激活
 *     映射（constraints.yml channel=discipline + discipline-signals.yml），不首次
 *     运行检测器；reject 零副作用，同 ruleId 任意状态含 rejected 不重复提。
 *   - action='promote'（#640 Step 2 晋升闸）：纪律条款计数达到映射配置阈值后产晋升
 *     提案（证据四样：频率/标注精确率/后果相关性/checker dry-run，缺失分支显式标注）。
 *     毕业写入归 Step 3（依赖 harness#223），本步 approve 一律 aborted，不写任何配置。
 *
 * 防重复提案：提案记录本身即消耗标记——扫描时跳过已有任何状态提案引用的 entryId
 * （含已驳回：人判不做约束即终局，不再骚扰），不回写知识条目。
 *
 * 存储：正本默认物化 `<dataDir>/constraint-proposals.jsonl`（无形态例外，
 * 不走 evolution EP-XXXX.json 自定义 store）。卡不支持编辑（不发明新交互）：
 * checker/参数推断不出 → 卡面标「待确认」，onApprove 以 aborted 拒落盘
 * （参数残缺的条目会让 harness 加载期抛错，不能写进 constraints.yml）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import yaml from 'js-yaml';
import { getEffectiveConstraints, packProposal, type KnowledgeEntry } from '@dommaker/harness';
import { FileStore } from '@dommaker/studio-shared';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import {
  getReviewProposalAdapter,
  registerReviewProposalAdapter,
  type ApproveOutcome,
  type ReviewProposalAdapter,
} from '../review-proposal/index.js';
import { submitProposal } from '../review-proposal/index.js';
import { runCmd } from './applier.js';
import {
  DISCIPLINE_COUNT_WINDOW_DAYS,
  DISCIPLINE_DETECTOR_IDS,
  disciplineSignalsConfigPath,
  dryRunDisciplineDetector,
  loadDisciplineSignalConfig,
  type DisciplineCommandRunner,
} from './discipline-signals.js';
import { logger } from '@dommaker/studio-shared/node';

/** 晋升证据：标注精确率（#640 Step 2 设计决定 10 之一；无标注 → null「待采集」） */
export interface DisciplinePromotionPrecision {
  labeled: number;
  violations: number;
  falsePositives: number;
  precision: number;
}

/** 晋升证据：后果相关性（违规事件后 followHours 内 ci-red / review-reject 对照） */
export interface DisciplinePromotionConsequence {
  followHours: number;
  violationEvents: number;
  consequenceEvents: number;
  linked: number;
}

/**
 * 晋升证据四样（#640 Step 2）：数字只进本字段，卡面文案稳定、不随每日统计漂移。
 * precision / consequence 为 null = 样本未就绪（卡面标「待采集」，不编数字）；
 * checkerDryRun 固定 'pending-step3'（毕业换装依赖 harness#223）。
 */
export interface DisciplinePromotionEvidence {
  windowDays: number;
  frequency: number;
  precision: DisciplinePromotionPrecision | null;
  consequence: DisciplinePromotionConsequence | null;
  checkerDryRun: 'pending-step3';
}

/** 约束提案载荷（行形态：{ kind:'proposal', ... } 落 constraint-proposals.jsonl） */
export interface ConstraintProposal {
  id: string;
  createdAt: string;
  /**
   * new = 知识→新约束（子项 7）；upgrade = 应用层→通用层（子项 8）；
   * register = 纪律条款入池（#640 Step 1.5：dry-run 证据 + 人审，批准只激活计数映射）；
   * promote = 纪律条款晋升（#640 Step 2：阈值 + 证据四样，毕业写入待 Step 3）
   */
  action: 'new' | 'upgrade' | 'register' | 'promote';
  /** 目标仓根（绝对路径，约束生效落点仓） */
  repoRoot: string;
  /** 约束 id（app_ 前缀；new=新建 id，upgrade=既有应用层 id） */
  constraintId: string;
  /** 约束条文（卡面草稿，approve 即按卡面落定） */
  rule: string;
  /** checker 模板 id；无法从知识条目推断 → null（卡面标「待确认」，不可批准落盘） */
  checker: 'regex-scan' | 'file-exists' | null;
  /** checker 参数草稿（模板口径见 harness templated checkers） */
  params: Record<string, unknown>;
  severity: 'error' | 'warning' | 'info';
  /** 违规提示文案（草稿） */
  message: string;
  /** 使用统计白话句（action='upgrade' 卡面展示，如「累计评估 60 次，拦到 0 次」） */
  statsText?: string;
  /** 来源知识条目（action='new' 必有；其 id 兼作防重复提案消耗标记键） */
  sourceEntry?: { id: string; title: string };
  /** 规则原文出处（action='register' 必填；文档 + 可选锚点，供人审核对治理原文） */
  source?: { doc: string; anchor?: string };
  /** 检测器映射（action='register' 必填 / action='promote' 记录在案检测器）：目录 id + 参数 */
  detector?: { id: string; params: Record<string, unknown> };
  /** dry-run 证据（action='register' 必填；提交时现场生成，approve 不复跑） */
  dryRun?: { windowDays: number; hits: number; sampleRefs: string[]; generatedAt: string };
  /** 抑重键（#640 Step 2）：promote = `promote:<ruleId>`；任意状态含 rejected 不重复提 */
  dedupeKey?: string;
  /** 晋升证据（action='promote' 必填；缺失分支显式为 null / pending-step3，不编数据） */
  promotionEvidence?: DisciplinePromotionEvidence;
  /** 预计误报类（action='register' 可选，人审参考） */
  expectedFalsePositiveClasses?: string[];
  /** 建议阈值（action='register' 可选，Step 2 晋升参考） */
  suggestedThreshold?: number;
  /** 立案理由（action='register' 可选，卡面展示） */
  rationale?: string;
}

/** 每轮扫描最多产出的新约束提案数（保守原则，同 generator (a) 链路口径） */
const MAX_NEW_CONSTRAINT_PROPOSALS_PER_RUN = 3;

function truncate(s: string, max: number): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** 约束 id 草稿：app_ + 标题 slug（纯中文标题 slug 为空 → 退 entry id 兜底） */
export function draftConstraintId(entry: { id: string; title: string }): string {
  const slug = entry.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
    .replace(/_+$/g, '');
  const base = slug || entry.id.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `app_${base || 'unnamed'}`;
}

/** 正则元字符探测：内容里的 inline-code/代码围栏 token 像正则且可编译 → 预填 regex-scan 草稿 */
const REGEX_META = /[\^$\\[\]()+?|{}]/;

export function inferCheckerDraft(content: string): Pick<ConstraintProposal, 'checker' | 'params'> {
  const tokens: string[] = [];
  for (const m of content.matchAll(/```(?:\w+)?\n([\s\S]*?)```/g)) tokens.push(...m[1].split('\n'));
  for (const m of content.matchAll(/`([^`\n]+)`/g)) tokens.push(m[1]);
  for (const t of tokens) {
    const cand = t.trim();
    if (!cand || cand.length > 200 || !REGEX_META.test(cand)) continue;
    try {
      // eslint-disable-next-line no-new
      new RegExp(cand);
      return { checker: 'regex-scan', params: { pattern: cand } };
    } catch { /* 不可编译 → 下一个候选 */ }
  }
  return { checker: null, params: {} };
}

/** checker 参数完备性校验（与 harness 模板 validateParams 同口径的最小集；残缺条目落盘会让加载期抛错） */
function checkerParamsReady(p: ConstraintProposal): string | null {
  if (!p.checker) return 'checker 模板待确认（无法从知识条目推断），请人工补全后改走手工落盘，或 reject 本卡';
  if (p.checker === 'regex-scan') {
    if (typeof p.params.pattern !== 'string' || p.params.pattern.length === 0) {
      return 'regex-scan 参数 pattern 待确认';
    }
    return null;
  }
  // file-exists：path 与 glob 至少填一个
  if (typeof p.params.path !== 'string' && typeof p.params.glob !== 'string') {
    return 'file-exists 参数 path/glob 待确认（至少填一个）';
  }
  return null;
}

/** 应用层约束文件（ADR-0033 §1）：<repoRoot>/.harness/constraints.yml，constraints 为条目列表 */
interface AppConstraintsFile {
  constraints?: Array<Record<string, unknown>>;
  [k: string]: unknown;
}

function readAppConstraints(file: string): AppConstraintsFile {
  if (!fs.existsSync(file)) return {};
  const raw = (yaml.load(fs.readFileSync(file, 'utf-8')) as AppConstraintsFile | null) ?? {};
  if (raw.constraints !== undefined && !Array.isArray(raw.constraints)) {
    throw new Error(`${file} 的 constraints 段不是列表（文件损坏，不静默放行）`);
  }
  return raw;
}

/** 纪律映射文件（<repoRoot>/.harness/discipline-signals.yml）：signals 为条目列表 */
interface DisciplineSignalsFile {
  signals?: Array<Record<string, unknown>>;
  [k: string]: unknown;
}

function readSignalsFile(file: string): DisciplineSignalsFile {
  if (!fs.existsSync(file)) return {};
  const raw = (yaml.load(fs.readFileSync(file, 'utf-8')) as DisciplineSignalsFile | null) ?? {};
  if (raw.signals !== undefined && !Array.isArray(raw.signals)) {
    throw new Error(`${file} 的 signals 段不是列表（文件损坏，不静默放行）`);
  }
  return raw;
}

/** 卡面「未入池现状」：只读探测两处落点（渲染期读取失败按缺失处理，不影响审批） */
function readRegisterState(repoRoot: string, constraintId: string): {
  constraintChannel: string | null;
  mappingDetector: string | null;
} {
  let constraintChannel: string | null = null;
  try {
    const raw = readAppConstraints(path.join(repoRoot, '.harness', 'constraints.yml'));
    const entry = (raw.constraints ?? []).find(e => e?.id === constraintId);
    if (entry) constraintChannel = typeof entry.channel === 'string' ? entry.channel : 'gate';
  } catch { /* 渲染期只读探测，失败按缺失 */ }
  let mappingDetector: string | null = null;
  try {
    const raw = readSignalsFile(disciplineSignalsConfigPath(repoRoot));
    const hit = (raw.signals ?? []).find(s => s?.ruleId === constraintId);
    if (hit && typeof hit.detector === 'string') mappingDetector = hit.detector;
  } catch { /* 同上 */ }
  return { constraintChannel, mappingDetector };
}

/**
 * action='register' 落盘（#640 Step 1.5 入池人闸）：双文件写入 ——
 *   - constraints.yml：追加 { channel:'discipline', severity:'warning' }（无 checker/params，
 *     harness 只登记不执行）
 *   - discipline-signals.yml：追加 detector → ruleId 映射（激活即从下一轮扫描开始计数）
 * 写后复读验证（getEffectiveConstraints + loadDisciplineSignalConfig），失败恢复两个文件；
 * approve 只激活映射，不触检测器首次运行（dry-run 已在提案生成时完成）。
 * 两处均已存在 → 幂等短路；既有条款非 discipline 通道 → 拒绝覆盖。
 * git commit 留痕（trailer `Governance-Approved: <提案号>`），失败降级 warn。
 */
async function applyRegisterConstraint(
  p: ConstraintProposal,
): Promise<{ detail: string; committed?: boolean; sha?: string }> {
  if (!path.isAbsolute(p.repoRoot) || !fs.existsSync(p.repoRoot) || !fs.statSync(p.repoRoot).isDirectory()) {
    throw new Error(`invalid repoRoot: ${p.repoRoot}（必须是存在的绝对路径目录）`);
  }
  if (!p.constraintId.startsWith('app_')) {
    throw new Error(`discipline constraint id must have app_ prefix: ${p.constraintId}`);
  }
  if (!p.rule?.trim()) throw new Error('register proposal missing rule text');
  if (!p.detector || !DISCIPLINE_DETECTOR_IDS.includes(p.detector.id)) {
    throw new Error(`register proposal references unknown detector: ${p.detector?.id ?? '(missing)'}`);
  }
  if (!p.dryRun || !(p.dryRun.windowDays > 0)) {
    throw new Error('register proposal missing dry-run evidence（无证据的入池提案不受理）');
  }

  const constraintsFile = path.join(p.repoRoot, '.harness', 'constraints.yml');
  const signalsFile = disciplineSignalsConfigPath(p.repoRoot);
  const rawConstraints = readAppConstraints(constraintsFile);
  const constraintsEntries = [...(rawConstraints.constraints ?? [])];
  const existingConstraint = constraintsEntries.find(e => e?.id === p.constraintId);
  if (existingConstraint) {
    const channel = typeof existingConstraint.channel === 'string' ? existingConstraint.channel : 'gate';
    if (channel !== 'discipline') {
      throw new Error(`constraint '${p.constraintId}' already exists with channel=${channel}（拒绝覆盖为非 discipline）`);
    }
  }
  const rawSignals = readSignalsFile(signalsFile);
  const signals = [...(rawSignals.signals ?? [])];
  const mappingIndex = signals.findIndex(s => s?.ruleId === p.constraintId && s?.detector === p.detector!.id);

  if (existingConstraint && mappingIndex >= 0) {
    return {
      detail: `discipline constraint '${p.constraintId}' already registered（idempotent short-circuit，未写文件）`,
      committed: false,
    };
  }

  const backups: Array<{ file: string; content: string | null }> = [];
  const backup = (file: string): void => {
    backups.push({ file, content: fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null });
  };
  const restore = (): void => {
    for (const b of backups) {
      if (b.content === null) fs.rmSync(b.file, { force: true });
      else fs.writeFileSync(b.file, b.content, 'utf-8');
    }
  };

  backup(constraintsFile);
  backup(signalsFile);
  const written: string[] = [];
  if (!existingConstraint) {
    constraintsEntries.push({
      id: p.constraintId,
      rule: p.rule,
      severity: 'warning',
      channel: 'discipline',
      message: p.message || `违反纪律：${p.rule}`,
    });
    fs.mkdirSync(path.dirname(constraintsFile), { recursive: true });
    fs.writeFileSync(constraintsFile, yaml.dump({ ...rawConstraints, constraints: constraintsEntries }, { lineWidth: 120 }), 'utf-8');
    written.push(path.relative(p.repoRoot, constraintsFile));
  }
  if (mappingIndex < 0) {
    signals.push({
      detector: p.detector.id,
      ruleId: p.constraintId,
      ...(Object.keys(p.detector.params ?? {}).length > 0 ? { params: p.detector.params } : {}),
    });
    fs.mkdirSync(path.dirname(signalsFile), { recursive: true });
    fs.writeFileSync(signalsFile, yaml.dump({ ...rawSignals, signals }, { lineWidth: 120 }), 'utf-8');
    written.push(path.relative(p.repoRoot, signalsFile));
  }

  // 写后复读验证：生效集必须含该 id 且 channel=discipline；映射文件必须可解析且含本条映射
  try {
    const effective = getEffectiveConstraints(p.repoRoot);
    const entry = effective.find(c => c.id === p.constraintId);
    if (!entry) throw new Error(`constraint '${p.constraintId}' not in effective set after write`);
    if ((entry.channel ?? 'gate') !== 'discipline') {
      throw new Error(`constraint '${p.constraintId}' channel is '${entry.channel ?? 'gate'}' after write (expected discipline)`);
    }
    const config = await loadDisciplineSignalConfig(p.repoRoot);
    if (!config || !config.signals.some(s => s.ruleId === p.constraintId && s.detector === p.detector!.id)) {
      throw new Error(`mapping ${p.constraintId} → ${p.detector.id} not readable after write`);
    }
  } catch (err) {
    restore();
    throw new Error(`discipline registration failed verification, restored backup: ${String(err)}`);
  }

  try {
    const add = await runCmd('git', ['-C', p.repoRoot, 'add', '--', ...written]);
    if (add.code !== 0) throw new Error(`git add failed: ${(add.stderr || add.stdout).slice(0, 300)}`);
    const subject = `chore(evolution): register discipline constraint ${p.constraintId} (${p.id})`;
    const body = `纪律条款入池提案自动生效留痕：${p.id}（${p.constraintId} ← ${p.detector.id}）\n\nGovernance-Approved: ${p.id}`;
    const commit = await runCmd('git', ['-C', p.repoRoot, 'commit', '-m', subject, '-m', body]);
    if (commit.code !== 0) throw new Error(`git commit failed: ${(commit.stderr || commit.stdout).slice(0, 300)}`);
    const head = await runCmd('git', ['-C', p.repoRoot, 'rev-parse', 'HEAD']);
    return {
      detail: `registered discipline constraint '${p.constraintId}'（${p.detector.id} 映射已激活，未触发首次检测器运行）`,
      committed: true,
      ...(head.code === 0 ? { sha: head.stdout.trim() } : {}),
    };
  } catch (err) {
    logger.warn('[Constraint] discipline registration commit 失败（不阻断落盘结果）', { id: p.id, error: String(err) });
    return {
      detail: `registered discipline constraint '${p.constraintId}'（commit 留痕失败）`,
      committed: false,
    };
  }
}

/**
 * action='new' 落盘：追加进 <repoRoot>/.harness/constraints.yml + git commit 留痕。
 * 纪律与退休 applier 同形：写前备份、写后验证（getEffectiveConstraints 必须能加载且含新 id，
 * 加载抛错 = 参数/schema 坏 → 回滚）、失败回滚备份；commit 失败降级 warn 不阻断。
 */
async function applyNewConstraint(p: ConstraintProposal): Promise<{ detail: string; committed?: boolean; sha?: string }> {
  if (!path.isAbsolute(p.repoRoot) || !fs.existsSync(p.repoRoot) || !fs.statSync(p.repoRoot).isDirectory()) {
    throw new Error(`invalid repoRoot: ${p.repoRoot}（必须是存在的绝对路径目录）`);
  }
  const notReady = checkerParamsReady(p);
  if (notReady) throw new Error(`cannot apply incomplete checker draft: ${notReady}`);

  const file = path.join(p.repoRoot, '.harness', 'constraints.yml');
  const raw = readAppConstraints(file);
  const entries = [...(raw.constraints ?? [])];
  if (entries.some(e => e?.id === p.constraintId)) {
    return { detail: `constraint '${p.constraintId}' already present in constraints.yml（幂等短路，未写文件）` };
  }
  entries.push({
    id: p.constraintId,
    rule: p.rule,
    checker: p.checker,
    params: p.params,
    severity: p.severity,
    message: p.message,
  });

  const backupPath = fs.existsSync(file)
    ? `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
    : null;
  if (backupPath) fs.copyFileSync(file, backupPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, yaml.dump({ ...raw, constraints: entries }, { lineWidth: 120 }), 'utf-8');

  // 写后验证：生效集加载（含应用层校验：app_ 前缀/模板存在/params schema）+ 新 id 必须在集内；
  // 失败回滚备份（js-yaml 重写不保留原文件注释，与 harness CLI 一致，回滚可还原）
  try {
    const effective = getEffectiveConstraints(p.repoRoot);
    if (!effective.some(c => c.id === p.constraintId)) {
      throw new Error(`constraint '${p.constraintId}' not in effective set after write`);
    }
  } catch (err) {
    if (backupPath) fs.copyFileSync(backupPath, file);
    else fs.rmSync(file, { force: true });
    throw new Error(`constraint write failed verification, restored backup: ${String(err)}`);
  }

  // git commit 留痕（只 add 单文件；失败降级 warn + committed:false，不阻断落盘结果）
  const relPath = '.harness/constraints.yml';
  try {
    const add = await runCmd('git', ['-C', p.repoRoot, 'add', '--', relPath]);
    if (add.code !== 0) throw new Error(`git add failed: ${(add.stderr || add.stdout).slice(0, 300)}`);
    const subject = `chore(evolution): add app constraint ${p.constraintId} (${p.id})`;
    const body = `新约束提案自动生效留痕：${p.id}（新增应用层约束 ${p.constraintId}）\n\nGovernance-Approved: ${p.id}`;
    const commit = await runCmd('git', ['-C', p.repoRoot, 'commit', '-m', subject, '-m', body]);
    if (commit.code !== 0) throw new Error(`git commit failed: ${(commit.stderr || commit.stdout).slice(0, 300)}`);
    const head = await runCmd('git', ['-C', p.repoRoot, 'rev-parse', 'HEAD']);
    return {
      detail: `appended app constraint '${p.constraintId}' to ${relPath}`,
      committed: true,
      ...(head.code === 0 ? { sha: head.stdout.trim() } : {}),
    };
  } catch (err) {
    logger.warn('[Constraint] constraints.yml 生效留痕 commit 失败（不阻断落盘结果）', { id: p.id, error: String(err) });
    return { detail: `appended app constraint '${p.constraintId}' to ${relPath}（commit 留痕失败）`, committed: false };
  }
}

/**
 * action='upgrade' 落点（子项 8）：harness 库函数生成材料并返回路径与正文；
 * 产物目录和命名规律完全归 harness。不自动开 GitHub issue（人工兜底）。
 */
function applyUpgradeProposal(p: ConstraintProposal): { materialPath: string; content: string } {
  if (!path.isAbsolute(p.repoRoot) || !fs.existsSync(p.repoRoot) || !fs.statSync(p.repoRoot).isDirectory()) {
    throw new Error(`invalid repoRoot: ${p.repoRoot}（必须是存在的绝对路径目录）`);
  }
  const result = packProposal(p.repoRoot, p.constraintId);
  if (!result) {
    throw new Error(`harness pack-proposal ${p.constraintId} failed: unknown constraint`);
  }
  return result;
}

/** 升级材料回帖 #系统（纯文本 agent 消息；频道缺失/发信失败静默，不阻断 executed 结果） */
async function postUpgradeMaterialNote(
  fileStore: FileStore,
  p: ConstraintProposal,
  materialPath: string,
  materialContent: string,
): Promise<void> {
  try {
    const channel = (await (await (await import('../../core/channel-config-read-port.js')).channelConfigReadPort()).list({ name: '#系统' }))[0] ?? null;
    if (!channel) return;
    const head = materialContent.slice(0, 800);
    const content = [
      `⬆️ 约束升级材料已生成（提案 ${p.id}）`,
      '',
      `约束：${p.constraintId}`,
      `材料：${materialPath}`,
      '',
      '材料摘要：',
      head,
      '',
      '下一步：请人工确认材料无应用内部信息（params 正则/glob 为原文带出），然后拿材料去 harness 仓开 issue——不自动开。',
    ].join('\n');
    const { getChannelMessageService } = await import('../channels/index.js');
    await getChannelMessageService().createAgentMessage(channel.id, 'Evolution', content);
  } catch (err) {
    logger.warn('[Constraint] 升级材料回帖失败（不阻断 executed 结果）', { id: p.id, error: String(err) });
  }
}

/** 纪律条款入池提案的立案输入（#640 Step 1.5）：dry-run 在此现场执行，结论写进提案 */
export interface RegisterProposalInput {
  repoRoot: string;
  /** 必须是 app_ 前缀（应用层约束命名空间） */
  constraintId: string;
  /** 规则原文（治理文档中的条款文本） */
  rule: string;
  /** 出处：文档 + 可选锚点（人审核对治理原文用） */
  source: { doc: string; anchor?: string };
  detector: { id: string; params?: Record<string, unknown> };
  /** dry-run 回放窗口（天），缺省 30（与计数窗口一致） */
  windowDays?: number;
  rationale?: string;
  expectedFalsePositiveClasses?: string[];
  suggestedThreshold?: number;
  runner?: DisciplineCommandRunner;
  nowMs?: number;
}

/**
 * 建 register 提案（不落盘）：先跑 dry-run 生成可复现证据，再组装卡面字段。
 * 受理门槛：app_ 前缀、规则原文、出处、检测器可行（dry-run 失败即 throw，不受理）。
 */
export async function buildRegisterProposal(input: RegisterProposalInput): Promise<ConstraintProposal> {
  if (!input.constraintId.startsWith('app_')) {
    throw new Error(`discipline constraint id must have app_ prefix: ${input.constraintId}`);
  }
  const rule = input.rule?.trim();
  if (!rule) throw new Error('register proposal missing rule text');
  const doc = input.source?.doc?.trim();
  if (!doc) throw new Error('register proposal missing 出处（source.doc）——无出处的条款不受理');
  if (!input.detector?.id) throw new Error('register proposal missing detector id');

  const windowDays = input.windowDays ?? DISCIPLINE_COUNT_WINDOW_DAYS;
  const detectorParams = input.detector.params ?? {};
  const dryRun = await dryRunDisciplineDetector({
    repoRoot: input.repoRoot,
    detector: input.detector.id,
    params: detectorParams,
    windowDays,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    ...(input.runner ? { runner: input.runner } : {}),
  });

  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    action: 'register',
    repoRoot: input.repoRoot,
    constraintId: input.constraintId,
    rule,
    checker: null,
    params: {},
    severity: 'warning',
    message: `违反纪律：${rule}`,
    source: { doc, ...(input.source.anchor?.trim() ? { anchor: input.source.anchor.trim() } : {}) },
    detector: { id: dryRun.detector, params: detectorParams },
    dryRun: {
      windowDays: dryRun.windowDays,
      hits: dryRun.hits,
      sampleRefs: dryRun.sampleRefs,
      generatedAt: dryRun.generatedAt,
    },
    ...(input.expectedFalsePositiveClasses?.length
      ? { expectedFalsePositiveClasses: [...input.expectedFalsePositiveClasses] }
      : {}),
    ...(input.suggestedThreshold !== undefined ? { suggestedThreshold: input.suggestedThreshold } : {}),
    ...(input.rationale?.trim() ? { rationale: input.rationale.trim() } : {}),
  };
}

/**
 * 发起入池提案：同 ruleId 已有任意状态（含 rejected）的 register 提案 → 不再受理重复提案
 * （防刷口径同 #624：先查重，命中则不跑 dry-run）。首次提案的 dry-run 失败会抛错。
 */
export async function submitRegisterProposal(
  adapter: ReviewProposalAdapter<ConstraintProposal>,
  input: RegisterProposalInput,
  options: { postCard: boolean },
): Promise<{ created: ConstraintProposal | null; skipped?: 'already-proposed' }> {
  const existing = await adapter.store.listProposals();
  if (existing.some(p => p.action === 'register' && p.constraintId === input.constraintId)) {
    return { created: null, skipped: 'already-proposed' };
  }
  const proposal = await buildRegisterProposal(input);
  if (options.postCard) {
    await submitProposal(adapter, proposal);
  } else {
    await adapter.store.appendProposal(proposal);
  }
  return { created: proposal };
}

/** 子项 8 发起侧：建 upgrade 提案 + 发卡（propose-upgrade 端点调用） */
export async function submitConstraintUpgradeProposal(
  adapter: ReviewProposalAdapter<ConstraintProposal>,
  input: {
    repoRoot: string;
    entry: {
      id: string;
      rule: string;
      checker?: string;
      params?: Record<string, unknown>;
      severity?: string;
      message?: string;
    };
    statsText: string;
  },
): Promise<{ proposalId: string; posted: boolean }> {
  const proposal: ConstraintProposal = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    action: 'upgrade',
    repoRoot: input.repoRoot,
    constraintId: input.entry.id,
    rule: input.entry.rule,
    checker: input.entry.checker === 'regex-scan' || input.entry.checker === 'file-exists' ? input.entry.checker : null,
    params: input.entry.params ?? {},
    severity: input.entry.severity === 'error' || input.entry.severity === 'info' ? input.entry.severity : 'warning',
    message: input.entry.message ?? '',
    statsText: input.statsText,
  };
  const { posted } = await submitProposal(adapter, proposal);
  return { proposalId: proposal.id, posted };
}

const CHECKER_LABELS: Record<string, string> = {
  'regex-scan': '正则扫描（regex-scan）',
  'file-exists': '文件存在性（file-exists）',
};

/** 提案卡渲染（白话口径，子项 9 硬要求从首张卡就执行：不摆 k=v 字段名原文） */
export function renderConstraintCard(p: ConstraintProposal): { content: string; cardData: Record<string, unknown> } {
  const lines: string[] = [];
  if (p.action === 'new') {
    const src = p.sourceEntry;
    lines.push(
      `## 🔧 新约束提案 ${p.id} — 待审核`,
      '',
      `来源知识：${src ? `${src.title}（${src.id}）` : '（未知）'}——该条目已成熟且被反复引用，建议固化为项目约束。`,
      '',
      `约束 id：${p.constraintId}`,
      `条文草稿：${p.rule}`,
      `检查器：${p.checker ? CHECKER_LABELS[p.checker] : '待确认（无法从条目内容推断）'}`,
    );
    if (p.checker) {
      lines.push('参数草稿：');
      for (const [k, v] of Object.entries(p.params)) lines.push(`- ${k}: ${JSON.stringify(v)}`);
      lines.push('（参数为机器推断草稿，approve 即按卡面落定；不合适请 reject）');
    } else {
      lines.push('参数：待确认——参数不齐的条目无法落盘（会让 harness 加载报错），本卡只能 reject 或等人工补全后手工落盘');
    }
    lines.push(
      `严重度：${p.severity}`,
      `提示文案：${p.message}`,
      '',
      '批准后追加进目标仓 .harness/constraints.yml（不动既有条目）并自动 git commit 留痕；拒绝则零副作用，该条目不再重复提案。',
    );
  } else if (p.action === 'register') {
    // action='register'（#640 Step 1.5）：入池人闸卡面 —— 现状 / 提案 / 理由 / 证据
    const state = readRegisterState(p.repoRoot, p.constraintId);
    const src = p.source;
    const sourceLine = src
      ? `${src.doc}${src.anchor ? `#${src.anchor}` : ''}`
      : '（缺失——无出处的条款不受理）';
    lines.push(
      `## 📝 纪律条款入池提案 ${p.id} — 待审核`,
      '',
      `现状：constraints.yml ${state.constraintChannel ? `已有条目（channel=${state.constraintChannel}）` : '无此条款'}；` +
        `discipline-signals.yml ${state.mappingDetector ? `已映射到 ${state.mappingDetector}` : '无此映射'}`,
      '',
      `条款：${p.rule}`,
      `出处：${sourceLine}`,
      `检测器：${p.detector?.id ?? '（缺失）'}`,
    );
    if (p.detector && Object.keys(p.detector.params).length > 0) {
      lines.push('检测器参数：');
      for (const [k, v] of Object.entries(p.detector.params)) lines.push(`- ${k}: ${JSON.stringify(v)}`);
    }
    if (p.dryRun) {
      lines.push(
        `dry-run 证据：窗口 ${p.dryRun.windowDays} 天，命中 ${p.dryRun.hits} 条`,
        `样本：${p.dryRun.sampleRefs.length > 0 ? p.dryRun.sampleRefs.join('、') : '（窗口内无命中）'}`,
        `证据生成于：${p.dryRun.generatedAt}`,
      );
    } else {
      lines.push('dry-run 证据：缺失——无证据的入池提案不受理');
    }
    if (p.expectedFalsePositiveClasses?.length) {
      lines.push(`预计误报类：${p.expectedFalsePositiveClasses.join('；')}`);
    }
    if (p.suggestedThreshold !== undefined) lines.push(`建议阈值：${p.suggestedThreshold}`);
    if (p.rationale) lines.push(`理由：${p.rationale}`);
    lines.push(
      '',
      '批准后写两处：constraints.yml（channel: discipline，无 checker）+ discipline-signals.yml（检测器映射），' +
        '复读验证后自动 git commit 留痕；approve 只激活计数映射，不立即运行检测器。拒绝零副作用，同一条款不再重复提案。',
    );
  } else if (p.action === 'promote') {
    // action='promote'（#640 Step 2）：晋升闸卡面 —— 稳定性优先：统计数字只进 cardData.evidence
    const ev = p.promotionEvidence;
    lines.push(
      `## ⬆️ 纪律条款晋升提案 ${p.id} — 待审核`,
      '',
      `条款：${p.rule}`,
      '现状：discipline 通道（只计数不拦截），窗口计数已达到配置的晋升阈值。',
      '',
      '证据（数字只进证据区，卡面不随每日统计漂移）：',
      '- 频率：已达标（计数见证据区）',
      `- 标注精确率：${ev?.precision ? '已采集（详情见证据区）' : '待采集（尚无人工标注）'}`,
      `- 后果相关性：${ev?.consequence ? '已采集（详情见证据区）' : '待采集（样本不足）'}`,
      `- 目标 checker dry-run：${ev?.checkerDryRun === 'pending-step3' ? '待 Step 3 补齐（harness#223）' : '（缺失）'}`,
      '',
      '批准后：毕业写入（discipline → gate 翻牌）待 Step 3 实现（依赖 harness#223）；本卡 approve 会以 aborted 返回，' +
        '不改任何配置文件。拒绝零副作用，同一条款不再重复提案。',
    );
  } else {
    // action='upgrade'（子项 8）：升级提案卡面
    lines.push(
      `## ⬆️ 约束升级提案 ${p.id} — 待审核`,
      '',
      `应用层约束：${p.constraintId}`,
      `条文：${p.rule}`,
      `检查器：${p.checker ? CHECKER_LABELS[p.checker] : '（内置 checker）'}`,
    );
    if (Object.keys(p.params).length > 0) {
      lines.push('当前参数：');
      for (const [k, v] of Object.entries(p.params)) lines.push(`- ${k}: ${JSON.stringify(v)}`);
    }
    if (p.statsText) lines.push(`使用情况：${p.statsText}`);
    lines.push(
      '',
      '批准后由 harness 打包脱敏提案材料（路径 + 摘要回帖本频道）；请人工确认材料无内部信息后，拿材料去 harness 仓开 issue（不自动开）。拒绝则零副作用。',
    );
  }
  return {
    content: lines.join('\n'),
    cardData: {
      proposalId: p.id,
      action: p.action,
      constraintId: p.constraintId,
      rule: p.rule,
      checker: p.checker,
      severity: p.severity,
      ...(p.sourceEntry ? { sourceEntry: p.sourceEntry } : {}),
      ...(p.action === 'register' && p.detector
        ? { detector: p.detector.id, ...(p.dryRun ? { dryRunHits: p.dryRun.hits } : {}) }
        : {}),
      ...(p.action === 'promote'
        ? { ...(p.dedupeKey ? { dedupeKey: p.dedupeKey } : {}), evidence: p.promotionEvidence ?? null }
        : {}),
    },
  };
}

/**
 * 注册 constraint adapter（kind='constraint'）。运行时装配 = EvolutionService 构造
 * （与 evolution adapter 同机注册）；audit-logs 聚合读面经 evolution 自助注册兜底带出。
 */
export function registerConstraintReviewAdapter(deps: {
  fileStore: FileStore;
  /** 缺省 <studio>/data/evolution（约束生命周期提案现归属 evolution 模块数据区） */
  dataDir?: string;
}): ReviewProposalAdapter<ConstraintProposal> {
  return registerReviewProposalAdapter<ConstraintProposal>({
    kind: 'constraint',
    cardType: 'constraint_proposal',
    storeNamespace: 'constraint-proposals',
    dataDir: deps.dataDir ?? studioPath('data', 'evolution'),
    fileStore: deps.fileStore,
    author: 'Evolution',
    renderCardContent: renderConstraintCard,
    onApprove: async (p): Promise<ApproveOutcome> => {
      if (p.action === 'promote') {
        // #640 Step 2：毕业写入归 Step 3（依赖 harness#223）——不假成功、不写任何配置；
        // aborted 不落墓碑，提案保持 pending，Step 3 落地后可重试。
        return {
          status: 'aborted',
          error: '晋升毕业写入待 Step 3 实现（依赖 harness#223），本卡暂不可批准；未改动任何配置',
        };
      }
      if (p.action === 'new') {
        // 参数待确认的草稿不能落盘：aborted = 前置条件不可用，提案保持 pending（不落 failed 终态）
        const notReady = checkerParamsReady(p);
        if (notReady) return { status: 'aborted', error: notReady };
        try {
          const r = await applyNewConstraint(p);
          return { status: 'executed', data: { proposalId: p.id, constraintId: p.constraintId, ...r } };
        } catch (err) {
          return { status: 'failed', error: String(err instanceof Error ? err.message : err) };
        }
      }
      if (p.action === 'register') {
        // #640 Step 1.5：批准只激活计数映射（双文件写入 + 复读验证 + commit 留痕）
        try {
          const r = await applyRegisterConstraint(p);
          return { status: 'executed', data: { proposalId: p.id, constraintId: p.constraintId, ...r } };
        } catch (err) {
          return { status: 'failed', error: String(err instanceof Error ? err.message : err) };
        }
      }
      // action='upgrade'（子项 8）：packProposal 打包脱敏材料 → 回帖 #系统
      try {
        const { materialPath, content } = applyUpgradeProposal(p);
        await postUpgradeMaterialNote(deps.fileStore, p, materialPath, content);
        return { status: 'executed', data: { proposalId: p.id, constraintId: p.constraintId, materialPath } };
      } catch (err) {
        return { status: 'failed', error: String(err instanceof Error ? err.message : err) };
      }
    },
    // onReject 缺省：正本落 rejected 墓碑即够（提案记录即消耗标记，不再重复提案）
  });
}

/** 按 kind 取已注册 adapter（harness propose-upgrade 端点 / 测试用） */
export function getConstraintReviewAdapter(): ReviewProposalAdapter<ConstraintProposal> {
  const adapter = getReviewProposalAdapter<ConstraintProposal>('constraint');
  if (!adapter) throw new Error('constraint review adapter not registered（运行时装配缺失：EvolutionService 未构造）');
  return adapter;
}

export interface ConstraintScanResult {
  created: ConstraintProposal[];
  /** 跳过原因 → 计数（already-proposed / card-failed 不计跳过） */
  skipped: Record<string, number>;
  posted: number;
}

/**
 * 子项 7 runScan 链路：查知识库带 constraintCandidate 标签的条目 → 产新约束提案卡。
 * 消耗标记 = 提案记录：同一 entryId 已有任何状态（含 rejected）提案 → 跳过。
 * postCard=false 时只落提案不发卡（测试口径同 EvolutionService.postCard）。
 */
export async function scanConstraintCandidates(deps: {
  adapter: ReviewProposalAdapter<ConstraintProposal>;
  listEntries: () => KnowledgeEntry[];
  repoRoot: string;
  postCard: boolean;
}): Promise<ConstraintScanResult> {
  const { adapter } = deps;
  const candidates = deps.listEntries().filter(e => e.tags?.includes('constraintCandidate'));
  const skipped: Record<string, number> = {};
  if (candidates.length === 0) return { created: [], skipped, posted: 0 };

  const existing = await adapter.store.listProposals();
  const consumed = new Set(
    existing.filter(p => p.action === 'new' && p.sourceEntry).map(p => p.sourceEntry!.id),
  );

  const created: ConstraintProposal[] = [];
  let posted = 0;
  for (const entry of candidates.slice(0, MAX_NEW_CONSTRAINT_PROPOSALS_PER_RUN)) {
    if (consumed.has(entry.id)) {
      skipped['already-proposed'] = (skipped['already-proposed'] ?? 0) + 1;
      continue;
    }
    const rule = truncate(entry.content || entry.title, 200);
    const draft = inferCheckerDraft(entry.content ?? '');
    const proposal: ConstraintProposal = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      action: 'new',
      repoRoot: deps.repoRoot,
      constraintId: draftConstraintId(entry),
      rule,
      checker: draft.checker,
      params: draft.params,
      severity: 'warning',
      message: truncate(`违反约束：${rule}`, 80),
      sourceEntry: { id: entry.id, title: entry.title },
    };
    if (deps.postCard) {
      const r = await submitProposal(adapter, proposal);
      if (r.posted) posted++;
    } else {
      await adapter.store.appendProposal(proposal);
    }
    created.push(proposal);
    consumed.add(entry.id);
  }
  return { created, skipped, posted };
}
