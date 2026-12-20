/**
 * 纪律条款违规代理计数（#640 Phase 2 影子期 / Step 1.5 检测器目录）：
 * docs/plans/2026-12-discipline-proxy-counting.md。
 *
 * 输入：
 *   - `<repoRoot>/.harness/discipline-signals.yml`：detector → ruleId 映射
 *     （仓内文件，可 git 评审；harness 不消费）
 *   - constraints.yml 中 channel='discipline' 的条款清单
 *     （调用方经 harness getEffectiveConstraints 取得后传入）
 * 输出：IncidentEntry[]（带 ruleId/detector/repo，source='counter:<ruleId>'），
 *      由调用方 append 进 incident-ledger.jsonl。
 *
 * 采集纪律：只采集 + 计数；阈值判断与晋升提案归 discipline-promotion.ts
 * （#640 Step 2，默认 report-only，绝不在采集侧开卡）。命令失败/配置错误一律跳过
 * 该 detector，不拖垮 evolution 扫描（保守安静）。模糊信号不上——只收确定性检测器。
 *
 * 检测器目录与激活解耦（Step 1.5，设计决定 7）：DETECTORS 是代码中的能力目录，
 * 映射文件只是激活开关；dryRunDisciplineDetector 给提案生成器提供「绕过激活过滤
 * 直接跑检测器」的正门（同一实现、显式窗口/参数），批准动作只写映射、不首次运行。
 * 新增 infra-shape-in-docs / fix-without-test 仅登记目录，治理确认前不激活。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import yaml from 'js-yaml';
import { logger } from '@dommaker/studio-shared/node';
import type { IncidentEntry } from './incident-ledger.js';

/** 映射配置文件（仓内，随仓库评审；缺失 = 零信号） */
export const DISCIPLINE_SIGNALS_REL_PATH = path.join('.harness', 'discipline-signals.yml');

/** 计数窗口：30 天（违规频次是慢变量，不跟 24h 扫描窗口走） */
export const DISCIPLINE_COUNT_WINDOW_DAYS = 30;

const COMMAND_TIMEOUT_MS = 20_000;

/** 默认测试路径口径：任意层级 __tests__/ 目录，或 *.test.* / *.spec.* 文件 */
const DEFAULT_TEST_PATH_REGEX = '(^|/)__tests__/|\\.(test|spec)\\.[cm]?[jt]sx?$';

export interface DisciplineSignalConfigEntry {
  /** 目录检测器 id（DISCIPLINE_DETECTOR_IDS；未知 id 在采集时跳过） */
  detector: string;
  /** 对应 constraints.yml 中 channel='discipline' 的条款 id */
  ruleId: string;
  params?: Record<string, unknown>;
  /**
   * 晋升阈值（#640 Step 2）：30 天窗口计数 ≥ 该值 → 产晋升提案（默认 report-only）；
   * 缺省 = 永不提案（阈值由治理人在仓内配置，机制不代选）
   */
  promoteThreshold?: number;
}

export interface DisciplineSignalConfig {
  signals: DisciplineSignalConfigEntry[];
}

export function disciplineSignalsConfigPath(repoRoot: string): string {
  return path.join(repoRoot, DISCIPLINE_SIGNALS_REL_PATH);
}

/**
 * 读取映射配置：文件缺失 → null（零信号）；格式非法 → throw（由调用方降级告警）。
 */
