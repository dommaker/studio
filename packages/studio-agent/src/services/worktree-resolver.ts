/**
 * Worktree Resolver — git worktree 创建/复用/清理 + harness 配置传播 + 依赖缓存
 *
 * P11-02: Extracted from agent-executor.ts
 * Wave-4 曾把「agent 被告知的内容」文件桥（CACHE_PREFIX.md / REQUIREMENTS.md / 契约测试
 * 写入）抽为独立模块，#562 删多 session 循环后该文件桥失去消费方、随之删除，
 * 本模块只保留 git/依赖生命周期。
 * （origin/master 曾将 scaffolding 写入同类抽为 worktree-scaffolding.ts；
 *  合并后该拆分产物随 session-manager 簇一并删除，ensureDeps 留在本模块。）
 */

import * as path from 'path';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as crypto from 'crypto';
import * as os from 'os';
import { propagateConfig } from '@dommaker/harness';
import { getErrorMessage } from '@dommaker/studio-shared';
import { logger, execSh, assertTrustedAgentGitConfig, trustedAgentGitArgs, trustedAgentGitEnv } from '@dommaker/studio-shared/node';
import { studioPath } from '@dommaker/studio-shared/studio-dir';

import type { AgentTask } from './types.js';
import { execFile, execFileSync } from 'child_process';
import { buildClaudeDenyRules, writeProviderEnforcementConfigs } from './provider-hooks.js';

interface GitOptions { cwd: string; timeoutMs: number }

