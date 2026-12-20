import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  hasConflictMarkers,
  isConflictResolutionWorktreePath,
  prepareConflictResolutionWorktree,
  removeConflictResolutionWorktree,
  verifyConflictProposal,
} from '../merge-conflict-proposal.js';

const gitExec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await gitExec('git', args, { cwd, encoding: 'utf-8' });
  return stdout.trim();
}

describe('merge-conflict-proposal pure verification boundaries (real Git)', () => {
  let tmpDir: string;
  let repo: string;
  let worktreesDir: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-conflict-proposal-'));
    repo = path.join(tmpDir, 'repo');
    worktreesDir = path.join(tmpDir, 'worktrees');
    fs.mkdirSync(repo);
    await git(repo, 'init', '-b', 'main');
    await git(repo, 'config', 'user.email', 'test@example.invalid');
    await git(repo, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, 'clean.txt'), 'clean\n');
    await git(repo, 'add', 'shared.txt', 'clean.txt');
    await git(repo, 'commit', '-m', 'base');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function createConflictCommits(id: string): Promise<{ sourceHead: string; targetHead: string }> {
    const branch = `task/${id}`;
    await git(repo, 'checkout', '-qb', branch, 'main');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\ntask\n');
    fs.writeFileSync(path.join(repo, `${id}-task.txt`), `${id}\n`);
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-qm', `${id}-task`);
    const sourceHead = await git(repo, 'rev-parse', 'HEAD');
    await git(repo, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\nmain\n');
    fs.writeFileSync(path.join(repo, `${id}-main.txt`), `${id}\n`);
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-qm', `${id}-main`);
    const targetHead = await git(repo, 'rev-parse', 'HEAD');
    return { sourceHead, targetHead };
  }

  async function prepareConflictedWorktree(id: string) {
    const { sourceHead, targetHead } = await createConflictCommits(id);
    const prepared = await prepareConflictResolutionWorktree({
      baseRepo: repo, worktreesDir, wuId: id, expectedSourceHead: sourceHead, expectedTargetHead: targetHead,
    });
    expect(prepared.kind).toBe('conflict');
    if (prepared.kind !== 'conflict') throw new Error('expected conflict scene');
    expect(prepared.conflictFiles).toEqual(['shared.txt']);
    return prepared;
  }

  async function commitResolvedFile(worktreePath: string, content = 'base\nresolved\n'): Promise<void> {
    fs.writeFileSync(path.join(worktreePath, 'shared.txt'), content);
    await git(worktreePath, 'add', '--', 'shared.txt');
    await git(worktreePath, 'commit', '--no-edit');
  }

  it('合规候选双父提交与 merge-tree 可复现改动被接受（忽略沙箱 .daemon 目录）', async () => {
    const prepared = await prepareConflictedWorktree('valid');
    await commitResolvedFile(prepared.worktreePath);
    fs.mkdirSync(path.join(prepared.worktreePath, '.daemon', 'home'), { recursive: true });
    fs.writeFileSync(path.join(prepared.worktreePath, '.daemon', 'home', 'session'), 'sandbox-home\n');

    const result = await verifyConflictProposal({
      worktreePath: prepared.worktreePath,
      expectedSourceHead: prepared.expectedSourceHead,
      expectedTargetHead: prepared.expectedTargetHead,
      conflictFiles: prepared.conflictFiles,
    });

    expect(result).toEqual({
      ok: true,
      proposalCommit: await git(prepared.worktreePath, 'rev-parse', 'HEAD'),
      proposalTree: await git(prepared.worktreePath, 'rev-parse', 'HEAD^{tree}'),
    });
    await removeConflictResolutionWorktree({ baseRepo: repo, worktreePath: prepared.worktreePath, worktreesDir });
    expect(fs.existsSync(prepared.worktreePath)).toBe(false);
  });

  it('确定性 rebase 重试：可干净重放时返回 rebased 候选而非冲突现场', async () => {
    await git(repo, 'checkout', '-qb', 'task/rebasable', 'main');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'shared-value\n');
    await git(repo, 'commit', '-qam', 'step1');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'refined\n');
    await git(repo, 'commit', '-qam', 'step2');
    const sourceHead = await git(repo, 'rev-parse', 'HEAD');
    await git(repo, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'shared-value\n');
    await git(repo, 'commit', '-qam', 'same-patch-on-main');
    const targetHead = await git(repo, 'rev-parse', 'HEAD');

    const prepared = await prepareConflictResolutionWorktree({
      baseRepo: repo, worktreesDir, wuId: 'rebasable', expectedSourceHead: sourceHead, expectedTargetHead: targetHead,
    });

    expect(prepared.kind).toBe('rebased');
    if (prepared.kind !== 'rebased') throw new Error('expected rebased candidate');
    expect(prepared.rebasedHead).not.toBe(sourceHead);
    expect(await git(prepared.worktreePath, 'show', 'HEAD:shared.txt')).toBe('refined');
    expect(await git(prepared.worktreePath, 'status', '--porcelain')).toBe('');
    await removeConflictResolutionWorktree({ baseRepo: repo, worktreePath: prepared.worktreePath, worktreesDir });
  });

  it('错父提交（merge 之上多一层普通提交）拒绝', async () => {
    const prepared = await prepareConflictedWorktree('wrong-parent');
    await commitResolvedFile(prepared.worktreePath);
    await git(prepared.worktreePath, 'commit', '--allow-empty', '-m', 'extra-commit');

    const result = await verifyConflictProposal({
      worktreePath: prepared.worktreePath,
      expectedSourceHead: prepared.expectedSourceHead,
      expectedTargetHead: prepared.expectedTargetHead,
      conflictFiles: prepared.conflictFiles,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.error).toContain('父提交与本次预期来源/目标 HEAD 不一致');
  });

  it('跨任务/错预期 HEAD 拒绝同一候选提交', async () => {
    const first = await prepareConflictedWorktree('task-a');
    await commitResolvedFile(first.worktreePath);
    const result = await verifyConflictProposal({
      worktreePath: first.worktreePath,
      expectedSourceHead: first.expectedSourceHead,
      expectedTargetHead: first.expectedSourceHead,
      conflictFiles: first.conflictFiles,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.error).toContain('父提交与本次预期来源/目标 HEAD 不一致');
  });

  it('同一 merge 提交内夹带非冲突文件改动时拒绝', async () => {
    const prepared = await prepareConflictedWorktree('out-of-scope-merge');
    fs.writeFileSync(path.join(prepared.worktreePath, 'shared.txt'), 'base\nresolved\n');
    fs.writeFileSync(path.join(prepared.worktreePath, 'clean.txt'), 'clean\ntampered\n');
    await git(prepared.worktreePath, 'add', '--', 'shared.txt', 'clean.txt');
    await git(prepared.worktreePath, 'commit', '--no-edit');

    const result = await verifyConflictProposal({
      worktreePath: prepared.worktreePath,
      expectedSourceHead: prepared.expectedSourceHead,
      expectedTargetHead: prepared.expectedTargetHead,
      conflictFiles: prepared.conflictFiles,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.error).toContain('提案改动了非冲突文件: clean.txt');
  });

  it('提交后仍有未提交杂质时拒绝', async () => {
    const prepared = await prepareConflictedWorktree('dirty-after-commit');
    await commitResolvedFile(prepared.worktreePath);
    fs.writeFileSync(path.join(prepared.worktreePath, 'shared.txt'), 'base\ndirty-again\n');

    const result = await verifyConflictProposal({
      worktreePath: prepared.worktreePath,
      expectedSourceHead: prepared.expectedSourceHead,
      expectedTargetHead: prepared.expectedTargetHead,
      conflictFiles: prepared.conflictFiles,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.error).toContain('未提交改动');
  });

  it('已提交内容残留真实 diff3 冲突块时拒绝', async () => {
    const prepared = await prepareConflictedWorktree('diff3-leftover');
    await commitResolvedFile(prepared.worktreePath, '<<<<<<< HEAD\nours\n||||||| base\nbase\n=======\ntheirs\n>>>>>>> task\n');

    const result = await verifyConflictProposal({
      worktreePath: prepared.worktreePath,
      expectedSourceHead: prepared.expectedSourceHead,
      expectedTargetHead: prepared.expectedTargetHead,
      conflictFiles: prepared.conflictFiles,
    });

    expect(result).toEqual({ ok: false, error: '提案仍残留冲突标记: shared.txt' });
  });

  it('hasConflictMarkers 区分真实冲突块、伪标记与合法 Markdown', () => {
    expect(hasConflictMarkers('<<<<<< HEAD\na\n======\nb\n>>>>>> task\n')).toBe(false);
    expect(hasConflictMarkers('<<<<<<<< HEAD\na\n========\nb\n>>>>>>>> task\n')).toBe(false);
    expect(hasConflictMarkers('  <<<<<<< HEAD\ninline `<<<<<<< HEAD` not at column 0\n')).toBe(false);
    expect(hasConflictMarkers('<<<<<<<\n=======\n>>>>>>>\n')).toBe(true);
    expect(hasConflictMarkers('Title\n=======\n\nSubtitle\n-------\n')).toBe(false);
    expect(hasConflictMarkers('||||||| base\n=======\n')).toBe(false);
    expect(hasConflictMarkers('<<<<<<< HEAD\nunclosed\n')).toBe(true);
  });

  it('isConflictResolutionWorktreePath 只放行冲突根目录的直接子目录', () => {
    expect(isConflictResolutionWorktreePath(path.join(worktreesDir, 'conflict-resolution', 'wu-1-abc'), worktreesDir)).toBe(true);
    expect(isConflictResolutionWorktreePath(path.join(worktreesDir, 'conflict-resolution'), worktreesDir)).toBe(false);
    expect(isConflictResolutionWorktreePath(path.join(worktreesDir, 'conflict-resolution-evil', 'x'), worktreesDir)).toBe(false);
    expect(isConflictResolutionWorktreePath(path.join(worktreesDir, 'conflict-resolution', 'a', 'b'), worktreesDir)).toBe(false);
    expect(isConflictResolutionWorktreePath(path.join(worktreesDir, 'conflict-resolution', '..', 'wu-1'), worktreesDir)).toBe(false);
  });
});
