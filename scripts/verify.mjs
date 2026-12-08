#!/usr/bin/env node
/**
 * pnpm verify —— studio 收尾验证 + .harness/evidence 证据落盘（studio#650）
 *
 * 跑受影响测试（vitest run --changed origin/master）+ typecheck（tsc-gate --check），
 * 全绿才写 <repoRoot>/.harness/evidence/verify-<ts>.log；失败/中断不写证据并退出非零。
 * 证据供 harness no_completion_without_verification 消费：checker 只核存在性与 mtime，
 * 内容（各步骤输出）供人排查。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 固定验证步骤：与 AGENTS.md no_completion_without_verification 条口径一致。 */
export const VERIFY_STEPS = [
  {
    name: 'test',
    command: repoRoot => [path.join(repoRoot, 'node_modules', '.bin', 'vitest'), ['run', '--changed', 'origin/master']],
  },
  {
    name: 'typecheck',
    command: repoRoot => [process.execPath, [path.join(repoRoot, 'bin', 'tsc-gate.js'), '--check']],
  },
];

export const EVIDENCE_DIR_REL = '.harness/evidence';

export function evidenceFile(repoRoot, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return path.join(repoRoot, EVIDENCE_DIR_REL, `verify-${stamp}.log`);
}

export function writeEvidence(repoRoot, entries, now = new Date()) {
  const file = evidenceFile(repoRoot, now);
  mkdirSync(path.dirname(file), { recursive: true });
  const body = [
    '# verification evidence (studio#650, pnpm verify)',
    `verified_at: ${now.toISOString()}`,
    `steps: ${entries.map(e => e.name).join(', ')}`,
    '',
    ...entries.map(e => `## ${e.name} (exit ${e.exitCode})\n${e.output}`.trimEnd()),
    '',
  ].join('\n');
  writeFileSync(file, body, 'utf-8');
  return file;
}

/** 默认执行器：spawnSync 捕获 stdout+stderr（与证据内容同源）。 */
export function runStep(step, repoRoot) {
  const [cmd, args] = step.command(repoRoot);
  const result = spawnSync(cmd, args, {
    cwd: repoRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  });
  const output = [
    result.stdout ?? '',
    result.stderr ?? '',
    result.error ? String(result.error) : '',
  ].filter(Boolean).join('\n');
  return { exitCode: result.status ?? 1, output };
}

/**
 * 顺序执行验证步骤；全绿才落证据。
 * @param {{ repoRoot?: string, run?: (step: typeof VERIFY_STEPS[number], repoRoot: string) => { exitCode: number, output: string }, now?: () => Date }} opts
 */
export function runVerification({ repoRoot = process.cwd(), run = runStep, now = () => new Date() } = {}) {
  const entries = [];
  for (const step of VERIFY_STEPS) {
    const { exitCode, output } = run(step, repoRoot);
    entries.push({ name: step.name, exitCode, output });
    if (exitCode !== 0) return { ok: false, entries, failed: step.name };
  }
  return { ok: true, entries, evidence: writeEvidence(repoRoot, entries, now()) };
}

const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const result = runVerification();
  for (const entry of result.entries) {
    console.log(`${entry.exitCode === 0 ? '✅' : '❌'} ${entry.name} (exit ${entry.exitCode})`);
  }
  if (!result.ok) {
    const last = result.entries[result.entries.length - 1];
    console.error(`验证未通过（${result.failed}），未写证据`);
    if (last?.output) {
      console.error(`— ${last.name} 输出尾部 —\n${last.output.slice(-4000)}`);
    }
    process.exit(1);
  }
  console.log(`✅ 验证通过，证据已落盘: ${result.evidence}`);
}
