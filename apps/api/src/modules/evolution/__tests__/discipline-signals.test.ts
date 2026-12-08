/**
 * 纪律代理信号采集单测（#640 Phase 2 影子期）。
 * 检测器全部走 fixture + 假 runner：不碰真实 git/gh/网络。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  collectDisciplineIncidents,
  DISCIPLINE_COUNT_WINDOW_DAYS,
  DISCIPLINE_DETECTOR_IDS,
  disciplineSignalsConfigPath,
  loadDisciplineSignalConfig,
  parseCommitFileLog,
  parseGitHubRepoSlug,
  summarizeDisciplineViolations,
  type DisciplineCommandRunner,
} from '../discipline-signals';
import type { IncidentEntry } from '../incident-ledger';

let tmpDir: string;
const NOW = Date.parse('2026-12-08T00:00:00Z');
const RULE = 'app_no_test_deletion';

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

function writeConfig(yamlText: string): void {
  fs.mkdirSync(path.join(tmpDir, '.harness'), { recursive: true });
  fs.writeFileSync(disciplineSignalsConfigPath(tmpDir), yamlText, 'utf-8');
}

function fakeRunner(impl: (cmd: string, args: string[]) => string | Promise<string>): DisciplineCommandRunner {
  return async (cmd, args) => impl(cmd, args);
}

const commitLog = (...commits: Array<{ sha: string; date: string; files: string[] }>): string =>
  commits.map(c => `@@${c.sha}\t${c.date}\n${c.files.join('\n')}`).join('\n') + '\n';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discipline-signals-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('discipline-signals 配置', () => {
  it('缺文件 → null（零信号）；合法配置按 signals 解析', async () => {
    expect(await loadDisciplineSignalConfig(tmpDir)).toBeNull();
    writeConfig(`signals:\n  - detector: test-deletion\n    ruleId: ${RULE}\n    params:\n      sinceDays: 30\n`);
    const config = await loadDisciplineSignalConfig(tmpDir);
    expect(config).toEqual({ signals: [{ detector: 'test-deletion', ruleId: RULE, params: { sinceDays: 30 } }] });
    expect(DISCIPLINE_DETECTOR_IDS).toEqual(['test-deletion', 'protected-path-change', 'ci-red']);
  });

  it('缺 signals 列表或条目缺 detector/ruleId → throw（调用方降级告警）', async () => {
    writeConfig('foo: bar\n');
    await expect(loadDisciplineSignalConfig(tmpDir)).rejects.toThrow(/signals/);
    writeConfig('signals:\n  - detector: test-deletion\n');
    await expect(loadDisciplineSignalConfig(tmpDir)).rejects.toThrow(/detector\/ruleId/);
  });
});

describe('parseCommitFileLog / parseGitHubRepoSlug', () => {
  it('git log --format=@@%H%x09%cI 输出按 commit 分块', () => {
    const parsed = parseCommitFileLog(
      `@@abc123\t2026-12-01T10:00:00+08:00\napps/api/src/foo.test.ts\ndocs/readme.md\n` +
      `@@def456\t2026-12-02T10:00:00+08:00\napps/api/src/__tests__/bar.ts\n`,
    );
    expect(parsed).toEqual([
      { sha: 'abc123', date: '2026-12-01T10:00:00+08:00', files: ['apps/api/src/foo.test.ts', 'docs/readme.md'] },
      { sha: 'def456', date: '2026-12-02T10:00:00+08:00', files: ['apps/api/src/__tests__/bar.ts'] },
    ]);
  });

  it('GitHub remote 三种写法 + 非 GitHub → null', () => {
    expect(parseGitHubRepoSlug('https://github.com/dommaker/studio.git')).toBe('dommaker/studio');
    expect(parseGitHubRepoSlug('git@github.com:dommaker/harness.git')).toBe('dommaker/harness');
    expect(parseGitHubRepoSlug('ssh://git@github.com/dommaker/mcp-local-rag.git')).toBe('dommaker/mcp-local-rag');
    expect(parseGitHubRepoSlug('https://gitlab.com/foo/bar.git')).toBeNull();
  });
});

describe('collectDisciplineIncidents', () => {
  it('test-deletion：删除测试文件的 commit 记为一条违规（非测试文件忽略）', async () => {
    writeConfig(`signals:\n  - detector: test-deletion\n    ruleId: ${RULE}\n    params:\n      sinceDays: 30\n`);
    const config = (await loadDisciplineSignalConfig(tmpDir))!;
    const runner = fakeRunner((cmd, args) => {
      expect(cmd).toBe('git');
      expect(args).toContain('--diff-filter=D');
      return commitLog(
        { sha: 'abc123def', date: iso(2 * 86_400_000), files: ['apps/api/src/foo.test.ts', 'docs/readme.md'] },
        { sha: 'aaa111bbb', date: iso(3 * 86_400_000), files: ['docs/readme.md'] },
        { sha: 'ccc222ddd', date: iso(4 * 86_400_000), files: ['apps/web/src/__tests__/bar.ts'] },
      );
    });
    const result = await collectDisciplineIncidents({
      repoRoot: tmpDir,
      config,
      disciplineRuleIds: new Set([RULE]),
      windowHours: 24,
      nowMs: NOW,
      runner,
    });
    expect(result.skipped).toEqual({});
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({
      kind: 'incident-commit',
      ref: 'commit:abc123def',
      ruleId: RULE,
      detector: 'test-deletion',
      repo: tmpDir,
      source: `counter:${RULE}`,
      summary: '删除测试文件 1 个（abc123d）',
    });
    expect(result.entries[1].ref).toBe('commit:ccc222ddd');
  });

  it('rule-not-discipline / unknown-detector：配置指向非纪律条款或未知检测器 → 跳过不采集', async () => {
    writeConfig(
      `signals:\n  - detector: test-deletion\n    ruleId: app_already_gate\n` +
      `  - detector: no-such-detector\n    ruleId: ${RULE}\n`,
    );
    const config = (await loadDisciplineSignalConfig(tmpDir))!;
    let called = 0;
    const result = await collectDisciplineIncidents({
      repoRoot: tmpDir,
      config,
      disciplineRuleIds: new Set([RULE]),
      windowHours: 24,
      nowMs: NOW,
      runner: fakeRunner(() => { called++; return ''; }),
    });
    expect(result.entries).toEqual([]);
    expect(result.skipped).toEqual({ 'rule-not-discipline': 1, 'unknown-detector': 1 });
    expect(called).toBe(0);
  });

  it('protected-path-change：改动受保护路径的 commit 记为违规；params.pathRegex 必填', async () => {
    writeConfig(
      `signals:\n  - detector: protected-path-change\n    ruleId: ${RULE}\n` +
      `    params:\n      pathRegex: 'vitest\\.config\\.ts$'\n      sinceDays: 30\n`,
    );
    const config = (await loadDisciplineSignalConfig(tmpDir))!;
    let logArgs: string[] = [];
    const result = await collectDisciplineIncidents({
      repoRoot: tmpDir,
      config,
      disciplineRuleIds: new Set([RULE]),
      windowHours: 24,
      nowMs: NOW,
      runner: fakeRunner((cmd, args) => {
        expect(cmd).toBe('git');
        logArgs = args;
        return commitLog(
          { sha: 'abc123def', date: iso(86_400_000), files: ['packages/x/vitest.config.ts', 'docs/readme.md'] },
          { sha: 'aaa111bbb', date: iso(2 * 86_400_000), files: ['docs/readme.md'] },
        );
      }),
    });
    expect(logArgs).not.toContain('--diff-filter=D');
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].summary).toBe('改动受保护路径 1 个文件（abc123d）');

    // 缺 pathRegex → detector-error（不抛穿，其他 detector 继续）
    writeConfig(`signals:\n  - detector: protected-path-change\n    ruleId: ${RULE}\n`);
    const badConfig = (await loadDisciplineSignalConfig(tmpDir))!;
    const bad = await collectDisciplineIncidents({
      repoRoot: tmpDir,
      config: badConfig,
      disciplineRuleIds: new Set([RULE]),
      windowHours: 24,
      nowMs: NOW,
      runner: fakeRunner(() => ''),
    });
    expect(bad.entries).toEqual([]);
    expect(bad.skipped).toEqual({ 'detector-error': 1 });
  });

  it('ci-red：窗口内 failure 记违规，success/窗口外/重复 run 跳过；slug 缺省从 origin 解析', async () => {
    writeConfig(`signals:\n  - detector: ci-red\n    ruleId: ${RULE}\n    params:\n      sinceDays: 7\n`);
    const config = (await loadDisciplineSignalConfig(tmpDir))!;
    const rows = [
      { databaseId: 1001, conclusion: 'failure', displayTitle: 'CI 红 A', createdAt: iso(86_400_000), headSha: 'fda437101bce73379992e9fa287b4382b4080a13' },
      { databaseId: 1001, conclusion: 'failure', displayTitle: 'CI 红 A', createdAt: iso(86_400_000), headSha: 'fda437101bce73379992e9fa287b4382b4080a13' },
      { databaseId: 1002, conclusion: 'success', displayTitle: 'CI 绿', createdAt: iso(86_400_000) },
      { databaseId: 1003, conclusion: 'failure', displayTitle: '太久远', createdAt: iso(10 * 86_400_000) },
    ];
    const runner = fakeRunner((cmd, args) => {
      if (cmd === 'git' && args[0] === 'remote') return 'git@github.com:dommaker/studio.git\n';
      if (cmd === 'gh') return JSON.stringify(rows);
      throw new Error(`unexpected command: ${cmd}`);
    });
    const result = await collectDisciplineIncidents({
      repoRoot: tmpDir,
      config,
      disciplineRuleIds: new Set([RULE]),
      windowHours: 24,
      nowMs: NOW,
      runner,
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      kind: 'ci-red',
      ref: 'run:1001',
      summary: 'CI 红：CI 红 A（fda4371）',
      source: `counter:${RULE}`,
    });
  });
});

describe('summarizeDisciplineViolations', () => {
  const base: Omit<IncidentEntry, 'date' | 'ref' | 'ruleId' | 'repo'> = {
    kind: 'incident-commit',
    summary: 'x',
    source: 'counter:x',
    detector: 'test-deletion',
  };
  const entry = (patch: Partial<IncidentEntry>): IncidentEntry => ({
    date: iso(86_400_000),
    ref: 'commit:aaa',
    ruleId: RULE,
    repo: tmpDir,
    ...base,
    ...patch,
  });

  it('按 (repo, ruleId) 聚合：窗口外/他仓/无 ruleId/已翻 gate 的条目都不计', () => {
    const entries: IncidentEntry[] = [
      entry({ ref: 'commit:a' }),
      entry({ ref: 'commit:a' }),
      entry({ ref: 'commit:b', detector: 'ci-red' }),
      entry({ date: iso((DISCIPLINE_COUNT_WINDOW_DAYS + 1) * 86_400_000), ref: 'commit:old' }),
      entry({ repo: '/other/repo', ref: 'commit:other' }),
      entry({ ruleId: undefined, ref: 'commit:legacy' }),
      entry({ ruleId: 'app_already_gate', ref: 'commit:gate' }),
    ];
    const counts = summarizeDisciplineViolations(entries, {
      repoRoot: tmpDir,
      nowMs: NOW,
      disciplineRuleIds: new Set([RULE]),
    });
    expect(counts).toEqual([{
      repo: tmpDir,
      ruleId: RULE,
      count: 3,
      evidenceRefs: ['commit:a', 'commit:b'],
      detectors: ['ci-red', 'test-deletion'],
    }]);
  });
});
