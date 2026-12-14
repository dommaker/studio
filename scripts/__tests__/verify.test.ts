/**
 * scripts/verify.mjs 单测：逐命令结构化成功证据、失败诊断分离。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runVerification, VERIFY_STEPS } from '../verify.mjs';

function tmpRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'studio-verify-'));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

const okRun = () => ({ exitCode: 0, output: 'all-green-output' });
const evidenceDirOf = (repo: string) => path.join(repo, '.harness', 'evidence');
const successRecords = (repo: string) => {
  const dir = evidenceDirOf(repo);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith('test-') && f.endsWith('.json')) : [];
};
const failedDiagnostics = (repo: string) => {
  const dir = path.join(evidenceDirOf(repo), 'failed');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith('failed-') && f.endsWith('.log')) : [];
};

describe('scripts/verify.mjs（结构化证据生产方）', () => {
  it('全绿 → 每个步骤各落一条 passed JSON，执行路径为 studio-verify', async () => {
    const repo = tmpRepo();
    try {
      const result = await runVerification({ repoRoot: repo, run: okRun });

      expect(result.ok).toBe(true);
      expect(result.entries.map(e => e.name)).toEqual(VERIFY_STEPS.map(s => s.name));
      const records = successRecords(repo);
      expect(records).toHaveLength(VERIFY_STEPS.length);
      for (const file of records) {
        const record = JSON.parse(fs.readFileSync(path.join(evidenceDirOf(repo), file), 'utf-8'));
        expect(record.outcome).toEqual({ status: 'passed', exitCode: 0 });
        expect(record.executionPath).toBe('studio-verify');
      }
      expect(failedDiagnostics(repo)).toEqual([]);
    } finally {
      cleanup(repo);
    }
  });

  it('首个步骤失败 → 只落 failed/ 诊断，不继续后续步骤', async () => {
    const repo = tmpRepo();
    let calls = 0;
    try {
      const result = await runVerification({
        repoRoot: repo,
        run: () => {
          calls++;
          return { exitCode: 1, output: 'boom' };
        },
      });

      expect(result.ok).toBe(false);
      expect(result.failed).toBe('test');
      expect(calls).toBe(1);
      expect(successRecords(repo)).toEqual([]);
      const diagnostics = failedDiagnostics(repo);
      expect(diagnostics).toHaveLength(1);
      const content = fs.readFileSync(path.join(evidenceDirOf(repo), 'failed', diagnostics[0]), 'utf-8');
      expect(content).toContain('exitCode: 1');
      expect(content).toContain('boom');
    } finally {
      cleanup(repo);
    }
  });

  it('后续步骤失败 → 已通过步骤保留成功记录，失败步骤只落诊断', async () => {
    const repo = tmpRepo();
    try {
      const result = await runVerification({
        repoRoot: repo,
        run: step => (step.name === 'test'
          ? { exitCode: 0, output: 'ok' }
          : { exitCode: 1, output: 'type error' }),
      });

      expect(result.ok).toBe(false);
      expect(result.failed).toBe('typecheck');
      expect(successRecords(repo)).toHaveLength(1);
      expect(failedDiagnostics(repo)).toHaveLength(1);
    } finally {
      cleanup(repo);
    }
  });
});
