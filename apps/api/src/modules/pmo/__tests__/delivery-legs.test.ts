/**
 * #113 T7（#106 子票）：交付守卫按腿循环——多腿台账与逐腿 auto-merge 测试
 *
 * 覆盖：
 * - 逐腿台账：证据齐缺（l1/l2/l3）/deliverable/gaps/missing 按腿独立汇总；
 *   WU→腿归属 = metadata.workspaceRoot/worktreeBaseRepo 命中腿 gitRepo 或 pmoBranch 命中腿 branch；
 *   未分腿公共 WU 保守计入每条腿
 * - 整体 deliverable = 全部腿 deliverable（零 WU 腿不阻断，全项目无 WU 仍不可交付）
 * - auto-merge 逐腿执行：逐腿合并/逐腿落档 delivered；一腿冲突不阻断他腿；
 *   任一腿未交付 → 整体 delivered=false；全腿交付才写项目级 deliveredAt
 *
 * 单腿回归由 delivery.test.ts 兜底（不改断言全绿）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkUnitSnapshot } from '../../workunit/index.js';
import { getDeliveryStatus, deliverProject, markProjectDelivered } from '../delivery.js';
import type { ProjectData } from '../project.service.js';
import { getChannelMessageStore, initStore } from '../../../core/store.js';

const { mockExecSh, mockExecFile, mockGetDefaultBranch } = vi.hoisted(() => ({
  mockExecSh: vi.fn(),
  mockExecFile: vi.fn(),
  mockGetDefaultBranch: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const orig = await importOriginal() as Record<string, unknown>;
  return { ...orig, execFile: mockExecFile };
});

vi.mock('@dommaker/studio-shared/node', async (importOriginal) => {
  const orig = await importOriginal() as Record<string, unknown>;
  return { ...orig, execSh: mockExecSh };
});

vi.mock('@dommaker/studio-agent', () => ({
  getDefaultBranch: mockGetDefaultBranch,
}));

const TWO_LEGS = [
  { gitRepo: '/repo/a', branch: 'PMO-11-a', status: 'pending' },
  { gitRepo: '/repo/b', branch: 'PMO-11-b', status: 'pending' },
];

function project(overrides: Partial<ProjectData>): ProjectData {
  return {
    id: 'proj-1', pmoNumber: 'PMO-11', title: 't', description: null, requirement: null,
    companyId: null, okrId: null, status: 'active', priority: 'normal', progress: 50,
    gitBranch: 'PMO-11', gitRepo: '/repo/x', specFilePath: null, requirementsDocId: null,
    startedAt: null, completedAt: null, createdAt: '2026-07-29T00:00:00Z', updatedAt: '2026-07-29T00:00:00Z',
    ...overrides,
  };
}

let seq = 0;
function wu(overrides: Partial<WorkUnitSnapshot> & { metadataObj?: Record<string, unknown> }): WorkUnitSnapshot {
  const { metadataObj, ...rest } = overrides;
  const id = `wu-${++seq}`;
  const actor = { id: 'operator-1', type: 'Operator' } as const;
  return {
    id, parentId: null, type: 'task', scope: 's', assigneeId: null,
    status: 'done', failureType: null, retryCount: 0, timeoutAt: null,
    channelId: null, projectPath: null, reqId: 'REQ-0011',
    metadata: metadataObj ? JSON.stringify(metadataObj) : null,
    mandate: {
      workUnitId: id, revision: 1, policyVersion: '1', requestedBy: actor, grantedBy: actor,
      grantedAt: '2026-07-29T00:00:00Z', source: { kind: 'api' }, reqId: 'REQ-0011', pmoId: 'proj-1',
      repositories: TWO_LEGS.map(leg => ({ repo: leg.gitRepo, leg: leg.branch })),
      deliveryActions: ['merge', 'deliver', 'mark-delivered'], budget: { tokens: null, planSteps: null },
      expansionPrincipals: [], history: [{ revision: 1, action: 'issued', actor, at: '2026-07-29T00:00:00Z' }],
    },
    createdAt: '2026-07-29T00:00:00Z', updatedAt: '2026-07-29T00:00:00Z',
    claimedAt: null, completedAt: '2026-07-29T01:00:00Z',
    ...rest,
  };
}

const att = (kind: string, extra: Record<string, unknown> = {}) => ({
  verdict: 'approved', by: 'x', at: '2026-07-29T00:30:00Z', kind, ...extra,
});
/** #768：证据夹具按腿生成——receipt 目标必须等于当前腿分支，且带 mergeCleanedAt 清理哨兵 */
const evidenceFor = (branch: string) => ({
  mergeReceipt: {
    id: 'merge-1', merged: true, mergedAt: '2026-07-29T00:45:00Z',
    mergeCommit: 'c0ffee1234567890', targetBranch: branch,
    verification: { status: 'passed', ran: ['test', 'typecheck', 'lint'] },
  },
  mergeCleanedAt: '2026-07-29T00:50:00Z',
  attestations: { l1: att('verify'), l2: att('agent-review'), l3: att('human-confirm') },
});

