// P1: review 类 WU 守卫豁免 —— 提交守卫对 review 直接跳过（评审职责是读不是写，
// cwd 解析到父 WU worktree，dev 的提交/工具产物与评审无关）；stepCount 上限放宽到 30，
// 保证 COMPLETE 能走 in_review→done 自动收口（超 30 仍有安全阀强制 in_review）。
// 真实 FileStore（tmpdir）+ 真实 WorkUnitService；git 调用（execSync）、workspace 解析 mock
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { getChannelConfigStore, getChannelMessageStore, initStore } from '../../../core/store.js';
import type { WorkUnitMetadata } from '../../workunit/workunit.types.js';

const { mockExecSync } = vi.hoisted(() => ({
  mockExecSync: vi.fn(),
}));

vi.mock('child_process', () => ({
  // 健康探针已迁 execAsync（回调式 exec）：默认立即成功回调，兼容 2/3 参调用形态
  exec: vi.fn((cmd: any, opts: any, cb: any) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (typeof callback === 'function') callback(null, '', '');
  }),
  execSync: mockExecSync,
  execFile: vi.fn((_cmd: any, _args: any, opts: any, cb: any) => {
    const callback = typeof opts === 'function' ? opts : cb;
    if (typeof callback === 'function') callback(null, '', '');
  }),
}));

const { mockResolveWorkspaceRoot } = vi.hoisted(() => ({
  mockResolveWorkspaceRoot: vi.fn(),
}));

vi.mock('../../workspaces/workspace-store', () => ({
  resolveWorkspaceRoot: mockResolveWorkspaceRoot,
}));

vi.mock('@dommaker/studio-agent', () => ({
  agentRunner: {
    executeLightweight: vi.fn(),
  },
}));

vi.mock('../../knowledge/knowledge-service', () => ({
  knowledgeService: {
    injectContext: vi.fn().mockResolvedValue({ prompt: '', injectedIds: [] }),
    recordOutcome: vi.fn().mockResolvedValue(undefined),
    extractFromExecution: vi.fn().mockResolvedValue(undefined),
  },
}));

import { AgentLoop } from '../agent-loop';

const mockRole = {
  id: 'role-reviewer',
  name: 'reviewer-agent',
  description: 'review wu exemption test agent',
  channels: '[]',
  status: 'active',
  createdAt: new Date(),
  updatedAt: new Date(),
};

interface RecordResultCapable {
  recordResult(target: unknown, result: unknown): Promise<void>;
}

describe('P1: review WU 守卫豁免', () => {
  let testDir: string;
  let fileStore: FileStore;
  let wuService: WorkUnitService;
  let channelId: string;
  let agentLoop: AgentLoop;

  beforeEach(async () => {
    vi.clearAllMocks();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-review-'));
    fileStore = initStore(testDir);
    wuService = new WorkUnitService(fileStore);
    channelId = `ch-review-${Date.now()}`;
    await getChannelConfigStore().create({
      id: channelId, name: '#review-test', type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    agentLoop = new AgentLoop(mockRole, fileStore);
    mockResolveWorkspaceRoot.mockResolvedValue('/tmp/fake-worktree');
    // 父 worktree 有未提交改动（dev 已提交后残留的工具产物）—— 对 review WU 应无影响
    mockExecSync.mockImplementation((cmd: string) =>
      String(cmd).includes('rev-parse') ? 'h1\n' : ' M src/a.ts\n'
    );
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  /** 父 WU（task，带 worktree）+ review 子 WU（active） */
  async function setupReviewWu(metadata?: WorkUnitMetadata) {
    const parent = await wuService.create({
      scope: '实现登录功能', channelId, type: 'task',
      status: 'active', assigneeId: 'instance-dev',
      metadata: { worktreePath: '/tmp/fake-worktree' },
    });
    const reviewWu = await wuService.create({
      scope: '评审登录功能实现', channelId, type: 'review',
      status: 'active', assigneeId: 'instance-reviewer',
      parentId: parent.id,
      ...(metadata ? { metadata } : {}),
    });
    return { parent, reviewWu };
  }

  async function record(wuId: string, action: string, summary = '结果') {
    const wu = (await wuService.getById(wuId))!;
    await (agentLoop).recordResult(
      { workUnit: wu },
      { action, summary },
    );
    return (await wuService.getById(wuId))!;
  }

  it('review WU + 父 worktree 有未提交改动 + COMPLETE → 不打回，in_review → done 自动收口，且全程不碰 git', async () => {
    // reviewReport 模拟 agentStep 协议行解析落档（收口闸 2 要求 review 契约产物非空；
    // 本用例走 recordResult 直调，绕过 agentStep，需预置）
    const { reviewWu } = await setupReviewWu({ reviewReport: { approved: true } });

    const after = await record(reviewWu.id, 'complete', 'LGTM，评审通过');

    expect(after.status).toBe('done');
    const meta: WorkUnitMetadata = JSON.parse(after.metadata!);
    expect(meta.commitGuardHint).toBeUndefined();
    // 豁免 = 连 git status / rev-parse 都不该调用
    expect(mockExecSync).not.toHaveBeenCalled();
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: reviewWu.id });
    expect(messages.some(m => m.authorType === 'agent' && m.content.includes('LGTM'))).toBe(true);
  });

  it('review WU + PROGRESS → 不做无提交监视（不调用 git，不写 lastCommitHash/noCommitSteps）', async () => {
    const { reviewWu } = await setupReviewWu();

    const after = await record(reviewWu.id, 'progress', '还在看代码');

    expect(after.status).toBe('active');
    const meta: WorkUnitMetadata = JSON.parse(after.metadata!);
    expect(meta.lastCommitHash).toBeUndefined();
    expect(meta.noCommitSteps).toBeUndefined();
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it('review WU stepCount 超 15 未超 30 时 COMPLETE → 不被强制拦截，仍走 complete → done 收口', async () => {
    // reviewReport 预置理由同上（收口闸 2 契约产物锚点）
    const { reviewWu } = await setupReviewWu({ stepCount: 15, reviewReport: { approved: true } });

    const after = await record(reviewWu.id, 'complete', '评审通过');

    expect(after.status).toBe('done');
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: reviewWu.id });
    expect(messages.some(m => m.content.includes('步骤数超限'))).toBe(false);
  });

  it('review WU stepCount 超 30 → 安全阀仍生效：强制 in_review 交人工', async () => {
    const { reviewWu } = await setupReviewWu({ stepCount: 30 });

    const after = await record(reviewWu.id, 'progress', '仍在评审');

    expect(after.status).toBe('in_review');
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: reviewWu.id });
    expect(messages.some(m => m.content.includes('步骤数超限'))).toBe(true);
  });

  it('代码类 WU stepCount 超 15 → 强制 in_review（原行为不回归）', async () => {
    const wu = await wuService.create({
      scope: '实现登录功能', channelId, type: 'task',
      status: 'active', assigneeId: 'instance-dev',
      metadata: { stepCount: 15 },
    });

    const after = await record(wu.id, 'progress', '继续中');

    expect(after.status).toBe('in_review');
    const messages = await getChannelMessageStore().queryMessages(channelId, { workUnitId: wu.id });
    expect(messages.some(m => m.content.includes('步骤数超限'))).toBe(true);
  });
});
