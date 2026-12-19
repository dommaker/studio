/**
 * B3b-ii 评审通过后自动合并（决策 D1/D3 后半）
 *
 * reviewPassed 收口触发（代码 WU 先保持 in_review，merge 与目标验证接受后才 done）：
 *   WU metadata 有 worktreeBranch + worktreeBaseRepo + worktreeBaseBranch 时，
 *   把 task/<wuId> 分支合并回目标分支（git --no-ff）。
 *
 * PMO-b（决策 3，2026-07-28 分析文档 §4.5）：metadata.pmoBranch 落档的 WU，
 *   目标 = PMO 腿分支——在按 project+repo+leg 键控的集成交合 worktree 上执行
 *   （不动 baseRepo 当前 checkout；冲突集中在单一合并点；分支名 = PMO id）。
 *   合并时经 resolvePmoBranchForWU 重解析 project+repo+branch（2026-08 归因统一：
 *   不再读 metadata.pmoProjectId 缓存）；解析不出或与任务记录不一致 → 转人工，
 *   不静默回落错误目标。
 *   未落档 → 维持现状：合 baseRepo 当前分支（git -C baseRepo merge）。
 *
 * 流程：
 *   0. 数据防丢闸：worktree 有未提交改动（或 git status 失败）→ 不合并不强删，
 *      WU 置 blocked + 频道列清单转人工（worktree/分支保留）
 *   1. 腿锁内尝试确定性 git merge --no-ff task/<wuId>（baseRepo 或 PMO 集成交合）
 *   2. 冲突 → 立即 abort 真实目标现场，由 Delivery 在一次性 detached 工作区先做一次确定性
 *      rebase 重试（成功则无需 LLM 直接合入并记录新来源 HEAD）；仍冲突则中止 rebase、
 *      在同一工作区复现冲突并释放腿锁，LLM 经 conflict-resolution 沙箱 profile 只写该一次性
 *      工作区（共享 refs 只读）产出候选 merge commit；LLM 失败/超时 → blockForMergeFailure 转人工
 *   3. LLM 返回后重新获取腿锁并重读 WU/Mandate/mergeIntent：核验目标 HEAD 未前进、来源未变化、
 *      提案双父提交与 tree 可复现（改动仅限冲突文件）后，由 Delivery 在真实目标执行最终 merge；
 *      核验失败一律 fail-closed 转人工，不冒认后续 HEAD
 *   4. 合并成功 → 先落真实 mergeReceipt/HEAD，再在合并目标目录按项目/WU 验证政策对账重跑 verify；
 *      既有 passed 回执的 ran 未覆盖最低检查集时不信任并重跑；
 *      红 → blocked 且保留 merged/commit 事实（不标 mergeConflict、不删 worktree/分支）；
 *      缺脚本 not-run → 保持 in_review（人工 L3 不可豁免）；坏配置/沙箱 unavailable → 保持 in_review，仅人工 L3 可接受，不伪装自动通过
 *   5. passed 或 unavailable+L3 → done/completedAt 后移除 worktree、删除已合并 task 分支，
 *      频道发一条简短系统消息；其余情况保留现场
 *
 * 防重与恢复（#704）：同腿锁内重读 WU；mergedAt 仅作 Git 事实，not-run/passed 按阶段续跑，
 * 崩溃后先核查 source ancestry 与提案第二父提交，receipt 只接受锁内真实 HEAD，避免重复 merge 与假回执。
 * 无 worktree 落档的 WU 直接旁路，行为与改造前完全一致。
 * #157（T6）：analysis 按类型硬旁路——原型单虽有 worktree 落档，但 prototype/<wuId>
 * 分支永不合并；其 reviewPassed 收尾（删 worktree 目录、留分支）见
 * cleanupPrototypeWorktreeOnReviewPass。
 *
 * 依赖说明（ARCH-02）：验证、PMO 归因与解冲突执行经 workunit-ports；
 * 不 import agent-loop/agents/requirements，频道系统消息走 wu-messenger 统一出口。
 */
import fs from 'node:fs';
import { LockTimeoutError, type FileStore } from '@dommaker/studio-shared';
import { isValidGitBranch } from '@dommaker/studio-contract';
import { logger } from '@dommaker/studio-shared/node';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import { execTrustedAgentGitAsync } from '../../core/exec-async.js';
import type { HostCheckName } from '../../core/host-execution-policy.js';
import {
  describeVerificationGap,
  reconcileWuVerification,
  resolveRequiredChecks,
} from '../../core/wu-verification-policy.js';
import { getWorkUnitStore } from '../../core/store.js';
import { withDeliveryLegLock } from '../../core/delivery-leg-lock.js';
import { ensurePmoIntegrationWorktree, removePmoIntegrationWorktree } from '@dommaker/studio-agent';
import type { WorkUnitReview } from './workunit-review.js';
import type { WorkUnitQuery } from './workunit-query.js';
import { isAcceptedMergeReceipt, type WorkUnitMetadata, type WorkUnitMergeIntent, type WorkUnitMergeReceipt } from './workunit.types.js';
import { hasUnsettledMergeEffect } from './merge-projection.js';
import { snapshotToData, type WorkUnitData } from './workunit-crud.js';
import { postWuSystemMessage } from './wu-messenger.js';
import { parseSnapshotMetadata, projectSnapshotMetadata } from './run-partitions.js';
import { currentWorktree } from './current-attempt.js';
import { parseWuMetadata } from './wu-metadata.js';
import { assertMandateAllows } from './mandate.js';
import { workUnitPort, type WorkUnitPmoTarget } from './workunit-ports.js';
import { resolveWuRequiredChecks } from './wu-required-checks.js';
import { getErrorMessage } from '../../utils/errors.js';
import { withExecutionRepo } from '../../utils/execution-repo-policy.js';
import { EffectService, isMergeCleanupEffect, mergeCleanupIdempotencyKey, type EffectHandlerContext } from './effects.js';
import {
  isConflictResolutionWorktreePath,
  prepareConflictResolutionWorktree,
  removeConflictResolutionWorktree,
  verifyConflictProposal,
  type PreparedConflictWorktree,
} from './merge-conflict-proposal.js';

export type WorkUnitReviewMergePort = Pick<WorkUnitReview, 'blockForMergeFailure' | 'recordMergeProgress' | 'settleMerge' | 'markMergeCleaned' | 'recordMergeResolution'>
  & Pick<WorkUnitQuery, 'getById'>;

/** worktrees 根目录（与 agent-loop.resolveWorktreesDir 同口径：WORKTREES_DIR > studioPath('worktrees')，契约 §8 双口径收编） */
function resolveWorktreesDir(): string {
  return process.env.WORKTREES_DIR || studioPath('worktrees');
}

/** git 操作超时：merge 60s / 其余轻量命令 15s */
const MERGE_TIMEOUT_MS = 60_000;
const GIT_OP_TIMEOUT_MS = 15_000;

export type MergeOnReviewPassOutcome =
  | { attempted: false; reason: 'no-worktree' | 'already-merged' | 'analysis-bypass' | 'lock-busy' | 'mandate-rejected' }
  | { attempted: true; merged: true; mergeCommit: string }
  | { attempted: true; merged: false; conflictFiles: string[]; reason?: 'conflict' | 'uncommitted-changes' | 'merge-verify-failed' };

/** LLM 解冲突审计（落 metadata.mergeResolution；类型正本在 workunit.types.ts） */
export type MergeResolutionAudit = NonNullable<WorkUnitMetadata['mergeResolution']>;

/** LLM 输出摘要截断（mergeResolution.summary） */
const MERGE_LLM_SUMMARY_CHARS = 500;

