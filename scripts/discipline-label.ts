#!/usr/bin/env node
/**
 * 纪律标注 MVP 脚本（#640 Step 1.5）：人工把样本核对结论写入
 * `<dataDir>/evolution/discipline-labels.jsonl`（append-only，同键最新裁定生效），
 * 并可按 ruleId+detector 查看精确率。不做 UI（后续再接）。
 *
 * 用法：
 *   node node_modules/tsx/dist/cli.mjs scripts/discipline-label.ts \
 *     add --repo <repoRoot> --rule <ruleId> --ref commit:<sha> \
 *     --verdict violation|false-positive [--note <text>] [--by <name>]
 *   node node_modules/tsx/dist/cli.mjs scripts/discipline-label.ts list [--repo <repoRoot>]
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
// scripts 不在 workspace 包依赖图内（根 package.json 无 @dommaker/studio-shared），
// 走源码相对路径（同 scripts/e2e-live-smoke.ts 对 studio-dir 的引法）。
import { FileStore } from '../packages/studio-shared/src/index.js';
import { studioDir } from '../packages/studio-shared/src/config/studio-dir.js';
import {
  appendDisciplineLabel,
  latestDisciplineLabels,
  loadDisciplineLabels,
  summarizeDisciplinePrecision,
  type DisciplineLabelEntry,
  type DisciplineLabelVerdict,
} from '../apps/api/src/modules/evolution/discipline-labels.js';
import { loadIncidentLedger } from '../apps/api/src/modules/evolution/incident-ledger.js';

export interface DisciplineLabelCliOptions {
  /** 数据根（缺省 studioDir()；测试注入 tmp） */
  dataDir?: string;
  /** 缺省标注人（缺省 env USER / 'operator'） */
  labeledBy?: string;
  now?: () => Date;
}

const USAGE = [
  '用法：',
  '  discipline-label add --repo <repoRoot> --rule <ruleId> --ref <ref> --verdict <violation|false-positive> [--note <text>] [--by <name>]',
  '  discipline-label list [--repo <repoRoot>]',
].join('\n');

function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`无法解析参数：${arg}\n${USAGE}`);
    const key = arg.slice(2);
    if (!key) throw new Error(`非法参数：${arg}\n${USAGE}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 --${key} 缺值\n${USAGE}`);
    flags[key] = value;
    i++;
  }
  return flags;
}

function requireFlag(flags: Record<string, string>, name: string): string {
  const value = flags[name]?.trim();
  if (!value) throw new Error(`缺必填参数 --${name}\n${USAGE}`);
  return value;
}

function resolveVerdict(value: string): DisciplineLabelVerdict {
  if (value === 'violation' || value === 'false-positive') return value;
  throw new Error(`--verdict 必须是 violation 或 false-positive，收到：${value}`);
}

export async function runDisciplineLabelCli(
  argv: string[],
  options: DisciplineLabelCliOptions = {},
): Promise<string> {
  const [command, ...rest] = argv;
  const fileStore = new FileStore(options.dataDir ?? studioDir());

  if (command === 'add') {
    const flags = parseFlags(rest);
    const entry: DisciplineLabelEntry = {
      repo: requireFlag(flags, 'repo'),
      ruleId: requireFlag(flags, 'rule'),
      ref: requireFlag(flags, 'ref'),
      verdict: resolveVerdict(requireFlag(flags, 'verdict')),
      ...(flags.note?.trim() ? { note: flags.note.trim() } : {}),
      labeledAt: (options.now?.() ?? new Date()).toISOString(),
      labeledBy: flags.by?.trim() || options.labeledBy || process.env.USER || 'operator',
    };
    await appendDisciplineLabel(fileStore, entry);
    return `已记录标注：${entry.repo} ${entry.ruleId} ${entry.ref} → ${entry.verdict}（${entry.labeledAt}，by ${entry.labeledBy}）`;
  }

  if (command === 'list') {
    const flags = parseFlags(rest);
    const repo = flags.repo?.trim();
    const all = await loadDisciplineLabels(fileStore);
    const filtered = repo ? all.filter(entry => entry.repo === repo) : all;
    const latest = latestDisciplineLabels(filtered);
    const incidents = await loadIncidentLedger(fileStore);
    const stats = summarizeDisciplinePrecision(filtered, incidents);

    const lines = [`# 纪律标注（最新裁定 ${latest.length} 条${repo ? `，repo=${repo}` : ''}）`];
    if (latest.length === 0) lines.push('（无标注）');
    for (const entry of latest) {
      lines.push(
        `- ${entry.repo} ${entry.ruleId} ${entry.ref} → ${entry.verdict}` +
        `（${entry.labeledBy}, ${entry.labeledAt}）${entry.note ? ` ${entry.note}` : ''}`,
      );
    }
    lines.push('', '# 精确率（按 ruleId+detector）');
    if (stats.length === 0) lines.push('（无已标注样本）');
    for (const s of stats) {
      lines.push(
        `- ${s.ruleId} / ${s.detector}：已标注 ${s.labeled}，真违规 ${s.violations}，` +
        `精确率 ${Math.round(s.precision * 100)}%`,
      );
    }
    return lines.join('\n');
  }

  throw new Error(`未知命令：${command ?? '(缺命令)'}\n${USAGE}`);
}

const isMain = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runDisciplineLabelCli(process.argv.slice(2))
    .then(output => console.log(output))
    .catch((err: unknown) => {
      console.error(String(err instanceof Error ? err.message : err));
      process.exitCode = 1;
    });
}