function makeDeps(input: {
  project?: ProjectData | null;
  reqs?: Array<{ id: string; projectId?: string | null }>;
  snapshots?: WorkUnitSnapshot[];
}) {
  return {
    getProject: async () => input.project === undefined ? project({ deliveries: TWO_LEGS }) : input.project,
    listRequirements: async () => input.reqs ?? [{ id: 'REQ-0011', projectId: 'proj-1' }],
    getIndex: async () => input.snapshots ?? [],
    updateProject: vi.fn(async (id: string, patch: Record<string, unknown>) => project({ id, ...patch } as ProjectData)),
    sumTokens: async () => 0,
    withRepo: async <T>(repo: string, callback: (capabilityPath: string) => Promise<T>): Promise<T> => callback(repo),
    withLegLock: async <T>(_repo: string, _branch: string, callback: () => Promise<T>): Promise<T> => callback(),
    recordLearningOutcome: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  seq = 0;
  mockExecSh.mockResolvedValue({ stdout: '', stderr: '' });
  mockExecFile.mockImplementation((
    _cmd: string,
    args: string[],
    opts: { cwd: string; timeout: number },
    cb: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    mockExecSh(`git ${args.join(' ')}`, { cwd: opts.cwd, timeoutMs: opts.timeout }).then(
      (result: { stdout: string; stderr: string }) => cb(null, result.stdout, result.stderr),
      (error: Error) => cb(error, '', ''),
    );
  });
  mockGetDefaultBranch.mockReturnValue('master');
});