/** worktree 是否有未提交改动（git 失败按 dirty 处理——宁可转人工也不丢数据） */
async function listDirtyFiles(worktreePath: string, cwd: string): Promise<string[] | null> {
  try {
    const stdout = await execTrustedAgentGitAsync(['-C', worktreePath, 'status', '--porcelain'], {
      cwd, timeout: GIT_OP_TIMEOUT_MS,
    });
    return stdout.split('\n').map(l => l.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** 取冲突文件清单（merge/rebase 冲突现场，diff-filter=U；失败返回 []） */
async function listConflictFiles(dir: string, cwd: string): Promise<string[]> {
  try {
    const stdout = await execTrustedAgentGitAsync(['-C', dir, 'diff', '--name-only', '--diff-filter=U'], {
      cwd, timeout: GIT_OP_TIMEOUT_MS,
    });
    return stdout.split('\n').map(l => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** best-effort 清理 merge/rebase 现场（无现场时命令失败，吞掉） */
async function abortMergeAndRebase(baseRepo: string, worktreePath?: string): Promise<void> {
  try {
    await execTrustedAgentGitAsync(['-C', baseRepo, 'merge', '--abort'], {
      cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
    });
  } catch { /* best-effort */ }
  if (worktreePath) {
    try {
      await execTrustedAgentGitAsync(['-C', worktreePath, 'rebase', '--abort'], {
        cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
      });
    } catch { /* best-effort */ }
  }
}

async function pmoIntegrationCleanupReady(
  fileStore: FileStore,
  currentWuId: string,
  target: WorkUnitPmoTarget,
): Promise<boolean> {
  const projectRead = await workUnitPort('projectRead');
  const snapshots = await getWorkUnitStore().listBoundedSnapshots();
  for (const snapshot of snapshots) {
    if (snapshot.id === currentWuId || !['task', 'bug', 'feature', 'refactor'].includes(snapshot.type)) continue;
    const metadata = parseSnapshotMetadata(snapshot);
    const worktree = currentWorktree(snapshot);
    const projectId = await projectRead.resolvePmoId(
      { reqId: snapshot.reqId ?? null, metadata: projectSnapshotMetadata(snapshot) }, fileStore,
    ).catch(() => null);
    if (projectId !== target.projectId) continue;
    const resolved = await projectRead.resolvePmoBranch(
      { reqId: snapshot.reqId ?? null, metadata: projectSnapshotMetadata(snapshot) }, fileStore,
    ).catch(() => null);
    const sameLeg = resolved?.projectId === target.projectId
      && resolved.branch === target.branch && resolved.repo === target.repo;
    if (!sameLeg) {
      if (worktree.worktreeBaseRepo === target.repo && metadata.pmoBranch === target.branch) return false;
      continue;
    }
    if (!['done', 'closed'].includes(snapshot.status) || !metadata.mergeCleanedAt
      || metadata.mergeReceipt?.targetBranch !== target.branch) {
      return false;
    }
    const requiredChecks = await resolveWuRequiredChecks(snapshot, fileStore);
    if (!isAcceptedMergeReceipt(parseSnapshotMetadata(snapshot), requiredChecks)) return false;
  }
  return true;
}

/** 同腿锁内幂等清理；mergeCleanedAt 防止启动/周期恢复反复删除与播报。 */
async function cleanupMergedWorktree(
  wuService: WorkUnitReviewMergePort,
  wuId: string,
  baseRepo: string,
  worktreePath: string | undefined,
  branch: string,
  fileStore: FileStore,
  pmoTarget: WorkUnitPmoTarget | null,
  mergedSourceCommit?: string,
): Promise<void> {
  let cleaned = true;
  if (worktreePath) {
    try {
      await execTrustedAgentGitAsync(['-C', baseRepo, 'worktree', 'remove', '--force', '--', worktreePath], {
        cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
      });
    } catch (err) {
      if (fs.existsSync(worktreePath)) cleaned = false;
      logger.warn('[MergeOnReviewPass] worktree remove failed (non-blocking)', { wuId, worktreePath, error: String(err) });
    }
  }
  let deleteFlag = pmoTarget ? '-D' : '-d';
  if (!pmoTarget && mergedSourceCommit) {
    try {
      await execTrustedAgentGitAsync(['-C', baseRepo, 'merge-base', '--is-ancestor', branch, 'HEAD'], {
        cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
      });
    } catch {
      // 原分支 tip 未直接合入（确定性 rebase 重试），仅在已核验新来源提交进入 HEAD 时才强删分支。
      deleteFlag = '-D';
    }
  }
  try {
    await execTrustedAgentGitAsync(['-C', baseRepo, 'branch', deleteFlag, '--', branch], {
      cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
    });
  } catch (err) {
    try {
      await execTrustedAgentGitAsync(['-C', baseRepo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
        cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
      });
      cleaned = false;
    } catch { /* 分支已不存在，清理目标已达成 */ }
    logger.warn('[MergeOnReviewPass] branch delete failed (non-blocking)', { wuId, branch, error: String(err) });
  }
  if (!cleaned) return;
  if (pmoTarget) {
    try {
      const ready = await pmoIntegrationCleanupReady(fileStore, wuId, pmoTarget);
      if (ready) {
        await removePmoIntegrationWorktree({
          repoDir: baseRepo,
          worktreesDir: resolveWorktreesDir(),
          projectId: pmoTarget.projectId,
          branch: pmoTarget.branch,
        });
      }
    } catch (error) {
      logger.warn('[MergeOnReviewPass] PMO integration cleanup incomplete; left for recovery', {
        wuId, projectId: pmoTarget.projectId, branch: pmoTarget.branch, error: String(error),
      });
      return;
    }
  }
  await wuService.markMergeCleaned(wuId, new Date().toISOString());
}

/** 向 WU 所在频道发 Studio 系统消息（经 wu-messenger 统一出口：eventBus + SSE）。
 *  meta 由里程碑消息携带（2026-07 PMO-flow UX §6-3/§10：转人工 + 合并成功均带 pmoId?/atHuman）。 */
async function postSystemMessage(
  fileStore: FileStore,
  wu: WorkUnitData,
  content: string,
): Promise<void> {
  await postWuSystemMessage(wu, content, { milestone: true, fileStore });
}

/** 崩溃后从真实 Git 历史定位本 WU 的 merge commit；不能把后续 WU 的 HEAD 冒充本单回执。 */
async function findMergeCommitFromHistory(
  mergeCwd: string,
  wuId: string,
  expectedSecondParent: string,
): Promise<string | null> {
  const log = await execTrustedAgentGitAsync([
    '-C', mergeCwd, 'log', '--merges', '--format=%H%x20%P%x20%s', `${expectedSecondParent}..HEAD`,
  ], { cwd: mergeCwd, timeout: GIT_OP_TIMEOUT_MS });
  for (const line of log.split('\n')) {
    const [commit, firstParent, secondParent, ...subjectParts] = line.trim().split(/\s+/);
    const subject = subjectParts.join(' ');
    if (commit && firstParent && secondParent === expectedSecondParent && subject.includes(`merge: ${wuId} `)) {
      return commit;
    }
  }
  return null;
}

async function rejectMergeForMandate(
  wuService: WorkUnitReviewMergePort,
  wu: WorkUnitData,
  error: unknown,
): Promise<MergeOnReviewPassOutcome> {
  if (wu.status !== 'done' && wu.status !== 'closed') {
    await wuService.blockForMergeFailure(wu.id, [], { blockReason: `mandate: ${getErrorMessage(error)}` });
  }
  logger.warn('[MergeOnReviewPass] Mandate rejected before Git effect', { wuId: wu.id, error: String(error) });
  return { attempted: false, reason: 'mandate-rejected' };
}

interface LockedMergeState {
  wu: WorkUnitData;
  meta: WorkUnitMetadata;
  pmoTarget: WorkUnitPmoTarget | null;
  mergeContext: { args: string[]; cwd: string; targetBranch: string };
}

interface ProposalApplyContext {
  wuService: WorkUnitReviewMergePort;
  fileStore: FileStore;
  wu: WorkUnitData;
  meta: WorkUnitMetadata;
  baseRepo: string;
  mergeContext: LockedMergeState['mergeContext'];
  intent: WorkUnitMergeIntent;
  scopeSummary: string;
  worktreePath?: string;
  branch: string;
  pmoTarget: WorkUnitPmoTarget | null;
}

/** 当前进程真实启动时刻（ISO 8601），与 /proc/<pid>/stat starttime 对齐，供冲突工作区属主判活。 */
function currentProcessStartedAt(): string {
  return new Date(Date.now() - process.uptime() * 1000).toISOString();
}

/** 区分真实在途的锁外 LLM 会话与进程已死/属主缺失的陈旧现场；/proc 启动时间防 pid 复用。 */
async function isConflictProposalOwnerAlive(pid?: number, startedAt?: string): Promise<boolean> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (!startedAt) return true;
  try {
    const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf-8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const startTicks = Number(rest[19]);
    const btimeLine = (await fs.promises.readFile('/proc/stat', 'utf-8'))
      .split('\n').find(line => line.startsWith('btime '));
    if (!btimeLine || !Number.isFinite(startTicks)) return true;
    const procStartMs = Number(btimeLine.slice('btime '.length)) * 1000 + (startTicks / 100) * 1000;
    return Math.abs(procStartMs - new Date(startedAt).getTime()) <= 60_000;
  } catch {
    return false;
  }
}

type LockedLoadResult = LockedMergeState | { outcome: MergeOnReviewPassOutcome };

async function loadLockedMergeState(
  wuService: WorkUnitReviewMergePort,
  fileStore: FileStore,
  wuId: string,
  baseRepo: string,
  expected: {
    repo: string;
    targetBranch: string;
    baseBranch: string;
    branch: string;
    worktreePath?: string;
    pmoTarget: WorkUnitPmoTarget | null;
  },
  recoverCleanup: boolean,
): Promise<LockedLoadResult> {
  const { repo: configuredBaseRepo, targetBranch, baseBranch, branch, worktreePath } = expected;
  let { pmoTarget } = expected;
  // 等待腿锁期间另一个进程可能已完成同一 WU；必须以锁内最新快照为准。
  const fresh = await wuService.getById(wuId);
  if (!fresh) return { outcome: { attempted: false, reason: 'already-merged' } };
  const freshMeta = parseWuMetadata(fresh.metadata);
  const freshWorktree = currentWorktree(fresh);
  const freshTarget = {
    repo: freshWorktree.worktreeBaseRepo ?? '',
    leg: freshMeta.pmoBranch ?? freshWorktree.worktreeBaseBranch ?? null,
  };
  try {
    // 锁身份、授权范围和实际目标必须来自同一 fresh 快照；变化需回到新腿重新授权/排队。
    if (freshTarget.repo !== configuredBaseRepo || freshTarget.leg !== targetBranch
      || freshWorktree.worktreeBranch !== branch) {
      throw new Error('Mandate target changed while acquiring delivery-leg lock');
    }
    if (pmoTarget) {
      const freshPmoTarget = await (await workUnitPort('projectRead')).resolvePmoBranch(
        { reqId: fresh.reqId ?? null, metadata: fresh.metadata }, fileStore,
      );
      if (!freshPmoTarget || freshPmoTarget.projectId !== pmoTarget.projectId
        || freshPmoTarget.branch !== targetBranch || freshPmoTarget.repo !== configuredBaseRepo) {
        throw new Error('Resolved PMO target changed while acquiring delivery-leg lock');
      }
      pmoTarget = freshPmoTarget;
    }
    assertMandateAllows(fresh, 'merge', freshTarget);
  } catch (error) {
    return { outcome: await rejectMergeForMandate(wuService, fresh, error) };
  }
  if (fresh.status === 'done') {
    if (recoverCleanup) await cleanupMergedWorktree(wuService, wuId, baseRepo, worktreePath, branch, fileStore, pmoTarget);
    return { outcome: { attempted: false, reason: 'already-merged' } };
  }
  if (fresh.status !== 'in_review') return { outcome: { attempted: false, reason: 'already-merged' } };
  const freshVerification = freshMeta.mergeReceipt?.verification.status;
  if (freshMeta.mergeReceipt?.merged === true && (freshVerification === 'unavailable' || freshVerification === 'failed')) {
    return { outcome: { attempted: false, reason: 'already-merged' } };
  }

  const title = String(freshMeta.title ?? fresh.scope ?? '').slice(0, 50);
  const scopeSummary = (fresh.scope ?? '').replace(/\s+/g, ' ').trim().slice(0, 50);

  if (pmoTarget && worktreePath) {
    let identity: { sourceCommonDir: string; sourceBranch: string; baseCommonDir: string } | null = null;
    try {
      const [sourceCommonDir, sourceBranch, baseCommonDir] = await Promise.all([
        execTrustedAgentGitAsync(['-C', worktreePath, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
          cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
        }),
        execTrustedAgentGitAsync(['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
        }),
        execTrustedAgentGitAsync(['-C', baseRepo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
          cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
        }),
      ]);
      identity = {
        sourceCommonDir: sourceCommonDir.trim(), sourceBranch: sourceBranch.trim(), baseCommonDir: baseCommonDir.trim(),
      };
    } catch { /* 身份无法证明时按不匹配处理 */ }
    if (!identity || identity.sourceCommonDir !== identity.baseCommonDir || identity.sourceBranch !== branch) {
      await wuService.blockForMergeFailure(wuId, [], {
        blockReason: 'merge-source-mismatch: 任务 worktree 的真实仓库或检出分支与记录不一致',
      });
      await postSystemMessage(
        fileStore, fresh,
        `任务「${title}」的 worktree 真实仓库或检出分支与记录不一致，未执行自动合并，已转人工处理`,
      ).catch(error => logger.warn('[MergeOnReviewPass] post source-mismatch message failed', { wuId, error: String(error) }));
      return { outcome: { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' } };
    }
  }

  // 数据防丢闸：worktree 有未提交改动时绝不合并/强删，转人工并保留现场。
  if (worktreePath) {
    const dirtyFiles = await listDirtyFiles(worktreePath, baseRepo);
    if (dirtyFiles === null || dirtyFiles.length > 0) {
      await wuService.blockForMergeFailure(wuId, dirtyFiles ?? []);
      const fileList = dirtyFiles?.length
        ? `\n未提交文件：\n${dirtyFiles.map(f => `- ${f}`).join('\n')}`
        : '（git status 调用失败，按有改动处理）';
      await postSystemMessage(
        fileStore,
        fresh,
        `任务「${title}」的 worktree 仍有未提交改动，未执行自动合并，已转人工处理${fileList}`,
      ).catch(err => logger.warn('[MergeOnReviewPass] post dirty message failed', { wuId, error: String(err) }));
      logger.warn('[MergeOnReviewPass] dirty worktree escalated to human (merge skipped)', {
        wuId, branch, worktreePath, dirtyCount: dirtyFiles?.length ?? -1,
      });
      return { outcome: { attempted: true, merged: false, conflictFiles: dirtyFiles ?? [], reason: 'uncommitted-changes' } };
    }
  }

  let mergeContext: LockedMergeState['mergeContext'];
  if (pmoTarget) {
    let integration: { worktreePath: string };
    try {
      integration = await ensurePmoIntegrationWorktree({
        repoDir: baseRepo,
        worktreesDir: resolveWorktreesDir(),
        projectId: pmoTarget.projectId,
        branch: targetBranch,
        baseBranch,
      });
    } catch (err) {
      const message = getErrorMessage(err);
      await wuService.blockForMergeFailure(wuId, []);
      await postSystemMessage(
        fileStore,
        fresh,
        `任务「${title}」的 PMO 集成分支 ${freshMeta.pmoBranch} 准备失败（${message.slice(0, 200)}），已转人工处理`,
      ).catch(e => logger.warn('[MergeOnReviewPass] post pmo-setup message failed', { wuId, error: String(e) }));
      logger.warn('[MergeOnReviewPass] pmo integration worktree setup failed', { wuId, pmoBranch: freshMeta.pmoBranch, error: message });
      return { outcome: { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' } };
    }
    mergeContext = {
      args: ['-C', integration.worktreePath, 'merge', '--no-ff', '-m', `merge: ${wuId} ${scopeSummary}`, '--', branch],
      cwd: integration.worktreePath,
      targetBranch,
    };
  } else {
    // #701：普通合并直接落在主 checkout，必须先证明它仍是创建 WU worktree 时记录的 base。
    let currentBranch: string | null = null;
    try {
      const stdout = await execTrustedAgentGitAsync(['-C', baseRepo, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: baseRepo, timeout: GIT_OP_TIMEOUT_MS,
      });
      currentBranch = stdout.trim();
    } catch { /* 探测失败同样 fail-closed */ }
    if (currentBranch !== baseBranch) {
      await wuService.blockForMergeFailure(wuId, []);
      await postSystemMessage(
        fileStore,
        fresh,
        `任务「${title}」的合并目标已变化：记录 baseBranch=${baseBranch}，当前 checkout=${currentBranch || '未知'}，未执行自动合并，已转人工处理`,
      ).catch(e => logger.warn('[MergeOnReviewPass] post base-mismatch message failed', { wuId, error: String(e) }));
      logger.warn('[MergeOnReviewPass] base branch mismatch (merge skipped)', { wuId, baseBranch, currentBranch });
      return { outcome: { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' } };
    }
    mergeContext = {
      args: ['-C', baseRepo, 'merge', '--no-ff', '-m', `merge: ${wuId} ${scopeSummary}`, '--', branch],
      cwd: baseRepo,
      targetBranch: baseBranch,
    };
  }

  return { wu: fresh, meta: freshMeta, pmoTarget, mergeContext };
}

async function cleanupConflictWorktree(
  baseRepo: string,
  worktreePath: string | undefined,
): Promise<void> {
  if (!worktreePath || !isConflictResolutionWorktreePath(worktreePath, resolveWorktreesDir())) return;
  await removeConflictResolutionWorktree({
    baseRepo, worktreePath, worktreesDir: resolveWorktreesDir(),
  }).catch(error => logger.warn('[MergeOnReviewPass] conflict worktree cleanup incomplete', {
    worktreePath, error: String(error),
  }));
}

async function verifyAndSettleMergedReceipt(
  wuService: WorkUnitReviewMergePort,
  fileStore: FileStore,
  input: {
    wu: WorkUnitData;
    meta: WorkUnitMetadata;
    baseReceipt: WorkUnitMergeReceipt;
    mergeCommit: string;
    mergeContext: LockedMergeState['mergeContext'];
    baseRepo: string;
    worktreePath?: string;
    branch: string;
    pmoTarget: WorkUnitPmoTarget | null;
    checkPersistedAncestry: boolean;
  },
): Promise<MergeOnReviewPassOutcome> {
  const { wu, meta, baseReceipt, mergeCommit, mergeContext, baseRepo, worktreePath, branch, pmoTarget, checkPersistedAncestry } = input;
  const title = String(meta.title ?? wu.scope ?? '').slice(0, 50);

  try {
    if (checkPersistedAncestry) {
      const mergedSource = baseReceipt.sourceCommit ?? branch;
      await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'merge-base', '--is-ancestor', mergedSource, mergeCommit], {
        cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
      });
      await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'merge-base', '--is-ancestor', mergeCommit, 'HEAD'], {
        cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
      });
      await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'merge-base', '--is-ancestor', mergedSource, 'HEAD'], {
        cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
      });
    } else {
      const targetHead = (await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'rev-parse', `refs/heads/${mergeContext.targetBranch}`], {
        cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
      })).trim();
      if (targetHead !== mergeCommit) throw new Error('target ref does not match merge commit');
    }
  } catch {
    await wuService.settleMerge(wu.id, {
      receipt: { ...baseReceipt, failure: { kind: 'merge-error', detail: 'merge receipt diverged from target HEAD' } },
      outcome: 'blocked',
      blockReason: 'merge-receipt-failed: 回执与当前目标历史不一致',
    });
    return { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' };
  }

  let receipt = baseReceipt;
  const requiredChecks = await resolveWuRequiredChecks({ type: wu.type, reqId: wu.reqId, metadata: wu.metadata }, fileStore);
  const alreadyPassed = receipt.verification.status === 'passed'
    && reconcileWuVerification({ required: requiredChecks, ran: receipt.verification.ran }).status === 'passed';
  if (!alreadyPassed) {
    const verify = await runMergeVerification(wu, meta, mergeContext.cwd, requiredChecks);
    const reconciliation = reconcileWuVerification({ required: requiredChecks, ...verify });
    if (reconciliation.status === 'failed') {
      const failure = reconciliation.failed!;
      const verification: WorkUnitMergeReceipt['verification'] = { status: 'failed', ran: verify.ran, failure };
      await wuService.settleMerge(wu.id, {
        receipt: { ...baseReceipt, verification, failure: { kind: 'verification', detail: failure.command } },
        outcome: 'blocked',
        blockReason: `merge-verify-failed: 合并后验证失败（${failure.command}）`.slice(0, 300),
      });
      await postSystemMessage(
        fileStore,
        wu,
        `任务「${title}」已合并到 ${mergeContext.targetBranch}，但合并后验证失败（${failure.command}），已转人工处理\n失败输出尾部：\n${failure.tail.slice(0, 1000)}`,
      ).catch(err => logger.warn('[MergeOnReviewPass] post verify-failed message failed', { wuId: wu.id, error: String(err) }));
      logger.warn('[MergeOnReviewPass] post-merge verification failed, escalated to human', {
        wuId: wu.id, branch, targetBranch: mergeContext.targetBranch,
        failedCommand: failure.command, ran: verify.ran,
      });
      return { attempted: true, merged: false, conflictFiles: [], reason: 'merge-verify-failed' };
    }
    if (reconciliation.status === 'not_run' || reconciliation.status === 'unavailable') {
      const verification: WorkUnitMergeReceipt['verification'] = {
        status: reconciliation.status === 'not_run' ? 'not-run' : 'unavailable',
        ran: verify.ran,
        missing: reconciliation.missing,
        unavailable: reconciliation.unavailable,
        ...(reconciliation.reason ? { reason: reconciliation.reason } : {}),
      };
      await wuService.settleMerge(wu.id, { receipt: { ...baseReceipt, verification }, outcome: 'in_review' });
      await postSystemMessage(
        fileStore,
        wu,
        `任务「${title}」已合并到 ${mergeContext.targetBranch}，但合并后验证未完整通过（${reconciliation.status}），保持待验收\n${describeVerificationGap(reconciliation)}`,
      ).catch(err => logger.warn('[MergeOnReviewPass] post verify-incomplete message failed', { wuId: wu.id, error: String(err) }));
      logger.info('[MergeOnReviewPass] post-merge verification incomplete; awaiting human', {
        wuId: wu.id, targetBranch: mergeContext.targetBranch, status: reconciliation.status, ran: verify.ran,
      });
      return { attempted: true, merged: true, mergeCommit };
    }
    receipt = { ...baseReceipt, verification: { status: 'passed', ran: verify.ran } };
  }

  const settled = await wuService.settleMerge(wu.id, { receipt, outcome: 'done' });
  if (settled.status === 'done') {
    await cleanupMergedWorktree(wuService, wu.id, baseRepo, worktreePath, branch, fileStore, pmoTarget, baseReceipt.sourceCommit);
    await postSystemMessage(
      fileStore,
      wu,
      `任务「${title}」已合并到 ${mergeContext.targetBranch}（merge commit ${mergeCommit.slice(0, 7)}）`,
    ).catch(err => logger.warn('[MergeOnReviewPass] post merged message failed', { wuId: wu.id, error: String(err) }));
  }
  logger.info('[MergeOnReviewPass] branch merged', { wuId: wu.id, branch, targetBranch: mergeContext.targetBranch, mergeCommit, verification: receipt.verification.status });
  return { attempted: true, merged: true, mergeCommit };
}

/**
 * 评审通过后的自动合并入口。best-effort：内部错误均转 outcome/日志，不向调用方抛错；
 * 评审证据不回滚，代码 WU 在 receipt 接受前始终保持 in_review。
 */
export async function mergeWorktreeBranchOnReviewPass(
  wuService: WorkUnitReviewMergePort,
  wu: WorkUnitData,
  fileStore: FileStore,
  options: { recovery?: boolean } = {},
): Promise<MergeOnReviewPassOutcome> {
  const meta = parseWuMetadata(wu.metadata);
  const worktree = currentWorktree(wu);
  const branch = worktree.worktreeBranch;
  const configuredBaseRepo = worktree.worktreeBaseRepo;
  const baseBranch = worktree.worktreeBaseBranch;
  const worktreePath = worktree.worktreePath;

  // #157（T6）：analysis 按类型硬旁路（类型硬编码，不再只看 metadata 三字段）——
  // 原型单有 worktree 落档，但 prototype/<wuId> 分支永不合并；
  // 收尾清理走 cleanupPrototypeWorktreeOnReviewPass。
  if (wu.type === 'analysis') {
    return { attempted: false, reason: 'analysis-bypass' };
  }
  // 旁路：无 worktree 落档（普通 analysis 等非代码类 WU）→ 无需合并；补一条完成里程碑出声
  if (!branch || !configuredBaseRepo || !baseBranch) {
    await postSystemMessage(
      fileStore,
      wu,
      `任务「${String(meta.title ?? wu.scope ?? '').slice(0, 50)}」评审通过，任务完成`,
    ).catch(err => logger.warn('[MergeOnReviewPass] post review-passed message failed', { wuId: wu.id, error: String(err) }));
    return { attempted: false, reason: 'no-worktree' };
  }
  let pmoTarget: WorkUnitPmoTarget | null = null;
  if (meta.pmoBranch) {
    try {
      pmoTarget = await (await workUnitPort('projectRead')).resolvePmoBranch(
        { reqId: wu.reqId ?? null, metadata: wu.metadata }, fileStore,
      );
    } catch {
      pmoTarget = null;
    }
    if (!pmoTarget || pmoTarget.branch !== meta.pmoBranch || pmoTarget.repo !== configuredBaseRepo
      || branch !== `task/${wu.id}`) {
      await wuService.blockForMergeFailure(wu.id, [], {
        blockReason: 'merge-target-mismatch: 当前 PMO、仓库或任务来源分支与记录不一致',
      });
      await postSystemMessage(
        fileStore, wu,
        `任务「${String(meta.title ?? wu.scope ?? '').slice(0, 50)}」的 PMO 归属项目解析失败或需求分支、任务来源分支核对失败，未执行自动合并，已转人工处理`,
      ).catch(error => logger.warn('[MergeOnReviewPass] post target-mismatch message failed', { wuId: wu.id, error: String(error) }));
      return { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' };
    }
  }
  const targetBranch = pmoTarget?.branch ?? baseBranch;
  if (meta.mergeReceipt && meta.mergeReceipt.targetBranch !== targetBranch) {
    await wuService.blockForMergeFailure(wu.id, [], {
      blockReason: `merge-target-mismatch: 回执目标 ${meta.mergeReceipt.targetBranch} 不等于当前目标 ${targetBranch}`,
    });
    return { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' };
  }
  try {
    assertMandateAllows(wu, 'merge', { repo: configuredBaseRepo, leg: targetBranch });
  } catch (error) {
    return rejectMergeForMandate(wuService, wu, error);
  }
  // mergedAt 只证明 Git 曾落点，不证明 verify/settle 已完成；恢复按 receipt 阶段续跑。
  const verification = meta.mergeReceipt?.verification.status;
  const resumeVerification = wu.status === 'in_review' && meta.mergeReceipt?.merged === true
    && (verification === 'not-run' || verification === 'passed');
  const recoverCleanup = options.recovery && wu.status === 'done' && meta.mergeReceipt?.merged === true && !meta.mergeCleanedAt;
  if (meta.mergedAt && !resumeVerification && !recoverCleanup) {
    return { attempted: false, reason: 'already-merged' };
  }

  const now = new Date().toISOString();
  let intent: WorkUnitMergeIntent = {
    id: meta.mergeIntent?.id ?? `merge:${wu.id}`,
    requestedAt: meta.mergeIntent?.requestedAt ?? now,
    sourceBranch: branch,
    targetBranch,
    ...(meta.mergeIntent?.rebasedSourceHead ? { rebasedSourceHead: meta.mergeIntent.rebasedSourceHead } : {}),
  };
  await wuService.recordMergeProgress(wu.id, intent);

  // 存量 metadata 纵深防线：在任何 status/rev-parse/merge 子进程之前拒绝危险 ref。
  if (!isValidGitBranch(branch) || !isValidGitBranch(baseBranch)
    || (meta.pmoBranch !== undefined && !isValidGitBranch(meta.pmoBranch))) {
    await wuService.blockForMergeFailure(wu.id, []);
    logger.warn('[MergeOnReviewPass] invalid git branch rejected before spawn', {
      wuId: wu.id, branch, baseBranch, pmoBranch: meta.pmoBranch,
    });
    return { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' };
  }

  const expected = { repo: configuredBaseRepo, targetBranch, baseBranch, branch, worktreePath, pmoTarget };
  const shouldRecoverCleanup = Boolean(recoverCleanup);
  const withLegLock = <T>(baseRepo: string, fn: () => Promise<T>): Promise<T> => withDeliveryLegLock({
    fileStore, repo: baseRepo, branch: targetBranch,
  }, fn);

  const failConflict = async (
    currentWu: WorkUnitData,
    conflictFiles: string[],
    blockReason: string,
    audit?: MergeResolutionAudit,
  ): Promise<MergeOnReviewPassOutcome> => {
    if (audit) await recordMergeResolution(wuService, currentWu.id, audit);
    await wuService.blockForMergeFailure(currentWu.id, conflictFiles, { blockReason });
    const title = String(meta.title ?? currentWu.scope ?? '').slice(0, 50);
    const fileList = conflictFiles.length > 0
      ? `\n冲突文件：\n${conflictFiles.map(f => `- ${f}`).join('\n')}`
      : '';
    await postSystemMessage(
      fileStore,
      currentWu,
      `任务「${title}」自动合并到 ${targetBranch} 失败（${blockReason}），已转人工处理${fileList}`,
    ).catch(err => logger.warn('[MergeOnReviewPass] post conflict message failed', { wuId: wu.id, error: String(err) }));
    return { attempted: true, merged: false, conflictFiles, reason: 'conflict' };
  };

  try {
    type Phase1Result =
      | { finished: MergeOnReviewPassOutcome }
      | { proposal: PreparedConflictWorktree & { conflictFiles: string[] }; scopeSummary: string };
    return await withExecutionRepo(configuredBaseRepo, async (baseRepo): Promise<MergeOnReviewPassOutcome> => {
      // 第一阶段（腿锁内）：尝试确定性 merge；冲突则先做一次确定性 rebase 重试，仍冲突才释放锁交 LLM 提案。
      const phase1 = await withLegLock(baseRepo, async (): Promise<Phase1Result> => {
        const loaded = await loadLockedMergeState(wuService, fileStore, wu.id, baseRepo, expected, shouldRecoverCleanup);
        if ('outcome' in loaded) return { finished: loaded.outcome };
        const { wu: fresh, meta: freshMeta, pmoTarget: freshPmoTarget, mergeContext } = loaded;
        const scopeSummary = (fresh.scope ?? '').replace(/\s+/g, ' ').trim().slice(0, 50);
        const applyContext: ProposalApplyContext = {
          wuService, fileStore, wu: fresh, meta: freshMeta, baseRepo, mergeContext, intent, scopeSummary,
          worktreePath, branch, pmoTarget: freshPmoTarget,
        };

        let baseReceipt = freshMeta.mergeReceipt?.merged === true && freshMeta.mergeReceipt.mergeCommit
          ? freshMeta.mergeReceipt
          : null;
        if (baseReceipt && baseReceipt.id !== intent.id) {
          const reason = `merge-receipt-mismatch: 回执 ${baseReceipt.id} 不属于当前合并意图 ${intent.id}`;
          return { finished: await failConflict(fresh, [], reason) };
        }

        let mergeCommit = baseReceipt?.mergeCommit ?? '';
        let justMergedNow = false;
        if (!baseReceipt) {
          let sourceAlreadyMerged = false;
          const rebasedHead = freshMeta.mergeIntent?.rebasedSourceHead;
          if (options.recovery) {
            try {
              await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'merge-base', '--is-ancestor', rebasedHead ?? branch, 'HEAD'], {
                cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
              });
              sourceAlreadyMerged = true;
            } catch { /* 未合并则走正常 merge */ }
          }

          if (!sourceAlreadyMerged) {
            const targetHead = (await execTrustedAgentGitAsync([
              '-C', mergeContext.cwd, 'rev-parse', `refs/heads/${targetBranch}`,
            ], { cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS })).trim();
            const sourceHead = (await execTrustedAgentGitAsync([
              '-C', mergeContext.cwd, 'rev-parse', `refs/heads/${branch}`,
            ], { cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS })).trim();
            const dirtyTarget = await listDirtyFiles(mergeContext.cwd, baseRepo);
            if (dirtyTarget === null || dirtyTarget.length > 0) {
              await wuService.blockForMergeFailure(wu.id, dirtyTarget ?? [], {
                blockReason: 'merge-target-dirty: 合并目标存在未提交改动，未执行自动合并',
              });
              return { finished: { attempted: true, merged: false, conflictFiles: dirtyTarget ?? [], reason: 'uncommitted-changes' } satisfies MergeOnReviewPassOutcome };
            }

            try {
              await execTrustedAgentGitAsync(mergeContext.args, { cwd: mergeContext.cwd, timeout: MERGE_TIMEOUT_MS });
            } catch {
              const initialConflicts = await listConflictFiles(mergeContext.cwd, baseRepo);
              await abortMergeAndRebase(mergeContext.cwd);

              const prior = freshMeta.mergeResolution;
              if (prior?.intentId === intent.id
                && prior.expectedTargetHead === targetHead && prior.expectedSourceHead === sourceHead
                && isConflictResolutionWorktreePath(prior.cwd, resolveWorktreesDir())
                && fs.existsSync(prior.cwd)) {
                const ownerAlive = !prior.ok && !prior.proposalCommit && !options.recovery
                  && await isConflictProposalOwnerAlive(prior.ownerPid, prior.ownerStartedAt);
                if (ownerAlive) {
                  // 属主进程仍存活：不清理在用现场、不重复起会话，交 Effect 稍后重试。
                  return { finished: { attempted: false, reason: 'lock-busy' } satisfies MergeOnReviewPassOutcome };
                }
                // 恢复或属主已死亡：已有合规提案直接认养复用；否则清理陈旧现场后重建。
                const resumed = await verifyConflictProposal({
                  worktreePath: prior.cwd,
                  expectedSourceHead: sourceHead,
                  expectedTargetHead: targetHead,
                  conflictFiles: prior.conflictFiles,
                });
                if (resumed.ok) {
                  await recordMergeResolution(wuService, wu.id, {
                    ...prior, ok: true, proposalCommit: resumed.proposalCommit, ownerPid: undefined, ownerStartedAt: undefined,
                  });
                  return {
                    finished: await applyAndSettleProposal(applyContext, {
                      commit: resumed.proposalCommit, tree: resumed.proposalTree, worktreePath: prior.cwd,
                    }),
                  };
                }
              }

              await cleanupConflictWorktree(baseRepo, prior?.cwd);
              const prepared = await prepareConflictResolutionWorktree({
                baseRepo,
                worktreesDir: resolveWorktreesDir(),
                wuId: wu.id,
                expectedSourceHead: sourceHead,
                expectedTargetHead: targetHead,
              });
              if (prepared.kind === 'rebased') {
                intent = { ...intent, rebasedSourceHead: prepared.rebasedHead };
                applyContext.intent = intent;
                await wuService.recordMergeProgress(wu.id, intent);
                await recordMergeResolution(wuService, wu.id, {
                  attemptedAt: new Date().toISOString(),
                  ok: true,
                  state: 'rebase',
                  cwd: prepared.worktreePath,
                  conflictFiles: initialConflicts,
                  durationMs: 0,
                  intentId: intent.id,
                  expectedTargetHead: targetHead,
                  expectedSourceHead: sourceHead,
                  proposalCommit: prepared.rebasedHead,
                });
                return {
                  finished: await applyAndSettleProposal(applyContext, {
                    commit: prepared.rebasedHead,
                    tree: prepared.rebasedTree,
                    worktreePath: prepared.worktreePath,
                    sourceCommit: prepared.rebasedHead,
                  }),
                };
              }

              const conflictFiles = prepared.conflictFiles.length > 0 ? prepared.conflictFiles : initialConflicts;
              await recordMergeResolution(wuService, wu.id, {
                attemptedAt: new Date().toISOString(),
                ok: false,
                state: 'merge',
                cwd: prepared.worktreePath,
                conflictFiles,
                durationMs: 0,
                intentId: intent.id,
                expectedTargetHead: targetHead,
                expectedSourceHead: sourceHead,
                ownerPid: process.pid,
                ownerStartedAt: currentProcessStartedAt(),
              });
              return { proposal: { ...prepared, conflictFiles }, scopeSummary };
            }
          }

          // 本次 merge 可读锁内 HEAD；恢复已发生 merge 必须从历史定位本 WU 的真实 merge commit。
          try {
            if (sourceAlreadyMerged) {
              const expectedSecondParent = freshMeta.mergeResolution?.proposalCommit ?? rebasedHead
                ?? (await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'rev-parse', branch], {
                  cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
                })).trim();
              mergeCommit = await findMergeCommitFromHistory(mergeContext.cwd, wu.id, expectedSecondParent) ?? '';
            } else {
              const stdout = await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'rev-parse', 'HEAD'], {
                cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
              });
              mergeCommit = stdout.trim();
              justMergedNow = true;
            }
          } catch (err) {
            logger.warn('[MergeOnReviewPass] resolve merge commit failed', { wuId: wu.id, error: String(err) });
          }
          baseReceipt = {
            id: intent.id,
            merged: true,
            mergedAt: new Date().toISOString(),
            ...(mergeCommit ? { mergeCommit } : {}),
            ...(rebasedHead ? { sourceCommit: rebasedHead } : {}),
            targetBranch: mergeContext.targetBranch,
            verification: { status: 'not-run', ran: [] },
          };
          if (!mergeCommit) {
            await wuService.settleMerge(wu.id, {
              receipt: { ...baseReceipt, failure: { kind: 'merge-error', detail: 'resolve merge commit failed' } },
              outcome: 'blocked',
              blockReason: 'merge-receipt-failed: 无法确定本任务的真实 merge commit',
            });
            return { finished: { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' } satisfies MergeOnReviewPassOutcome };
          }
          await wuService.settleMerge(wu.id, { receipt: baseReceipt, outcome: 'in_review' });
        } else {
          await cleanupConflictWorktree(baseRepo, freshMeta.mergeResolution?.cwd);
        }

        return {
          finished: await verifyAndSettleMergedReceipt(wuService, fileStore, {
            wu: fresh, meta: freshMeta, baseReceipt, mergeCommit, mergeContext, baseRepo,
            worktreePath, branch, pmoTarget: freshPmoTarget,
            checkPersistedAncestry: !justMergedNow,
          }),
        };
      });

      if ('finished' in phase1) return phase1.finished;

      // 锁外阶段：LLM 只在一次性冲突工作区提出候选 merge commit，不持有最终目标分支写权限。
      const { proposal, scopeSummary } = phase1;
      let llmAudit: MergeResolutionAudit | null = null;
      let llmError: string | null = null;
      let llmSummary = '';
      if (proposal.conflictFiles.length > 0) {
        const result = await proposeConflictResolutionWithLlm({
          wu, meta, prepared: proposal, sourceBranch: branch, targetBranch, scopeSummary, gitCommonDir: `${baseRepo}/.git`,
        });
        llmAudit = result.audit;
        llmError = result.ok ? null : result.audit.error ?? 'LLM 解冲突失败';
        llmSummary = result.ok ? result.audit.summary ?? '' : '';
      }

      // 第二阶段：重新获取腿锁并重读全部 Git/WU 事实，核验通过后才由 Delivery 执行最终 merge。
      return await withLegLock(baseRepo, async () => {
        const loaded = await loadLockedMergeState(wuService, fileStore, wu.id, baseRepo, expected, false);
        if ('outcome' in loaded) {
          await cleanupConflictWorktree(baseRepo, proposal.worktreePath);
          return loaded.outcome;
        }
        const { wu: fresh, meta: freshMeta, pmoTarget: freshPmoTarget, mergeContext } = loaded;
        if (freshMeta.mergeIntent?.id !== intent.id || freshMeta.mergeResolution?.cwd !== proposal.worktreePath) {
          await cleanupConflictWorktree(baseRepo, proposal.worktreePath);
          return failConflict(fresh, proposal.conflictFiles, 'merge-conflict-proposal-stale: 冲突提案不属于当前合并轮次');
        }

        const currentTargetHead = (await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'rev-parse', `refs/heads/${targetBranch}`], {
          cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
        })).trim();
        const currentSourceHead = (await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'rev-parse', `refs/heads/${branch}`], {
          cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
        })).trim();
        const baseAudit: MergeResolutionAudit = {
          ...(freshMeta.mergeResolution ?? {
            attemptedAt: new Date().toISOString(), state: 'merge', cwd: proposal.worktreePath, durationMs: 0,
          }),
          ...(llmAudit ?? {}),
          intentId: intent.id,
          expectedTargetHead: proposal.expectedTargetHead,
          expectedSourceHead: proposal.expectedSourceHead,
          ownerPid: undefined,
          ownerStartedAt: undefined,
        };
        if (currentTargetHead !== proposal.expectedTargetHead || currentSourceHead !== proposal.expectedSourceHead) {
          await cleanupConflictWorktree(baseRepo, proposal.worktreePath);
          const detail = currentTargetHead !== proposal.expectedTargetHead
            ? `merge-target-advanced: 目标分支 ${targetBranch} 在冲突解决期间已前进，未合并到后续 HEAD`
            : `merge-source-changed: 来源分支 ${branch} 在冲突解决期间已变化`;
          return failConflict(fresh, proposal.conflictFiles, detail, { ...baseAudit, ok: false, error: detail });
        }

        if (llmError) {
          await cleanupConflictWorktree(baseRepo, proposal.worktreePath);
          return failConflict(fresh, proposal.conflictFiles, llmError, baseAudit);
        }

        const targetHeadNow = (await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'rev-parse', 'HEAD'], {
          cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
        })).trim();
        const dirtyTargetNow = await listDirtyFiles(mergeContext.cwd, baseRepo);
        if (targetHeadNow !== proposal.expectedTargetHead || dirtyTargetNow === null || dirtyTargetNow.length > 0) {
          await cleanupConflictWorktree(baseRepo, proposal.worktreePath);
          return failConflict(fresh, proposal.conflictFiles, 'merge-target-dirty: 合并目标 checkout 在冲突解决期间被改动', {
            ...baseAudit, ok: false, error: 'merge-target-dirty',
          });
        }

        const checked = await verifyConflictProposal({
          worktreePath: proposal.worktreePath,
          expectedSourceHead: proposal.expectedSourceHead,
          expectedTargetHead: proposal.expectedTargetHead,
          conflictFiles: proposal.conflictFiles,
        });
        if (checked.ok === false) {
          await cleanupConflictWorktree(baseRepo, proposal.worktreePath);
          return failConflict(fresh, proposal.conflictFiles, `merge-conflict-proposal-invalid: ${checked.error}`, {
            ...baseAudit, ok: false, error: checked.error,
          });
        }

        await recordMergeResolution(wuService, wu.id, {
          ...baseAudit, ok: true, proposalCommit: checked.proposalCommit,
          ...(llmSummary ? { summary: llmSummary } : {}),
        });
        return applyAndSettleProposal({
          wuService, fileStore, wu: fresh, meta: freshMeta, baseRepo, mergeContext, intent, scopeSummary,
          worktreePath, branch, pmoTarget: freshPmoTarget,
        }, {
          commit: checked.proposalCommit, tree: checked.proposalTree, worktreePath: proposal.worktreePath,
        });
      });
    });
  } catch (err) {
    if (err instanceof LockTimeoutError) {
      logger.warn('[MergeOnReviewPass] delivery leg lock busy; merge left queued for recovery', { wuId: wu.id, branch });
      return { attempted: false, reason: 'lock-busy' };
    }
    throw err;
  }
}

