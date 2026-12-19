import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execTrustedAgentGitAsync } from '../../core/exec-async.js';

const GIT_OP_TIMEOUT_MS = 15_000;
const MERGE_TIMEOUT_MS = 60_000;
const REBASE_TIMEOUT_MS = 120_000;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

export interface PreparedConflictWorktree {
  worktreePath: string;
  conflictFiles: string[];
  expectedSourceHead: string;
  expectedTargetHead: string;
}

export type ConflictProposalVerification =
  | { ok: true; proposalCommit: string; proposalTree: string }
  | { ok: false; error: string };

function conflictRoot(worktreesDir: string): string {
  return path.join(worktreesDir, 'conflict-resolution');
}

/** 只清理本模块创建的冲突工作区目录，拒绝接受指向其他路径的审计记录。 */
export function isConflictResolutionWorktreePath(candidate: string, worktreesDir: string): boolean {
  const relative = path.relative(conflictRoot(worktreesDir), path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
    && path.dirname(relative) === '.';
}

export async function listConflictFiles(dir: string): Promise<string[]> {
  try {
    const stdout = await execTrustedAgentGitAsync(['-C', dir, 'diff', '--name-only', '--diff-filter=U'], {
      cwd: dir, timeout: GIT_OP_TIMEOUT_MS,
    });
    return stdout.split('\n').map(line => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export type PreparedConflictAttempt =
  | {
      kind: 'rebased';
      worktreePath: string;
      rebasedHead: string;
      rebasedTree: string;
      expectedSourceHead: string;
      expectedTargetHead: string;
    }
  | (PreparedConflictWorktree & { kind: 'conflict' });

/**
 * 在一次性 detached worktree 中先执行 Delivery 确定性 rebase 重试；仅当 rebase 仍有冲突时，
 * 在同一工作区中止 rebase 并复现 merge 冲突现场供锁外 LLM 提案。真实任务 worktree 不被改写。
 */
export async function prepareConflictResolutionWorktree(input: {
  baseRepo: string;
  worktreesDir: string;
  wuId: string;
  expectedSourceHead: string;
  expectedTargetHead: string;
}): Promise<PreparedConflictAttempt> {
  const { baseRepo, worktreesDir, wuId, expectedSourceHead, expectedTargetHead } = input;
  const worktreePath = path.join(conflictRoot(worktreesDir), `${wuId}-${randomUUID()}`);
  await execTrustedAgentGitAsync(['-C', baseRepo, 'worktree', 'add', '--detach', '--', worktreePath, expectedSourceHead], {
    cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
  });

  try {
    await execTrustedAgentGitAsync(['-C', worktreePath, 'rebase', '--', expectedTargetHead], {
      cwd: worktreePath, timeout: REBASE_TIMEOUT_MS,
    });
    const rebasedHead = (await execTrustedAgentGitAsync(['-C', worktreePath, 'rev-parse', 'HEAD'], {
      cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
    })).trim();
    const rebasedTree = (await execTrustedAgentGitAsync(['-C', worktreePath, 'rev-parse', `${rebasedHead}^{tree}`], {
      cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
    })).trim();
    if (!FULL_SHA_RE.test(rebasedHead) || !FULL_SHA_RE.test(rebasedTree)) {
      throw new Error('rebase 结果不是有效 commit/tree');
    }
    return { kind: 'rebased', worktreePath, rebasedHead, rebasedTree, expectedSourceHead, expectedTargetHead };
  } catch {
    await execTrustedAgentGitAsync(['-C', worktreePath, 'rebase', '--abort'], {
      cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
    }).catch(() => undefined);
  }

  const restoredHead = (await execTrustedAgentGitAsync(['-C', worktreePath, 'rev-parse', 'HEAD'], {
    cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
  })).trim();
  const restoredStatus = (await execTrustedAgentGitAsync([
    '-C', worktreePath, 'status', '--porcelain', '--untracked-files=all', '--', '.', ':!.daemon',
  ], { cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS })).trim();
  if (restoredHead !== expectedSourceHead || restoredStatus) {
    throw new Error(`rebase 中止后未能安全恢复一次性工作区现场: head=${restoredHead} expected=${expectedSourceHead} dirty=${restoredStatus}`);
  }

  try {
    await execTrustedAgentGitAsync(['-C', worktreePath, 'merge', '--no-ff', '--no-commit', '--', expectedTargetHead], {
      cwd: worktreePath, timeout: MERGE_TIMEOUT_MS,
    });
    await execTrustedAgentGitAsync(['-C', worktreePath, 'commit', '--no-edit'], {
      cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
    });
    return { kind: 'conflict', worktreePath, conflictFiles: [], expectedSourceHead, expectedTargetHead };
  } catch {
    const conflictFiles = await listConflictFiles(worktreePath);
    if (conflictFiles.length === 0) {
      throw new Error('冲突工作区 merge 失败但未产生可识别的冲突文件');
    }
    return { kind: 'conflict', worktreePath, conflictFiles, expectedSourceHead, expectedTargetHead };
  }
}

/**
 * 识别完整 Git 冲突块或未闭合的 7 字符冲突标记（含 diff3 `|||||||`），
 * 避免把 Markdown Setext 标题下划线（单独 `=======`）误判为冲突残留。
 */
export function hasConflictMarkers(content: string): boolean {
  let openBlocks = 0;
  for (const line of content.split('\n')) {
    if (/^<{7}(?:\s|$)/.test(line)) openBlocks += 1;
    else if (/^>{7}(?:\s|$)/.test(line)) return true;
  }
  return openBlocks > 0;
}

async function hasInProgressGitOperation(worktreePath: string): Promise<boolean> {
  for (const name of ['MERGE_HEAD', 'rebase-merge', 'rebase-apply']) {
    const gitPath = (await execTrustedAgentGitAsync(['-C', worktreePath, 'rev-parse', '--git-path', name], {
      cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
    })).trim();
    if (gitPath && fs.existsSync(gitPath)) return true;
  }
  return false;
}

/**
 * 确定性核验 LLM 提案：工作区无未提交杂质、无进行中操作、双父提交绑定预期来源/目标 HEAD，
 * 且相对 Git 自动合并树（merge-tree）的改动严格限制在冲突文件集合内。
 */
export async function verifyConflictProposal(input: {
  worktreePath: string;
  expectedSourceHead: string;
  expectedTargetHead: string;
  conflictFiles: string[];
}): Promise<ConflictProposalVerification> {
  const { worktreePath, expectedSourceHead, expectedTargetHead, conflictFiles } = input;
  if (!fs.existsSync(worktreePath)) return { ok: false, error: '冲突工作区不存在' };

  const dirty = (await execTrustedAgentGitAsync([
    '-C', worktreePath, 'status', '--porcelain', '--untracked-files=all', '--', '.', ':!.daemon',
  ], { cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS })).trim();
  if (dirty) return { ok: false, error: `冲突工作区存在未提交改动: ${dirty.split('\n').slice(0, 5).join(', ')}` };
  if (await hasInProgressGitOperation(worktreePath)) {
    return { ok: false, error: '冲突工作区仍有未完成的 merge/rebase 操作' };
  }
  const unmerged = await listConflictFiles(worktreePath);
  if (unmerged.length > 0) return { ok: false, error: `仍有 ${unmerged.length} 个未解决冲突文件` };

  const proposalCommit = (await execTrustedAgentGitAsync(['-C', worktreePath, 'rev-parse', 'HEAD'], {
    cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
  })).trim();
  if (!FULL_SHA_RE.test(proposalCommit)) return { ok: false, error: '提案 HEAD 不是有效 commit' };

  const parents = (await execTrustedAgentGitAsync(['-C', worktreePath, 'log', '-1', '--format=%P', proposalCommit], {
    cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
  })).trim().split(/\s+/);
  if (parents.length !== 2
    || !((parents[0] === expectedSourceHead && parents[1] === expectedTargetHead)
      || (parents[0] === expectedTargetHead && parents[1] === expectedSourceHead))) {
    return { ok: false, error: '提案 commit 的父提交与本次预期来源/目标 HEAD 不一致' };
  }

  let autoTree = '';
  try {
    // merge-tree 遇到内容冲突时退出码为 1，stdout 首行仍输出自动合并树 OID。
    const merged = await execTrustedAgentGitAsync([
      '-C', worktreePath, 'merge-tree', '--write-tree', '--name-only', expectedTargetHead, expectedSourceHead,
    ], { cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS, allowExitCodes: [1] });
    autoTree = merged.split('\n', 1)[0]?.trim() ?? '';
  } catch { /* 下方统一 fail-closed */ }
  if (!FULL_SHA_RE.test(autoTree)) return { ok: false, error: '无法计算预期自动合并树' };

  const proposalTree = (await execTrustedAgentGitAsync(['-C', worktreePath, 'rev-parse', `${proposalCommit}^{tree}`], {
    cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS,
  })).trim();
  const changedPaths = (await execTrustedAgentGitAsync([
    '-C', worktreePath, 'diff', '--name-only', autoTree, proposalTree,
  ], { cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS })).split('\n').map(line => line.trim()).filter(Boolean);
  const allowed = new Set(conflictFiles);
  const outOfScope = changedPaths.filter(file => !allowed.has(file));
  if (outOfScope.length > 0 || (conflictFiles.length > 0 && changedPaths.length === 0)) {
    return {
      ok: false,
      error: outOfScope.length > 0
        ? `提案改动了非冲突文件: ${outOfScope.slice(0, 5).join(', ')}`
        : '提案未包含冲突解决改动',
    };
  }

  for (const file of changedPaths) {
    let content: string;
    try {
      content = await execTrustedAgentGitAsync(['-C', worktreePath, 'show', `${proposalCommit}:${file}`], {
        cwd: worktreePath, timeout: GIT_OP_TIMEOUT_MS, maxBuffer: 5 * 1024 * 1024,
      });
    } catch {
      continue; // 冲突路径在提案中被删除时无内容可查
    }
    if (content.includes('\0')) continue;
    if (hasConflictMarkers(content)) {
      return { ok: false, error: `提案仍残留冲突标记: ${file}` };
    }
  }

  return { ok: true, proposalCommit, proposalTree };
}

/** 清理一次性冲突工作区及其 Git 管理记录；目录不存在时幂等。 */
export async function removeConflictResolutionWorktree(input: {
  baseRepo: string;
  worktreePath: string;
  worktreesDir: string;
}): Promise<void> {
  const { baseRepo, worktreePath, worktreesDir } = input;
  if (!isConflictResolutionWorktreePath(worktreePath, worktreesDir)) {
    throw new Error(`拒绝清理非冲突工作区路径: ${worktreePath}`);
  }
  try {
    await execTrustedAgentGitAsync(['-C', baseRepo, 'worktree', 'remove', '--force', '--', worktreePath], {
      cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
    });
  } catch {
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
      await execTrustedAgentGitAsync(['-C', baseRepo, 'worktree', 'prune'], {
        cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
      }).catch(() => undefined);
    }
  }
  try { fs.rmdirSync(conflictRoot(worktreesDir)); } catch { /* 目录非空或不存在时保留 */ }
}
