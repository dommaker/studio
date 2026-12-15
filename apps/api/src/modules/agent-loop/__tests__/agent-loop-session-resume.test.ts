// #94 会话号 per-WU 化与续用降级：agent-loop 续用判定只信档案 metadata.sessionId
// （实例单槽位废弃——并行互踩 + 重启孤儿化）。claude 额外要求会话文件
// ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl 存在（cwd = 本步最终 workspaceRoot）；
// 续用步报「会话不存在」→ 换发新 sessionId 降级重试一次。
// HOME 经 vi.stubEnv 指向 tmpdir 造会话文件；真实 FileStore（tmpdir）+ 真实 WorkUnitService；
// CLI 执行 mock；#481/#760：执行根只经 metadata.workspaceRoot 注入，WU legacy workspaceId 已删除。
// #543：降级重试序收编 loop/step-retry-policy 后，重试细节断言（占额/簿记/prompt 重算）
// 移 loop/__tests__/step-retry-policy.test.ts 直测（fake executor），本文件只留整类构造的
// 续用判定/形态接线与降级路径冒烟。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore } from '@dommaker/studio-shared';
import type { ChannelMessageData } from '../../channels/persistence-types.js';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { ExecutionJournal } from '../../workunit/index.js';
import { getAgentStore, getChannelConfigStore, getChannelMessageStore, initStore } from '../../../core/store.js';
import type { WorkUnitMetadata } from '../../workunit/workunit.types.js';
import type { AgentTask } from '@dommaker/studio-agent';
import { claudeCwdSlug } from '../session-resume.js';

const { mockExecuteLightweight } = vi.hoisted(() => ({
  mockExecuteLightweight: vi.fn(),
}));

vi.mock('@dommaker/studio-agent', () => ({
  agentRunner: {
    executeLightweight: mockExecuteLightweight,
  },
}));

vi.mock('../../knowledge/knowledge-service', () => {
  const knowledgeService = {
    injectContext: vi.fn().mockResolvedValue({ prompt: '', injectedIds: [] }),
    recordOutcome: vi.fn().mockResolvedValue(undefined),
    extractFromExecution: vi.fn().mockResolvedValue(undefined),
  };
  return {
    knowledgeService,
    knowledgePorts: { consume: knowledgeService, produce: knowledgeService, track: knowledgeService },
  };
});

import { AgentLoop } from '../agent-loop';

const mockRole = {
  id: 'role-resume',
  name: 'resume-agent',
  description: 'session resume test agent',
  channels: '[]',
  status: 'active',
  createdAt: new Date(),
  updatedAt: new Date(),
};

interface AgentStepCapable {
  agentStep(target: unknown): Promise<{ action: string; summary: string; metadataUpdates?: Partial<WorkUnitMetadata> }>;
  recordResult(target: unknown, result: unknown): Promise<void>;
}