async function applyAndSettleProposal(
  context: ProposalApplyContext,
  proposal: { commit: string; tree: string; worktreePath: string; sourceCommit?: string },
): Promise<MergeOnReviewPassOutcome> {
  const {
    wuService, fileStore, wu, meta, baseRepo, mergeContext, intent, scopeSummary,
    worktreePath, branch, pmoTarget,
  } = context;
  let mergeCommit = '';
  try {
    await execTrustedAgentGitAsync([
      '-C', mergeContext.cwd, 'merge', '--no-ff', '-m', `merge: ${wu.id} ${scopeSummary}`, '--', proposal.commit,
    ], { cwd: mergeContext.cwd, timeout: MERGE_TIMEOUT_MS });
    mergeCommit = (await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'rev-parse', 'HEAD'], {
      cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
    })).trim();
    const mergedTree = (await execTrustedAgentGitAsync(['-C', mergeContext.cwd, 'rev-parse', `${mergeCommit}^{tree}`], {
      cwd: mergeContext.cwd, timeout: GIT_OP_TIMEOUT_MS,
    })).trim();
    if (mergedTree !== proposal.tree) throw new Error('最终 merge tree 与已核验提案不一致');
  } catch (error) {
    if (mergeCommit) throw error;
    await abortMergeAndRebase(mergeContext.cwd);
    await cleanupConflictWorktree(baseRepo, proposal.worktreePath);
    const detail = `merge-conflict-apply-failed: ${getErrorMessage(error).slice(0, 200)}`;
    await wuService.blockForMergeFailure(wu.id, [], { blockReason: detail });
    return { attempted: true, merged: false, conflictFiles: [], reason: 'conflict' };
  }

  const baseReceipt: WorkUnitMergeReceipt = {
    id: intent.id,
    merged: true,
    mergedAt: new Date().toISOString(),
    mergeCommit,
    ...(proposal.sourceCommit ? { sourceCommit: proposal.sourceCommit } : {}),
    targetBranch: mergeContext.targetBranch,
    verification: { status: 'not-run', ran: [] },
  };
  await wuService.settleMerge(wu.id, { receipt: baseReceipt, outcome: 'in_review' });
  await cleanupConflictWorktree(baseRepo, proposal.worktreePath);
  return verifyAndSettleMergedReceipt(wuService, fileStore, {
    wu, meta, baseReceipt, mergeCommit, mergeContext, baseRepo,
    worktreePath, branch, pmoTarget, checkPersistedAncestry: false,
  });
}