/** Agent 仓库 Git 调用使用可信配置覆盖，且只走 execFile 参数数组，不经过 shell。 */
async function runGit(args: string[], opts: GitOptions): Promise<{ stdout: string; stderr: string }> {
  await assertTrustedAgentGitConfig(args, opts.cwd);
  return new Promise((resolve, reject) => {
    execFile('git', trustedAgentGitArgs(args), {
      cwd: opts.cwd, timeout: opts.timeoutMs, encoding: 'utf-8', env: trustedAgentGitEnv(),
    }, (error, stdout, stderr) => {
      if (error) {
        const diagnostic = String(stderr).trim();
        if (diagnostic && !error.message.includes(diagnostic)) error.message += `\n${diagnostic}`;
        if (!('stderr' in error)) Object.assign(error, { stderr: String(stderr) });
        reject(error);
      } else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function isUnknownRevisionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { killed?: boolean; message?: string; stderr?: string; stdout?: string };
  if (record.killed) return false;
  const text = [record.message, record.stderr, record.stdout].filter(Boolean).join('\n');
  return /unknown revision|not a valid object name|bad revision|Needed a single revision|ambiguous argument/i.test(text);
}

// 与 studio-contract isValidGitBranch 同规则；本包现有依赖不含 contract，
// contract 也不能反向引入 Node/shared runtime，故不为去重新增跨域包依赖。
function assertGitBranchShape(branch: string): void {
  const valid = Boolean(branch) && branch !== '@' && !branch.startsWith('-')
    && !branch.endsWith('/') && !branch.endsWith('.')
    && !branch.includes('..') && !branch.includes('@{') && !branch.includes('//')
    && !/[\x00-\x20\x7f~^:?*[\\"'`$;]/.test(branch) // eslint-disable-line no-control-regex -- 分支词法必须拒绝控制字符
    && branch.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
  if (!valid) throw new Error(`Invalid git branch name: ${branch}`);
}

/** 先零进程拒绝危险形状，再以 Git 自身校验合法分支。 */
async function assertGitBranches(repoDir: string, branches: string[]): Promise<void> {
  for (const branch of branches) assertGitBranchShape(branch);
  for (const branch of branches) {
    await runGit(['check-ref-format', '--branch', branch], { cwd: repoDir, timeoutMs: 5_000 });
  }
}

/** 检测仓库默认分支名（不猜 main/master） */
export function getDefaultBranch(cwd: string): string {
  try {
    const remoteHead = execFileSync('git', trustedAgentGitArgs(['symbolic-ref', 'refs/remotes/origin/HEAD']), {
      cwd, encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], env: trustedAgentGitEnv(),
    }).trim();
    return remoteHead.replace('refs/remotes/origin/', '');
  } catch { /* no remote HEAD */ }
  for (const branch of ['main', 'master']) {
    try {
      execFileSync('git', trustedAgentGitArgs(['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}`]), {
        cwd, timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'], env: trustedAgentGitEnv(),
      });
      return branch;
    } catch { /* branch doesn't exist */ }
  }
  return 'master';
}

/**
 * 创建 worktree（真 git worktree add）
 */
export async function createWorktree(worktree: string, baseBranch: string, repoDir: string, task?: AgentTask, branchName?: string): Promise<void> {
  // Validate repoDir is a git repository
  if (!fsSync.existsSync(path.join(repoDir, '.git'))) {
    throw new Error(`repoDir is not a git repository: ${repoDir}`);
  }
  const resolvedBranch = branchName ?? `task/${path.basename(worktree)}`;
  await assertGitBranches(repoDir, [resolvedBranch, baseBranch]);

  // 清理已存在的目录
  try {
    await runGit(['worktree', 'remove', '--force', '--', worktree], { cwd: repoDir, timeoutMs: 10_000 });
  } catch (e) {
    logger.warn('[WorktreeResolver] Failed to remove worktree, continuing', { error: String(e) });
  }

  try {
    await fs.rm(worktree, { recursive: true, force: true });
  } catch (e) {
    logger.warn('[WorktreeResolver] Failed to clean worktree dir, continuing', { error: String(e) });
  }

  // 创建 git worktree — 分支名必须包含完整 executionId，确保 findTaskBranch 能找到
  try {
    await runGit(['worktree', 'add', '-b', resolvedBranch, '--', worktree, baseBranch], { cwd: repoDir, timeoutMs: 30_000 });
  } catch (e) {
    if (e instanceof Error && e.message.includes('already exists')) {
      try {
        await runGit(['branch', '-D', '--', resolvedBranch], { cwd: repoDir, timeoutMs: 5_000 });
        await runGit(['worktree', 'add', '-b', resolvedBranch, '--', worktree, baseBranch], { cwd: repoDir, timeoutMs: 30_000 });
      } catch (e2) { throw new Error(`Worktree creation failed after cleanup: ${getErrorMessage(e2)}`); }
    } else { throw e; }
  }
  logger.info('[WorktreeResolver] Git worktree created', { worktree, branch: branchName, base: baseBranch, repo: repoDir });
  await writeGitExclude(repoDir);
}

/** 工具产物 exclude 规则（写入 .git/info/exclude，git status 不再看到这些产物）。
 *  #154（T5）：`.studio/` 移出清单——业务仓 .studio/ = 纯文档正本，整体进 git。
 *  CLAUDE.md：propagateHarnessConfig 复制的薄身（首行 @AGENTS.md 导入），业务仓侧本就
 *  gitignored；不排除则 worktree 恒脏（?? CLAUDE.md）→ 提交守卫误伤。exclude 只影响
 *  未跟踪文件，业务仓若真实跟踪 CLAUDE.md 不受此行影响。 */
const GIT_EXCLUDE_PATTERNS = ['.claude/', '.daemon/', '.agent.log', '.harness/', '.codex/', '.kimi-code/', 'CLAUDE.md'];

/** 历史 exclude 行（#154 前 .studio/ 曾被排除）：writeGitExclude 时自愈清除，让存量仓 .studio/ 也能进 git */
const LEGACY_EXCLUDE_PATTERNS = ['.studio/'];

async function writeGitExclude(repoDir: string): Promise<void> {
  try {
    const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
    let existing = '';
    try { existing = await fs.readFile(excludePath, 'utf-8'); } catch { /* file may not exist */ }
    let lines = existing.split('\n');
    let changed = false;
    for (const legacy of LEGACY_EXCLUDE_PATTERNS) {
      const kept = lines.filter(l => l.trim() !== legacy);
      if (kept.length !== lines.length) { lines = kept; changed = true; }
    }
    for (const p of GIT_EXCLUDE_PATTERNS) {
      if (!lines.includes(p)) {
        lines.push(p);
        changed = true;
      }
    }
    if (changed) {
      await fs.mkdir(path.dirname(excludePath), { recursive: true });
      await fs.writeFile(excludePath, lines.join('\n') + '\n', 'utf-8');
      logger.info('[WorktreeResolver] Updated git exclude', { repoDir });
    }
  } catch {
    // best-effort: exclude 写入失败绝不阻断 worktree 创建
  }
}

/**
 * 执行目录解析（3 级，#481 2026-09-11 重排，本机 workspace 记录退出执行面）：
 *   1. task.parameters.workspaceRoot —— 上游归属信号（@文件引用 / PMO 项目 gitRepo /
 *      频道默认工程）解析出的真实项目目录
 *   2. hasWorktree=true → createWorktree()（代码类任务要隔离工作树，绝不退回共享目录）
 *   3. 无归属 → 显式配置的共享工作目录（REPO_DIR，执行时现场读 = 单一来源，
 *      只读类任务能读到代码）；未配置/不存在 → 隔离 scratch（绝不猜一个真实仓）
 *
 * 原先第 2 级是「读本机 VPS workspace 记录的 root」、第 3 级是无条件 createWorktree。
 * 那条记录的 root 来自最早启动的服务器进程的 REPO_DIR/cwd（一次性抄件，之后只看抄件），
 * 生产上指向开发工作副本——"没解析出归属"的任务会悄悄在别人的代码目录里跑。远程节点方向
 * 已判死（bdaf0dd3），它不再充当执行面的隐式兜底；共享工作目录改为现场读配置，
 * 改配置即生效，不再存在"抄件 vs 配置"的静默分叉。
 */
export async function resolveWorkspace(opts: {
  task: AgentTask;
  worktreesDir: string;
  repoDir: string;
  /** 无归属且未配置共享工作目录时的隔离工作目录根；缺省 = 数据区 studioPath('scratch') */
  scratchDir?: string;
}): Promise<string> {
  const { task, worktreesDir, repoDir } = opts;

  // Priority 1: 归属信号解析出的直接路径
  const directRoot = task.parameters?.workspaceRoot as string | undefined;
  if (directRoot && fsSync.existsSync(directRoot)) {
    logger.info('[WorktreeResolver] Using workspaceRoot from task parameters', { workspaceRoot: directRoot });
    return directRoot;
  }

  // Priority 2: 调用方明确要隔离工作树（代码类，决策 D1）
  if (task.parameters?.hasWorktree === true) {
    const worktree = path.join(worktreesDir, task.executionId);
    const projectRepo = (task.parameters?.repoDir as string) || repoDir;
    const baseBranch = (task.parameters?.baseBranch as string) || getDefaultBranch(projectRepo);
    await createWorktree(worktree, baseBranch, projectRepo, task);
    return worktree;
  }

  // Priority 3: 无归属 → 显式配置的共享工作目录（现场读配置）；未配置/不存在 → 隔离 scratch
  const sharedRoot = process.env.REPO_DIR;
  if (sharedRoot && fsSync.existsSync(sharedRoot)) {
    logger.info('[WorktreeResolver] No project attribution; using configured shared working directory (REPO_DIR)', { sharedRoot });
    return sharedRoot;
  }
  const scratch = path.join(opts.scratchDir ?? studioPath('scratch'), task.executionId);
  fsSync.mkdirSync(scratch, { recursive: true });
  logger.info('[WorktreeResolver] No project attribution and no shared working directory configured, using isolated scratch dir', { scratch });
  return scratch;
}

/**
 * 传播 harness 约束 + Claude 权限配置到 worktree
 */
export async function propagateHarnessConfig(worktree: string, taskId: string, executionId: string, repoDir?: string): Promise<void> {
  try {
    // FIX #3: 复制 CLAUDE.md 到 worktree —— 约束正本落在 AGENTS.md 的 PRESERVE:governance
    // 段（已跟踪文件，git worktree checkout 自带），CLAUDE.md 是 gitignored 薄身
    // （首行 @AGENTS.md 导入），仍需复制以便 Claude Code 读到约束。
    // 落点模型见 docs/adr/2026-08-21-agent-docs-placement-model.md。
    // （#562 前这条还附带「让 prompt 侧约束去重生效」的目的：那个读取方是已删除的
    //  hooks 层 prompt 注入，现在只剩 provider 读文件这一条通道。）
    if (repoDir) {
      const claudeMdSrc = path.join(repoDir, 'CLAUDE.md');
      const claudeMdDst = path.join(worktree, 'CLAUDE.md');
      if (!fsSync.existsSync(claudeMdDst) && fsSync.existsSync(claudeMdSrc)) {
        fsSync.copyFileSync(claudeMdSrc, claudeMdDst);
      }
    }

    const harnessDir = path.join(worktree, '.harness');
    if (!fsSync.existsSync(harnessDir)) {
      propagateConfig(process.cwd(), worktree);
    }

    // 写入 .claude/settings.json 使 root daemon 无需 --dangerously-skip-permissions；
    // #147：permissions.deny 幂等合并（WU worktree 复用场景保留既有字段，只确保 deny 就位）
    const claudeDir = path.join(worktree, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    let settings: Record<string, unknown> = {};
    if (fsSync.existsSync(settingsPath)) {
      try {
        settings = JSON.parse(fsSync.readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
      } catch {
        logger.warn('[WorktreeResolver] .claude/settings.json parse failed, rebuilding', { worktree });
        settings = {};
      }
    }
    const permissions = (typeof settings.permissions === 'object' && settings.permissions !== null
      ? settings.permissions
      : {}) as Record<string, unknown>;
    permissions.defaultMode = permissions.defaultMode ?? 'bypassPermissions';
    const deny = new Set<string>(Array.isArray(permissions.deny) ? (permissions.deny as string[]) : []);
    for (const rule of buildClaudeDenyRules({ worktree, repoDir })) deny.add(rule);
    permissions.deny = [...deny];
    settings.permissions = permissions;

    if (!settings.mcpServers) {
      // Studio MCP server URL (provides loadSkill, searchKnowledge, etc.)
      const studioMcpUrl = process.env.STUDIO_MCP_URL || 'http://localhost:13101/api/v1/mcp/sse';
      settings.mcpServers = {
        'studio': {
          type: 'sse',
          url: studioMcpUrl,
        },
      };
    } else if (typeof settings.mcpServers === 'object' && settings.mcpServers !== null) {
      // #761：复用旧 worktree 时清理历史自动注册，保留用户其他 MCP 配置。
      delete (settings.mcpServers as Record<string, unknown>)['local-rag'];
    }
    fsSync.mkdirSync(claudeDir, { recursive: true });
    fsSync.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');

    // #147 步内前置拦截：codex .codex/hooks.json + kimi per-worktree home
    // （hook shim 由 @dommaker/harness 包出厂，#154；claude 走上面的 permissions.deny，
    //  --print 下 PreToolUse hook 不触发，不给 claude 写 hook）
    writeProviderEnforcementConfigs({ worktree });
  } catch { logger.warn('[WorktreeResolver] Harness/Claude config init failed (non-blocking)', { taskId, executionId }); }
}

// ─── Dependency Cache ───

/** Extract combined error output from execSh rejection (attaches stdout/stderr to Error). */
function extractExecError(e: unknown): string {
  if (e && typeof e === 'object') {
    const rec = e as Record<string, unknown>;
    const stderr = typeof rec.stderr === 'string' ? rec.stderr : '';
    const stdout = typeof rec.stdout === 'string' ? rec.stdout : '';
    const msg = typeof rec.message === 'string' ? rec.message : '';
    return stderr || stdout || msg;
  }
  return String(e);
}

const DEPS_CACHE_DIR = path.join(os.homedir(), '.cache', 'studio-deps');
const INSTALL_TIMEOUT_MS = 300_000; // 5min
const COPY_TIMEOUT_MS = 60_000; // 1min

/**
 * Compute short hash of lockfile content for cache key.
 * Uses first 16 hex chars of sha256.
 */
function computeLockfileHash(lockfilePath: string): string {
  const content = fsSync.readFileSync(lockfilePath);
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

/**
 * Find lockfile in directory (pnpm-lock.yaml, package-lock.json, yarn.lock).
 */
function findLockfile(dir: string): string | null {
  for (const name of ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']) {
    const p = path.join(dir, name);
    if (fsSync.existsSync(p)) return p;
  }
  return null;
}

/**
 * Detect package manager from lockfile name.
 */
function detectPackageManager(lockfilePath: string): 'pnpm' | 'npm' | 'yarn' {
  const base = path.basename(lockfilePath);
  if (base.startsWith('pnpm')) return 'pnpm';
  if (base.startsWith('yarn')) return 'yarn';
  return 'npm';
}

/**
 * Ensure node_modules exists in worktree, using dependency cache.
 *
 * Flow:
 *   1. node_modules/.modules.yaml exists → skip (already installed)
 *   2. Compute sha256(lockfile) as cache key
 *   3. Cache hit: cp -al (hardlink copy, <1s for 375MB)
 *   4. Cache miss: pnpm install --frozen-lockfile, then cache result
 *
 * Expected savings: 30-60s per worktree creation (install time).
 * Disk savings: hardlinks share inodes, no extra disk for cached copies.
 */
export async function ensureDeps(worktree: string, repoDir: string): Promise<void> {
  const nodeModulesPath = path.join(worktree, 'node_modules');
  const modulesYaml = path.join(nodeModulesPath, '.modules.yaml');

  // 不是项目检出（无归属任务的 scratch 兜底）→ 没有依赖这回事。
  // 不加这道判断会拿 repoDir 的 lockfile 当依据，把 node_modules 硬链进空目录。
  if (!findLockfile(worktree) && !fsSync.existsSync(path.join(worktree, 'package.json'))) {
    logger.info('[WorktreeResolver] Deps: not a project checkout, skipping', { worktree });
    return;
  }

  // Already installed — skip
  if (fsSync.existsSync(modulesYaml)) {
    logger.info('[WorktreeResolver] Deps cache: node_modules exists, skipping', { worktree });
    return;
  }

  // Find lockfile (prefer worktree, fall back to repoDir)
  const lockfile = findLockfile(worktree) || findLockfile(repoDir);
  if (!lockfile) {
    logger.warn('[WorktreeResolver] Deps cache: no lockfile found, running bare install', { worktree });
    const pkgManager = fsSync.existsSync(path.join(worktree, 'pnpm-lock.yaml')) ? 'pnpm'
      : fsSync.existsSync(path.join(worktree, 'yarn.lock')) ? 'yarn' : 'npm';
    await execSh(`${pkgManager} install`, { cwd: worktree, timeoutMs: INSTALL_TIMEOUT_MS });
    return;
  }

  const hash = computeLockfileHash(lockfile);
  const cacheDir = path.join(DEPS_CACHE_DIR, hash);
  const cachedModules = path.join(cacheDir, 'node_modules');
  const pkgManager = detectPackageManager(lockfile);
  const installCmd = pkgManager === 'pnpm' ? 'pnpm install --frozen-lockfile'
    : pkgManager === 'yarn' ? 'yarn install --frozen-lockfile'
    : 'npm ci';

  // Cache hit — hardlink copy
  if (fsSync.existsSync(cachedModules)) {
    const startMs = Date.now();
    logger.info('[WorktreeResolver] Deps cache: HIT', { worktree, hash, cacheDir });
    try {
      // cp -al creates hardlinks: <1s for 375MB, zero extra disk
      await execSh(`cp -al "${cachedModules}" "${nodeModulesPath}"`, {
        cwd: worktree, timeoutMs: COPY_TIMEOUT_MS,
      });
      logger.info('[WorktreeResolver] Deps cache: restored from cache', {
        worktree, hash, durationMs: Date.now() - startMs,
      });
      return;
    } catch (e) {
      // Hardlink copy failed (cross-filesystem?) — fall through to install
      logger.warn('[WorktreeResolver] Deps cache: hardlink copy failed, falling back to install', {
        worktree, hash, error: String(e),
      });
    }
  } else {
    logger.info('[WorktreeResolver] Deps cache: MISS', { worktree, hash });
  }

  // Cache miss — install from scratch
  const installStart = Date.now();
  logger.info('[WorktreeResolver] Deps cache: installing', { worktree, command: installCmd });
  try {
    await execSh(installCmd, { cwd: worktree, timeoutMs: INSTALL_TIMEOUT_MS });
    logger.info('[WorktreeResolver] Deps cache: install complete', {
      worktree, durationMs: Date.now() - installStart,
    });
  } catch (e: unknown) {
    // Lockfile incompatible — fallback to --force (rewrites lockfile)
    const errMsg = extractExecError(e);
    if (pkgManager === 'pnpm' && errMsg.includes('ERR_PNPM_LOCKFILE_BREAKING_CHANGE')) {
      logger.warn('[WorktreeResolver] Lockfile incompatible, retrying with --force', { worktree });
      await execSh('pnpm install --force', { cwd: worktree, timeoutMs: INSTALL_TIMEOUT_MS });
      logger.info('[WorktreeResolver] Deps cache: --force install complete', {
        worktree, durationMs: Date.now() - installStart,
      });
    } else {
      logger.error('[WorktreeResolver] Deps cache: install failed', { worktree, error: String(e) });
      throw e;
    }
  }

  // Populate cache for future worktrees
  try {
    await fs.mkdir(cacheDir, { recursive: true });
    await execSh(`cp -al "${nodeModulesPath}" "${cachedModules}"`, {
      cwd: worktree, timeoutMs: COPY_TIMEOUT_MS,
    });
    logger.info('[WorktreeResolver] Deps cache: populated cache', { worktree, hash, cacheDir });
  } catch (e) {
    // Non-blocking — cache population failure doesn't break the build
    logger.warn('[WorktreeResolver] Deps cache: failed to populate cache', {
      worktree, hash, error: String(e),
    });
  }
}

// ── B3b-i: WU 专属 worktree（按 WU id 键控，跨 step 复用）──

export interface WuWorktreeInfo {
  worktreePath: string;   // <worktreesDir>/wu-<wuId>
  branch: string;         // <branchPrefix>/<wuId>（缺省 task；#157 原型单 prototype）
  baseBranch: string;     // 创建时探测/复用时沿用 metadata 记录
  baseRepo: string;       // 共享 git 仓库根
}

/**
 * B3b-i: 确保 WU 专属 worktree 存在。
 * 同一 WU 多 step 复用（目录含 .git 即视为已创建，不重建）。
 * 创建失败：清理半成品后抛错——调用方走失败分支，绝不允许退回共享目录。
 */
export async function ensureWuWorktree(opts: {
  wuId: string;
  repoDir: string;
  worktreesDir: string;
  baseBranch?: string;
  /** #157（T6）：分支前缀，缺省 'task'；analysis 原型单传 'prototype'（prototype/<wuId> 分支永不合并） */
  branchPrefix?: string;
}): Promise<WuWorktreeInfo> {
  const { wuId, repoDir, worktreesDir } = opts;
  const worktreePath = path.join(worktreesDir, `wu-${wuId}`);
  const branch = `${opts.branchPrefix ?? 'task'}/${wuId}`;

  if (fsSync.existsSync(path.join(worktreePath, '.git'))) {
    logger.info('[WorktreeResolver] Reusing WU worktree', { worktreePath, wuId });
    return { worktreePath, branch, baseBranch: opts.baseBranch || getDefaultBranch(repoDir), baseRepo: repoDir };
  }

  const baseBranch = opts.baseBranch || getDefaultBranch(repoDir);
  try {
    await createWorktree(worktreePath, baseBranch, repoDir, undefined, branch);
  } catch (e) {
    logger.error('[WorktreeResolver] WU worktree creation failed, cleaning up', { worktreePath, wuId, error: String(e) });
    await cleanupFailedWuWorktree(worktreePath, branch, repoDir);
    throw e;
  }
  logger.info('[WorktreeResolver] WU worktree created', { worktreePath, branch, baseBranch, repo: repoDir, wuId });
  return { worktreePath, branch, baseBranch, baseRepo: repoDir };
}

/** ensureWuWorktree 失败兜底：清掉半成品（best-effort，绝不再抛错掩盖原始错误） */
async function cleanupFailedWuWorktree(worktreePath: string, branch: string, repoDir: string): Promise<void> {
  try {
    await runGit(['worktree', 'remove', '--force', '--', worktreePath], { cwd: repoDir, timeoutMs: 10_000 });
  } catch { /* best-effort */ }
  try {
    await fs.rm(worktreePath, { recursive: true, force: true });
  } catch { /* best-effort */ }
  try {
    await runGit(['branch', '-D', '--', branch], { cwd: repoDir, timeoutMs: 5_000 });
  } catch { /* best-effort */ }
}

/**
 * PMO-b（决策 3）：确保分支存在（幂等）。不存在则从 baseBranch 创建。
 * PMO 分支 = PMO id（project.service create 默认 gitBranch=pmoNumber）。
 */
export async function ensureBranchExists(opts: {
  repoDir: string;
  branch: string;
  baseBranch: string;
}): Promise<void> {
  const { repoDir, branch, baseBranch } = opts;
  await assertGitBranches(repoDir, [branch, baseBranch]);
  try {
    await runGit(['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}`], { cwd: repoDir, timeoutMs: 5_000 });
    return; // 已存在
  } catch (error) {
    if (!isUnknownRevisionError(error)) throw error;
    // 仅明确 unknown revision 视为分支不存在；超时/权限/仓库损坏原样上抛。
  }
  await runGit(['branch', '--', branch, baseBranch], { cwd: repoDir, timeoutMs: 10_000 });
  logger.info('[WorktreeResolver] Branch created', { branch, baseBranch, repoDir });
}

/** capability/fd 路径会变化，仓库身份统一取真实 git common dir。 */
async function resolveGitCommonDir(repoDir: string): Promise<string> {
  const { stdout } = await runGit(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: repoDir, timeoutMs: 5_000 },
  );
  const commonDir = stdout.trim();
  if (!commonDir) throw new Error(`无法解析 git common dir：${repoDir}`);
  return commonDir;
}

/** 删除前核验交合的真实仓库与 checkout 分支；目录已不存在时幂等返回。 */
export async function removePmoIntegrationWorktree(opts: {
  repoDir: string;
  worktreesDir: string;
  projectId: string;
  branch: string;
}): Promise<{ removed: boolean }> {
  const { repoDir, worktreesDir, projectId, branch } = opts;
  const commonDir = await resolveGitCommonDir(repoDir);
  const repoKey = crypto.createHash('sha256').update(commonDir).digest('hex').slice(0, 12);
  const branchKey = crypto.createHash('sha256').update(branch).digest('hex').slice(0, 12);
  const worktreePath = path.join(worktreesDir, `pmo-${projectId}-${repoKey}-${branchKey}`);
  if (!fsSync.existsSync(worktreePath)) return { removed: false };
  const [existingCommonDir, existingBranch] = await Promise.all([
    resolveGitCommonDir(worktreePath),
    runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: worktreePath, timeoutMs: 5_000 }),
  ]);
  if (existingCommonDir !== commonDir || existingBranch.stdout.trim() !== branch) {
    throw new Error(`PMO 集成交合身份不匹配：${worktreePath}（要求 ${commonDir} / ${branch}）`);
  }
  await runGit(['worktree', 'remove', '--force', '--', worktreePath], { cwd: repoDir, timeoutMs: 30_000 });
  return { removed: true };
}

/**
 * PMO-b（决策 3）：集成交合按 project + repo common-dir + leg branch 键控。
 * 复用前同时核验真实仓库与 checkout 分支；身份不明或不符均 fail-closed，不自动删旧现场。
 */
export async function ensurePmoIntegrationWorktree(opts: {
  repoDir: string;
  worktreesDir: string;
  projectId: string;
  branch: string;
  baseBranch: string;
}): Promise<{ worktreePath: string }> {
  const { repoDir, worktreesDir, projectId, branch, baseBranch } = opts;
  await ensureBranchExists({ repoDir, branch, baseBranch });
  const commonDir = await resolveGitCommonDir(repoDir);
  const repoKey = crypto.createHash('sha256').update(commonDir).digest('hex').slice(0, 12);
  const branchKey = crypto.createHash('sha256').update(branch).digest('hex').slice(0, 12);
  const worktreePath = path.join(worktreesDir, `pmo-${projectId}-${repoKey}-${branchKey}`);
  if (fsSync.existsSync(path.join(worktreePath, '.git'))) {
    const [existingCommonDir, existingBranch] = await Promise.all([
      resolveGitCommonDir(worktreePath),
      runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: worktreePath, timeoutMs: 5_000 }),
    ]);
    if (existingCommonDir !== commonDir || existingBranch.stdout.trim() !== branch) {
      throw new Error(`PMO 集成交合身份不匹配：${worktreePath}（要求 ${commonDir} / ${branch}）`);
    }
    logger.info('[WorktreeResolver] Reusing PMO integration worktree', { worktreePath, projectId, commonDir, branch });
    return { worktreePath };
  }
  await runGit(['worktree', 'add', '--', worktreePath, branch], { cwd: repoDir, timeoutMs: 30_000 });
  logger.info('[WorktreeResolver] PMO integration worktree created', { worktreePath, branch, projectId, commonDir });
  return { worktreePath };
}