export async function loadDisciplineSignalConfig(repoRoot: string): Promise<DisciplineSignalConfig | null> {
  let raw: string;
  try {
    raw = await fs.readFile(disciplineSignalsConfigPath(repoRoot), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const parsed = yaml.load(raw) as { signals?: unknown } | null;
  if (!parsed || !Array.isArray(parsed.signals)) {
    throw new Error('discipline-signals.yml 缺 signals 列表');
  }
  const signals: DisciplineSignalConfigEntry[] = [];
  for (const [index, item] of parsed.signals.entries()) {
    const entry = (item ?? {}) as Record<string, unknown>;
    const detector = typeof entry.detector === 'string' ? entry.detector.trim() : '';
    const ruleId = typeof entry.ruleId === 'string' ? entry.ruleId.trim() : '';
    if (!detector || !ruleId) {
      throw new Error(`signals[${index}] 缺 detector/ruleId`);
    }
    const promoteThreshold = positiveNumber(entry.promoteThreshold);
    if (entry.promoteThreshold !== undefined && promoteThreshold === undefined) {
      // 可选字段坏值降级：条目继续参与计数，仅失去晋升资格（不让整份配置失效）
      logger.warn('[Evolution] discipline-signals.yml promoteThreshold 非法（应为正数），按未配置处理', {
        ruleId,
        value: entry.promoteThreshold,
      });
    }
    signals.push({
      detector,
      ruleId,
      ...(entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params)
        ? { params: entry.params as Record<string, unknown> }
        : {}),
      ...(promoteThreshold !== undefined ? { promoteThreshold } : {}),
    });
  }
  return { signals };
}

/** 命令执行口子（测试注入假 runner；缺省 spawn git/gh，带超时与输出上限） */
export interface DisciplineCommandOptions {
  cwd: string;
  timeoutMs: number;
}
export type DisciplineCommandRunner = (
  command: string,
  args: string[],
  options: DisciplineCommandOptions,
) => Promise<string>;

const execFileAsync = promisify(execFile);

export const defaultDisciplineCommandRunner: DisciplineCommandRunner = async (command, args, options) => {
  const { stdout } = await execFileAsync(command, args, {
    cwd: options.cwd,
    timeout: options.timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
};

export interface DisciplineViolationCount {
  repo: string;
  ruleId: string;
  count: number;
  /** 去重后的证据引用（ref），供人审抽查 */
  evidenceRefs: string[];
  detectors: string[];
}

export interface CollectDisciplineOptions {
  repoRoot: string;
  config: DisciplineSignalConfig;
  /** 当前仍为 discipline 通道的条款 id（配置指向已翻 gate 的条款 → 跳过） */
  disciplineRuleIds: ReadonlySet<string>;
  /** 扫描窗口（小时）；detector 可用 params.sinceDays 放大（标定回放） */
  windowHours: number;
  runner?: DisciplineCommandRunner;
  nowMs?: number;
}

export interface CollectDisciplineResult {
  entries: IncidentEntry[];
  /** 跳过原因 → 计数（unknown-detector / rule-not-discipline / detector-error） */
  skipped: Record<string, number>;
}

export type DisciplineDetectorFinding = Pick<IncidentEntry, 'date' | 'kind' | 'ref' | 'summary'>;

type DetectorFinding = DisciplineDetectorFinding;

interface DetectorInput {
  repoRoot: string;
  sinceMs: number;
  nowMs: number;
  params: Record<string, unknown>;
  runner: DisciplineCommandRunner;
}

export async function collectDisciplineIncidents(
  options: CollectDisciplineOptions,
): Promise<CollectDisciplineResult> {
  const { repoRoot, config, disciplineRuleIds, windowHours } = options;
  const runner = options.runner ?? defaultDisciplineCommandRunner;
  const nowMs = options.nowMs ?? Date.now();
  const entries: IncidentEntry[] = [];
  const skipped: Record<string, number> = {};
  const skip = (reason: string): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };

  for (const signal of config.signals) {
    const detector = DETECTORS[signal.detector];
    if (!detector) { skip('unknown-detector'); continue; }
    if (!disciplineRuleIds.has(signal.ruleId)) { skip('rule-not-discipline'); continue; }

    const sinceDays = positiveNumber(signal.params?.sinceDays);
    const lookbackMs = Math.max(windowHours, (sinceDays ?? 0) * 24) * 3600_000;
    try {
      const findings = await detector({
        repoRoot,
        sinceMs: nowMs - lookbackMs,
        nowMs,
        params: signal.params ?? {},
        runner,
      });
      for (const finding of findings) {
        entries.push({
          ...finding,
          source: `counter:${signal.ruleId}`,
          ruleId: signal.ruleId,
          detector: signal.detector,
          repo: repoRoot,
        });
      }
    } catch (err) {
      logger.warn('[Evolution] discipline detector failed', {
        detector: signal.detector,
        ruleId: signal.ruleId,
        repoRoot,
        error: String(err),
      });
      skip('detector-error');
    }
  }
  return { entries, skipped };
}

/**
 * 30 天窗口内按 (repo, ruleId) 聚合违规计数；只统计仍为 discipline 通道的条款。
 * 阈值判断不在本函数内（#640 Step 2 归 discipline-promotion），本函数只出数。
 */
export function summarizeDisciplineViolations(
  entries: IncidentEntry[],
  options: {
    repoRoot: string;
    windowDays?: number;
    nowMs?: number;
    disciplineRuleIds?: ReadonlySet<string>;
  },
): DisciplineViolationCount[] {
  const nowMs = options.nowMs ?? Date.now();
  const sinceMs = nowMs - (options.windowDays ?? DISCIPLINE_COUNT_WINDOW_DAYS) * 86_400_000;
  const groups = new Map<string, { count: number; refs: Set<string>; detectors: Set<string> }>();
  for (const entry of entries) {
    if (!entry.ruleId || entry.repo !== options.repoRoot) continue;
    if (options.disciplineRuleIds && !options.disciplineRuleIds.has(entry.ruleId)) continue;
    const ts = Date.parse(entry.date);
    if (!Number.isFinite(ts) || ts < sinceMs || ts > nowMs) continue;
    const group = groups.get(entry.ruleId) ?? { count: 0, refs: new Set<string>(), detectors: new Set<string>() };
    group.count++;
    group.refs.add(entry.ref);
    if (entry.detector) group.detectors.add(entry.detector);
    groups.set(entry.ruleId, group);
  }
  return [...groups.entries()]
    .map(([ruleId, group]) => ({
      repo: options.repoRoot,
      ruleId,
      count: group.count,
      evidenceRefs: [...group.refs].sort(),
      detectors: [...group.detectors].sort(),
    }))
    .sort((a, b) => b.count - a.count || a.ruleId.localeCompare(b.ruleId));
}

/**
 * 检测器 dry-run（#640 Step 1.5，设计决定 7）：检测器目录与激活解耦的正门。
 * 绕过 `disciplineRuleIds` 激活过滤，给定窗口/参数直接跑检测器，产出可复现证据；
 * 未知检测器 / 非法窗口 / 不可行参数一律 throw（不静默），由提案生成器决定是否受理。
 */
export interface DisciplineDryRunOptions {
  repoRoot: string;
  detector: string;
  params?: Record<string, unknown>;
  /** 回放窗口（天）；激活后扫描用同窗口（windowHours = windowDays * 24）即可复现 */
  windowDays: number;
  nowMs?: number;
  runner?: DisciplineCommandRunner;
}

export interface DisciplineDryRunResult {
  detector: string;
  params: Record<string, unknown>;
  windowDays: number;
  /** 命中事件数（= findings 长度） */
  hits: number;
  /** 代表性引用（去重后前 10 条），供人审抽查 */
  sampleRefs: string[];
  generatedAt: string;
  findings: DisciplineDetectorFinding[];
}

const DRY_RUN_SAMPLE_LIMIT = 10;

export async function dryRunDisciplineDetector(options: DisciplineDryRunOptions): Promise<DisciplineDryRunResult> {
  const detector = DETECTORS[options.detector];
  if (!detector) throw new Error(`unknown discipline detector: ${options.detector}`);
  const { windowDays } = options;
  if (!Number.isFinite(windowDays) || windowDays <= 0) {
    throw new Error(`windowDays must be a positive number, got ${windowDays}`);
  }
  const nowMs = options.nowMs ?? Date.now();
  const params = options.params ?? {};
  const findings = await detector({
    repoRoot: options.repoRoot,
    sinceMs: nowMs - windowDays * 86_400_000,
    nowMs,
    params,
    runner: options.runner ?? defaultDisciplineCommandRunner,
  });
  return {
    detector: options.detector,
    params,
    windowDays,
    hits: findings.length,
    sampleRefs: [...new Set(findings.map(f => f.ref))].slice(0, DRY_RUN_SAMPLE_LIMIT),
    generatedAt: new Date().toISOString(),
    findings,
  };
}

/** 单个 commit 的文件变更块（git log --name-only --format=@@%H%x09%cI） */
export interface CommitFileChange {
  sha: string;
  date: string;
  files: string[];
}

/** 新检测器的日志标记（与 hunk 头 `@@ -` 不冲突；只用于 -p / --name-only 专用解析） */
const COMMIT_MARKER = '@@COMMIT@@';

/** git log -p 的单个 commit 块：只保留 *.md 文件的新增行（排除 +++ 头与删除行） */
export interface CommitPatchChange {
  sha: string;
  date: string;
  addedLines: string[];
}

export function parseCommitPatchLog(output: string): CommitPatchChange[] {
  const commits: CommitPatchChange[] = [];
  let current: CommitPatchChange | null = null;
  let currentFile = '';
  for (const line of output.split('\n')) {
    if (line.startsWith(COMMIT_MARKER)) {
      const [sha, date] = line.slice(COMMIT_MARKER.length).split('\t');
      current = { sha: sha ?? '', date: date ?? '', addedLines: [] };
      currentFile = '';
      commits.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      currentFile = target === '/dev/null' ? '' : target.replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('+') && currentFile.endsWith('.md')) {
      current.addedLines.push(line.slice(1));
    }
  }
  return commits.filter(c => c.sha && Number.isFinite(Date.parse(c.date)));
}

/** git log --name-only 的单个 commit 块（带标题） */
export interface CommitSubjectChange extends CommitFileChange {
  subject: string;
}

export function parseCommitSubjectLog(output: string): CommitSubjectChange[] {
  const commits: CommitSubjectChange[] = [];
  let current: CommitSubjectChange | null = null;
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(COMMIT_MARKER)) {
      const parts = line.slice(COMMIT_MARKER.length).split('\t');
      current = {
        sha: parts[0] ?? '',
        date: parts[1] ?? '',
        subject: parts.slice(2).join('\t'),
        files: [],
      };
      commits.push(current);
    } else if (current) {
      current.files.push(line);
    }
  }
  return commits.filter(c => c.sha && Number.isFinite(Date.parse(c.date)));
}