/**
 * 锁外 LLM 冲突提案：在一次性冲突工作区完成编辑、暂存、提交与本地验证。
 * 沙箱使用 conflict-resolution profile，共享 refs 只读；返回值仅供 Delivery 二次核验，不直接写目标分支。
 */
async function proposeConflictResolutionWithLlm(args: {
  wu: WorkUnitData;
  meta: WorkUnitMetadata;
  prepared: PreparedConflictWorktree;
  sourceBranch: string;
  targetBranch: string;
  scopeSummary: string;
  gitCommonDir: string;
}): Promise<{ ok: true; audit: MergeResolutionAudit } | { ok: false; audit: MergeResolutionAudit }> {
  const { wu, meta, prepared, sourceBranch, targetBranch, scopeSummary, gitCommonDir } = args;
  const startMs = Date.now();
  const base = {
    attemptedAt: new Date().toISOString(),
    state: 'merge' as const,
    cwd: prepared.worktreePath,
    conflictFiles: prepared.conflictFiles,
    intentId: meta.mergeIntent?.id,
    expectedTargetHead: prepared.expectedTargetHead,
    expectedSourceHead: prepared.expectedSourceHead,
  };
  const fail = (error: string, durationMs = Date.now() - startMs): { ok: false; audit: MergeResolutionAudit } => ({
    ok: false,
    audit: { ...base, ok: false, durationMs, error },
  });

  const { skillLoader } = await import('@dommaker/studio-skill');
  const skill = skillLoader.loadSingle('resolving-merge-conflicts');
  if (!skill?.prompt) return fail('skill resolving-merge-conflicts 不可用（未 seed？）', 0);

  const { commands: verifyCommands, source: verifySource } = await (await workUnitPort('verification')).resolveCommands(wu, meta, prepared.worktreePath);

  try {
    const result = await (await workUnitPort('execution')).run(
      buildMergeConflictPrompt({ prepared, sourceBranch, targetBranch, scopeSummary, verifyCommands, verifySource }),
      {
        systemPrompt: skill.prompt,
        cwd: prepared.worktreePath,
        gitCommonDir,
        eventSource: 'merge-conflict-resolution',
        sandboxProfile: 'conflict-resolution',
      },
    );
    return {
      ok: true,
      audit: {
        ...base, ok: true, durationMs: result.durationMs,
        summary: result.output.slice(-MERGE_LLM_SUMMARY_CHARS),
      },
    };
  } catch (err) {
    return fail(`LLM 解冲突失败/超时: ${getErrorMessage(err).slice(0, 200)}`);
  }
}

