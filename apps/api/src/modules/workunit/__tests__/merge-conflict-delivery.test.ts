import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FileStore } from '@dommaker/studio-shared';
import { execSh, prepareAgentSandbox } from '@dommaker/studio-shared/node';
import { initStore, getWorkUnitStore, resetStoreForTesting } from '../../../core/store.js';
import { skillLoader } from '@dommaker/studio-skill';
import { execTrustedAgentGitAsync } from '../../../core/exec-async.js';
import { WorkUnitService, waitForReviewPassSettled } from '../workunit-review.js';
import { registerWorkUnitPorts, resetWorkUnitPorts } from '../workunit-ports.js';
import { resolveVerifyCommands, runWuVerification } from '../../../core/wu-verification.js';
import { parseSnapshotMetadata } from '../run-partitions.js';
import { mergeWorktreeBranchOnReviewPass } from '../merge-on-review-pass.js';
import type { WorkUnitMetadata } from '../workunit.types.js';

const gitExec = promisify(execFile);
const hasLinuxSandbox = process.platform === 'linux' && process.getuid?.() === 0;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await gitExec('git', args, { cwd, encoding: 'utf-8' });
  return stdout.trim();
}

describe('M5 conflict proposal vs deterministic Delivery (real Git)', () => {
  let tmpDir: string;
  let repo: string;
  let worktreesDir: string;
  let fileStore: FileStore;
  let service: WorkUnitService;
  let previousRoots: string | undefined;
  let previousWorktreesDir: string | undefined;
  let llmRun: (prompt: string, options: { cwd: string; gitCommonDir?: string; sandboxProfile?: string }) => Promise<{ output: string; durationMs: number }>;
  let llmCalls: string[];
  let pmoBranch: string | null = null;

  beforeEach(async () => {
    resetStoreForTesting();
    resetWorkUnitPorts();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-conflict-delivery-'));
    repo = path.join(tmpDir, 'repo');
    worktreesDir = path.join(tmpDir, 'worktrees');
    previousRoots = process.env.PMO_GIT_REPO_ROOTS;
    previousWorktreesDir = process.env.WORKTREES_DIR;
    process.env.PMO_GIT_REPO_ROOTS = tmpDir;
    process.env.WORKTREES_DIR = worktreesDir;
    fs.mkdirSync(repo);
    await git(repo, 'init', '-b', 'main');
    await git(repo, 'config', 'user.email', 'test@example.invalid');
    await git(repo, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'ignored', typecheck: 'ignored', lint: 'ignored' } }));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.daemon/\n');
    writeVitestStub(0);
    await git(repo, 'add', 'shared.txt', 'package.json', '.gitignore');
    await git(repo, 'commit', '-m', 'base');

    fileStore = initStore(path.join(tmpDir, 'data'));
    service = new WorkUnitService(fileStore);
    vi.spyOn(skillLoader, 'loadSingle').mockReturnValue({
      id: 'resolving-merge-conflicts',
      name: 'resolving-merge-conflicts',
      description: 'resolve conflicts',
      prompt: 'Resolve conflicts and commit',
      sourcePath: 'builtin',
    } as ReturnType<typeof skillLoader.loadSingle>);
    llmCalls = [];
    llmRun = async (_prompt, options) => {
      llmCalls.push(options.cwd);
      await resolveAndCommitProposal(options.cwd);
      return { output: 'resolved shared.txt', durationMs: 5 };
    };
    registerWorkUnitPorts({
      projectRead: {
        resolvePmoId: async () => null,
        resolvePmoBranch: async () => pmoBranch ? { projectId: 'proj-1', branch: pmoBranch, repo } : null,
        selectProjectSnapshots: async () => [],
        bindRequirementToProject: async () => {},
      },
      verification: {
        isCodeWorktreeType: type => ['task', 'bug', 'feature', 'refactor'].includes(type),
        resolveCommands: resolveVerifyCommands,
        run: runWuVerification,
      },
      execution: { run: (prompt, options) => llmRun(prompt, options) },
      audit: async () => {},
      alert: { dispatch: () => {} },
    });
  });

  afterEach(() => {
    resetWorkUnitPorts();
    resetStoreForTesting();
    if (previousRoots === undefined) delete process.env.PMO_GIT_REPO_ROOTS;
    else process.env.PMO_GIT_REPO_ROOTS = previousRoots;
    if (previousWorktreesDir === undefined) delete process.env.WORKTREES_DIR;
    else process.env.WORKTREES_DIR = previousWorktreesDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeVitestStub(exitCode: number): void {
    const binDir = path.join(repo, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const binary of ['vitest', 'tsc', 'eslint']) {
      fs.writeFileSync(path.join(binDir, binary), `#!/usr/bin/env node\nprocess.exit(${exitCode});\n`, { mode: 0o755 });
    }
  }

  async function resolveAndCommitProposal(cwd: string): Promise<void> {
    fs.writeFileSync(path.join(cwd, 'shared.txt'), 'base\nresolved\n');
    await execTrustedAgentGitAsync(['-C', cwd, 'add', '--', 'shared.txt'], { cwd });
    await execTrustedAgentGitAsync(['-C', cwd, 'commit', '--no-edit'], { cwd });
  }

  async function createConflictingWu(id: string): Promise<{ id: string; workUnitId: string; sourceCommit: string; targetBefore: string; worktreePath: string }> {
    const worktreePath = path.join(worktreesDir, `wu-${id}`);
    const branch = `task/${id}`;
    await git(repo, 'worktree', 'add', '-b', branch, worktreePath, 'main');
    fs.writeFileSync(path.join(worktreePath, 'shared.txt'), 'base\ntask\n');
    await git(worktreePath, 'commit', '-qam', id);
    const sourceCommit = await git(worktreePath, 'rev-parse', 'HEAD');
    await git(repo, 'checkout', 'main');
    fs.writeFileSync(path.join(repo, 'shared.txt'), `base\n${id}-main\n`);
    await git(repo, 'commit', '-qam', `${id}-main`);
    const targetBefore = await git(repo, 'rev-parse', 'HEAD');

    const created = await service.create({
      scope: `resolve ${id}`,
      type: 'task',
      status: 'in_review',
      metadata: {
        workspaceRoot: repo,
        worktreePath,
        worktreeBranch: branch,
        worktreeBaseBranch: 'main',
        worktreeBaseRepo: repo,
      } satisfies WorkUnitMetadata,
    });
    return { id, workUnitId: created.id, sourceCommit, targetBefore, worktreePath };
  }

  it('冲突解决后由 Delivery 在真实目标完成 merge、验证并写 Receipt，清理全部工作区', async () => {
    const item = await createConflictingWu('alpha');
    await service.reviewPassed(item.workUnitId);
    await waitForReviewPassSettled();

    const updated = (await service.getById(item.workUnitId))!;
    const metadata = parseSnapshotMetadata(updated);
    const head = await git(repo, 'rev-parse', 'HEAD');
    expect(updated.status, JSON.stringify({ reason: metadata.blockReason, resolution: metadata.mergeResolution })).toBe('done');
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0]).toContain(`conflict-resolution/${item.workUnitId}-`);
    expect(metadata.mergeReceipt).toEqual(expect.objectContaining({
      merged: true, mergeCommit: head, targetBranch: 'main',
      verification: expect.objectContaining({ status: 'passed', ran: ['test', 'typecheck', 'lint'] }),
    }));
    expect(metadata.mergeResolution).toEqual(expect.objectContaining({
      ok: true, expectedTargetHead: item.targetBefore, expectedSourceHead: item.sourceCommit,
    }));
    expect(await git(repo, 'show', `${head}:shared.txt`)).toBe('base\nresolved');
    const proposal = metadata.mergeResolution!.proposalCommit!;
    expect((await git(repo, 'log', '-1', '--format=%P', head)).split(' ')).toEqual([item.targetBefore, proposal]);
    expect(fs.existsSync(item.worktreePath)).toBe(false);
    expect(fs.existsSync(llmCalls[0])).toBe(false);
    await expect(git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/task/${item.workUnitId}`)).rejects.toThrow();
  }, 30_000);

  it.skipIf(!hasLinuxSandbox)('真实沙箱内 LLM 可提交提案但无法推进最终目标分支或写共享 refs', async () => {
    const item = await createConflictingWu('sandboxed');
    let rogueExit = 0;
    llmRun = async (_prompt, options) => {
      llmCalls.push(options.cwd);
      const handle = await prepareAgentSandbox({
        command: [
          'printf "base\\nresolved\\n" > shared.txt && git add -- shared.txt',
          'git -c user.email=agent@example.invalid -c user.name=Agent commit -q --no-edit',
          '(git update-ref refs/heads/main HEAD 2>/dev/null; echo $? > .daemon/ref-write-exit)',
        ].join(' && '),
        worktree: options.cwd,
        gitCommonDir: options.gitCommonDir,
        provider: 'claude',
        executionId: randomUUID(),
        env: { PATH: process.env.PATH },
        egress: [],
        profile: 'conflict-resolution',
      });
      try {
        await execSh(handle.command, { cwd: options.cwd, env: handle.env, inheritProcessEnv: false, timeoutMs: 10_000 });
      } finally {
        await handle.dispose();
      }
      rogueExit = Number(fs.readFileSync(path.join(options.cwd, '.daemon/ref-write-exit'), 'utf-8').trim());
      return { output: 'sandboxed proposal', durationMs: 5 };
    };

    await service.reviewPassed(item.workUnitId);
    await waitForReviewPassSettled();

    const updated = (await service.getById(item.workUnitId))!;
    const head = await git(repo, 'rev-parse', 'HEAD');
    expect(rogueExit).not.toBe(0);
    expect(updated.status).toBe('done');
    expect(head).not.toBe(parseSnapshotMetadata(updated).mergeResolution!.proposalCommit);
    expect((await git(repo, 'log', '-1', '--format=%P', head)).split(' ')[0]).toBe(item.targetBefore);
  }, 30_000);

  it('冲突解决失败（LLM 未提交）→ 转人工，目标与任务现场均保留', async () => {
    const item = await createConflictingWu('unresolved');
    llmRun = async (_prompt, options) => {
      llmCalls.push(options.cwd);
      fs.writeFileSync(path.join(options.cwd, 'shared.txt'), 'base\nhalf-edited\n');
      return { output: 'not committed', durationMs: 1 };
    };

    await service.reviewPassed(item.workUnitId);
    await waitForReviewPassSettled();

    const updated = (await service.getById(item.workUnitId))!;
    const metadata = parseSnapshotMetadata(updated);
    expect(updated.status).toBe('blocked');
    expect(metadata.mergedAt).toBeUndefined();
    expect(metadata.mergeResolution?.ok).toBe(false);
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(item.targetBefore);
    expect(await git(repo, 'show', 'HEAD:shared.txt')).toBe(`base\n${item.id}-main`);
    expect(fs.existsSync(item.worktreePath)).toBe(true);
    expect(fs.existsSync(llmCalls[0])).toBe(false);
  }, 30_000);

  it('LLM 返回前目标分支已前进 → fail-closed，不冒认后续 HEAD', async () => {
    const item = await createConflictingWu('advanced');
    llmRun = async (_prompt, options) => {
      llmCalls.push(options.cwd);
      await resolveAndCommitProposal(options.cwd);
      await git(repo, 'commit', '--allow-empty', '-m', 'concurrent-target-advance');
      return { output: 'resolved', durationMs: 1 };
    };

    await service.reviewPassed(item.workUnitId);
    await waitForReviewPassSettled();

    const updated = (await service.getById(item.workUnitId))!;
    const metadata = parseSnapshotMetadata(updated);
    const concurrentHead = await git(repo, 'rev-parse', 'HEAD');
    expect(updated.status).toBe('blocked');
    expect(metadata.blockReason).toContain('merge-target-advanced');
    expect(metadata.mergeReceipt?.merged).not.toBe(true);
    expect(concurrentHead).not.toBe(item.targetBefore);
    expect(await git(repo, 'show', 'HEAD:shared.txt')).toBe(`base\n${item.id}-main`);
  }, 30_000);

  it('LLM 运行期间目标 checkout 被写入未提交改动 → fail-closed，不覆盖或 abort 外部现场', async () => {
    const item = await createConflictingWu('dirty-target');
    llmRun = async (_prompt, options) => {
      llmCalls.push(options.cwd);
      await resolveAndCommitProposal(options.cwd);
      fs.writeFileSync(path.join(repo, 'package.json'), '{"scripts":{"test":"external-edit"}}\n');
      return { output: 'resolved', durationMs: 1 };
    };

    await service.reviewPassed(item.workUnitId);
    await waitForReviewPassSettled();

    const updated = (await service.getById(item.workUnitId))!;
    const metadata = parseSnapshotMetadata(updated);
    expect(updated.status).toBe('blocked');
    expect(metadata.blockReason).toContain('merge-target-dirty');
    expect(metadata.mergeReceipt?.merged).not.toBe(true);
    expect(fs.readFileSync(path.join(repo, 'package.json'), 'utf-8')).toContain('external-edit');
    expect(fs.existsSync(item.worktreePath)).toBe(true);
  }, 30_000);

  it('同一轮次已有进行中的冲突工作区时，并发非恢复调用不清理在用现场、不重复调用 LLM', async () => {
    const item = await createConflictingWu('in-flight');
    let innerOutcome: unknown;
    llmRun = async (_prompt, options) => {
      llmCalls.push(options.cwd);
      innerOutcome = await mergeWorktreeBranchOnReviewPass(service, (await service.getById(item.workUnitId))!, fileStore);
      expect(fs.existsSync(options.cwd)).toBe(true);
      await resolveAndCommitProposal(options.cwd);
      return { output: 'resolved', durationMs: 1 };
    };

    await service.reviewPassed(item.workUnitId);
    await waitForReviewPassSettled();

    expect(innerOutcome).toEqual({ attempted: false, reason: 'lock-busy' });
    expect(llmCalls).toHaveLength(1);
    expect((await service.getById(item.workUnitId))!.status).toBe('done');
  }, 30_000);

  it('首次 merge 冲突但确定性 rebase 可自动解决：Delivery 锁内直接合入并记录新来源 HEAD，不调用 LLM', async () => {
    const id = 'rebasable';
    const worktreePath = path.join(worktreesDir, `wu-${id}`);
    const branch = `task/${id}`;
    await git(repo, 'worktree', 'add', '-b', branch, worktreePath, 'main');
    fs.writeFileSync(path.join(worktreePath, 'shared.txt'), 'shared-value\n');
    await git(worktreePath, 'commit', '-qam', 'task-step1');
    fs.writeFileSync(path.join(worktreePath, 'shared.txt'), 'task-refined\n');
    await git(worktreePath, 'commit', '-qam', 'task-step2');
    const originalSource = await git(worktreePath, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'shared-value\n');
    await git(repo, 'commit', '-qam', 'main-independent-same-patch');

    const created = await service.create({
      scope: 'rebasable task',
      type: 'task',
      status: 'in_review',
      metadata: {
        workspaceRoot: repo, worktreePath, worktreeBranch: branch,
        worktreeBaseBranch: 'main', worktreeBaseRepo: repo,
      } satisfies WorkUnitMetadata,
    });

    await service.reviewPassed(created.id);
    await waitForReviewPassSettled();

    const updated = (await service.getById(created.id))!;
    const metadata = parseSnapshotMetadata(updated);
    expect(updated.status, metadata.blockReason).toBe('done');
    expect(llmCalls).toHaveLength(0);
    expect(metadata.mergeIntent?.rebasedSourceHead).toEqual(expect.any(String));
    expect(metadata.mergeReceipt?.sourceCommit).toBe(metadata.mergeIntent!.rebasedSourceHead);
    expect(metadata.mergeReceipt?.sourceCommit).not.toBe(originalSource);
    expect(await git(repo, 'show', 'HEAD:shared.txt')).toBe('task-refined');
    expect((await git(repo, 'log', '-1', '--format=%P', 'HEAD')).split(' ')[1]).toBe(metadata.mergeIntent!.rebasedSourceHead);
    expect(fs.existsSync(worktreePath)).toBe(false);
    await expect(git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`)).rejects.toThrow();
  }, 30_000);

  it('确定性 rebase 合入后、回执落盘前崩溃：恢复按 rebasedSourceHead 定位真实 merge commit，不重复 merge', async () => {
    const id = 'rebase-crash';
    const worktreePath = path.join(worktreesDir, `wu-${id}`);
    const branch = `task/${id}`;
    await git(repo, 'worktree', 'add', '-b', branch, worktreePath, 'main');
    fs.writeFileSync(path.join(worktreePath, 'shared.txt'), 'shared-value\n');
    await git(worktreePath, 'commit', '-qam', 'task-step1');
    fs.writeFileSync(path.join(worktreePath, 'shared.txt'), 'task-refined\n');
    await git(worktreePath, 'commit', '-qam', 'task-step2');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'shared-value\n');
    await git(repo, 'commit', '-qam', 'main-independent-same-patch');
    const created = await service.create({
      scope: 'rebase crash task',
      type: 'task',
      status: 'in_review',
      metadata: {
        workspaceRoot: repo, worktreePath, worktreeBranch: branch,
        worktreeBaseBranch: 'main', worktreeBaseRepo: repo,
      } satisfies WorkUnitMetadata,
    });

    const store = getWorkUnitStore();
    const originalCommit = store.commitSnapshot.bind(store);
    let crashedMergeCommit = '';
    vi.spyOn(store, 'commitSnapshot').mockImplementation(async (event, snapshot, options) => {
      const metadata = parseSnapshotMetadata(snapshot);
      if (!crashedMergeCommit && metadata.mergeReceipt?.merged && metadata.mergeReceipt.verification.status === 'not-run') {
        crashedMergeCommit = await git(repo, 'rev-parse', 'HEAD');
        throw new Error('simulated crash after rebased merge');
      }
      return originalCommit(event, snapshot, options);
    });

    await expect(mergeWorktreeBranchOnReviewPass(service, (await service.getById(created.id))!, fileStore))
      .rejects.toThrow('simulated crash after rebased merge');
    await git(repo, 'commit', '--allow-empty', '-m', 'later-commit');

    const outcome = await mergeWorktreeBranchOnReviewPass(service, (await service.getById(created.id))!, fileStore, { recovery: true });
    const updated = (await service.getById(created.id))!;
    const metadata = parseSnapshotMetadata(updated);

    expect(outcome).toEqual(expect.objectContaining({ merged: true, mergeCommit: crashedMergeCommit }));
    expect(updated.status).toBe('done');
    expect(metadata.mergeReceipt?.sourceCommit).toBe(metadata.mergeIntent?.rebasedSourceHead);
    expect(llmCalls).toHaveLength(0);
    expect(fs.existsSync(worktreePath)).toBe(false);
  }, 30_000);

  it('确定性 rebase 仍冲突时安全中止：不改写原任务分支与真实 worktree，落入 LLM 提案流程', async () => {
    const item = await createConflictingWu('rebase-fails-safe');
    llmRun = async (_prompt, options) => {
      llmCalls.push(options.cwd);
      await resolveAndCommitProposal(options.cwd);
      return { output: 'resolved', durationMs: 1 };
    };

    await service.reviewPassed(item.workUnitId);
    await waitForReviewPassSettled();

    const updated = (await service.getById(item.workUnitId))!;
    const metadata = parseSnapshotMetadata(updated);
    expect(updated.status).toBe('done');
    expect(metadata.mergeIntent?.rebasedSourceHead).toBeUndefined();
    expect(metadata.mergeResolution).toEqual(expect.objectContaining({ state: 'merge', ok: true }));
    expect(metadata.mergeReceipt?.sourceCommit).toBeUndefined();
    expect((await git(repo, 'log', '-1', '--format=%P', 'HEAD')).split(' ')).toHaveLength(2);
    expect(await git(repo, 'show', 'HEAD:shared.txt')).toBe('base\nresolved');
  }, 30_000);

  it('合并后验证失败 → blocked 且保留真实 merged/commit 事实，不清理任务现场', async () => {
    writeVitestStub(1);
    const item = await createConflictingWu('verify-red');
    await service.reviewPassed(item.workUnitId);
    await waitForReviewPassSettled();

    const updated = (await service.getById(item.workUnitId))!;
    const metadata = parseSnapshotMetadata(updated);
    expect(updated.status).toBe('blocked');
    expect(metadata.blockReason).toContain('merge-verify-failed');
    expect(metadata.mergeReceipt).toEqual(expect.objectContaining({
      merged: true,
      mergeCommit: await git(repo, 'rev-parse', 'HEAD'),
      verification: expect.objectContaining({ status: 'failed' }),
    }));
    expect(fs.existsSync(item.worktreePath)).toBe(true);
  }, 30_000);

  it('最终 merge 后、Receipt 落盘前崩溃：后续提交推进 HEAD 时恢复不重复 merge、不冒认后续 HEAD', async () => {
    const item = await createConflictingWu('crash-after-merge');
    const store = getWorkUnitStore();
    const originalCommit = store.commitSnapshot.bind(store);
    let crashed = false;
    let crashedMergeCommit = '';
    vi.spyOn(store, 'commitSnapshot').mockImplementation(async (event, snapshot, options) => {
      const metadata = parseSnapshotMetadata(snapshot);
      if (!crashed && metadata.mergeReceipt?.merged && metadata.mergeReceipt.verification.status === 'not-run') {
        crashed = true;
        crashedMergeCommit = await git(repo, 'rev-parse', 'HEAD');
        throw new Error('simulated crash before base receipt');
      }
      return originalCommit(event, snapshot, options);
    });

    await expect(mergeWorktreeBranchOnReviewPass(service, (await service.getById(item.workUnitId))!, fileStore))
      .rejects.toThrow('simulated crash before base receipt');
    expect(crashed).toBe(true);
    expect((await service.getById(item.workUnitId))!.status).toBe('in_review');

    await git(repo, 'commit', '--allow-empty', '-m', 'later-commit');
    const laterHead = await git(repo, 'rev-parse', 'HEAD');
    expect(laterHead).not.toBe(crashedMergeCommit);

    const outcome = await mergeWorktreeBranchOnReviewPass(service, (await service.getById(item.workUnitId))!, fileStore, { recovery: true });

    const updated = (await service.getById(item.workUnitId))!;
    const metadata = parseSnapshotMetadata(updated);
    expect(outcome).toEqual(expect.objectContaining({ merged: true, mergeCommit: crashedMergeCommit }));
    expect(updated.status).toBe('done');
    expect(metadata.mergeReceipt).toEqual(expect.objectContaining({
      merged: true, mergeCommit: crashedMergeCommit,
    }));
    expect(llmCalls).toHaveLength(1);
    const merges = await git(repo, 'log', '--merges', '--format=%s');
    expect(merges.split('\n').filter(line => line.includes(`merge: ${item.workUnitId} `))).toHaveLength(1);
  }, 30_000);

  it('提案已提交但 Delivery 尚未最终 merge 时中断：恢复直接复用合规提案，不重复调用 LLM', async () => {
    const item = await createConflictingWu('resume-proposal');
    const originalGetById = service.getById.bind(service);
    let llmFinished = false;
    let interrupted = false;
    vi.spyOn(service, 'getById').mockImplementation(async id => {
      if (llmFinished && !interrupted) {
        interrupted = true;
        throw new Error('simulated interruption before Delivery apply');
      }
      return originalGetById(id);
    });
    const baseLlmRun = llmRun;
    llmRun = async (prompt, options) => {
      const result = await baseLlmRun(prompt, options);
      llmFinished = true;
      return result;
    };

    await expect(mergeWorktreeBranchOnReviewPass(service, (await service.getById(item.workUnitId))!, fileStore))
      .rejects.toThrow('simulated interruption before Delivery apply');
    expect(interrupted).toBe(true);
    expect(fs.existsSync(llmCalls[0])).toBe(true);
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(item.targetBefore);

    const outcome = await mergeWorktreeBranchOnReviewPass(service, (await service.getById(item.workUnitId))!, fileStore, { recovery: true });
    const updated = (await service.getById(item.workUnitId))!;

    expect(outcome.merged).toBe(true);
    expect(updated.status).toBe('done');
    expect(llmCalls).toHaveLength(1);
    expect(fs.existsSync(llmCalls[0])).toBe(false);
  }, 30_000);

  it('伪造或跨轮次 Receipt 不被接受', async () => {
    const item = await createConflictingWu('forged-receipt');
    await service.recordMergeProgress(item.workUnitId, {
      id: `merge:${item.workUnitId}:attempt:2`,
      state: 'running',
      requestedAt: new Date().toISOString(),
      sourceBranch: `task/${item.workUnitId}`,
      targetBranch: 'main',
    });
    const forged = {
      id: `merge:${item.workUnitId}`,
      merged: true,
      mergedAt: new Date().toISOString(),
      mergeCommit: item.targetBefore,
      targetBranch: 'main',
      verification: { status: 'passed' as const, ran: ['test'] },
    };

    await expect(service.settleMerge(item.workUnitId, { receipt: forged, outcome: 'done' }))
      .rejects.toThrow('merge-receipt-mismatch');

    await service.settleMerge(item.workUnitId, {
      outcome: 'in_review',
      receipt: { ...forged, id: `merge:${item.workUnitId}:attempt:2`, verification: { status: 'not-run', ran: [] } },
    });
    await service.settleMerge(item.workUnitId, {
      outcome: 'in_review',
      receipt: { ...forged, id: `merge:${item.workUnitId}:attempt:1` },
    }).catch(() => undefined);
    const snapshot = await getWorkUnitStore().getIndex({ id: item.workUnitId });
    expect(parseSnapshotMetadata(snapshot[0]).mergeReceipt?.id).toBe(`merge:${item.workUnitId}:attempt:2`);
  }, 30_000);

  it('PMO 集成分支冲突由 Delivery 在集成交合完成最终 merge，不改动主 checkout', async () => {
    pmoBranch = 'PMO-1';
    registerWorkUnitPorts({
      verification: {
        isCodeWorktreeType: type => ['task', 'bug', 'feature', 'refactor'].includes(type),
        resolveCommands: async () => ({ commands: ['test'], source: 'convention' }),
        run: async (_wu, _meta, cwd) => {
          const content = fs.readFileSync(path.join(cwd, 'shared.txt'), 'utf-8');
          return content.includes('resolved') && !content.includes('<<<<<<<')
            ? { ran: ['test', 'typecheck', 'lint'], source: 'convention', missing: [] }
            : { ran: ['test'], source: 'convention', missing: ['typecheck', 'lint'], failure: { command: 'test', tail: 'unresolved content' } };
        },
      },
    });
    const created = await service.create({
      scope: 'pmo conflict',
      type: 'task',
      status: 'in_review',
      metadata: { workspaceRoot: repo, pmoBranch: 'PMO-1', pmoId: 'proj-1' } satisfies WorkUnitMetadata,
    });
    await git(repo, 'branch', 'PMO-1', 'main');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\npmo\n');
    await git(repo, 'commit', '-qam', 'pmo-base');
    const mainBefore = await git(repo, 'rev-parse', 'HEAD');

    const branch = `task/${created.id}`;
    const worktreePath = path.join(worktreesDir, `wu-${created.id}`);
    await git(repo, 'worktree', 'add', '-b', branch, worktreePath, 'PMO-1');
    fs.writeFileSync(path.join(worktreePath, 'shared.txt'), 'base\ntask\n');
    await git(worktreePath, 'commit', '-qam', 'task-change');

    const integration = path.join(worktreesDir, 'seed-pmo-1');
    await git(repo, 'worktree', 'add', integration, 'PMO-1');
    fs.writeFileSync(path.join(integration, 'shared.txt'), 'base\npmo-conflict\n');
    await git(integration, 'commit', '-qam', 'pmo-conflict');
    await git(repo, 'worktree', 'remove', integration);
    const { ExecutionJournal } = await import('../execution-journal.js');
    const current = (await service.getById(created.id))!;
    await new ExecutionJournal().recordStepResult({
      wu: current,
      metadata: { workspaceRoot: repo, pmoBranch: 'PMO-1', pmoId: 'proj-1' },
      action: 'progress',
      result: { action: 'progress', summary: 'seed worktree', metadataUpdates: {
        worktreePath, worktreeBranch: branch, worktreeBaseBranch: 'main', worktreeBaseRepo: repo,
      } },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    await service.reviewPassed(created.id);
    await waitForReviewPassSettled();

    const updated = (await service.getById(created.id))!;
    const pmMeta = parseSnapshotMetadata(updated);
    expect(updated.status, JSON.stringify({ blockReason: pmMeta.blockReason, receipt: pmMeta.mergeReceipt })).toBe('done');
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(mainBefore);
    expect(await git(repo, 'show', 'PMO-1:shared.txt')).toBe('base\nresolved');
    expect(parseSnapshotMetadata(updated).mergeReceipt?.targetBranch).toBe('PMO-1');
  }, 30_000);
});