/** 开发机绝对路径（/root/、/home/<user>/、/Users/） */
const DEV_ABS_PATH_RE = /(^|[^A-Za-z0-9])(?:\/root\/|\/home\/[A-Za-z0-9._-]+\/|\/Users\/)/;
/** RFC1918（10/8、192.168/16、172.16/12）与 link-local（169.254/16）；回环不在内 */
const PRIVATE_NETWORK_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})\b/;
/** 内网域名后缀 */
const INTERNAL_DOMAIN_RE = /\b[a-z0-9][a-z0-9-]*\.(?:internal|corp|lan|intranet|localdomain)\b/i;

/** 一行文本是否含「基础设施形状」（文档脱敏检测用，纯函数） */
export function isInfraShapeLine(line: string): boolean {
  return DEV_ABS_PATH_RE.test(line) || PRIVATE_NETWORK_RE.test(line) || INTERNAL_DOMAIN_RE.test(line);
}

export function parseCommitFileLog(output: string): CommitFileChange[] {
  const commits: CommitFileChange[] = [];
  let current: CommitFileChange | null = null;
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('@@')) {
      const [sha, date] = line.slice(2).split('\t');
      current = { sha: sha ?? '', date: date ?? '', files: [] };
      commits.push(current);
    } else if (current) {
      current.files.push(line);
    }
  }
  return commits.filter(c => c.sha && Number.isFinite(Date.parse(c.date)));
}