/** LLM 解冲突 prompt：一次性冲突工作区上下文 + verify 命令来源说明（skill 全文走 systemPrompt） */
function buildMergeConflictPrompt(args: {
  prepared: PreparedConflictWorktree;
  sourceBranch: string;
  targetBranch: string;
  scopeSummary: string;
  verifyCommands: string[];
  verifySource: 'override' | 'convention';
}): string {
  const { prepared, sourceBranch, targetBranch, scopeSummary, verifyCommands, verifySource } = args;
  return [
    '自动合并产生冲突，请按系统提示词中的流程在一次性冲突工作区解冲突并完成候选 merge commit。',
    '',
    '## mergeContext',
    `- cwd: ${prepared.worktreePath}（一次性冲突工作区，在此工作）`,
    '- 现场状态: merge 进行中（detached HEAD 停在任务来源提交，MERGE_HEAD 为目标提交）',
    `- 目标分支: ${targetBranch}（目标提交 ${prepared.expectedTargetHead}）`,
    `- 来源分支: ${sourceBranch}（来源提交 ${prepared.expectedSourceHead}）`,
    `- 任务: ${scopeSummary}`,
    '- 冲突文件（仅允许修改这些路径）:',
    ...prepared.conflictFiles.map(f => `  - ${f}`),
    '',
    '## 验证命令（解完后在 cwd 依次跑，全绿才算完成）',
    ...(verifyCommands.length > 0
      ? verifyCommands.map(c => `- ${c}`)
      : ['- （未能解析出验证命令；至少确认 git status 干净、无残留冲突标记）']),
    `命令来源: 服务端登记模板（${verifySource}；目录 package.json scripts 仅选择启用项）`,
  ].join('\n');
}

