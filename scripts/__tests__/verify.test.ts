/**
 * scripts/verify.mjs 单测（#650）：全绿落证据、失败不落、命名形状。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evidenceFile, runVerification, VERIFY_STEPS } from '../verify.mjs';

function tmpRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'studio-verify-'));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

const okRun = () => ({ exitCode: 0, output: 'all-green-output' });

describe('scripts/verify.mjs（#650 证据生产方）', () => {
  it('全绿 → 落 verify-*.log 证据（含步骤名与输出）', () => {
    const repo = tmpRepo();
    try {
      const result = runVerification({ repoRoot: repo, run: okRun });

      expect(result.ok).toBe(true);
      expect(result.entries.map(e => e.name)).toEqual(VERIFY_STEPS.map(s => s.name));
      const file = result.evidence;
      expect(path.basename(file)).toMatch(/^verify-.+\.log$/);
      const content = fs.readFileSync(file, 'utf-8');
      expect(content).toContain('## test');
      expect(content).toContain('## typecheck');
      expect(content).toContain('all-green-output');
      // 证据必须落在 .harness/evidence 下
      expect(path.dirname(file)).toBe(path.join(repo, '.harness', 'evidence'));
    } finally {
      cleanup(repo);
    }
  });

  it('首个步骤失败 → 不落证据、不继续后续步骤', () => {
    const repo = tmpRepo();
    let calls = 0;
    try {
      const result = runVerification({
        repoRoot: repo,
        run: () => {
          calls++;
          return { exitCode: 1, output: 'boom' };
        },
      });

      expect(result.ok).toBe(false);
      expect(result.failed).toBe('test');
      expect(calls).toBe(1);
      expect(fs.existsSync(path.join(repo, '.harness', 'evidence'))).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  it('后续步骤失败 → 不落证据', () => {
    const repo = tmpRepo();
    try {
      const result = runVerification({
        repoRoot: repo,
        run: step => (step.name === 'test'
          ? { exitCode: 0, output: 'ok' }
          : { exitCode: 1, output: 'type error' }),
      });

      expect(result.ok).toBe(false);
      expect(result.failed).toBe('typecheck');
      expect(fs.existsSync(path.join(repo, '.harness', 'evidence'))).toBe(false);
    } finally {
      cleanup(repo);
    }
  });

  it('证据文件名按时间戳生成，同刻不重名规则可预测', () => {
    const now = new Date('2026-12-08T10:00:00.123Z');
    const file = evidenceFile('/repo', now);
    expect(path.basename(file)).toBe('verify-2026-12-08T10-00-00-123Z.log');
  });
});