interface InstanceHolder {
  instance: { id: string; sessionId: string | null } | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** metadata.workspaceRoot 注入值 = 本步最终 cwd（无 .git，不走 worktree 分支） */
let FAKE_CWD: string;

const SUCCESS_RESULT = {
  success: true, outputText: 'ACTION: PROGRESS:继续',
  logFile: '/tmp/log', worktree: '/tmp/wt', outputFiles: [], sessionCount: 1,
};

describe('#94: 会话号 per-WU 化与续用降级', () => {
  let testDir: string;
  let homeDir: string;
  let fileStore: FileStore;
  let wuService: WorkUnitService;
  let channelId: string;
  let agentLoop: AgentLoop;

  beforeEach(async () => {
    vi.clearAllMocks();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-resume-'));
    FAKE_CWD = path.join(testDir, 'fake-worktree');
    fs.mkdirSync(FAKE_CWD);
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-home-'));
    vi.stubEnv('HOME', homeDir);
    fileStore = initStore(testDir);
    wuService = new WorkUnitService(fileStore);
    channelId = `ch-resume-${Date.now()}`;
    await getChannelConfigStore().create({
      id: channelId, name: '#resume-test', type: 'rnd',
       defaultPath: null,
      discordChannelId: null, discordWebhookUrl: null, members: '[]',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    agentLoop = new AgentLoop(mockRole, fileStore);
    mockExecuteLightweight.mockResolvedValue({ ...SUCCESS_RESULT });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(testDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  async function setupWorkUnit(metadata?: WorkUnitMetadata) {
    const wu = await wuService.create({
      scope: '实现登录功能', channelId, type: 'task',
      status: 'active', assigneeId: 'instance-1',
      metadata: { workspaceRoot: FAKE_CWD, ...metadata },
    });
    const anchor: ChannelMessageData = {
      id: 'anchor-1', channelId, authorType: 'human', agentName: null,
      content: '@resume-agent 实现登录功能', replyToId: null, meta: '{}',
      workUnitId: wu.id, createdAt: new Date().toISOString(),
    };
    await getChannelMessageStore().appendMessage(channelId, anchor);
    return wu;
  }

  /** 在 stub 的 HOME 下造 claude 会话文件（<cwd-slug>/<sessionId>.jsonl） */
  function createClaudeSessionFile(sessionId: string, cwd = FAKE_CWD): void {
    const dir = path.join(homeDir, '.claude', 'projects', claudeCwdSlug(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), '');
  }

  /** 注入带初始 sessionId 的 RuntimeInstance state（验证 agent-loop 不再读写该槽位） */
  async function injectInstance(sessionId: string | null): Promise<string> {
    const instanceId = 'inst-resume-1';
    const instance = {
      id: instanceId, roleId: mockRole.id, sessionId,
      status: 'idle', currentWorkUnitId: null,
      startedAt: new Date().toISOString(), terminatedAt: null,
      lastHeartbeat: null, metadata: null, pid: process.pid,
    };
    await getAgentStore().createState(instanceId, instance);
    agentLoop = new AgentLoop(mockRole, fileStore, { instance });
    return instanceId;
  }

  function taskAt(index: number): AgentTask {
    return mockExecuteLightweight.mock.calls.at(index)![0] as AgentTask;
  }

  function lastTask(): AgentTask {
    return taskAt(-1);
  }

  it('无 metadata.sessionId → 新建：claude 传新 UUID、无 sessionResume、lastSessionResumed=false', async () => {
    const wu = await setupWorkUnit();

    const step = await (agentLoop).agentStep({ workUnit: wu });

    const task = lastTask();
    expect(task.parameters?.sessionId).toMatch(UUID_RE);
    expect(task.parameters?.sessionResume).toBeUndefined();
    expect(step.metadataUpdates?.sessionCount).toBe(1);
    expect(step.metadataUpdates?.lastSessionResumed).toBe(false);
  });

  it('metadata.sessionId + 会话文件在 → 续用：sessionResume=true、sessionResumes=1、lastSessionResumed=true', async () => {
    createClaudeSessionFile('sess-wu1');
    const wu = await setupWorkUnit({ sessionId: 'sess-wu1', sessionCount: 1 });

    const step = await (agentLoop).agentStep({ workUnit: wu });

    const task = lastTask();
    expect(task.parameters?.sessionId).toBe('sess-wu1');
    expect(task.parameters?.sessionResume).toBe(true);
    expect(step.metadataUpdates?.sessionResumes).toBe(1);
    expect(step.metadataUpdates?.lastSessionResumed).toBe(true);
    // 续用不重新签发 sessionId、不消耗新会话额度
    expect(step.metadataUpdates).not.toHaveProperty('sessionId');
    expect(step.metadataUpdates).not.toHaveProperty('sessionCount');
  });

  it('metadata.sessionId 有但会话文件缺（claude）→ 新建分支：sessionCount 1→2、lastSessionResumed=false', async () => {
    const wu = await setupWorkUnit({ sessionId: 'sess-gone', sessionCount: 1 });

    const step = await (agentLoop).agentStep({ workUnit: wu });

    const task = lastTask();
    expect(task.parameters?.sessionResume).toBeUndefined();
    expect(task.parameters?.sessionId).toMatch(UUID_RE);
    expect(task.parameters?.sessionId).not.toBe('sess-gone');
    expect(step.metadataUpdates?.sessionId).toBe(task.parameters?.sessionId);
    expect(step.metadataUpdates?.sessionCount).toBe(2);
    expect(step.metadataUpdates?.lastSessionResumed).toBe(false);
  });

  it('并行互踩回归：同 loop 交替执行各有 sessionId 的 WU-A/WU-B → 各自续用自己的号', async () => {
    createClaudeSessionFile('sess-a');
    createClaudeSessionFile('sess-b');
    const wuA = await setupWorkUnit({ sessionId: 'sess-a', sessionCount: 1 });
    const wuB = await setupWorkUnit({ sessionId: 'sess-b', sessionCount: 1 });

    const stepA1 = await (agentLoop).agentStep({ workUnit: wuA });
    const stepB = await (agentLoop).agentStep({ workUnit: wuB });
    const stepA2 = await (agentLoop).agentStep({ workUnit: wuA });

    expect(taskAt(0).parameters?.sessionId).toBe('sess-a');
    expect(taskAt(0).parameters?.sessionResume).toBe(true);
    expect(taskAt(1).parameters?.sessionId).toBe('sess-b');
    expect(taskAt(1).parameters?.sessionResume).toBe(true);
    expect(taskAt(2).parameters?.sessionId).toBe('sess-a');
    expect(taskAt(2).parameters?.sessionResume).toBe(true);
    for (const step of [stepA1, stepB, stepA2]) {
      expect(step.metadataUpdates?.lastSessionResumed).toBe(true);
    }
  });

  it('重启场景：loop 无 instance 槽位（this.instance=null）+ metadata.sessionId + 文件在 → 续用', async () => {
    createClaudeSessionFile('sess-survives-restart');
    // 不 injectInstance —— AgentLoop 未 start()，this.instance 为 null（等价重启后新实例 sessionId=null）
    const wu = await setupWorkUnit({ sessionId: 'sess-survives-restart', sessionCount: 1 });

    const step = await (agentLoop).agentStep({ workUnit: wu });

    expect(lastTask().parameters?.sessionId).toBe('sess-survives-restart');
    expect(lastTask().parameters?.sessionResume).toBe(true);
    expect(step.metadataUpdates?.lastSessionResumed).toBe(true);
  });

  it('kimi：档案有 CLI 会话号（cliSessionId）→ 续用传该号 + sessionResume；无 → 新建不传 sessionId（#639）', async () => {
    const kimiLoop = new AgentLoop({ ...mockRole, provider: 'kimi' } as typeof mockRole, fileStore);

    // 新建：不传 sessionId（kimi --session 是续用语义，对未使用 id 会报错，CLI 自建会话）
    const wu = await setupWorkUnit();
    const step1 = await (kimiLoop).agentStep({ workUnit: wu });
    expect(lastTask().parameters?.sessionId).toBeUndefined();
    expect(lastTask().parameters?.sessionResume).toBeUndefined();
    expect(step1.metadataUpdates?.lastSessionResumed).toBe(false);
    expect(typeof step1.metadataUpdates?.sessionId).toBe('string');

    // 同一 WU 第二步：档案有 CLI 会话号 → 点名续用（cli-adapter 侧转 --session <id>）
    await new ExecutionJournal().recordStepResult({
      wu, metadata: {}, action: 'progress',
      result: { action: 'progress', summary: 'seed cli session', metadataUpdates: { sessionId: step1.metadataUpdates!.sessionId!, sessionCount: 1, cliSessionId: 'session_6bc14e1d' } },
      guardUpdates: {}, freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    const wu2 = (await wuService.getById(wu.id))!;
    const step2 = await (kimiLoop).agentStep({ workUnit: wu2 });
    expect(lastTask().parameters?.sessionId).toBe('session_6bc14e1d');
    expect(lastTask().parameters?.sessionResume).toBe(true);
    expect(step2.metadataUpdates?.lastSessionResumed).toBe(true);
  });

  it('kimi：旧档案只有自建 UUID（无 cliSessionId）→ 新建（#639：不再 cwd 维度接最新）', async () => {
    const kimiLoop = new AgentLoop({ ...mockRole, provider: 'kimi' } as typeof mockRole, fileStore);
    const wu = await setupWorkUnit({ sessionId: 'legacy-uuid', sessionCount: 1 });

    const step = await (kimiLoop).agentStep({ workUnit: wu });

    expect(lastTask().parameters?.sessionId).toBeUndefined();
    expect(lastTask().parameters?.sessionResume).toBeUndefined();
    expect(step.metadataUpdates?.lastSessionResumed).toBe(false);
    expect(step.metadataUpdates?.sessionCount).toBe(2);
  });

  it('#639 AC1：同 cwd 交错执行两个 kimi WU → 各自按自己的 CLI 会话号续用，不接「最新」', async () => {
    const kimiLoop = new AgentLoop({ ...mockRole, provider: 'kimi' } as typeof mockRole, fileStore);
    const wuA = await setupWorkUnit({ sessionId: 'uuid-a', sessionCount: 1, cliSessionId: 'session_aaa' });
    const wuB = await setupWorkUnit({ sessionId: 'uuid-b', sessionCount: 1, cliSessionId: 'session_bbb' });

    await (kimiLoop).agentStep({ workUnit: wuA });
    await (kimiLoop).agentStep({ workUnit: wuB });
    await (kimiLoop).agentStep({ workUnit: wuA });

    expect(taskAt(0).parameters?.sessionId).toBe('session_aaa');
    expect(taskAt(0).parameters?.sessionResume).toBe(true);
    expect(taskAt(1).parameters?.sessionId).toBe('session_bbb');
    expect(taskAt(2).parameters?.sessionId).toBe('session_aaa');
  });

  it('#639：成功步从 rawOutput 解析 CLI 会话号落档（kimi resume_hint / claude result 行）', async () => {
    const kimiLoop = new AgentLoop({ ...mockRole, provider: 'kimi' } as typeof mockRole, fileStore);
    mockExecuteLightweight.mockResolvedValue({
      ...SUCCESS_RESULT,
      rawOutput: [
        '{"role":"meta","type":"system.version","version":"0.36.1"}',
        '{"role":"assistant","content":"OK"}',
        '{"role":"meta","type":"session.resume_hint","session_id":"session_kimi_1","command":"kimi -r session_kimi_1"}',
      ].join('\n'),
    });
    const kimiWu = await setupWorkUnit();
    const kimiStep = await (kimiLoop).agentStep({ workUnit: kimiWu });
    expect(kimiStep.metadataUpdates?.cliSessionId).toBe('session_kimi_1');

    mockExecuteLightweight.mockResolvedValue({
      ...SUCCESS_RESULT,
      rawOutput: '{"type":"result","subtype":"success","is_error":false,"result":"OK","session_id":"410653b6-4d19-441d-828f-43c8a5c60526"}',
    });
    const claudeWu = await setupWorkUnit();
    const claudeStep = await (agentLoop).agentStep({ workUnit: claudeWu });
    expect(claudeStep.metadataUpdates?.cliSessionId).toBe('410653b6-4d19-441d-828f-43c8a5c60526');
  });

  it('#639：rawOutput 无 CLI 会话号 → 不落档（诚实口径，不编造）', async () => {
    const kimiLoop = new AgentLoop({ ...mockRole, provider: 'kimi' } as typeof mockRole, fileStore);
    const wu = await setupWorkUnit();

    const step = await (kimiLoop).agentStep({ workUnit: wu });

    expect(step.metadataUpdates).not.toHaveProperty('cliSessionId');
  });

  it('instance 槽位不再读写：新建后 fileStore 里的 state.sessionId 仍为初始值', async () => {
    const instanceId = await injectInstance('sess-stale');
    const wu = await setupWorkUnit();

    await (agentLoop).agentStep({ workUnit: wu });

    const state = await getAgentStore().getState(instanceId);
    expect(state?.sessionId).toBe('sess-stale');
    expect(agentLoop.currentInstance?.sessionId).toBe('sess-stale');
  });

  it('首 step（新建）执行失败 → 重置 sessionId 但 sessionCount 计入（#95），下一步按新建重试', async () => {
    const wu = await setupWorkUnit();
    mockExecuteLightweight.mockResolvedValue({
      success: false, error: 'CLI boom', logFile: '/tmp/log', worktree: '/tmp/wt',
      outputFiles: [], sessionCount: 1,
    });

    const step = await (agentLoop).agentStep({ workUnit: wu });

    expect(step.action).toBe('failed');
    expect(step.metadataUpdates).not.toHaveProperty('sessionId');
    expect(step.metadataUpdates!.sessionCount).toBe(1);

    // 下一步重新按新建签发
    mockExecuteLightweight.mockResolvedValue({ ...SUCCESS_RESULT });
    await (agentLoop).agentStep({ workUnit: (await wuService.getById(wu.id))! });
    expect(lastTask().parameters?.sessionId).toMatch(UUID_RE);
    expect(lastTask().parameters?.sessionResume).toBeUndefined();
  });

  it('续用步报「会话不存在」→ 触发降级重试（接线冒烟；占额/簿记/prompt 重算细节见 loop/__tests__/step-retry-policy 直测）', async () => {
    createClaudeSessionFile('sess-lost');
    const wu = await setupWorkUnit({ sessionId: 'sess-lost', sessionCount: 1 });
    // 降级重试复用同一 task 对象改 parameters（#94 设计）——首次调用形态需在调用时快照
    let firstCallParams: AgentTask['parameters'] | undefined;
    mockExecuteLightweight.mockImplementationOnce(async (task: AgentTask) => {
      firstCallParams = { ...task.parameters };
      return {
        success: false, error: 'No conversation found with session ID sess-lost',
        logFile: '/tmp/log', worktree: '/tmp/wt', outputFiles: [], sessionCount: 1,
      };
    });

    const step = await (agentLoop).agentStep({ workUnit: wu });

    // 接线：首次续用形态失败 → 策略改参重试一次（新建形态）→ 成功走正常路径
    expect(mockExecuteLightweight).toHaveBeenCalledTimes(2);
    expect(firstCallParams?.sessionId).toBe('sess-lost');
    expect(firstCallParams?.sessionResume).toBe(true);
    const retryParams = taskAt(1).parameters!;
    expect(retryParams.sessionId).toMatch(UUID_RE);
    expect(retryParams.sessionId).not.toBe('sess-lost');
    expect(retryParams.sessionResume).toBeUndefined();
    expect(step.action).toBe('progress');
    expect(step.metadataUpdates?.sessionId).toBe(retryParams.sessionId);
    expect(step.metadataUpdates?.sessionCount).toBe(2);
    // 续用实际失败 → sessionResumes 不计（#94 起只计实际续用成功的步；agent-loop 据 retried outcome 翻 sessionResumed=false 的接线断言）
    expect(step.metadataUpdates).not.toHaveProperty('sessionResumes');
  });

  it('续用步报非续用类错误（CLI boom）→ 不触发降级重试，action=failed', async () => {
    createClaudeSessionFile('sess-wu1');
    const wu = await setupWorkUnit({ sessionId: 'sess-wu1', sessionCount: 1 });
    mockExecuteLightweight.mockResolvedValue({
      success: false, error: 'CLI boom', logFile: '/tmp/log', worktree: '/tmp/wt',
      outputFiles: [], sessionCount: 1,
    });

    const step = await (agentLoop).agentStep({ workUnit: wu });

    expect(mockExecuteLightweight).toHaveBeenCalledTimes(1);
    expect(step.action).toBe('failed');
  });

  it('降级重试仍失败 → action=failed（接线冒烟；簿记回滚/记账/errorType 细节见 loop/__tests__/step-retry-policy 直测）', async () => {
    createClaudeSessionFile('sess-lost');
    const wu = await setupWorkUnit({ sessionId: 'sess-lost', sessionCount: 1 });
    mockExecuteLightweight.mockResolvedValue({
      success: false, error: 'No conversation found with session ID sess-lost',
      logFile: '/tmp/log', worktree: '/tmp/wt', outputFiles: [], sessionCount: 1,
    });

    const step = await (agentLoop).agentStep({ workUnit: wu });

    expect(mockExecuteLightweight).toHaveBeenCalledTimes(2);
    expect(step.action).toBe('failed');
    expect(step.metadataUpdates).not.toHaveProperty('sessionId');
    expect(step.metadataUpdates!.sessionCount).toBe(2);
  });

  it('#95: 续用降级（check 判命中、执行才发现会话丢失）→ 重试 prompt 注入前序进展段', async () => {
    createClaudeSessionFile('sess-lost');
    const wu = await setupWorkUnit({
      sessionId: 'sess-lost', sessionCount: 1, stepCount: 2,
      progressLog: [{ step: 1, action: 'progress', summary: '完成数据层', at: '2026-08-12T10:00:00Z' }],
    });
    // 首次调用（续用形态）报「会话不存在」→ 触发降级；重试走默认成功。
    // 降级复用同一 task 对象改 prompt（#95）——首次 prompt 需在调用时快照（对象引用会被改写）。
    let firstPrompt: string | undefined;
    mockExecuteLightweight.mockImplementationOnce(async (task: AgentTask) => {
      firstPrompt = task.prompt;
      return {
        success: false, error: 'No conversation found with session ID sess-lost',
        logFile: '/tmp/log', worktree: '/tmp/wt', outputFiles: [], sessionCount: 1,
      };
    });

    const step = await (agentLoop).agentStep({ workUnit: wu });

    expect(mockExecuteLightweight).toHaveBeenCalledTimes(2);
    expect(step.action).toBe('progress');
    // 首次（续用形态）不注入；降级重试（新建形态）注入前序进展
    expect(firstPrompt).not.toContain('## 前序进展');
    expect(taskAt(1).prompt).toContain('## 前序进展');
    expect(taskAt(1).prompt).toContain('完成数据层');
  });

  it('续用步抛异常（spawn 失败）→ catch 分支不降级：只调用一次、need_input、档案 sessionId 保留', async () => {
    createClaudeSessionFile('sess-wu1');
    const wu = await setupWorkUnit({ sessionId: 'sess-wu1', sessionCount: 1 });
    mockExecuteLightweight.mockRejectedValue(new Error('spawn claude ENOENT'));

    const step = await (agentLoop).agentStep({ workUnit: wu });

    expect(mockExecuteLightweight).toHaveBeenCalledTimes(1);
    expect(step.action).toBe('need_input');
    // 会话簿记不清（会话本身仍在，保留给下一步续用）
    expect(step.metadataUpdates).not.toHaveProperty('sessionId');
    expect(step.metadataUpdates).not.toHaveProperty('sessionCount');
  });

  it('失败步 fire-and-forget 事件在数据目录清理后不产生未处理拒绝', async () => {
    const wu = await setupWorkUnit();
    mockExecuteLightweight.mockRejectedValue(new Error('spawn claude ENOENT'));

    const step = await (agentLoop).agentStep({ workUnit: wu });
    expect(step.action).toBe('need_input');
    fs.rmSync(path.join(testDir, 'workunits', 'runs', wu.id), { recursive: true, force: true });
    await new Promise(resolve => setTimeout(resolve, 30));
  });

  it('#95: 续用不命中（会话文件缺）且 stepCount>0 → task.prompt 注入前序进展段', async () => {
    const wu = await setupWorkUnit({
      sessionId: 'sess-gone', sessionCount: 1, stepCount: 2,
      progressLog: [{ step: 1, action: 'progress', summary: '完成数据层', at: '2026-08-12T10:00:00Z' }],
    });

    await (agentLoop).agentStep({ workUnit: wu });

    expect(lastTask().prompt).toContain('## 前序进展');
    expect(lastTask().prompt).toContain('完成数据层');
  });

  it('#95: 续用命中（会话文件在）→ task.prompt 不注入前序进展段', async () => {
    createClaudeSessionFile('sess-live');
    const wu = await setupWorkUnit({
      sessionId: 'sess-live', sessionCount: 1, stepCount: 2,
      progressLog: [{ step: 1, action: 'progress', summary: '完成数据层', at: '2026-08-12T10:00:00Z' }],
    });

    await (agentLoop).agentStep({ workUnit: wu });

    expect(lastTask().prompt).not.toContain('## 前序进展');
  });
});