/** LLM 解冲突审计落 metadata.mergeResolution（仿 distill runs.jsonl 审计思路，落 WU metadata；best-effort） */
async function recordMergeResolution(
  wuService: WorkUnitReviewMergePort,
  wuId: string,
  audit: MergeResolutionAudit,
): Promise<void> {
  try {
    await wuService.recordMergeResolution(wuId, audit);
  } catch (err) {
    logger.warn('[MergeOnReviewPass] record mergeResolution failed (non-blocking)', { wuId, error: String(err) });
  }
}

/** 合并后 verify：实现由 verification 端口注入，cwdProvenance 语义不变。 */
async function runMergeVerification(wu: WorkUnitData, meta: WorkUnitMetadata, mergeCwd: string, requiredChecks: HostCheckName[]) {
  return (await workUnitPort('verification')).run(wu, meta, mergeCwd, { cwdProvenance: 'merge-target', requiredChecks });
}

/** 持久 merge Effect 的唯一 handler：重试与重启都先核查真实 Git，再续跑领域回执。 */
export async function performMergeEffect(
  wuService: WorkUnitReviewMergePort,
  fileStore: FileStore,
  context: EffectHandlerContext,
): Promise<Record<string, unknown>> {
  try {
    const outcome = await mergeWorktreeBranchOnReviewPass(
      wuService,
      snapshotToData(context.workUnit),
      fileStore,
      { recovery: context.recovery || context.effect.attempts > 1 || isMergeCleanupEffect(context.effect) },
    );
    if (!outcome.attempted && outcome.reason === 'lock-busy') throw new Error('delivery leg lock busy');
    const fresh = await wuService.getById(context.workUnit.id);
    const metadata = parseWuMetadata(fresh?.metadata);
    if (fresh?.status === 'done' && metadata.mergeReceipt?.merged === true && !metadata.mergeCleanedAt) {
      throw new Error('merge cleanup incomplete');
    }
    return { ...outcome };
  } catch (error) {
    if (context.effect.attempts >= context.effect.maxAttempts) {
      if (context.workUnit.status !== 'done' && context.workUnit.status !== 'closed') {
        await wuService.blockForMergeFailure(context.workUnit.id, [], {
          blockReason: `merge-effect-failed: ${getErrorMessage(error).slice(0, 240)}`,
          mergeConflict: false,
        }).catch(fallback => logger.warn('[MergeOnReviewPass] permanent failure fallback blocked write failed', {
          wuId: context.workUnit.id, error: String(fallback),
        }));
      }
      try {
        (await workUnitPort('alert')).dispatch([{
          source: 'merge_effect_permanent_failure',
          level: 'critical',
          subject: context.effect.id,
          relatedTaskIds: [context.workUnit.id],
          message: `Merge Effect 永久失败：${getErrorMessage(error).slice(0, 240)}`,
        }]);
      } catch (alertError) {
        logger.warn('[MergeOnReviewPass] permanent failure alert failed', {
          wuId: context.workUnit.id, error: String(alertError),
        });
      }
    }
    throw error;
  }
}