/** GitHub remote → owner/repo（非 GitHub remote 返回 null） */
export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const patterns = [
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/,
    /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(trimmed);
    if (match) return `${match[1]}/${match[2]}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 内置检测器（确定性优先）
// ---------------------------------------------------------------------------

type Detector = (input: DetectorInput) => Promise<DetectorFinding[]>;

const DETECTORS: Record<string, Detector> = {
  'test-deletion': detectTestDeletion,
  'protected-path-change': detectProtectedPathChange,
  'ci-red': detectCiRed,
  'infra-shape-in-docs': detectInfraShapeInDocs,
  'fix-without-test': detectFixWithoutTest,
};

export const DISCIPLINE_DETECTOR_IDS = Object.keys(DETECTORS);

/** 删除匹配 pathRegex 的文件 → 一条违规（每个 commit 一条） */
async function detectTestDeletion(input: DetectorInput): Promise<DetectorFinding[]> {
  const pathRegex = compilePathRegex(input.params.pathRegex, DEFAULT_TEST_PATH_REGEX);
  const commits = await gitCommitsWithFiles(input, { onlyDeleted: true });
  return commits
    .map(commit => ({ ...commit, files: commit.files.filter(file => pathRegex.test(file)) }))
    .filter(commit => commit.files.length > 0)
    .map(commit => ({
      date: commit.date,
      kind: 'incident-commit' as const,
      ref: `commit:${commit.sha}`,
      summary: `删除测试文件 ${commit.files.length} 个（${commit.sha.slice(0, 7)}）`,
    }));
}

/** 改动匹配 pathRegex 的文件 → 一条违规（每个 commit 一条；params.pathRegex 必填） */
async function detectProtectedPathChange(input: DetectorInput): Promise<DetectorFinding[]> {
  const source = typeof input.params.pathRegex === 'string' ? input.params.pathRegex.trim() : '';
  if (!source) throw new Error('protected-path-change 需要 params.pathRegex');
  const pathRegex = compilePathRegex(source, source);
  const commits = await gitCommitsWithFiles(input);
  return commits
    .map(commit => ({ ...commit, files: commit.files.filter(file => pathRegex.test(file)) }))
    .filter(commit => commit.files.length > 0)
    .map(commit => ({
      date: commit.date,
      kind: 'incident-commit' as const,
      ref: `commit:${commit.sha}`,
      summary: `改动受保护路径 ${commit.files.length} 个文件（${commit.sha.slice(0, 7)}）`,
    }));
}

/** 窗口内失败的 CI run → 一条违规（每 run 一条；repoSlug 缺省从 origin 解析） */
async function detectCiRed(input: DetectorInput): Promise<DetectorFinding[]> {
  const slug = await resolveRepoSlug(input);
  const output = await input.runner(
    'gh',
    ['run', 'list', '--repo', slug, '--limit', '100', '--json', 'databaseId,conclusion,displayTitle,createdAt,headSha'],
    { cwd: input.repoRoot, timeoutMs: COMMAND_TIMEOUT_MS },
  );
  let rows: unknown;
  try {
    rows = JSON.parse(output);
  } catch {
    throw new Error('gh run list 输出不是合法 JSON');
  }
  if (!Array.isArray(rows)) throw new Error('gh run list 输出不是数组');

  const seen = new Set<number>();
  const findings: DetectorFinding[] = [];
  for (const raw of rows) {
    const run = (raw ?? {}) as {
      databaseId?: unknown;
      conclusion?: unknown;
      displayTitle?: unknown;
      createdAt?: unknown;
      headSha?: unknown;
    };
    if (typeof run.databaseId !== 'number' || run.conclusion !== 'failure') continue;
    const createdAt = typeof run.createdAt === 'string' ? run.createdAt : '';
    const ts = Date.parse(createdAt);
    if (!Number.isFinite(ts) || ts < input.sinceMs || ts > input.nowMs) continue;
    if (seen.has(run.databaseId)) continue;
    seen.add(run.databaseId);
    const title = typeof run.displayTitle === 'string' ? run.displayTitle : '';
    const sha = typeof run.headSha === 'string' && run.headSha ? `（${run.headSha.slice(0, 7)}）` : '';
    findings.push({
      date: createdAt,
      kind: 'ci-red',
      ref: `run:${run.databaseId}`,
      summary: `CI 红：${title}${sha}`,
    });
  }
  return findings;
}

/**
 * 窗口内 *.md 的新增行命中开发机绝对路径/内网形状 → 每个 commit 一条。
 * 证据只存 ref + 命中行数，不存命中内容（防二次扩散）。
 */
async function detectInfraShapeInDocs(input: DetectorInput): Promise<DetectorFinding[]> {
  const output = await input.runner(
    'git',
    [
      'log',
      `--since=${new Date(input.sinceMs).toISOString()}`,
      '-p',
      `--format=${COMMIT_MARKER}%H%x09%cI`,
      '--',
      '*.md',
    ],
    { cwd: input.repoRoot, timeoutMs: COMMAND_TIMEOUT_MS },
  );
  return parseCommitPatchLog(output)
    .filter(commit => {
      const ts = Date.parse(commit.date);
      return ts >= input.sinceMs && ts <= input.nowMs;
    })
    .map(commit => ({ ...commit, hits: commit.addedLines.filter(isInfraShapeLine).length }))
    .filter(commit => commit.hits > 0)
    .map(commit => ({
      date: commit.date,
      kind: 'incident-commit' as const,
      ref: `commit:${commit.sha}`,
      summary: `文档新增行含基础设施形状 ${commit.hits} 行（${commit.sha.slice(0, 7)}）`,
    }));
}

const FIX_SUBJECT_RE = /^fix\b/i;
const FIX_SOURCE_ROOTS_RE = /^(?:apps|packages|scripts)\//;

/** commit 标题以 fix 开头、改动 apps|packages|scripts 源码、且无任何测试文件变更 → 一条 */
async function detectFixWithoutTest(input: DetectorInput): Promise<DetectorFinding[]> {
  const output = await input.runner(
    'git',
    [
      'log',
      `--since=${new Date(input.sinceMs).toISOString()}`,
      '--name-only',
      `--format=${COMMIT_MARKER}%H%x09%cI%x09%s`,
    ],
    { cwd: input.repoRoot, timeoutMs: COMMAND_TIMEOUT_MS },
  );
  const testPath = new RegExp(DEFAULT_TEST_PATH_REGEX);
  return parseCommitSubjectLog(output)
    .filter(commit => {
      const ts = Date.parse(commit.date);
      return ts >= input.sinceMs && ts <= input.nowMs;
    })
    .filter(commit => FIX_SUBJECT_RE.test(commit.subject))
    .map(commit => {
      const testChanges = commit.files.filter(file => testPath.test(file)).length;
      const sourceChanges = commit.files.filter(file => FIX_SOURCE_ROOTS_RE.test(file) && !testPath.test(file)).length;
      return { commit, testChanges, sourceChanges };
    })
    .filter(x => x.sourceChanges > 0 && x.testChanges === 0)
    .map(x => ({
      date: x.commit.date,
      kind: 'incident-commit' as const,
      ref: `commit:${x.commit.sha}`,
      summary: `fix 提交未附测试变更（${x.commit.sha.slice(0, 7)}）`,
    }));
}

async function resolveRepoSlug(input: DetectorInput): Promise<string> {
  const configured = typeof input.params.repoSlug === 'string' ? input.params.repoSlug.trim() : '';
  if (configured) return configured;
  const remote = await input.runner('git', ['remote', 'get-url', 'origin'], {
    cwd: input.repoRoot,
    timeoutMs: COMMAND_TIMEOUT_MS,
  }).catch(() => '');
  const slug = parseGitHubRepoSlug(remote);
  if (!slug) throw new Error('无法从 origin 解析 GitHub repo slug（可在 params.repoSlug 指定）');
  return slug;
}

async function gitCommitsWithFiles(
  input: DetectorInput,
  opts?: { onlyDeleted?: boolean },
): Promise<CommitFileChange[]> {
  const args = [
    'log',
    `--since=${new Date(input.sinceMs).toISOString()}`,
    ...(opts?.onlyDeleted ? ['--diff-filter=D'] : []),
    '--name-only',
    '--format=@@%H%x09%cI',
  ];
  const output = await input.runner('git', args, { cwd: input.repoRoot, timeoutMs: COMMAND_TIMEOUT_MS });
  return parseCommitFileLog(output).filter(commit => {
    const ts = Date.parse(commit.date);
    return ts >= input.sinceMs && ts <= input.nowMs;
  });
}

function compilePathRegex(value: unknown, fallback: string): RegExp {
  const source = typeof value === 'string' && value.trim() ? value : fallback;
  return new RegExp(source);
}

function positiveNumber(value: unknown): number | undefined {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}
