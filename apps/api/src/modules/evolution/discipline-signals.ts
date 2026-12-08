/**
 * 纪律条款违规代理计数（#640 Phase 2 影子期）：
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
 * 影子期纪律：只采集 + 计数，绝不发提案；命令失败/配置错误一律跳过该 detector，
 * 不拖垮 evolution 扫描（保守安静）。模糊信号不上——首批只收确定性检测器。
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
  /** 内置检测器 id：test-deletion / protected-path-change / ci-red */
  detector: string;
  /** 对应 constraints.yml 中 channel='discipline' 的条款 id */
  ruleId: string;
  params?: Record<string, unknown>;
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
    signals.push({
      detector,
      ruleId,
      ...(entry.params && typeof entry.params === 'object' && !Array.isArray(entry.params)
        ? { params: entry.params as Record<string, unknown> }
        : {}),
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

type DetectorFinding = Pick<IncidentEntry, 'date' | 'kind' | 'ref' | 'summary'>;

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
 * 阈值判断（Step 2）不在本函数内——影子期只出数。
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

/** 单个 commit 的文件变更块（git log --name-only --format=@@%H%x09%cI） */
export interface CommitFileChange {
  sha: string;
  date: string;
  files: string[];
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