describe('getDeliveryStatus 多腿台账（#113 T7）', () => {
  it('逐腿证据独立汇总：腿 A 齐 / 腿 B 缺 l1+l3，各自 deliverable 独立', async () => {
    const aReady = wu({ metadataObj: { workspaceRoot: '/repo/a', ...evidenceFor('PMO-11-a') } });
    const bGaps = wu({ metadataObj: { workspaceRoot: '/repo/b', attestations: { l2: att('agent-review') } } });
    const s = await getDeliveryStatus('proj-1', undefined, makeDeps({ snapshots: [aReady, bGaps] }));

    expect(s!.legs).toHaveLength(2);
    const [legA, legB] = s!.legs!;
    expect(legA.branch).toBe('PMO-11-a');
    expect(legA.wu).toEqual({ total: 1, finished: 1, inFlight: 0, byStatus: { unassigned: 0, active: 0, inReview: 0, blocked: 0 } });
    expect(legA.deliverable).toBe(true);
    expect(legA.missing).toEqual([]);
    expect(legA.gaps).toEqual([]);

    expect(legB.branch).toBe('PMO-11-b');
    expect(legB.deliverable).toBe(false);
    expect(legB.evidence.l1Missing).toEqual([bGaps.id]);
    expect(legB.evidence.l3Missing).toEqual([bGaps.id]);
    expect(legB.evidence.l2Missing).toEqual([]);
    expect(legB.evidence.mergeMissing).toEqual([bGaps.id]);
    expect(legB.gaps).toEqual([{ id: bGaps.id, title: 's', type: 'task', missing: ['l1', 'l3', 'merge'] }]);

    // 整体 = 全腿 deliverable 才翻转
    expect(s!.deliverable).toBe(false);
    // 整体 missing 带腿前缀（人话清单定位到腿）
    expect(s!.missing.some(m => m.startsWith('[PMO-11-b]') && m.includes('缺自动验证'))).toBe(true);
    expect(s!.missing.some(m => m.startsWith('[PMO-11-a]'))).toBe(false);
  });

  it('归属口径：worktreeBaseRepo / pmoBranch 同样命中腿；未分腿公共 WU 保守计入每条腿', async () => {
    const byBaseRepo = wu({ metadataObj: { worktreeBaseRepo: '/repo/a', ...evidenceFor('PMO-11-a') } });
    const byBranch = wu({ metadataObj: { pmoBranch: 'PMO-11-b', ...evidenceFor('PMO-11-b') } });
    const shared = wu({ metadataObj: { ...evidenceFor('PMO-11') } }); // 无任何腿戳
    const s = await getDeliveryStatus('proj-1', undefined, makeDeps({ snapshots: [byBaseRepo, byBranch, shared] }));

    const [legA, legB] = s!.legs!;
    expect(legA.wu.total).toBe(2); // byBaseRepo + shared
    expect(legB.wu.total).toBe(2); // byBranch + shared
    expect(legA.deliverable).toBe(true);
    expect(legB.deliverable).toBe(true);
    expect(s!.deliverable).toBe(true);
  });

  it('#768：腿命中 WU 的 receipt 目标 ≠ 当前腿分支（陈旧 PMO 分支记录）→ 该腿 mergeMissing，整体不可交付', async () => {
    // 任务记录与 receipt 一致（都是旧分支），但当前腿已是 PMO-11-a——记录陈旧不放行
    const stale = wu({ metadataObj: { workspaceRoot: '/repo/a', ...evidenceFor('PMO-11-old') } });
    const s = await getDeliveryStatus('proj-1', undefined, makeDeps({ snapshots: [stale] }));

    const [legA, legB] = s!.legs!;
    expect(legA.evidence.mergeMissing).toEqual([stale.id]);
    expect(legA.deliverable).toBe(false);
    expect(legB.wu.total).toBe(0); // 唯一命中腿 A，不归腿 B
    expect(s!.deliverable).toBe(false);
  });

  it('零 WU 腿不阻断整体 deliverable；全项目无 WU 仍不可交付', async () => {
    const aReady = wu({ metadataObj: { workspaceRoot: '/repo/a', ...evidenceFor('PMO-11-a') } });
    const deps = makeDeps({
      project: project({ deliveries: [
        { gitRepo: '/repo/a', branch: 'PMO-11-a', status: 'pending' },
        { gitRepo: '/repo/b', branch: 'PMO-11-b', status: 'pending' },
      ] }),
      snapshots: [aReady],
    });
    const s = await getDeliveryStatus('proj-1', undefined, deps);
    expect(s!.legs![1].wu.total).toBe(0);
    expect(s!.deliverable).toBe(true);

    const s2 = await getDeliveryStatus('proj-1', undefined, makeDeps({ snapshots: [] }));
    expect(s2!.deliverable).toBe(false);
    expect(s2!.missing).toContain('无关联任务');
  });

  it('单腿（无 deliveries / 合成单腿）不输出 legs 字段（回归硬要求）', async () => {
    const ready = wu({ metadataObj: { ...evidenceFor('PMO-11') } });
    const s = await getDeliveryStatus('proj-1', undefined, makeDeps({ project: project({}), snapshots: [ready] }));
    expect(s!.deliverable).toBe(true);
    expect(s!.legs).toBeUndefined();
  });
});

