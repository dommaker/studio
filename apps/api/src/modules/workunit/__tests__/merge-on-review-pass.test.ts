// B3b-ii: 评审通过后自动合并（决策 D1/D3 后半）
// 真实 FileStore（tmpdir）+ 真实 WorkUnitService；git 调用（execSh/execFile）全部 mock。
// 覆盖：合并成功 / 冲突后 rebase 重试成功 / 重试仍冲突转人工（rebase 失败 & 二次 merge 失败）
//       / 防重（mergedAt 哨兵）/ 无 worktree 旁路 / reviewPassed 收口触发与旁路集成
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { eventBus, FileStore } from '@dommaker/studio-shared';
import { WorkUnitSnapshotConflictError } from '../persistence.js';
import { trustedAgentGitArgs } from '@dommaker/studio-shared/node';
import { WorkUnitService, waitForReviewPassSettled } from '../workunit-review.js';
import { ExecutionJournal } from '../execution-journal.js';
import { parseSnapshotMetadata } from '../run-partitions.js';
import type { WorkUnitMetadata } from '../workunit.types.js';
import type { WorkUnitData } from '../workunit-crud.js';
import { mergeWorktreeBranchOnReviewPass, recoverWorktreeMerges, cleanupPrototypeWorktreeOnReviewPass } from '../merge-on-review-pass.js';
import { EffectService } from '../effects.js';
import { getChannelConfigStore, getChannelMessageStore, getWorkUnitStore, initStore } from '../../../core/store.js';

const { mockExecSh, mockExecFile, mockHostExecFile, mockPrepareVerificationSandbox, mockPostWuSystemMessage, mockResolvePmoProjectId, mockResolvePmoBranch, mockSystemExecRun, mockLoadSingleSkill, mockDispatchMonitorAlerts } = vi.hoisted(() => ({
  mockExecSh: vi.fn(),
  mockExecFile: vi.fn(),
  mockHostExecFile: vi.fn(),
  mockPrepareVerificationSandbox: vi.fn(),
  mockPostWuSystemMessage: vi.fn(),
  mockResolvePmoProjectId: vi.fn(),
  mockResolvePmoBranch: vi.fn(),
  mockSystemExecRun: vi.fn(),
  mockLoadSingleSkill: vi.fn(),
  mockDispatchMonitorAlerts: vi.fn(),
}));