/** 启动/周期对账恢复：持久 Effect 为主，旧 metadata 仅用于懒补建意图。 */
export async function recoverWorktreeMerges(
  wuService: WorkUnitReviewMergePort,
  fileStore: FileStore,
): Promise<{ attempted: number; failed: number }> {
  const workUnitStore = getWorkUnitStore();
  const effects = new EffectService(workUnitStore);
  const snapshots = await workUnitStore.listBoundedSnapshots();
  let failed = 0;
  for (const snapshot of snapshots) {
    const metadata = parseSnapshotMetadata(snapshot);
    const worktree = currentWorktree(snapshot);
    if (!worktree.worktreeBranch || !worktree.worktreeBaseRepo || !worktree.worktreeBaseBranch) continue;
    const mergeNeeded = snapshot.status === 'in_review' && hasUnsettledMergeEffect(snapshot);
    const verification = metadata.mergeReceipt?.verification.status;
    const cleanupNeeded = snapshot.status === 'done'
      && metadata.mergeReceipt?.merged === true
      && (verification === 'not-run' || verification === 'passed')
      && !metadata.mergeCleanedAt;
    if (!mergeNeeded && !cleanupNeeded) continue;
    const mergeKey = metadata.mergeIntent?.id ?? `merge:${snapshot.id}`;
    const mergeEffect = (snapshot.effects ?? []).find(effect => effect.idempotencyKey === mergeKey);
    const idempotencyKey = cleanupNeeded && (!mergeEffect || ['succeeded', 'failed', 'cancelled'].includes(mergeEffect.status))
      ? mergeCleanupIdempotencyKey(snapshot.id)
      : mergeKey;
    if ((snapshot.effects ?? []).some(effect => effect.idempotencyKey === idempotencyKey)) continue;
    try {
      await effects.enqueue(snapshot.id, { kind: 'merge', idempotencyKey, trigger: 'automatic' });
    } catch (error) {
      failed++;
      logger.warn('[MergeOnReviewPass] failed to backfill persistent merge effect', { wuId: snapshot.id, error: String(error) });
    }
  }
  const recovered = await effects.recover(context => performMergeEffect(wuService, fileStore, context), {
    include: (_snapshot, effect) => effect.kind === 'merge',
  });
  return { attempted: recovered.attempted + failed, failed: recovered.failed + failed };
}

