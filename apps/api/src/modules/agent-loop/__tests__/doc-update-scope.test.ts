import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { findOutOfScopeDocFiles, listWorkspaceChangedFiles } from '../doc-update-scope.js';
import type { WorkUnitMetadata } from '../../workunit/index.js';

let repo: string;

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-update-scope-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-b', 'master');
  git('config', 'user.email', 'tests@example.invalid');
  git('config', 'user.name', 'Tests');
  fs.mkdirSync(path.join(repo, 'docs'));
  fs.writeFileSync(path.join(repo, 'docs/a.md'), 'a\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.studio/research/\n');
  git('add', '.');
  git('commit', '-m', 'initial');
  git('checkout', '-b', 'task/docs');
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('#767 文档范围真实文件核验', () => {
  it('Git 提交和未提交修改都纳入范围检查，批准文件精确匹配', async () => {
    fs.writeFileSync(path.join(repo, 'docs/a.md'), 'approved\n');
    fs.writeFileSync(path.join(repo, 'docs/b.md'), 'out of scope\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'docs'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'docs/c.md'), 'uncommitted\n');

    const changed = await listWorkspaceChangedFiles(repo, 'master');
    expect(changed.sort()).toEqual(['docs/a.md', 'docs/b.md', 'docs/c.md']);

    const metadata = {
      docUpdateRequest: {
        key: 'k', fingerprint: 'f', repository: repo, directory: 'docs', problem: 'p', mode: 'update',
        documents: [{ path: 'docs/a.md', currentClaim: '旧', codeActual: '新', evidence: ['git'] }],
        exclusions: [],
      },
    } as WorkUnitMetadata;
    expect(findOutOfScopeDocFiles(metadata, changed)).toEqual(['docs/b.md', 'docs/c.md']);
    expect(findOutOfScopeDocFiles(metadata, [path.join(repo, 'docs/a.md')])).toEqual([]);
  });

  it('复核模式只读目标文档，仅允许写研究报告', () => {
    const metadata = {
      docUpdateRequest: {
        key: 'k', fingerprint: 'f', repository: repo, directory: 'docs', problem: '弱信号', mode: 'review',
        documents: [{ path: 'docs/a.md', currentClaim: '可能陈旧', codeActual: '待核对', evidence: ['mtime'] }],
        exclusions: [],
      },
    } as WorkUnitMetadata;

    expect(findOutOfScopeDocFiles(metadata, ['.studio/research/doc-review.md'])).toEqual([]);
    expect(findOutOfScopeDocFiles(metadata, ['docs/a.md', 'src/code.ts'])).toEqual(['docs/a.md', 'src/code.ts']);
  });

  it('被 .gitignore 忽略的本次复核报告仍有 Git 实证，旧报告不算本步产物', async () => {
    const stepStartedAt = new Date(Date.now() - 1000).toISOString();
    fs.mkdirSync(path.join(repo, '.studio/research'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.studio/research/old.md'), 'old\n');
    fs.writeFileSync(path.join(repo, '.studio/research/doc-review.md'), 'review\n');
    const oldTime = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(path.join(repo, '.studio/research/old.md'), oldTime, oldTime);

    const changed = await listWorkspaceChangedFiles(repo, 'master', true, stepStartedAt);

    expect(changed).toContain('.studio/research/doc-review.md');
    expect(changed).not.toContain('.studio/research/old.md');
  });
});