describe('deliverProject 多腿 auto-merge（#113 T7）', () => {
  const readyA = () => wu({ metadataObj: { workspaceRoot: '/repo/a', ...evidenceFor('PMO-11-a') } });
  const readyB = () => wu({ metadataObj: { workspaceRoot: '/repo/b', ...evidenceFor('PMO-11-b') } });
  const autoProject = () => project({ deliveryPolicy: 'auto-merge', deliveries: TWO_LEGS });

  it('全腿证据齐 → 逐腿合并 + 逐腿落档 delivered，全腿交付才写项目级交付记录', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('abbrev-ref')) return { stdout: 'master\n', stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: cmd.includes('/repo/a') ? 'aaaa\n' : 'bbbb\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const deps = makeDeps({ project: autoProject(), snapshots: [readyA(), readyB()] });
    const r = await deliverProject('proj-1', 'Alice', undefined, deps);

    expect(r.delivered).toBe(true);
    expect(r.legs).toEqual([
      expect.objectContaining({ branch: 'PMO-11-a', delivered: true, deliverCommit: 'aaaa' }),
      expect.objectContaining({ branch: 'PMO-11-b', delivered: true, deliverCommit: 'bbbb' }),
    ]);
    const cmds = mockExecSh.mock.calls.map(c => c[0] as string);
    expect(cmds.some(c => c.includes(`/repo/a`) && c.includes('merge --no-ff') && c.includes('PMO-11-a'))).toBe(true);
    expect(cmds.some(c => c.includes(`/repo/b`) && c.includes('merge --no-ff') && c.includes('PMO-11-b'))).toBe(true);

    // 逐腿落档：deliveries 状态翻 delivered + 项目级交付记录一次性写入
    expect(deps.updateProject).toHaveBeenCalledWith('proj-1', expect.objectContaining({
      deliveredBy: 'Alice',
      deliveries: [
        expect.objectContaining({ branch: 'PMO-11-a', status: 'delivered', deliveredBy: 'Alice', deliverCommit: 'aaaa' }),
        expect.objectContaining({ branch: 'PMO-11-b', status: 'delivered', deliveredBy: 'Alice', deliverCommit: 'bbbb' }),
      ],
    }));
  });

  it('#469：全腿交付成功 → 频道播报带腿数（2 条交付腿）与最后 commit 短哈希', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('abbrev-ref')) return { stdout: 'master\n', stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: cmd.includes('/repo/a') ? 'aaaaaaa1\n' : 'bbbbbbb2\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const tmpStore = initStore(fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'pmo-legs-notify-')));
    const deps = makeDeps({ project: { ...autoProject(), channelId: 'ch-legs' }, snapshots: [readyA(), readyB()] });
    const r = await deliverProject('proj-1', 'Alice', tmpStore, deps);

    expect(r.delivered).toBe(true);
    const msgs = await getChannelMessageStore().queryMessages('ch-legs', {});
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toContain('PMO-11');
    expect(msgs[0].content).toContain('2 条交付腿');
    expect(msgs[0].content).toContain('bbbbbb'); // 最后一个成功腿的 commit 短哈希
  });

  it('一腿冲突不阻断他腿：腿 A 合并成功落档，腿 B conflict，整体 delivered=false', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('abbrev-ref')) return { stdout: 'master\n', stderr: '' };
      if (cmd.includes('/repo/b') && cmd.includes('merge --no-ff')) throw new Error('CONFLICT in b.ts');
      if (cmd.includes('/repo/b') && cmd.includes('diff-filter=U')) return { stdout: 'b.ts\n', stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: 'aaaa\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const a = readyA();
    const b = readyB();
    const shared = wu({ metadataObj: { ...evidenceFor('PMO-11') } });
    const deps = makeDeps({ project: autoProject(), snapshots: [a, b, shared] });
    const r = await deliverProject('proj-1', 'Alice', undefined, deps);

    expect(r.delivered).toBe(false);
    expect(r.reason).toBe('conflict');
    expect(r.legs).toEqual([
      expect.objectContaining({ branch: 'PMO-11-a', delivered: true, deliverCommit: 'aaaa' }),
      expect.objectContaining({ branch: 'PMO-11-b', delivered: false, reason: 'conflict', conflictFiles: ['b.ts'] }),
    ]);
    expect(deps.recordLearningOutcome).toHaveBeenCalledTimes(1);
    expect(deps.recordLearningOutcome).toHaveBeenCalledWith(b.id, {
      eventId: expect.stringContaining('delivery-failed:proj-1:conflict:PMO-11-b:'),
      kind: 'delivery-failed',
      workUnitIds: [b.id, shared.id],
    });
    // 成功的腿独立落档 delivered，失败的腿保持原状态；项目级 deliveredAt 不写
    const patch = deps.updateProject.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.deliveries).toEqual([
      expect.objectContaining({ branch: 'PMO-11-a', status: 'delivered' }),
      expect.objectContaining({ branch: 'PMO-11-b', status: 'pending' }),
    ]);
    expect(patch.deliveredAt).toBeUndefined();
  });

  it('任一腿缺证据 → not-ready 硬拒，不做任何 git 调用', async () => {
    const bGaps = wu({ metadataObj: { workspaceRoot: '/repo/b' } });
    const deps = makeDeps({ project: autoProject(), snapshots: [readyA(), bGaps] });
    const r = await deliverProject('proj-1', 'Alice', undefined, deps);

    expect(r).toMatchObject({ delivered: false, reason: 'not-ready' });
    expect(r.missing!.some(m => m.startsWith('[PMO-11-b]'))).toBe(true);
    expect(mockExecSh).not.toHaveBeenCalled();
    expect(deps.updateProject).not.toHaveBeenCalled();
  });

  it('已 delivered 腿幂等跳过（不重复合并），其余腿正常交付', async () => {
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('abbrev-ref')) return { stdout: 'master\n', stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: 'bbbb\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const deps = makeDeps({
      project: project({ deliveryPolicy: 'auto-merge', deliveries: [
        { gitRepo: '/repo/a', branch: 'PMO-11-a', status: 'delivered', deliverCommit: 'aaaa' },
        { gitRepo: '/repo/b', branch: 'PMO-11-b', status: 'pending' },
      ] }),
      snapshots: [readyA(), readyB()],
    });
    const r = await deliverProject('proj-1', 'Alice', undefined, deps);

    expect(r.delivered).toBe(true);
    expect(r.legs![0]).toEqual(expect.objectContaining({ branch: 'PMO-11-a', delivered: true, reason: 'already-delivered' }));
    const cmds = mockExecSh.mock.calls.map(c => c[0] as string);
    expect(cmds.some(c => c.includes('/repo/a') && c.includes('merge --no-ff'))).toBe(false); // 不重复合并
    expect(cmds.some(c => c.includes('/repo/b') && c.includes('merge --no-ff'))).toBe(true);
  });

  it('多腿 branch-only → 仍只标记不碰链路（行为同单腿）', async () => {
    const deps = makeDeps({ project: project({ deliveries: TWO_LEGS }), snapshots: [readyA(), readyB()] });
    const r = await deliverProject('proj-1', 'Alice', undefined, deps);
    expect(r).toMatchObject({ delivered: false, reason: 'branch-only' });
    expect(mockExecSh).not.toHaveBeenCalled();
  });

  it('嵌套 delivery 在配置校验后被替换时，实际 Git 仍使用固定目录 capability', async () => {
    const { withExecutionRepo } = await import('../../../utils/execution-repo-policy.js');
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'delivery-capability-'));
    const repoA = path.join(root, 'a');
    const repoB = path.join(root, 'b');
    const originalB = path.join(root, 'b-original');
    const outside = path.join(root, 'outside');
    for (const dir of [repoA, repoB, outside]) fs.mkdirSync(dir);
    const oldRoots = process.env.PMO_GIT_REPO_ROOTS;
    process.env.PMO_GIT_REPO_ROOTS = root;
    try {
      const snapshotA = wu({ metadataObj: { workspaceRoot: repoA, ...evidenceFor('PMO-11-a') } });
      const snapshotB = wu({ metadataObj: { workspaceRoot: repoB, ...evidenceFor('PMO-11-b') } });
      snapshotA.mandate = { ...snapshotA.mandate!, repositories: [{ repo: repoA, leg: 'PMO-11-a' }] };
      snapshotB.mandate = { ...snapshotB.mandate!, repositories: [{ repo: repoB, leg: 'PMO-11-b' }] };
      const deps = makeDeps({
        project: project({ deliveryPolicy: 'auto-merge', deliveries: [
          { gitRepo: repoA, branch: 'PMO-11-a', status: 'pending' },
          { gitRepo: repoB, branch: 'PMO-11-b', status: 'pending' },
        ] }),
        snapshots: [snapshotA, snapshotB],
      });
      Object.assign(deps, { withRepo: withExecutionRepo });
      let calls = 0;
      mockExecSh.mockImplementation(async (cmd: string, opts: { cwd: string }) => {
        calls += 1;
        if (calls === 5) {
          fs.renameSync(repoB, originalB);
          fs.symlinkSync(outside, repoB);
          fs.writeFileSync(path.join(opts.cwd, 'capability-marker'), 'safe');
        }
        if (cmd.includes('abbrev-ref')) return { stdout: 'master\n', stderr: '' };
        return { stdout: '', stderr: '' };
      });

      await deliverProject('proj-1', 'Alice', undefined, deps);
      expect(fs.existsSync(path.join(outside, 'capability-marker'))).toBe(false);
      expect(fs.readFileSync(path.join(originalB, 'capability-marker'), 'utf8')).toBe('safe');
      for (const call of mockExecSh.mock.calls.slice(3)) {
        expect(call[1].cwd).not.toBe(repoB);
      }
    } finally {
      if (oldRoots === undefined) delete process.env.PMO_GIT_REPO_ROOTS;
      else process.env.PMO_GIT_REPO_ROOTS = oldRoots;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('#721 branch-only 逐腿人工交付', () => {
  const readyA = () => wu({ metadataObj: { workspaceRoot: '/repo/a', ...evidenceFor('PMO-11-a') } });
  const readyB = () => wu({ metadataObj: { workspaceRoot: '/repo/b', ...evidenceFor('PMO-11-b') } });

  it('逐腿记录 commit 与操作人；首腿后保持部分交付，全部必需腿落档后才写项目级回执', async () => {
    let current = project({ deliveryPolicy: 'branch-only', deliveries: TWO_LEGS });
    const tmpStore = initStore(fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'pmo-branch-only-legs-')));
    const deps = makeDeps({ project: current, snapshots: [readyA(), readyB()] });
    deps.getProject = async () => current;
    deps.updateProject = vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      current = { ...current, ...patch } as ProjectData;
      return current;
    });

    const first = await markProjectDelivered('proj-1', 'Alice', 'external-a', tmpStore, deps, 'PMO-11-a');

    expect(first).toMatchObject({ marked: true, deliverCommit: 'external-a' });
    expect(current.deliveredAt).toBeUndefined();
    expect(current.deliveries).toEqual([
      expect.objectContaining({ branch: 'PMO-11-a', status: 'delivered', deliveredBy: 'Alice', deliverCommit: 'external-a' }),
      expect.objectContaining({ branch: 'PMO-11-b', status: 'pending' }),
    ]);
    expect(current.deliveries![1].deliverCommit).toBeUndefined();
    const partial = await getDeliveryStatus('proj-1', tmpStore, deps);
    expect(partial!.deliveredAt).toBeNull();
    expect(partial!.legs![0]).toMatchObject({ status: 'delivered', deliveredBy: 'Alice', deliverCommit: 'external-a' });
    expect(partial!.legs![1]).toMatchObject({ status: 'pending', deliveredAt: null, deliveredBy: null, deliverCommit: null });

    const second = await markProjectDelivered('proj-1', 'Bob', 'external-b', tmpStore, deps, 'PMO-11-b');

    expect(second).toMatchObject({ marked: true, deliverCommit: 'external-b' });
    expect(current.deliveries).toEqual([
      expect.objectContaining({ branch: 'PMO-11-a', deliveredBy: 'Alice', deliverCommit: 'external-a' }),
      expect.objectContaining({ branch: 'PMO-11-b', status: 'delivered', deliveredBy: 'Bob', deliverCommit: 'external-b' }),
    ]);
    expect(current).toMatchObject({ deliveredBy: 'Bob', deliverCommit: 'external-b' });
    expect(typeof current.deliveredAt).toBe('string');
  });

  it('不同腿并发落档不丢失回执，项目完全交付只播报一次', async () => {
    let current = project({ deliveryPolicy: 'branch-only', channelId: 'ch-concurrent', deliveries: TWO_LEGS });
    const tmpStore = initStore(fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'pmo-branch-only-concurrent-')));
    const deps = makeDeps({ project: current, snapshots: [readyA(), readyB()] });
    deps.getProject = async () => current;
    const lockTails = new Map<string, Promise<void>>();
    deps.withLegLock = async <T>(repo: string, branch: string, callback: () => Promise<T>): Promise<T> => {
      const key = `${repo}\0${branch}`;
      const previous = lockTails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>(resolve => { release = resolve; });
      lockTails.set(key, previous.then(() => next));
      await previous;
      try {
        return await callback();
      } finally {
        release();
      }
    };
    deps.updateProject = vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      current = { ...current, ...patch } as ProjectData;
      return current;
    });

    const outcomes = await Promise.all([
      markProjectDelivered('proj-1', 'Alice', 'external-a', tmpStore, deps, 'PMO-11-a'),
      markProjectDelivered('proj-1', 'Bob', 'external-b', tmpStore, deps, 'PMO-11-b'),
    ]);

    expect(outcomes.every(outcome => outcome.marked)).toBe(true);
    expect(current.deliveries).toEqual([
      expect.objectContaining({ branch: 'PMO-11-a', status: 'delivered', deliverCommit: 'external-a' }),
      expect.objectContaining({ branch: 'PMO-11-b', status: 'delivered', deliverCommit: 'external-b' }),
    ]);
    expect(current.deliveredAt).toBeTruthy();
    expect(await getChannelMessageStore().queryMessages('ch-concurrent', {})).toHaveLength(1);
  });
});