// ── #157（T6）：analysis 原型单 reviewPassed 收尾 ──

export type PrototypeWorktreeCleanupOutcome =
  | { attempted: false; reason: 'not-analysis-prototype' }
  | { attempted: true; removed: boolean };

/**
 * #157（T6）：analysis 原型单评审通过后的 worktree 收尾——删 worktree 目录、
 * 保留 prototype/<wuId> 分支（复用合并收尾的 worktree 清理，跳过合并与删分支；
 * 原型分支是一次性代码的证据存档，永不合并）。
 * 数据防丢（与合并闸同口径）：worktree 有未提交改动（或 git status 失败）→ 不删，
 * 目录与分支都保留交人工；不置 blocked、不改状态（done 迁移已完成，仅记日志）。
 * best-effort：任何失败只记日志，不向调用方抛错。
 */
export async function cleanupPrototypeWorktreeOnReviewPass(
  wu: WorkUnitData,
): Promise<PrototypeWorktreeCleanupOutcome> {
  if (wu.type !== 'analysis') return { attempted: false, reason: 'not-analysis-prototype' };
  const worktree = currentWorktree(wu);
  const worktreePath = worktree.worktreePath;
  const baseRepo = worktree.worktreeBaseRepo;
  if (!worktreePath || !baseRepo) return { attempted: false, reason: 'not-analysis-prototype' };

  try {
    return await withExecutionRepo(baseRepo, async capabilityRepo => {
      const dirtyFiles = await listDirtyFiles(worktreePath, capabilityRepo);
      if (dirtyFiles === null || dirtyFiles.length > 0) {
        logger.warn('[MergeOnReviewPass] prototype worktree dirty at review-pass cleanup — kept for human', {
          wuId: wu.id, worktreePath, branch: worktree.worktreeBranch, dirtyCount: dirtyFiles?.length ?? -1,
        });
        return { attempted: true as const, removed: false };
      }
      await execTrustedAgentGitAsync(['-C', capabilityRepo, 'worktree', 'remove', '--force', '--', worktreePath], {
        cwd: capabilityRepo, timeout: GIT_OP_TIMEOUT_MS,
      });
      logger.info('[MergeOnReviewPass] prototype worktree removed (branch kept)', {
        wuId: wu.id, worktreePath, branch: worktree.worktreeBranch,
      });
      return { attempted: true as const, removed: true };
    });
  } catch (err) {
    logger.warn('[MergeOnReviewPass] prototype worktree remove failed (non-blocking)', {
      wuId: wu.id, worktreePath, error: String(err),
    });
    return { attempted: true, removed: false };
  }
}
