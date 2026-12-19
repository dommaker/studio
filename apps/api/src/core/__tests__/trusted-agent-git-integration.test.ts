import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execTrustedAgentGitAsync } from '../exec-async.js';

describe('trusted Agent Git integration', () => {
  let root: string;
  let repo: string;
  let marker: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-agent-git-'));
    repo = path.join(root, 'repo');
    marker = path.join(root, 'untrusted-program-ran');
    fs.mkdirSync(repo);
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.invalid']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'base']);
    git(['checkout', '-q', '-b', 'task']);
    fs.writeFileSync(path.join(repo, 'task.txt'), 'task\n');
    git(['add', 'task.txt']);
    git(['commit', '-q', '-m', 'task']);
    git(['checkout', '-q', '-b', 'rebase-task']);
    fs.writeFileSync(path.join(repo, 'rebase.txt'), 'rebase\n');
    git(['add', 'rebase.txt']);
    git(['commit', '-q', '-m', 'rebase task']);
    git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(repo, 'main.txt'), 'main\n');
    git(['add', 'main.txt']);
    git(['commit', '-q', '-m', 'main advance']);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function git(args: string[]): string {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  }

  it('does not execute repository hooks, fsmonitor or external diff during status/merge/rebase', async () => {
    const hooks = path.join(root, 'untrusted-hooks');
    fs.mkdirSync(hooks);
    const program = `#!/bin/sh\nprintf ran >> ${JSON.stringify(marker)}\n`;
    for (const hook of ['pre-merge-commit', 'post-merge', 'pre-rebase', 'post-rewrite']) {
      fs.writeFileSync(path.join(hooks, hook), program, { mode: 0o755 });
    }
    const fsmonitor = path.join(root, 'fsmonitor');
    fs.writeFileSync(fsmonitor, program, { mode: 0o755 });
    git(['config', 'core.hooksPath', hooks]);
    git(['config', 'core.fsmonitor', fsmonitor]);
    git(['config', 'diff.external', fsmonitor]);

    await execTrustedAgentGitAsync(['status', '--porcelain'], { cwd: repo, timeout: 5000 });
    expect(fs.existsSync(marker), 'status').toBe(false);
    await execTrustedAgentGitAsync(['diff', 'HEAD^', 'HEAD'], { cwd: repo, timeout: 5000 });
    expect(fs.existsSync(marker), 'diff').toBe(false);
    await execTrustedAgentGitAsync(['merge', '--no-ff', '-m', 'merge task', '--', 'task'], { cwd: repo, timeout: 5000 });
    expect(fs.existsSync(marker), 'merge').toBe(false);
    await execTrustedAgentGitAsync(['checkout', '-q', 'rebase-task'], { cwd: repo, timeout: 5000 });
    expect(fs.existsSync(marker), 'checkout').toBe(false);
    await execTrustedAgentGitAsync(['rebase', 'main'], { cwd: repo, timeout: 5000 });
    expect(fs.existsSync(marker), 'rebase').toBe(false);
    expect(git(['log', '-1', '--format=%s'])).toBe('rebase task');
    expect(git(['rev-list', '--count', 'main..HEAD'])).toBe('1');
  });

  it('fails closed before merge when local config defines an external merge driver', async () => {
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'README.md merge=untrusted\n');
    git(['add', '.gitattributes']);
    git(['commit', '-q', '-m', 'attributes']);
    git(['checkout', '-q', 'task']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'task conflict\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'task conflict']);
    git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'main conflict\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'main conflict']);
    const driver = path.join(root, 'merge-driver');
    fs.writeFileSync(driver, `#!/bin/sh\nprintf ran >> ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
    git(['config', 'merge.untrusted.driver', driver]);

    await expect(execTrustedAgentGitAsync(['merge', '--no-ff', '-m', 'must reject', '--', 'task'], { cwd: repo, timeout: 5000 }))
      .rejects.toThrow(/外部|external|driver|配置/);
    expect(fs.existsSync(marker)).toBe(false);

    git(['config', '--unset', 'merge.untrusted.driver']);
    git(['config', 'filter.untrusted.clean', driver]);
    await expect(execTrustedAgentGitAsync(['status', '--porcelain'], { cwd: repo, timeout: 5000 }))
      .rejects.toThrow(/外部|external|配置/);
    await expect(execTrustedAgentGitAsync(['checkout', '-q', 'rebase-task'], { cwd: repo, timeout: 5000 }))
      .rejects.toThrow(/外部|external|配置/);
    expect(fs.existsSync(marker)).toBe(false);
  });
});