vi.mock('../../ops/index.js', () => ({
  dispatchMonitorAlerts: mockDispatchMonitorAlerts,
  registerAgentStateCleanupPort: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const orig = await importOriginal() as Record<string, unknown>;
  return { ...orig, execFile: mockExecFile };
});

vi.mock('@dommaker/studio-shared/node', async (importOriginal) => {
  const orig = await importOriginal() as Record<string, unknown>;
  return { ...orig, execFile: mockHostExecFile, execSh: mockExecSh, prepareVerificationSandbox: mockPrepareVerificationSandbox };
});

// 2026-08 归因统一：merge-on-review-pass 经 lazy import 的 resolvePmoProjectIdForWU 重解析
// 归属项目 id（不再读 metadata.pmoProjectId 缓存）；mock 按创建期戳 pmoId 解析
vi.mock('../../requirements/pmo-branch-resolver.js', () => ({
  resolvePmoProjectIdForWU: mockResolvePmoProjectId,
  resolvePmoBranchForWU: mockResolvePmoBranch,
}));

// LLM 解冲突：spawn 复用 system-executor 一次性会话（mock 掉真实 LLM 调用）
vi.mock('../../agents/system-executor.js', () => ({
  getSystemExecutor: () => ({ run: mockSystemExecRun }),
}));

// LLM 解冲突：skill 全文经 skillLoader.loadSingle 加载（mock 掉磁盘 seed 依赖；
// 全 mock 对齐 claim-skill-integration.test.ts 模式——本包无 src 别名，走 dist）
vi.mock('@dommaker/studio-skill', () => ({
  skillLoader: { loadSingle: mockLoadSingleSkill },
}));

// wu-messenger 间谍包装：真实发送保留（消息断言不受影响），另断言委托参数（milestone 等）
vi.mock('../wu-messenger.js', async (importOriginal) => {
  const orig = await importOriginal() as { postWuSystemMessage: (...args: unknown[]) => Promise<unknown> };
  mockPostWuSystemMessage.mockImplementation(orig.postWuSystemMessage);
  return { ...orig, postWuSystemMessage: mockPostWuSystemMessage };
});

let REPO: string;
let WT: string;
const BRANCH = 'task/wu-1';
const BASE = 'main';
const HEAD = 'deadbeefcafe1234567890';
const HUMAN_CONFIRMATION = {
  l3: { verdict: 'approved' as const, by: 'alice', at: '2026-11-08T00:00:00Z', kind: 'human-confirm' },
};
let currentCheckout = BASE;
let sourceCheckout: string | null = null;
let sourceCommonDir: string | null = null;

let tmpDir: string;
let fileStore: FileStore;
let wuService: WorkUnitService;
let previousGitRoots: string | undefined;
let previousWorktreesDir: string | undefined;

function worktreeMeta(extra?: Partial<WorkUnitMetadata>): WorkUnitMetadata {
  return {
    workspaceRoot: REPO,
    worktreePath: WT,
    worktreeBranch: BRANCH,
    worktreeBaseBranch: BASE,
    worktreeBaseRepo: REPO,
    ...extra,
  };
}

function writeAllChecks(): void {
  fs.writeFileSync(path.join(REPO, 'package.json'), JSON.stringify({ scripts: { test: 'vitest', typecheck: 'tsc', lint: 'eslint .' } }));
  fs.writeFileSync(path.join(REPO, 'pnpm-lock.yaml'), '');
}

async function createWu(metadata: WorkUnitMetadata, status = 'in_review', type = 'task'): Promise<WorkUnitData> {
  const created = await wuService.create({
    scope: '实现登录接口',
    type,
    channelId: 'ch-merge',
    status,
    metadata,
  });
  if (!metadata.pmoBranch || metadata.worktreeBranch !== BRANCH) return created;
  const normalized = { ...metadata, worktreeBranch: `task/${created.id}` };
  if (sourceCheckout === null) sourceCheckout = normalized.worktreeBranch!;
  await new ExecutionJournal().recordStepResult({
    wu: created,
    metadata,
    action: 'progress',
    result: { action: 'progress', summary: 'seed worktree', metadataUpdates: normalized },
    guardUpdates: {},
    freshnessUpdates: {},
    bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
  });
  return (await wuService.getById(created.id))!;
}

/** 默认 git mock：全部成功；rev-parse 返回固定 HEAD。失败场景由各用例 mockImplementation 覆盖 */
function mockGit(): void {
  mockExecSh.mockImplementation(async (cmd: string) => {
    if (cmd.includes('--git-common-dir')) return { stdout: `${REPO}/.git\n`, stderr: '' };
    if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { stdout: `${BASE}\n`, stderr: '' };
    if (cmd.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
    if (cmd.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
    return { stdout: '', stderr: '' };
  });
  // studio-agent 已改 execFile 参数数组；桥到本测试既有 execSh 场景表，保持合并行为断言聚焦。
  mockExecFile.mockImplementation((
    _cmd: string,
    args: string[],
    opts: { cwd: string; timeout: number },
    cb: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const gitArgs = args.slice(trustedAgentGitArgs([]).length);
    const commandCwd = gitArgs[0] === '-C' ? gitArgs[1] : opts.cwd;
    if (gitArgs.includes('--git-common-dir')) {
      return cb(null, `${commandCwd === WT && sourceCommonDir ? sourceCommonDir : `${REPO}/.git`}\n`, '');
    }
    if (gitArgs.includes('--abbrev-ref')) {
      return cb(null, `${commandCwd === WT && sourceCheckout ? sourceCheckout : currentCheckout}\n`, '');
    }
    if (gitArgs[0] === 'worktree' && gitArgs[1] === 'add') {
      const target = gitArgs.at(-2)!;
      fs.mkdirSync(target, { recursive: true });
      for (const file of ['package.json', 'pnpm-lock.yaml']) {
        if (fs.existsSync(path.join(REPO, file))) fs.copyFileSync(path.join(REPO, file), path.join(target, file));
      }
    }
    if (gitArgs.includes('worktree') && gitArgs.includes('remove') && gitArgs.at(-1)!.includes('conflict-resolution')) {
      fs.rmSync(gitArgs.at(-1)!, { recursive: true, force: true });
    }
    mockExecSh(`git ${gitArgs.join(' ')}`, { cwd: opts.cwd, timeoutMs: opts.timeout }).then(
      (result: { stdout: string; stderr: string }) => cb(null, result.stdout, result.stderr),
      (error: Error) => cb(error, '', ''),
    );
  });
}

function calledCommands(): string[] {
  return mockExecSh.mock.calls.map(c => c[0] as string);
}

async function studioMessages(wuId: string) {
  const messages = await getChannelMessageStore().queryMessages('ch-merge', { workUnitId: wuId });
  return messages.filter(m => m.authorType === 'agent' && m.agentName === 'Studio');
}

beforeEach(async () => {
  vi.clearAllMocks();
  currentCheckout = BASE;
  sourceCheckout = null;
  sourceCommonDir = null;
  mockHostExecFile.mockResolvedValue({ stdout: '', stderr: '' });
  mockPrepareVerificationSandbox.mockImplementation(async (opts: { command: string; env: NodeJS.ProcessEnv }) => ({
    command: opts.command, env: opts.env, dispose: vi.fn(),
  }));
  // 归属解析 mock 默认实现：按创建期戳 metadata.pmoId 解析（坏 JSON / 无戳 → null）
  mockResolvePmoProjectId.mockImplementation(async (wu: { metadata?: string | null }) => {
    try {
      return (JSON.parse(wu.metadata ?? '{}') as { pmoId?: string }).pmoId ?? null;
    } catch {
      return null;
    }
  });
  mockResolvePmoBranch.mockImplementation(async (wu: { metadata?: string | null }) => {
    try {
      const metadata = JSON.parse(wu.metadata ?? '{}') as WorkUnitMetadata;
      if (!metadata.pmoId || !metadata.pmoBranch) return null;
      return { projectId: metadata.pmoId, branch: metadata.pmoBranch, repo: metadata.worktreeBaseRepo ?? null };
    } catch {
      return null;
    }
  });
  // LLM 解冲突默认实现：skill 可用 + spawn 成功（是否"解完"由各用例的 diff-filter=U mock 决定）
  mockLoadSingleSkill.mockReturnValue({ id: 'resolving-merge-conflicts', name: 'resolving-merge-conflicts', prompt: 'SKILL 流程卡全文' });
  mockSystemExecRun.mockResolvedValue({ output: 'resolved; typecheck+test green', usage: undefined, durationMs: 1234 });
  previousGitRoots = process.env.PMO_GIT_REPO_ROOTS;
  previousWorktreesDir = process.env.WORKTREES_DIR;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-on-review-pass-'));
  process.env.PMO_GIT_REPO_ROOTS = tmpDir;
  process.env.WORKTREES_DIR = path.join(tmpDir, 'worktrees');
  REPO = path.join(tmpDir, 'repo');
  WT = path.join(tmpDir, 'worktrees', 'wu-x');
  fs.mkdirSync(REPO, { recursive: true });
  fs.mkdirSync(WT, { recursive: true });
  fileStore = initStore(tmpDir);
  wuService = new WorkUnitService(fileStore);
  await getChannelConfigStore().create({
    id: 'ch-merge',
    name: '#merge-test',
    type: 'rnd',
     defaultPath: null,
    discordChannelId: null,
    discordWebhookUrl: null,
    members: '[]',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  mockGit();
});

afterEach(() => {
  if (previousGitRoots === undefined) delete process.env.PMO_GIT_REPO_ROOTS;
  else process.env.PMO_GIT_REPO_ROOTS = previousGitRoots;
  if (previousWorktreesDir === undefined) delete process.env.WORKTREES_DIR;
  else process.env.WORKTREES_DIR = previousWorktreesDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('B3b-ii: 评审通过后自动合并', () => {
  it('Mandate 撤销后恢复 merge 在首个 Git 子进程前交回授权', async () => {
    const wu = await createWu(worktreeMeta({ workspaceRoot: REPO }));
    await wuService.revokeMandate(wu.id, { id: 'operator-1', type: 'Operator' }, '停止交付');

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore, { recovery: true });

    expect(outcome).toEqual({ attempted: false, reason: 'mandate-rejected' });
    expect(calledCommands()).toEqual([]);
    expect((await wuService.getById(wu.id))?.status).toBe('blocked');
  });

  it('queued merge Effect 撤销后恢复零 Git，并保留撤销 Receipt', async () => {
    const wu = await createWu(worktreeMeta());
    const effects = new EffectService(getWorkUnitStore(), { retryDelayMs: 0 });
    const queued = await effects.enqueue(wu.id, {
      kind: 'merge', idempotencyKey: `merge:${wu.id}`, trigger: 'automatic',
    });
    await wuService.revokeMandate(wu.id, { id: 'operator-1', type: 'Operator' }, '停止交付');

    const recovered = await recoverWorktreeMerges(wuService, fileStore);

    expect(recovered).toEqual({ attempted: 0, failed: 0 });
    expect(calledCommands()).toEqual([]);
    const updated = await wuService.getById(wu.id);
    expect(updated!.effects?.find(effect => effect.id === queued.id)).toEqual(expect.objectContaining({ status: 'cancelled' }));
    expect(updated!.effectReceipts?.filter(receipt => receipt.effectId === queued.id).at(-1)).toEqual(expect.objectContaining({
      outcome: 'cancelled', recovery: 'revocation',
    }));
  });

  it('仓库不在 Mandate 范围时 merge 零 Git 子进程并交回授权', async () => {
    const wu = await createWu(worktreeMeta({ workspaceRoot: '/repo/not-authorized' }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: false, reason: 'mandate-rejected' });
    expect(calledCommands()).toEqual([]);
    expect((await wuService.getById(wu.id))?.status).toBe('blocked');
  });

  it('锁内 fresh 腿与已加锁腿不一致时拒绝，不用旧授权覆盖新目标', async () => {
    const wu = await createWu(worktreeMeta());
    await wuService.authorizeMandate(wu.id, { id: 'operator-1', type: 'Operator' }, {
      repositories: [{ repo: REPO, leg: BASE }, { repo: REPO, leg: 'pmo/other' }],
    });
    await new ExecutionJournal().recordStepResult({
      wu, metadata: worktreeMeta(), action: 'progress',
      result: { action: 'progress', summary: 'switch leg', metadataUpdates: { pmoBranch: 'pmo/other' } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: false, reason: 'mandate-rejected' });
    expect(calledCommands()).toEqual([]);
  });

  it('数据防丢闸：worktree 有未提交改动 → 不合并不强删，WU blocked + 频道列清单转人工', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('status --porcelain')) return { stdout: ' M README.md\n?? .studio/AGENTS.generated.md\n', stderr: '' };
      if (cmd.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({
      attempted: true, merged: false,
      conflictFiles: ['M README.md', '?? .studio/AGENTS.generated.md'],
      reason: 'uncommitted-changes',
    });
    const cmds = calledCommands();
    // 绝不合并、绝不强删 worktree、不删分支
    expect(cmds.some(c => c.includes('merge --no-ff'))).toBe(false);
    expect(cmds.some(c => c.includes('worktree remove'))).toBe(false);
    expect(cmds.some(c => c.includes('branch -d'))).toBe(false);

    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('blocked');
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeConflict).toBe(true);
    expect(meta.mergedAt).toBeUndefined();

    const msgs = await studioMessages(wu.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toContain('未提交改动');
    expect(msgs[0].content).toContain('README.md');
    // 2026-07 PMO-flow UX（§6-3）：blocked 转人工 → 以里程碑消息委托 wu-messenger
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: wu.id }),
      expect.stringContaining('未提交改动'),
      expect.objectContaining({ milestone: true, fileStore }),
    );
  });

  it('数据防丢闸：git status 调用失败按有改动处理（宁可转人工不丢数据）', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('status --porcelain')) throw new Error('worktree gone');
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.attempted).toBe(true);
    expect(outcome.merged).toBe(false);
    expect(calledCommands().some(c => c.includes('worktree remove'))).toBe(false);
    expect((await wuService.getById(wu.id))!.status).toBe('blocked');
  });

  it('危险 worktree/base/PMO 分支在 status/rev-parse/merge 前零子进程拒绝', async () => {
    const scenarios: Array<Partial<WorkUnitMetadata>> = [
      ...['feature";id', 'feature$(id)', 'feature`id`', 'feature;id', 'feature\nid', '--upload-pack=id'].map(worktreeBranch => ({ worktreeBranch })),
      { worktreeBaseBranch: '--upload-pack=id' },
      { pmoBranch: 'feature$(id)', pmoId: 'proj-1' },
    ];
    for (const metadata of scenarios) {
      const wu = await createWu(worktreeMeta(metadata));
      const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);
      expect(outcome).toMatchObject({ attempted: true, merged: false, reason: 'conflict' });
      expect(mockExecSh).not.toHaveBeenCalled();
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(mockSystemExecRun).not.toHaveBeenCalled();
    }
  });

  it('PMO-b：落档 pmoBranch → 合到 PMO 分支的集成交合（不动 baseRepo checkout）', async () => {
    currentCheckout = 'PMO-11';
    fs.mkdirSync(path.join(tmpDir, 'worktrees', 'pmo-proj-1'), { recursive: true });
    // 2026-08 归因统一：项目 id 不再读 pmoProjectId 缓存，由创建期戳 pmoId 经 resolver 重解析
    const wu = await createWu(worktreeMeta({ pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
    const cmds = calledCommands();
    // 集成分支确保（rev-parse verify / branch）与交合 worktree add
    expect(cmds.some(c => c.includes('rev-parse --verify') && c.includes('PMO-11'))).toBe(true);
    expect(cmds.some(c => c.includes('worktree add') && c.includes('pmo-proj-1') && c.includes('PMO-11'))).toBe(true);
    // merge 落在集成交合，而非 baseRepo
    const mergeCmd = cmds.find(c => c.includes('merge --no-ff'));
    expect(mergeCmd).toBeDefined();
    expect(mergeCmd).toContain('pmo-proj-1');
    expect(mergeCmd).not.toContain(`git -C '${REPO}'`);
    expect(mockExecFile).toHaveBeenCalledWith(
      'git',
      [...trustedAgentGitArgs([]), '-C', expect.stringContaining('pmo-proj-1'), 'merge', '--no-ff', '-m', `merge: ${wu.id} 实现登录接口`, '--', `task/${wu.id}`],
      expect.objectContaining({ cwd: expect.stringContaining('pmo-proj-1') }), expect.any(Function),
    );
    // mergeCommit 读集成交合 HEAD
    expect(cmds.some(c => c.includes('rev-parse HEAD') && c.includes('pmo-proj-1'))).toBe(true);
    // 频道通知说 PMO 分支
    const msgs = await studioMessages(wu.id);
    expect(msgs.some(m => m.content.includes('已合并到 PMO-11'))).toBe(true);
  });

  it('最后一个 PMO 任务清理后删除集成交合目录并保留需求分支', async () => {
    currentCheckout = 'PMO-11';
    writeAllChecks();
    const wu = await createWu(worktreeMeta({
      pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION,
    }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toMatchObject({ merged: true });
    const commands = calledCommands();
    expect(commands.some(command => command.includes('worktree remove') && command.includes('pmo-proj-1'))).toBe(true);
    expect(commands.some(command => command.includes('branch -d') && command.includes('PMO-11'))).toBe(false);
    const metadata = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(metadata.mergeCleanedAt).toEqual(expect.any(String));
  });

  it('集成交合删除失败后恢复只续清理，不重复 merge', async () => {
    currentCheckout = 'PMO-11';
    writeAllChecks();
    mockExecSh.mockImplementation(async (command: string) => {
      if (command.includes('worktree remove') && command.includes('pmo-proj-1')) throw new Error('integration busy');
      if (command.includes('--git-common-dir')) return { stdout: `${REPO}/.git\n`, stderr: '' };
      if (command.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
      if (command.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta({
      pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION,
    }));

    await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);
    const pending = await wuService.getById(wu.id);
    expect(pending!.status).toBe('done');
    expect((JSON.parse(pending!.metadata!) as WorkUnitMetadata).mergeCleanedAt).toBeUndefined();

    mockGit();
    const recovered = await recoverWorktreeMerges(wuService, fileStore);

    expect(recovered.failed).toBe(0);
    const metadata = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(metadata.mergeCleanedAt).toEqual(expect.any(String));
    expect(calledCommands().filter(command => command.includes('merge --no-ff'))).toHaveLength(1);
  });

  it('同腿两个任务只有最后清理者删除集成交合目录', async () => {
    currentCheckout = 'PMO-11';
    writeAllChecks();
    const first = await createWu(worktreeMeta({
      pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION,
    }));
    const second = await createWu(worktreeMeta({
      pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION,
    }));

    sourceCheckout = `task/${first.id}`;
    await mergeWorktreeBranchOnReviewPass(wuService, first, fileStore);
    expect(calledCommands().some(command => command.includes('worktree remove') && command.includes('pmo-proj-1'))).toBe(false);
    expect((JSON.parse((await wuService.getById(first.id))!.metadata!) as WorkUnitMetadata).mergeCleanedAt).toEqual(expect.any(String));

    sourceCheckout = `task/${second.id}`;
    await mergeWorktreeBranchOnReviewPass(wuService, second, fileStore);
    expect(calledCommands().some(command => command.includes('worktree remove') && command.includes('pmo-proj-1'))).toBe(true);
    expect(calledCommands().filter(command => command.includes('merge --no-ff'))).toHaveLength(2);
  });

  it('另一个 PMO 的未完成任务不阻断清理，其 worktree 和分支不被触碰', async () => {
    currentCheckout = 'PMO-11';
    writeAllChecks();
    const otherWorktree = path.join(tmpDir, 'worktrees', 'wu-other');
    fs.mkdirSync(otherWorktree, { recursive: true });
    const other = await createWu(worktreeMeta({
      pmoBranch: 'PMO-other', pmoId: 'proj-other', worktreePath: otherWorktree, worktreeBranch: 'task/other',
    }));
    const current = await createWu(worktreeMeta({
      pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION,
    }));

    sourceCheckout = `task/${current.id}`;
    await mergeWorktreeBranchOnReviewPass(wuService, current, fileStore);

    expect((await wuService.getById(current.id))!.status).toBe('done');
    expect((await wuService.getById(other.id))!.status).toBe('in_review');
    expect(calledCommands().some(command => command.includes('merge --no-ff') && command.includes('task/other'))).toBe(false);
    expect(calledCommands().some(command => command.includes('worktree remove') && command.includes(otherWorktree))).toBe(false);
    expect(calledCommands().some(command => command.includes('branch -D') && command.includes('task/other'))).toBe(false);
    expect(calledCommands().some(command => command.includes('worktree remove') && command.includes('pmo-proj-1'))).toBe(true);
  });

  it('PMO-b：集成交合准备失败 → 转人工（不静默回落错误目标）', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('worktree add') && cmd.includes('pmo-proj-1')) {
        throw new Error('PMO-11 is already checked out at /elsewhere');
      }
      if (cmd.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta({ pmoBranch: 'PMO-11', pmoId: 'proj-1' }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.attempted).toBe(true);
    expect(outcome.merged).toBe(false);
    // 未执行 merge；WU blocked 转人工
    expect(calledCommands().some(c => c.includes('merge --no-ff'))).toBe(false);
    expect((await wuService.getById(wu.id))!.status).toBe('blocked');
    const msgs = await studioMessages(wu.id);
    const humanMsg = msgs.find(m => m.content.includes('PMO 集成分支') && m.content.includes('转人工'));
    expect(humanMsg).toBeDefined();
    // 2026-07 PMO-flow UX（§6-3）：转人工 → 以里程碑消息委托 wu-messenger
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: wu.id }),
      expect.stringContaining('PMO 集成分支'),
      expect.objectContaining({ milestone: true, fileStore }),
    );
  });

  it('PMO-b：pmoBranch 落档但归属项目解析不出 → 转人工（不静默回落错误目标）', async () => {
    // 无任何创建期戳（pmoId/reqId 均缺）→ resolver 返回 null
    const wu = await createWu(worktreeMeta({ pmoBranch: 'PMO-11' }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: [], reason: 'conflict' });
    // 未执行 merge、未建集成交合；WU blocked 转人工
    const cmds = calledCommands();
    expect(cmds.some(c => c.includes('merge --no-ff'))).toBe(false);
    expect(cmds.some(c => c.includes('worktree add'))).toBe(false);
    expect((await wuService.getById(wu.id))!.status).toBe('blocked');
    const msgs = await studioMessages(wu.id);
    expect(msgs.some(m => m.content.includes('归属项目解析失败') && m.content.includes('转人工'))).toBe(true);
  });

  it('PMO 当前需求分支与任务陈旧记录不一致时零 merge', async () => {
    mockResolvePmoBranch.mockResolvedValue({ projectId: 'proj-1', branch: 'PMO-current', repo: REPO });
    const wu = await createWu(worktreeMeta({
      pmoId: 'proj-1', pmoBranch: 'PMO-stale', worktreeBaseBranch: 'PMO-stale',
    }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: [], reason: 'conflict' });
    expect(calledCommands().some(command => command.includes('merge --no-ff'))).toBe(false);
    expect((await wuService.getById(wu.id))!.status).toBe('blocked');
  });

  it('恢复时已有回执目标不等于当前 PMO 需求分支，零 merge 且不得完成', async () => {
    const wu = await createWu(worktreeMeta({
      pmoId: 'proj-1', pmoBranch: 'PMO-11', mergedAt: new Date().toISOString(), mergeCommit: HEAD,
      mergeReceipt: {
        id: 'merge:wrong-target', merged: true, mergedAt: new Date().toISOString(), mergeCommit: HEAD,
        targetBranch: 'PMO-other', verification: { status: 'not-run', ran: [] },
      },
    }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore, { recovery: true });

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: [], reason: 'conflict' });
    expect(calledCommands().some(command => command.includes('merge --no-ff'))).toBe(false);
    expect((await wuService.getById(wu.id))!.status).toBe('blocked');
  });

  it('PMO 任务 worktree 实际检出分支与记录不一致时零 merge', async () => {
    currentCheckout = 'PMO-11';
    sourceCheckout = 'task/another-wu';
    const wu = await createWu(worktreeMeta({
      pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION,
    }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: [], reason: 'conflict' });
    expect(calledCommands().some(command => command.includes('merge --no-ff'))).toBe(false);
    expect((await wuService.getById(wu.id))!.status).toBe('blocked');
  });

  it('#701 非 PMO 当前 checkout 不等于记录 baseBranch → 不合并且保留现场转人工', async () => {
    currentCheckout = 'feature/wip';
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: [], reason: 'conflict' });
    const cmds = calledCommands();
    expect(cmds.some(c => c.includes('merge --no-ff'))).toBe(false);
    expect(cmds.some(c => c.includes('rebase'))).toBe(false);
    expect(cmds.some(c => c.includes('worktree remove'))).toBe(false);
    expect(cmds.some(c => c.includes('branch -d'))).toBe(false);
    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('blocked');
    expect((JSON.parse(updated!.metadata!) as WorkUnitMetadata).mergedAt).toBeUndefined();
    expect((await studioMessages(wu.id)).some(m => m.content.includes('main') && m.content.includes('feature/wip'))).toBe(true);
  });

  it('合并成功：验证通过时记 receipt → 清理 worktree+分支 → 频道通知', async () => {
    writeAllChecks();
    const wu = await createWu(worktreeMeta({ attestations: HUMAN_CONFIRMATION }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
    const cmds = calledCommands();
    const mergeCmd = cmds.find(c => c.includes('merge --no-ff'));
    expect(mergeCmd).toBeDefined();
    expect(mergeCmd).toMatch(/-C \/proc\/\d+\/fd\/\d+ /);
    expect(mergeCmd).toContain(BRANCH);
    expect(mergeCmd).toContain(`-m merge: ${wu.id}`);
    // 无冲突 → 不走 rebase / abort
    expect(cmds.some(c => c.includes('rebase'))).toBe(false);
    expect(cmds.some(c => c.includes('merge --abort'))).toBe(false);
    // 清理：先 worktree remove，再 branch -d
    expect(cmds.some(c => c.includes('worktree remove --force') && c.includes(WT))).toBe(true);
    expect(cmds.some(c => c.includes('branch -d') && c.includes(BRANCH))).toBe(true);

    const updated = await wuService.getById(wu.id);
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeDefined();
    expect(meta.mergeCommit).toBe(HEAD);

    const msgs = await studioMessages(wu.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toContain(`已合并到 ${BASE}`);
    expect(msgs[0].content).toContain(HEAD.slice(0, 7));
    // 2026-07 PMO-flow UX §10：合并成功 → 以里程碑消息委托 wu-messenger
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: wu.id }),
      expect.stringContaining(`已合并到 ${BASE}`),
      expect.objectContaining({ milestone: true, fileStore }),
    );
  });

  const SOURCE_HEAD = 'a'.repeat(40);
  const TARGET_HEAD = 'b'.repeat(40);
  const PROPOSAL_HEAD = 'c'.repeat(40);
  const AUTO_TREE = 'd'.repeat(40);
  const PROPOSAL_TREE = 'e'.repeat(40);

  function mockConflictProposalGit(options: {
    conflictFiles?: string[];
    llmLeavesConflicts?: boolean;
    llmLeavesDirty?: boolean;
    proposalParents?: string;
    changedPaths?: string[];
    targetAdvancesDuringLlm?: boolean;
    sourceChangesDuringLlm?: boolean;
    llmResult?: { output: string; durationMs: number };
    proposalFileContent?: string;
  } = {}): { conflictPath: () => string | null } {
    const conflicts = options.conflictFiles ?? ['src/a.ts'];
    let llmCalled = false;
    let conflictPath: string | null = null;
    let targetHead = TARGET_HEAD;
    let sourceHead = SOURCE_HEAD;
    mockSystemExecRun.mockImplementation(async (_prompt: string, opts: { cwd: string }) => {
      llmCalled = true;
      if (opts.cwd !== conflictPath) throw new Error('LLM must run in disposable conflict worktree');
      if (options.targetAdvancesDuringLlm) targetHead = 'f'.repeat(40);
      if (options.sourceChangesDuringLlm) sourceHead = '0'.repeat(40);
      return { output: options.llmResult?.output ?? 'resolved', usage: undefined, durationMs: options.llmResult?.durationMs ?? 100 };
    });
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('--git-common-dir')) return { stdout: `${REPO}/.git\n`, stderr: '' };
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { stdout: `${BASE}\n`, stderr: '' };
      if (cmd.includes(`rev-parse refs/heads/${BASE}`)) return { stdout: `${targetHead}\n`, stderr: '' };
      if (cmd.includes('rev-parse refs/heads/task/')) return { stdout: `${sourceHead}\n`, stderr: '' };
      if (cmd.includes('rev-parse HEAD')) {
        if (conflictPath && cmd.includes(`-C ${conflictPath}`)) return { stdout: `${llmCalled ? PROPOSAL_HEAD : SOURCE_HEAD}\n`, stderr: '' };
        return { stdout: `${llmCalled ? targetHead : HEAD}\n`, stderr: '' };
      }
      if (cmd.includes('worktree add')) {
        conflictPath = cmd.split(' ').find(part => part.includes('conflict-resolution')) ?? null;
        if (conflictPath) fs.mkdirSync(conflictPath, { recursive: true });
        return { stdout: '', stderr: '' };
      }
      if (cmd.includes(' rebase -- ')) throw new Error('rebase conflict');
      if (cmd.includes('merge --no-ff --no-commit')) throw new Error('CONFLICT: content');
      if (cmd.includes('merge --no-ff')) {
        if (conflictPath && cmd.includes(`-C ${conflictPath}`)) return { stdout: '', stderr: '' };
        if (!llmCalled) throw new Error('CONFLICT: content');
        targetHead = HEAD;
        return { stdout: '', stderr: '' };
      }
      if (cmd.includes('diff --name-only --diff-filter=U')) {
        return { stdout: llmCalled && !options.llmLeavesConflicts ? '' : `${conflicts.join('\n')}\n`, stderr: '' };
      }
      if (cmd.includes('status --porcelain')) {
        return { stdout: conflictPath && cmd.includes(`-C ${conflictPath}`) && llmCalled && options.llmLeavesDirty ? ' M src/a.ts\n' : '', stderr: '' };
      }
      if (cmd.includes('rev-parse --git-path')) return { stdout: path.join(REPO, '.git', 'nonexistent'), stderr: '' };
      if (cmd.includes('log -1 --format=%P')) {
        return { stdout: `${options.proposalParents ?? `${SOURCE_HEAD} ${TARGET_HEAD}`}\n`, stderr: '' };
      }
      if (cmd.includes('merge-tree --write-tree')) return { stdout: `${AUTO_TREE}\n`, stderr: '' };
      if (cmd.includes('rev-parse') && cmd.includes('^{tree}')) return { stdout: `${PROPOSAL_TREE}\n`, stderr: '' };
      if (cmd.includes('diff --name-only')) return { stdout: `${(options.changedPaths ?? conflicts).join('\n')}\n`, stderr: '' };
      if (cmd.includes(`show ${PROPOSAL_HEAD}:`)) return { stdout: options.proposalFileContent ?? 'resolved\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    return { conflictPath: () => conflictPath };
  }

  it('冲突成功解决：真实目标 abort 后由一次性工作区交 LLM 提案，Delivery 重新取锁核验并执行最终 merge', async () => {
    const scene = mockConflictProposalGit({
      conflictFiles: ['src/a.ts', 'src/b.ts'],
      llmResult: { output: 'resolved src/a.ts src/b.ts; green', durationMs: 5678 },
    });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
    const disposablePath = scene.conflictPath()!;
    expect(disposablePath).toContain(`conflict-resolution/${wu.id}-`);
    expect(mockLoadSingleSkill).toHaveBeenCalledWith('resolving-merge-conflicts');
    expect(mockSystemExecRun).toHaveBeenCalledTimes(1);
    const [prompt, spawnOpts] = mockSystemExecRun.mock.calls[0] as [string, Record<string, unknown>];
    expect(spawnOpts).toEqual(expect.objectContaining({
      cwd: disposablePath,
      systemPrompt: 'SKILL 流程卡全文',
      eventSource: 'merge-conflict-resolution',
      sandboxProfile: 'conflict-resolution',
    }));
    expect(prompt).toContain(`cwd: ${disposablePath}`);
    expect(prompt).toContain(`目标提交 ${TARGET_HEAD}`);
    expect(prompt).toContain(`来源提交 ${SOURCE_HEAD}`);
    expect(prompt).not.toContain(WT);

    const cmds = calledCommands();
    expect(cmds.some(c => c.includes(`git -C ${disposablePath} merge --no-ff --no-commit`))).toBe(true);
    expect(cmds.some(c => c.includes(`merge --no-ff -m merge: ${wu.id} 实现登录接口 -- ${PROPOSAL_HEAD}`))).toBe(true);
    expect(cmds.some(c => c.includes('worktree remove') && c.includes(disposablePath))).toBe(true);
    expect(cmds.some(c => c.includes(`rebase -- ${BASE}`))).toBe(false);
    expect(fs.existsSync(disposablePath)).toBe(false);

    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeResolution).toEqual(expect.objectContaining({
      ok: true, state: 'merge', cwd: disposablePath, durationMs: 5678,
      conflictFiles: ['src/a.ts', 'src/b.ts'], proposalCommit: PROPOSAL_HEAD,
      expectedTargetHead: TARGET_HEAD, expectedSourceHead: SOURCE_HEAD,
    }));
    expect(meta.mergeResolution!.summary).toContain('resolved src/a.ts');
  });

  it('冲突兜底转人工（LLM 解后仍有残留冲突）：不执行最终 merge，清理一次性工作区并保留任务 worktree/分支', async () => {
    const scene = mockConflictProposalGit({ conflictFiles: ['src/a.ts', 'src/b.ts'], llmLeavesConflicts: true });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: ['src/a.ts', 'src/b.ts'], reason: 'conflict' });
    expect(mockSystemExecRun).toHaveBeenCalledTimes(1);
    expect(mockSystemExecRun.mock.calls[0][1]).toEqual(expect.objectContaining({
      cwd: scene.conflictPath(), eventSource: 'merge-conflict-resolution', sandboxProfile: 'conflict-resolution',
    }));
    const cmds = calledCommands();
    expect(cmds.some(c => c.includes(`-- ${PROPOSAL_HEAD}`))).toBe(false);
    expect(cmds.some(c => c.includes('worktree remove') && c.includes(scene.conflictPath()!))).toBe(true);
    expect(cmds.some(c => c.includes('worktree remove') && c.includes(WT))).toBe(false);
    expect(cmds.some(c => c.includes('branch -d'))).toBe(false);

    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeUndefined();
    expect(meta.mergeResolution).toEqual(expect.objectContaining({ ok: false, state: 'merge', cwd: scene.conflictPath() }));
    expect(meta.mergeResolution!.error).toContain('仍有 2 个未解决冲突文件');
    expect((await studioMessages(wu.id))[0].content).toContain('转人工');
  });

  it('冲突提案改动了非冲突文件 → 拒绝并转人工', async () => {
    mockConflictProposalGit({ conflictFiles: ['src/a.ts'], changedPaths: ['src/a.ts', 'src/unrelated.ts'] });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.merged).toBe(false);
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeUndefined();
    expect(meta.mergeResolution!.error).toContain('非冲突文件');
    expect((await wuService.getById(wu.id))!.status).toBe('blocked');
  });

  it.each([
    ['普通冲突块', '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> task\n'],
    ['diff3 冲突块', '<<<<<<< HEAD\nours\n||||||| base\nbase\n=======\ntheirs\n>>>>>>> task\n'],
    ['未闭合起始标记', '<<<<<<< HEAD\nours\n'],
  ])('冲突提案残留冲突标记（%s）→ 拒绝并转人工', async (_label, content) => {
    mockConflictProposalGit({ proposalFileContent: content });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.merged).toBe(false);
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeResolution!.error).toContain('仍残留冲突标记');
  });

  it('冲突提案含合法 Markdown Setext 标题下划线 → 不误判为冲突标记', async () => {
    mockConflictProposalGit({ proposalFileContent: '# Title\n=======\n\nBody\n---\n' });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
  });

  it('冲突提案父提交与预期来源/目标 HEAD 不符 → 拒绝并转人工', async () => {
    mockConflictProposalGit({ proposalParents: `${SOURCE_HEAD} ${'9'.repeat(40)}` });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.merged).toBe(false);
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeUndefined();
    expect(meta.mergeResolution!.error).toContain('父提交与本次预期来源/目标 HEAD 不一致');
  });

  it('LLM 返回前目标分支已前进 → fail-closed，不冒认后续 HEAD', async () => {
    mockConflictProposalGit({ targetAdvancesDuringLlm: true });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.merged).toBe(false);
    const updated = await wuService.getById(wu.id);
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(updated!.status).toBe('blocked');
    expect(meta.mergedAt).toBeUndefined();
    expect(meta.blockReason).toContain('merge-target-advanced');
    expect(calledCommands().some(c => c.includes(`-- ${PROPOSAL_HEAD}`))).toBe(false);
  });

  it('LLM 返回前来源分支已变化 → fail-closed，不采用旧提案', async () => {
    mockConflictProposalGit({ sourceChangesDuringLlm: true });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.merged).toBe(false);
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeUndefined();
    expect(meta.blockReason).toContain('merge-source-changed');
  });

  it('陈旧提案属主 pid 存活但启动时间不符（pid 复用）时不误判为在途，直接重建恢复', async () => {
    const scene = mockConflictProposalGit();
    const wu = await createWu(worktreeMeta());
    await wuService.recordMergeProgress(wu.id, {
      id: `merge:${wu.id}`, state: 'running', requestedAt: new Date().toISOString(),
      sourceBranch: BRANCH, targetBranch: BASE,
    });
    const staleDir = path.join(process.env.WORKTREES_DIR!, 'conflict-resolution', `${wu.id}-stale`);
    fs.mkdirSync(staleDir, { recursive: true });
    await wuService.recordMergeResolution(wu.id, {
      attemptedAt: new Date().toISOString(),
      ok: false,
      state: 'merge',
      cwd: staleDir,
      conflictFiles: ['src/a.ts'],
      durationMs: 0,
      intentId: `merge:${wu.id}`,
      expectedTargetHead: TARGET_HEAD,
      expectedSourceHead: SOURCE_HEAD,
      ownerPid: process.pid,
      ownerStartedAt: '2000-01-01T00:00:00.000Z',
    });
    mockSystemExecRun.mockClear();

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, (await wuService.getById(wu.id))!, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
    expect(mockSystemExecRun).toHaveBeenCalledTimes(1);
    expect(mockSystemExecRun.mock.calls[0][1].cwd).not.toBe(staleDir);
    expect(scene.conflictPath()).not.toBe(staleDir);
  });

  it('LLM 仅清掉冲突文件但未提交（工作区有未提交杂质）→ 不记 merged，回退人工', async () => {
    mockConflictProposalGit({ llmLeavesDirty: true });
    const wu = await createWu(worktreeMeta({ worktreePath: undefined }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.merged).toBe(false);
    const updated = await wuService.getById(wu.id);
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(updated!.status).toBe('blocked');
    expect(meta.mergedAt).toBeUndefined();
    expect(meta.mergeResolution).toEqual(expect.objectContaining({ ok: false }));
    expect(meta.mergeResolution!.error).toContain('未提交改动');
  });

  it('LLM 解冲突失败/超时 → 回退现有 abort + blockForMergeFailure 转人工（兜底不变）', async () => {
    mockConflictProposalGit();
    mockSystemExecRun.mockRejectedValue(new Error('LLM session timeout'));
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: ['src/a.ts'], reason: 'conflict' });
    expect(calledCommands().some(c => c.includes('worktree remove') && c.includes(WT))).toBe(false);
    expect(calledCommands().some(c => c.includes('branch -d'))).toBe(false);

    const updated = await wuService.getById(wu.id);
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(updated!.status).toBe('blocked');
    expect(meta.mergeConflict).toBe(true);
    expect(meta.mergedAt).toBeUndefined();
    expect(meta.mergeResolution).toEqual(expect.objectContaining({ ok: false, state: 'merge' }));
    expect(meta.mergeResolution!.error).toContain('LLM session timeout');
    expect((await studioMessages(wu.id)).some(m => m.content.includes('转人工'))).toBe(true);
  });

  it('skill 不可用 → 不 spawn LLM，直接回退 abort + 转人工', async () => {
    mockLoadSingleSkill.mockReturnValue(null);
    mockConflictProposalGit();
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.merged).toBe(false);
    expect(mockSystemExecRun).not.toHaveBeenCalled();
    expect(calledCommands().some(c => c.includes('merge --abort'))).toBe(true);
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeResolution!.ok).toBe(false);
    expect(meta.mergeResolution!.error).toContain('resolving-merge-conflicts 不可用');
    expect((await wuService.getById(wu.id))!.status).toBe('blocked');
  });

  it('合并后 verify 红 → blocked 且保留 merged receipt/commit，不伪装冲突或未合并', async () => {
    writeAllChecks();
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd === 'pnpm exec tsc --noEmit') throw Object.assign(new Error('exit 1'), { code: 1, stderr: 'TS2322: type mismatch in merged code' });
      if (cmd.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: [], reason: 'merge-verify-failed' });
    const cmds = calledCommands();
    // merge 成功 + verify 在合并目标目录跑过；红 → 不删 worktree、不删分支
    expect(cmds.some(c => c.includes('merge --no-ff'))).toBe(true);
    expect(mockExecSh).toHaveBeenCalledWith('pnpm exec tsc --noEmit', expect.objectContaining({ cwd: expect.stringMatching(/^\/proc\/\d+\/fd\/\d+$/) }));
    expect(cmds.some(c => c.includes('worktree remove'))).toBe(false);
    expect(cmds.some(c => c.includes('branch -d'))).toBe(false);
    // 无冲突 → 不走 LLM 解冲突
    expect(mockSystemExecRun).not.toHaveBeenCalled();

    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('blocked');
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeDefined();
    expect(meta.mergeCommit).toBe(HEAD);
    expect(meta.mergeConflict).toBeUndefined();
    expect(meta.mergeReceipt).toEqual(expect.objectContaining({
      merged: true,
      mergeCommit: HEAD,
      verification: expect.objectContaining({ status: 'failed' }),
    }));
    expect(meta.blockReason).toContain('merge-verify-failed');
    expect(meta.blockReason).toContain('typecheck');

    const msgs = await studioMessages(wu.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toContain('合并后验证失败');
    expect(msgs[0].content).toContain('TS2322');
  });

  it('合并后 rev-parse HEAD 失败：保留 merged 事实但无有效 receipt，不接受不清理', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('rev-parse HEAD')) throw new Error('cannot read HEAD');
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta({ attestations: HUMAN_CONFIRMATION }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: false, conflictFiles: [], reason: 'conflict' });
    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('blocked');
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeReceipt).toEqual(expect.objectContaining({
      merged: true,
      verification: { status: 'not-run', ran: [] },
    }));
    expect(meta.mergeReceipt!.mergeCommit).toBeUndefined();
    expect(calledCommands().some(c => c.includes('worktree remove'))).toBe(false);
    expect(calledCommands().some(c => c.includes('branch -d'))).toBe(false);
  });

  it('合并后 verify：无冲突直合也重跑（合并目标目录），全绿 → merged', async () => {
    writeAllChecks();
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
    // verify 固定 argv 在合并目标目录（非 worktree）依次跑过
    expect(mockExecSh).toHaveBeenCalledWith('pnpm exec vitest run', expect.objectContaining({ cwd: expect.stringMatching(/^\/proc\/\d+\/fd\/\d+$/) }));
    expect(mockExecSh).toHaveBeenCalledWith('pnpm exec tsc --noEmit', expect.objectContaining({ cwd: expect.stringMatching(/^\/proc\/\d+\/fd\/\d+$/) }));
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeDefined();
  });

  it('合并后目标目录缺默认要求脚本（not_run）→ 不记 passed，保持 in_review，人工 L3 也不能豁免缺失检查', async () => {
    fs.writeFileSync(path.join(REPO, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
    const wu = await createWu(worktreeMeta({ attestations: HUMAN_CONFIRMATION }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeReceipt?.verification.status).toBe('not-run');
    expect(meta.mergeReceipt?.verification.ran).toEqual(['test']);
    expect(meta.mergeCommit).toBe(HEAD);
    expect((await wuService.getById(wu.id))!.status).toBe('in_review');
    const confirmed = await wuService.reviewPassed(wu.id, { kind: 'human-confirm', by: 'alice' });
    expect(confirmed.status).not.toBe('done');
  });

  it('合并后目标目录坏 package.json（unavailable）→ 保持 in_review；人工 L3 接受且不改写原始状态与 mergeCommit', async () => {
    fs.writeFileSync(path.join(REPO, 'package.json'), '{broken');
    const wu = await createWu(worktreeMeta());

    await wuService.reviewPassed(wu.id, { kind: 'agent-review', by: 'reviewer-1' });
    await waitForReviewPassSettled();

    const waiting = await wuService.getById(wu.id);
    expect(waiting!.status).toBe('in_review');
    const waitingMeta = JSON.parse(waiting!.metadata!) as WorkUnitMetadata;
    expect(waitingMeta.mergeReceipt?.verification.status).toBe('unavailable');
    expect(waitingMeta.mergeReceipt?.mergeCommit).toBe(HEAD);

    const confirmed = await wuService.reviewPassed(wu.id, { kind: 'human-confirm', by: 'alice' });
    expect(confirmed.status).toBe('done');
    await waitForReviewPassSettled();
    const finalMeta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(finalMeta.mergeReceipt?.verification.status).toBe('unavailable');
    expect(finalMeta.mergeReceipt?.mergeCommit).toBe(HEAD);
    expect(finalMeta.mergeReceipt?.targetBranch).toBe(BASE);
  });

  it('合并后混合 missing + unavailable → 回执落明细，人工 L3 也不能豁免缺失检查', async () => {
    fs.writeFileSync(path.join(REPO, 'package.json'), JSON.stringify({ scripts: { test: 'vitest', typecheck: 'tsc' } }));
    mockPrepareVerificationSandbox.mockRejectedValueOnce(new Error('bwrap missing'));
    const wu = await createWu(worktreeMeta());

    await wuService.reviewPassed(wu.id, { kind: 'agent-review', by: 'reviewer-1' });
    await waitForReviewPassSettled();

    const waiting = (await wuService.getById(wu.id))!;
    expect(waiting.status).toBe('in_review');
    const receipt = (JSON.parse(waiting.metadata!) as WorkUnitMetadata).mergeReceipt!;
    expect(receipt.verification).toMatchObject({
      status: 'unavailable',
      ran: [],
      missing: ['typecheck', 'lint'],
      unavailable: ['test'],
    });
    expect(typeof receipt.verification.reason).toBe('string');

    const confirmed = await wuService.reviewPassed(wu.id, { kind: 'human-confirm', by: 'alice' });
    expect(confirmed.status).toBe('in_review');
    expect((await wuService.getById(wu.id))!.status).toBe('in_review');
  });

  it('直接 transitionStatus(done)：passed 回执 ran 未覆盖默认三项 → 拒绝；覆盖完整 → 放行', async () => {
    writeAllChecks();
    const partial = await createWu(worktreeMeta({
      attestations: HUMAN_CONFIRMATION,
      mergeReceipt: {
        id: 'merge:partial', merged: true, mergeCommit: HEAD, targetBranch: BASE,
        verification: { status: 'passed', ran: ['test'] },
      },
    }));
    await expect(wuService.transitionStatus(partial.id, 'done')).rejects.toThrow(/accepted merge receipt/);
    expect((await wuService.getById(partial.id))!.status).toBe('in_review');

    const full = await createWu(worktreeMeta({
      attestations: HUMAN_CONFIRMATION,
      mergeReceipt: {
        id: 'merge:full', merged: true, mergeCommit: HEAD, targetBranch: BASE,
        verification: { status: 'passed', ran: ['test', 'typecheck', 'lint'] },
      },
    }));
    const done = await wuService.transitionStatus(full.id, 'done');
    expect(done.status).toBe('done');
  });

  it('PMO 集成交合清理：同腿兄弟单为 done 但 passed 回执 ran 不全 → 不删集成交合目录', async () => {
    currentCheckout = 'PMO-11';
    writeAllChecks();
    const sibling = await createWu(worktreeMeta({
      pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION,
      mergeReceipt: {
        id: 'merge:sibling', merged: true, mergeCommit: HEAD, targetBranch: 'PMO-11',
        verification: { status: 'passed', ran: ['test'] },
      },
      mergeCleanedAt: new Date().toISOString(),
    }), 'done');
    const current = await createWu(worktreeMeta({
      pmoBranch: 'PMO-11', pmoId: 'proj-1', attestations: HUMAN_CONFIRMATION,
    }));

    sourceCheckout = `task/${current.id}`;
    await mergeWorktreeBranchOnReviewPass(wuService, current, fileStore);

    expect((await wuService.getById(current.id))!.status).toBe('done');
    expect(calledCommands().some(command => command.includes('worktree remove') && command.includes('pmo-proj-1'))).toBe(false);
  });

  it('合并后执行环境不可用（沙箱准备失败）→ 记 unavailable 而非 failed', async () => {
    fs.writeFileSync(path.join(REPO, 'package.json'), JSON.stringify({ scripts: { test: 'vitest', typecheck: 'tsc', lint: 'eslint .' } }));
    mockPrepareVerificationSandbox.mockRejectedValueOnce(new Error('bwrap missing'));
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome.attempted).toBe(true);
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeReceipt?.verification.status).toBe('unavailable');
    expect((await wuService.getById(wu.id))!.status).toBe('in_review');
  });

  it('worktree 清理失败不写真完成哨兵，保留后续恢复机会', async () => {
    writeAllChecks();
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('worktree remove')) throw new Error('permission denied');
      if (cmd.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta());

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
    const meta = JSON.parse((await wuService.getById(wu.id))!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeCleanedAt).toBeUndefined();
  });

  it('Effect 清理失败保持可恢复，不写成功 Receipt', async () => {
    writeAllChecks();
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('worktree remove')) throw new Error('permission denied');
      if (cmd.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta());

    await wuService.reviewPassed(wu.id);
    await waitForReviewPassSettled();

    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('done');
    expect(JSON.parse(updated!.metadata!).mergeCleanedAt).toBeUndefined();
    expect(updated!.effects?.find(effect => effect.idempotencyKey === `merge:${wu.id}`)).toEqual(expect.objectContaining({
      status: 'queued', attempts: 1,
    }));
    expect(updated!.effectReceipts?.at(-1)).toEqual(expect.objectContaining({ outcome: 'retrying' }));
  });

  it('base merge receipt 未持久化时 Effect 失败且不清理 worktree/分支', async () => {
    writeAllChecks();
    const wu = await createWu(worktreeMeta());
    const commitSnapshot = getWorkUnitStore().commitSnapshot.bind(getWorkUnitStore());
    let failed = false;
    vi.spyOn(getWorkUnitStore(), 'commitSnapshot').mockImplementation(async (event, snapshot, options) => {
      const metadata = parseSnapshotMetadata(snapshot);
      if (!failed && metadata.mergeReceipt?.merged && metadata.mergeReceipt.verification.status === 'not-run') {
        failed = true;
        throw new Error('receipt store unavailable');
      }
      return commitSnapshot(event, snapshot, options);
    });

    await wuService.reviewPassed(wu.id);
    await waitForReviewPassSettled();

    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('in_review');
    expect(JSON.parse(updated!.metadata!).mergeReceipt).toBeUndefined();
    expect(updated!.effects?.find(effect => effect.idempotencyKey === `merge:${wu.id}`)).toEqual(expect.objectContaining({
      status: 'queued', attempts: 1,
    }));
    expect(calledCommands().some(c => c.includes('worktree remove'))).toBe(false);
    expect(calledCommands().some(c => c.includes('branch -d'))).toBe(false);
  });

  it('最终 attempt 回执仍失败时不伪造 merged=false，永久失败升 critical', async () => {
    vi.useFakeTimers();
    try {
      fs.writeFileSync(path.join(REPO, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
      fs.writeFileSync(path.join(REPO, 'pnpm-lock.yaml'), '');
      const wu = await createWu(worktreeMeta());
      const commitSnapshot = getWorkUnitStore().commitSnapshot.bind(getWorkUnitStore());
      vi.spyOn(getWorkUnitStore(), 'commitSnapshot').mockImplementation(async (event, snapshot, options) => {
        const metadata = parseSnapshotMetadata(snapshot);
        if (metadata.mergeReceipt?.merged && metadata.mergeReceipt.verification.status === 'not-run') {
          throw new Error('receipt store unavailable');
        }
        return commitSnapshot(event, snapshot, options);
      });

      await wuService.reviewPassed(wu.id);
      await waitForReviewPassSettled();
      for (let attempt = 1; attempt < 3; attempt++) {
        await vi.advanceTimersByTimeAsync(30_001);
        await recoverWorktreeMerges(wuService, fileStore);
      }

      const updated = await wuService.getById(wu.id);
      expect(updated!.status).toBe('blocked');
      expect(JSON.parse(updated!.metadata!).mergeReceipt).toBeUndefined();
      expect(updated!.effects?.find(effect => effect.idempotencyKey === `merge:${wu.id}`)).toEqual(expect.objectContaining({
        status: 'failed', attempts: 3,
      }));
      expect(calledCommands().filter(c => c.includes('merge --no-ff'))).toHaveLength(1);
      expect(calledCommands().some(c => c.includes('worktree remove'))).toBe(false);
      expect(mockDispatchMonitorAlerts).toHaveBeenCalledWith([expect.objectContaining({
        source: 'merge_effect_permanent_failure', level: 'critical', relatedTaskIds: [wu.id],
      })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('baseRepo 在合并前被替换时，后续 Git/verify 仍使用固定 capability', async () => {
    const outside = path.join(tmpDir, 'outside');
    const original = path.join(tmpDir, 'repo-original');
    fs.mkdirSync(outside);
    const oldRoots = process.env.PMO_GIT_REPO_ROOTS;
    process.env.PMO_GIT_REPO_ROOTS = tmpDir;
    let replaced = false;
    mockExecSh.mockImplementation(async (cmd: string, opts: { cwd: string }) => {
      if (!replaced) {
        replaced = true;
        fs.renameSync(REPO, original);
        fs.symlinkSync(outside, REPO);
        fs.writeFileSync(path.join(opts.cwd, 'capability-marker'), 'safe');
      }
      if (cmd.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    try {
      const wu = await createWu(worktreeMeta());
      const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

      expect(outcome).toEqual({ attempted: true, merged: true, mergeCommit: HEAD });
      expect(fs.existsSync(path.join(outside, 'capability-marker'))).toBe(false);
      expect(fs.readFileSync(path.join(original, 'capability-marker'), 'utf8')).toBe('safe');
      for (const call of mockExecSh.mock.calls) expect(call[1].cwd).not.toBe(REPO);
    } finally {
      fs.rmSync(REPO, { force: true });
      if (fs.existsSync(original)) fs.renameSync(original, REPO);
      if (oldRoots === undefined) delete process.env.PMO_GIT_REPO_ROOTS;
      else process.env.PMO_GIT_REPO_ROOTS = oldRoots;
    }
  });

  it('防重：metadata.mergedAt 已存在 → 跳过，无任何 git 调用', async () => {
    const wu = await createWu(worktreeMeta({ mergedAt: new Date().toISOString(), mergeCommit: HEAD }));

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: false, reason: 'already-merged' });
    expect(mockExecSh).not.toHaveBeenCalled();
    expect(await studioMessages(wu.id)).toHaveLength(0);
  });

  it('无 worktree 旁路：metadata 无 worktree 落档 → 跳过合并，频道补「评审通过，任务完成」里程碑', async () => {
    const wu = await createWu({}); // analysis 等非代码类 WU：无 worktree 字段

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: false, reason: 'no-worktree' });
    expect(mockExecSh).not.toHaveBeenCalled();
    // B1：非代码类 WU 评审通过 → done 时频道补一条完成里程碑（经 wu-messenger 统一出口）
    const msgs = await studioMessages(wu.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toContain('评审通过，任务完成');
    expect(mockPostWuSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: wu.id }),
      expect.stringContaining('评审通过，任务完成'),
      expect.objectContaining({ milestone: true, fileStore }),
    );
    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('in_review'); // 状态不被合并模块触碰
  });

  it('reviewPassed 先保持 in_review，merge receipt 与目标验证成功后才完成', async () => {
    writeAllChecks();
    const wu = await createWu(worktreeMeta());

    const passed = await wuService.reviewPassed(wu.id);
    expect(passed.status).toBe('in_review');
    expect(passed.completedAt).toBeNull();
    expect(JSON.parse(passed.metadata!).mergeIntent).toEqual(expect.objectContaining({ id: `merge:${wu.id}` }));
    expect(JSON.parse(passed.metadata!).mergeIntent.state).toBeUndefined();
    expect(passed.delivery?.mergeStage).toBe('queued');
    expect(passed.delivery?.mergeIntent?.state).toBe('queued');
    const mergeEffect = passed.effects?.find(effect => effect.idempotencyKey === `merge:${wu.id}`);
    expect(mergeEffect).toEqual(expect.objectContaining({ kind: 'merge', status: 'queued', attempts: 0 }));

    await waitForReviewPassSettled();
    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('done');
    expect(updated!.effects?.find(effect => effect.id === mergeEffect!.id)).toEqual(expect.objectContaining({
      status: 'succeeded', attempts: 1,
    }));
    expect(updated!.effectReceipts?.filter(receipt => receipt.effectId === mergeEffect!.id).at(-1)).toEqual(expect.objectContaining({
      outcome: 'succeeded',
      result: expect.objectContaining({ merged: true, mergeCommit: HEAD }),
    }));
    expect(updated!.completedAt).not.toBeNull();
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeReceipt).toEqual(expect.objectContaining({
      merged: true,
      mergeCommit: HEAD,
      targetBranch: BASE,
      verification: expect.objectContaining({ status: 'passed' }),
    }));
    expect(calledCommands().some(c => c.includes('merge --no-ff'))).toBe(true);
    expect((await studioMessages(wu.id)).some(m => m.content.includes(`已合并到 ${BASE}`))).toBe(true);
  });

  it('目标验证失败修复后再次评审创建新轮合并，旧失败回执保留在历史', async () => {
    writeAllChecks();
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd === 'pnpm exec tsc --noEmit') throw Object.assign(new Error('exit 1'), { code: 1, stderr: 'TS2322: type mismatch' });
      if (cmd.includes('rev-parse refs/heads/')) return { stdout: `${HEAD}\n`, stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: `${HEAD}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    currentCheckout = 'pmo/feature';
    const wu = await createWu(worktreeMeta({ pmoId: 'pmo-1', pmoBranch: 'pmo/feature' }));
    await wuService.reviewPassed(wu.id);
    await waitForReviewPassSettled();
    const failed = await wuService.getById(wu.id);
    expect(failed!.status).toBe('blocked');
    const failedReceipt = JSON.parse(failed!.metadata!).mergeReceipt as WorkUnitMetadata['mergeReceipt'];

    mockGit();
    await wuService.transitionStatus(wu.id, 'active');
    await wuService.transitionStatus(wu.id, 'in_review');
    await wuService.reviewPassed(wu.id);
    await waitForReviewPassSettled();

    const completed = await wuService.getById(wu.id);
    const metadata = JSON.parse(completed!.metadata!) as WorkUnitMetadata;
    expect(completed!.status).toBe('done');
    expect(metadata.mergeReceipt).toEqual(expect.objectContaining({
      id: `merge:${wu.id}:attempt:2`, merged: true, targetBranch: 'pmo/feature',
      verification: expect.objectContaining({ status: 'passed' }),
    }));
    expect(metadata.mergeReceiptHistory).toEqual([failedReceipt]);
    expect(completed!.effects?.find(effect => effect.idempotencyKey === `merge:${wu.id}:attempt:2`))
      .toEqual(expect.objectContaining({ status: 'succeeded', attempts: 1 }));
    expect(calledCommands().filter(command => command.includes('merge --no-ff'))).toHaveLength(2);
    expect(calledCommands().every(command => !command.includes(`merge --no-ff -m merge: ${wu.id}`) || command.includes('worktrees'))).toBe(true);
  });

  it('合并冲突修复后再次评审创建新轮合并，旧冲突回执保留在历史', async () => {
    writeAllChecks();
    mockConflictProposalGit({ llmLeavesConflicts: true });
    currentCheckout = 'pmo/feature';
    const wu = await createWu(worktreeMeta({ pmoId: 'pmo-1', pmoBranch: 'pmo/feature' }));
    await wuService.reviewPassed(wu.id);
    await waitForReviewPassSettled();
    const failed = await wuService.getById(wu.id);
    expect(failed!.status, `${failed!.metadata} effects=${JSON.stringify(failed!.effectReceipts)}`).toBe('blocked');
    const failedReceipt = JSON.parse(failed!.metadata!).mergeReceipt as WorkUnitMetadata['mergeReceipt'];
    expect(failedReceipt?.failure?.kind).toBe('conflict');

    mockGit();
    await wuService.transitionStatus(wu.id, 'active');
    await wuService.transitionStatus(wu.id, 'in_review');
    await wuService.reviewPassed(wu.id);
    await waitForReviewPassSettled();

    const completed = await wuService.getById(wu.id);
    const metadata = JSON.parse(completed!.metadata!) as WorkUnitMetadata;
    expect(completed!.status).toBe('done');
    expect(metadata.mergeReceipt).toEqual(expect.objectContaining({
      id: `merge:${wu.id}:attempt:2`, merged: true, targetBranch: 'pmo/feature',
      verification: expect.objectContaining({ status: 'passed' }),
    }));
    expect(metadata.mergeReceiptHistory).toEqual([failedReceipt]);
    expect(metadata.mergeCleanedAt).toEqual(expect.any(String));
    expect(calledCommands().filter(command => command.includes('merge --no-ff -m'))).toHaveLength(2);
  });

  it('并发 reviewPassed 单飞：同一 WU 只执行一次 Git merge', async () => {
    writeAllChecks();
    const wu = await createWu(worktreeMeta());

    await Promise.all([wuService.reviewPassed(wu.id), wuService.reviewPassed(wu.id)]);
    await waitForReviewPassSettled();

    expect(calledCommands().filter(c => c.includes('merge --no-ff'))).toHaveLength(1);
    expect((await wuService.getById(wu.id))!.status).toBe('done');
  });

  it('settleMerge 遇快照代际冲突会重读重试，不停在 not-run', async () => {
    const wu = await createWu(worktreeMeta());
    const receipt = {
      id: `merge:${wu.id}`, merged: true, mergedAt: new Date().toISOString(),
      mergeCommit: HEAD, targetBranch: BASE,
      verification: { status: 'passed' as const, ran: ['test', 'typecheck', 'lint'] },
    };
    const original = getWorkUnitStore().commitSnapshot.bind(getWorkUnitStore());
    let calls = 0;
    vi.spyOn(getWorkUnitStore(), 'commitSnapshot').mockImplementation(async (event, snapshot, opts) => {
      calls++;
      if (calls === 1) throw new WorkUnitSnapshotConflictError(wu.id);
      return original(event, snapshot, opts);
    });

    const settled = await wuService.settleMerge(wu.id, { receipt, outcome: 'done' });

    expect(settled.status).toBe('done');
    expect(calls).toBe(2);
  });

  it('两个并发接受者竞争同一 receipt 时只写一次 done/completedAt', async () => {
    const wu = await createWu(worktreeMeta());
    const receipt = {
      id: `merge:${wu.id}`, merged: true, mergedAt: new Date().toISOString(),
      mergeCommit: HEAD, targetBranch: BASE,
      verification: { status: 'passed' as const, ran: ['test', 'typecheck', 'lint'] },
    };
    const completions: string[] = [];
    const handler = (payload: { previousStatus?: string; workunit: { id: string; status: string } }) => {
      if (payload.workunit.id === wu.id && payload.workunit.status === 'done' && payload.previousStatus !== 'done') {
        completions.push(payload.workunit.id);
      }
    };
    eventBus.subscribe('workunit.status_changed', handler);
    try {
      const results = await Promise.allSettled([
        wuService.settleMerge(wu.id, { receipt, outcome: 'done' }),
        wuService.settleMerge(wu.id, { receipt, outcome: 'done' }),
      ]);
      expect(results.some(r => r.status === 'fulfilled')).toBe(true);
      expect((await wuService.getById(wu.id))!.status).toBe('done');
      expect(completions).toHaveLength(1);
    } finally {
      eventBus.unsubscribe('workunit.status_changed', handler);
    }
  });

  it('目标配置损坏记 unavailable，人工 L3 后完成且同一接受结果只完成一次', async () => {
    fs.writeFileSync(path.join(REPO, 'package.json'), '{broken');
    const wu = await createWu(worktreeMeta());
    const completions: string[] = [];
    const handler = (payload: { previousStatus?: string; workunit: { id: string; status: string } }) => {
      if (payload.workunit.id === wu.id && payload.workunit.status === 'done' && payload.previousStatus !== 'done') {
        completions.push(payload.workunit.id);
      }
    };
    eventBus.subscribe('workunit.status_changed', handler);
    try {
      await wuService.reviewPassed(wu.id, { kind: 'agent-review', by: 'reviewer-1' });
      await waitForReviewPassSettled();

      const waiting = await wuService.getById(wu.id);
      expect(waiting!.status).toBe('in_review');
      expect(waiting!.completedAt).toBeNull();
      expect(JSON.parse(waiting!.metadata!).mergeReceipt).toEqual(expect.objectContaining({
        merged: true,
        verification: expect.objectContaining({ status: 'unavailable', ran: [] }),
      }));
      expect(completions).toHaveLength(0);

      const confirmed = await wuService.reviewPassed(wu.id, { kind: 'human-confirm', by: 'alice' });
      expect(confirmed.status).toBe('done');
      expect(confirmed.completedAt).not.toBeNull();
      const completedAt = confirmed.completedAt;
      await waitForReviewPassSettled();
      const cleaned = await wuService.getById(wu.id);
      expect(JSON.parse(cleaned!.metadata!).mergeCleanedAt).toEqual(expect.any(String));
      expect(cleaned!.effects?.find(effect => effect.idempotencyKey === `merge:${wu.id}:cleanup`)).toEqual(expect.objectContaining({
        kind: 'merge', status: 'succeeded', attempts: 1,
      }));
      await wuService.reviewPassed(wu.id, { kind: 'human-confirm', by: 'alice' });
      expect((await wuService.getById(wu.id))!.completedAt).toEqual(completedAt);
      expect(completions).toHaveLength(1);
    } finally {
      eventBus.unsubscribe('workunit.status_changed', handler);
    }
  });

  it('reviewPassed 旁路：无 worktree 落档的 WU 不做合并（done，无 git），频道补完成里程碑', async () => {
    const wu = await createWu({}, 'in_review');

    const passed = await wuService.reviewPassed(wu.id);
    expect(passed.status).toBe('done');
    expect(passed.completedAt).not.toBeNull();

    // 「不发生」断言：settled 后收尾链已落定（旁路即时返回），比定长 sleep 窗口更强
    await waitForReviewPassSettled();
    expect(mockExecSh).not.toHaveBeenCalled();
    // B1：旁路时频道补一条「评审通过，任务完成」里程碑
    const msgs = await studioMessages(wu.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toContain('评审通过，任务完成');
    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('done'); // 不被置 blocked
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeUndefined();
    expect(meta.mergeConflict).toBeUndefined();
  });

  it('merge effect 非预期异常进入持久重试，不立即伪造合并回执', async () => {
    const wu = await createWu(worktreeMeta());
    fs.rmSync(REPO, { recursive: true, force: true });

    await wuService.reviewPassed(wu.id);
    await waitForReviewPassSettled();

    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('in_review');
    expect(updated!.effects?.find(effect => effect.idempotencyKey === `merge:${wu.id}`)).toEqual(expect.objectContaining({
      kind: 'merge', status: 'queued', attempts: 1,
    }));
    expect(updated!.effectReceipts?.at(-1)).toEqual(expect.objectContaining({ outcome: 'retrying' }));
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeReceipt).toBeUndefined();
  });

  it('merge 在途禁止拒绝或直接写 done，不能绕过 receipt', async () => {
    const wu = await createWu(worktreeMeta({
      mergeIntent: {
        id: 'merge:pending', state: 'queued', requestedAt: new Date().toISOString(),
        sourceBranch: BRANCH, targetBranch: BASE,
      },
    }));

    await expect(wuService.reviewRejected(wu.id, '不能返工')).rejects.toThrow('merge');
    await expect(wuService.transitionStatus(wu.id, 'done')).rejects.toThrow('merge receipt');
    expect((await wuService.getById(wu.id))!.status).toBe('in_review');
  });

  it('reviewPassed 合并冲突：保持 in_review 后转 blocked，不提前完成', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('merge --no-ff')) throw new Error('CONFLICT');
      if (cmd.includes(`rebase -- ${BASE}`)) throw new Error('rebase conflict');
      if (cmd.includes('diff --name-only --diff-filter=U')) return { stdout: 'src/a.ts\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta());

    const passed = await wuService.reviewPassed(wu.id);
    expect(passed.status).toBe('in_review');

    await waitForReviewPassSettled();
    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('blocked');
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergeConflict).toBe(true);
    expect(meta.conflictFiles).toEqual(['src/a.ts']);
    const msgs = await studioMessages(wu.id);
    expect(msgs.some(m => m.content.includes('转人工'))).toBe(true);
  });
});

describe('#157（T6）：analysis 原型单——合并旁路 + 原型收尾清理', () => {
  const PROTO_BRANCH = 'prototype/wu-9';

  it('合并按类型硬旁路：analysis 有 worktree 落档也不合并，零 git 调用', async () => {
    const wu = await createWu(worktreeMeta({ worktreeBranch: PROTO_BRANCH, prototype: true }), 'in_review', 'analysis');

    const outcome = await mergeWorktreeBranchOnReviewPass(wuService, wu, fileStore);

    expect(outcome).toEqual({ attempted: false, reason: 'analysis-bypass' });
    expect(mockExecSh).not.toHaveBeenCalled();
    const updated = await wuService.getById(wu.id);
    expect(updated!.status).toBe('in_review'); // 状态不被合并模块触碰
    expect(await studioMessages(wu.id)).toHaveLength(0);
  });

  it('原型收尾：删 worktree 目录、保留 prototype/ 分支（不合并不删分支）', async () => {
    const wu = await createWu(worktreeMeta({ worktreeBranch: PROTO_BRANCH, prototype: true }), 'in_review', 'analysis');

    const outcome = await cleanupPrototypeWorktreeOnReviewPass(wu);

    expect(outcome).toEqual({ attempted: true, removed: true });
    const cmds = calledCommands();
    expect(cmds.some(c => c.includes('worktree remove --force') && c.includes(WT))).toBe(true);
    expect(cmds.some(c => c.includes(' merge --no-ff'))).toBe(false);
    expect(cmds.some(c => c.includes('branch -d'))).toBe(false);
    expect(cmds.some(c => c.includes('branch -D'))).toBe(false);
  });

  it('原型收尾数据防丢：worktree 有未提交改动 → 不删（留人工），目录与分支都保留', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('status --porcelain')) return { stdout: ' M proto.ts\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const wu = await createWu(worktreeMeta({ worktreeBranch: PROTO_BRANCH, prototype: true }), 'in_review', 'analysis');

    const outcome = await cleanupPrototypeWorktreeOnReviewPass(wu);

    expect(outcome).toEqual({ attempted: true, removed: false });
    expect(calledCommands().some(c => c.includes('worktree remove'))).toBe(false);
  });

  it('原型收尾旁路：非 analysis / 无 worktree 落档 → 零 git 调用', async () => {
    const taskWu = await createWu(worktreeMeta());
    expect(await cleanupPrototypeWorktreeOnReviewPass(taskWu))
      .toEqual({ attempted: false, reason: 'not-analysis-prototype' });

    const plainAnalysis = await createWu({}, 'in_review', 'analysis');
    expect(await cleanupPrototypeWorktreeOnReviewPass(plainAnalysis))
      .toEqual({ attempted: false, reason: 'not-analysis-prototype' });

    expect(mockExecSh).not.toHaveBeenCalled();
  });

  it('reviewPassed 收口：analysis 原型单 done 后删 worktree 留分支，不触发合并', async () => {
    const wu = await createWu(worktreeMeta({ worktreeBranch: PROTO_BRANCH, prototype: true }), 'in_review', 'analysis');

    const passed = await wuService.reviewPassed(wu.id);
    expect(passed.status).toBe('done'); // done 迁移不被收尾阻断

    await waitForReviewPassSettled();
    const cmds = calledCommands();
    expect(cmds.some(c => c.includes('worktree remove --force'))).toBe(true);
    expect(cmds.some(c => c.includes('merge --no-ff'))).toBe(false);
    expect(cmds.some(c => c.includes('branch -d') && c.includes(PROTO_BRANCH))).toBe(false);
    const updated = await wuService.getById(wu.id);
    const meta = JSON.parse(updated!.metadata!) as WorkUnitMetadata;
    expect(meta.mergedAt).toBeUndefined();
    expect(updated!.status).toBe('done'); // 不被置 blocked
  });

  it('reviewPassed 普通 analysis（无标记无落档）：行为完全不变（done，无 git，无消息）', async () => {
    const wu = await createWu({}, 'in_review', 'analysis');

    const passed = await wuService.reviewPassed(wu.id);
    expect(passed.status).toBe('done');

    // 「不发生」断言：settled 后收尾链已落定（analysis 旁路即时返回），比定长 sleep 窗口更强
    await waitForReviewPassSettled();
    expect(mockExecSh).not.toHaveBeenCalled();
    expect(await studioMessages(wu.id)).toHaveLength(0);
  });
});