describe('#720 整体评审最终交付门禁', () => {
  const readyA = () => wu({ metadataObj: { workspaceRoot: '/repo/a', ...evidenceFor('PMO-11-a') } });
  const readyB = () => wu({ metadataObj: { workspaceRoot: '/repo/b', ...evidenceFor('PMO-11-b') } });
  const candidate = { id: 'candidate-1', legs: [], implementerIds: [] };

  it('候选未批准时阻塞 auto-merge，批准后才允许逐腿交付', async () => {
    let reviewStatus: 'pending' | 'approved' = 'pending';
    const reviewGate = {
      getReviewStatus: vi.fn(async () => ({ candidate, status: reviewStatus })),
      ensureReview: vi.fn(async () => ({ candidate, status: reviewStatus })),
    };
    mockExecSh.mockImplementation(async (cmd: string) => {
      if (cmd.includes('abbrev-ref')) return { stdout: 'master\n', stderr: '' };
      if (cmd.includes('rev-parse HEAD')) return { stdout: 'aaaa\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const deps = {
      ...makeDeps({
        project: project({ deliveryPolicy: 'auto-merge', overallReviewRequired: true, deliveries: TWO_LEGS }),
        snapshots: [readyA(), readyB()],
      }),
      reviewGate,
    };

    const status = await getDeliveryStatus('proj-1', undefined, deps);
    expect(status!.deliverable).toBe(false);
    expect(status!.missing).toContain('整体评审尚未通过');
    const blocked = await deliverProject('proj-1', 'Alice', undefined, deps);
    expect(blocked).toMatchObject({ delivered: false, reason: 'not-ready' });
    expect(reviewGate.ensureReview).toHaveBeenCalledOnce();
    expect(mockExecSh).not.toHaveBeenCalled();

    reviewStatus = 'approved';
    const delivered = await deliverProject('proj-1', 'Alice', undefined, deps);
    expect(delivered.delivered).toBe(true);
  });

  it('branch-only 人工落档同样拒绝未批准候选', async () => {
    const reviewGate = {
      getReviewStatus: vi.fn(async () => ({ candidate, status: 'pending' as const })),
      ensureReview: vi.fn(async () => ({ candidate, status: 'pending' as const })),
    };
    const deps = {
      ...makeDeps({
        project: project({ deliveryPolicy: 'branch-only', overallReviewRequired: true, deliveries: TWO_LEGS }),
        snapshots: [readyA(), readyB()],
      }),
      reviewGate,
    };

    const outcome = await markProjectDelivered('proj-1', 'Alice', 'external-commit', undefined, deps, 'PMO-11-a');

    expect(outcome).toMatchObject({ marked: false, reason: 'not-ready' });
    expect(reviewGate.ensureReview).toHaveBeenCalledOnce();
    expect(deps.updateProject).not.toHaveBeenCalled();
  });
});
