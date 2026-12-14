#!/usr/bin/env node
/**
 * pnpm verify —— studio 收尾验证 + harness 结构化证据落盘（studio#650）
 *
 * 跑受影响测试（vitest run --changed origin/master）+ typecheck（tsc-gate --check）。
 * 每条命令由 harness runAndRecord 观察结果：通过写 test-*.json，失败只写 failed/ 诊断。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAndRecord } from '@dommaker/harness';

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

/** 默认执行器：spawnSync 捕获 stdout+stderr；退出码交给 harness 判定与记录。 */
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

function commandLabel(step, repoRoot) {
  const [cmd, args] = step.command(repoRoot);
  const relative = value => path.isAbsolute(value) ? path.relative(repoRoot, value) || '.' : value;
  return [cmd === process.execPath ? 'node' : relative(cmd), ...args.map(relative)].join(' ');
}

/**
 * 顺序执行验证步骤；每个步骤分别落成功证据或失败诊断，失败即短路。
 * @param {{ repoRoot?: string, run?: (step: typeof VERIFY_STEPS[number], repoRoot: string) => { exitCode: number, output: string } | Promise<{ exitCode: number, output: string }> }} opts
 */
export async function runVerification({ repoRoot = process.cwd(), run = runStep } = {}) {
  const entries = [];
  for (const step of VERIFY_STEPS) {
    const recorded = await runAndRecord({
      command: commandLabel(step, repoRoot),
      cwd: repoRoot,
      evidenceDir: path.join(repoRoot, EVIDENCE_DIR_REL),
      executionPath: 'studio-verify',
      subjectKind: `studio-verify-${step.name}`,
      execute: async () => {
        const observed = await run(step, repoRoot);
        if (observed.exitCode !== 0) {
          throw Object.assign(new Error(`verification exited ${observed.exitCode}`), {
            code: observed.exitCode,
            stdout: '',
            stderr: observed.output,
          });
        }
        return { stdout: observed.output, stderr: '' };
      },
    });
    entries.push({
      name: step.name,
      exitCode: recorded.exitCode,
      output: recorded.output,
      evidence: recorded.recordPath,
      diagnostic: recorded.diagnosticPath,
    });
    if (!recorded.passed) return { ok: false, entries, failed: step.name };
  }
  return { ok: true, entries, evidence: entries.at(-1)?.evidence };
}

const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const result = await runVerification();
  for (const entry of result.entries) {
    console.log(`${entry.exitCode === 0 ? '✅' : '❌'} ${entry.name} (exit ${entry.exitCode})`);
  }
  if (!result.ok) {
    const last = result.entries[result.entries.length - 1];
    console.error(`验证未通过（${result.failed}），失败诊断: ${last.diagnostic}`);
    if (last?.output) {
      console.error(`— ${last.name} 输出尾部 —\n${last.output.slice(-4000)}`);
    }
    process.exit(1);
  }
  console.log(`✅ 验证通过，结构化证据目录: ${path.join(process.cwd(), EVIDENCE_DIR_REL)}`);
}
