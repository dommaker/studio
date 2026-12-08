/**
 * AgentLoop 执行 cwd 解析（#481：F6「WU 绑定 workspace → 记录 root 当 cwd」已退役）
 *
 * - metadata.workspaceRoot 是执行根目录的唯一来源（B3a 归属链直接路径）
 * - #760 起 WU workspaceId 已删除；运行时旧输入即便命中真实 workspace 记录也不产生 cwd 效果
 * - 未绑定 → 不传 workspaceRoot（行为不变）
 * - runLoop 空闲分支（updateIdleState）刷新 lastHeartbeat，且按 45s 节流
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FileStore } from '@dommaker/studio-shared';
import type { AgentProfileData, RuntimeStateData } from '../../agents/persistence-types.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const { mockExecSync } = vi.hoisted(() => ({
  mockExecSync: vi.fn().mockReturnValue('Claude Code CLI version 1.0.0'),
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

const { mockExecuteLightweight } = vi.hoisted(() => ({
  mockExecuteLightweight: vi.fn(),
}));

vi.mock('@dommaker/studio-shared/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/studio-shared/node')>();
  return { ...actual, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } };
});

vi.mock('@dommaker/studio-shared', async (importOriginal) => {
  const orig = await importOriginal() as Record<string, unknown>;
  return {
    ...orig,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  };
});

vi.mock('@dommaker/studio-agent', () => ({
  agentRunner: {
    executeLightweight: mockExecuteLightweight,
  },
}));

const { mockTriggerScheduler } = vi.hoisted(() => ({
  mockTriggerScheduler: {
    registerTrigger: vi.fn(),
    unregisterTrigger: vi.fn(),
    registerExecuteHandler: vi.fn(),
    getStates: vi.fn().mockReturnValue([]),
  },
}));

vi.mock('../../triggers/trigger-registry', () => ({
  getTriggerScheduler: () => mockTriggerScheduler,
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
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { getAgentStore, initStore } from '../../../core/store.js';

// #219：workspace-store 在 import 期冻结 WORKSPACES_DIR = studioPath('workspaces')，
// STUDIO_HOME 已被 setup 钉到每文件隔离根 —— 测试写记录必须落在同一根下，
// 既不触真实 ~/.studio，也与 SUT 读取路径一致。
const WORKSPACES_DIR = path.join(process.env.STUDIO_HOME ?? path.join(os.homedir(), '.studio'), 'workspaces');

function makeRole(): AgentProfileData {
  const now = new Date().toISOString();
  return {
    id: `role-f6-${Date.now()}`,
    name: 'f6-agent',
    description: 'task executor',
    channels: '[]',
    status: 'active',
    provider: 'claude',
    createdAt: now,
    updatedAt: now,
  };
}

describe('AgentLoop 执行 cwd 解析（#481）+ idle heartbeat', () => {
  let testDir: string;
  let fileStore: FileStore;
  let workUnitService: WorkUnitService;
  let wsId: string;
  let wsRoot: string;

  beforeEach(() => {
    vi.clearAllMocks();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-loop-f6-'));
    fileStore = initStore(testDir);
    workUnitService = new WorkUnitService(fileStore);
    // 真实 workspace 记录（workspace-store 读 $STUDIO_HOME/workspaces 隔离根，与模块约定一致）
    wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'f6-ws-root-'));
    wsId = `ws-f6-loop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    fs.mkdirSync(WORKSPACES_DIR, { recursive: true });
    fs.writeFileSync(path.join(WORKSPACES_DIR, `${wsId}.json`), JSON.stringify({
      id: wsId, name: 'f6-loop-test', workspaceRoot: wsRoot,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }));
    mockExecuteLightweight.mockResolvedValue({ success: true, outputText: 'ACTION: COMPLETE:done' });
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(testDir, { recursive: true, force: true });
    fs.rmSync(wsRoot, { recursive: true, force: true });
    try { fs.unlinkSync(path.join(WORKSPACES_DIR, `${wsId}.json`)); } catch { /* already gone */ }
  });

  /** 直接调用私有 agentStep，返回 executeLightweight 收到的 task */
  async function runStep(loop: AgentLoop, wuId: string) {
    const wu = await workUnitService.getById(wuId);
    expect(wu).toBeTruthy();
    await loop.agentStep({ workUnit: wu });
    expect(mockExecuteLightweight).toHaveBeenCalledTimes(1);
    return mockExecuteLightweight.mock.calls[0][0];
  }

  it('#760：运行时旧输入 workspaceId（真实记录存在）不产生 cwd 效果 → 不传 workspaceRoot', async () => {
    const loop = new AgentLoop(makeRole(), fileStore);
    const input = { scope: 'bound task', channelId: null, workspaceId: wsId };
    const wu = await workUnitService.create(input);

    const task = await runStep(loop, wu.id);

    // F6 旧行为是「拿该记录的 workspaceRoot 当 cwd」——已随执行面退役；
    // 记录的 root 是启动时一次性抄件，不再是任何执行目录的来源
    expect(task.parameters.workspaceRoot).toBeUndefined();
  });

  it('metadata.workspaceRoot（B3a 归属链直接路径）→ executeLightweight 收到 parameters.workspaceRoot', async () => {
    const loop = new AgentLoop(makeRole(), fileStore);
    const wu = await workUnitService.create({
      scope: 'attributed task', channelId: null,
      metadata: { workspaceRoot: wsRoot },
    });

    let capabilityRealRoot: string | undefined;
    mockExecuteLightweight.mockImplementation(async (task: { parameters: { workspaceRoot: string } }) => {
      // fd 只在 runner 回调期间存活；必须在此时校验 capability 仍指向原执行根。
      capabilityRealRoot = fs.realpathSync(task.parameters.workspaceRoot);
      return { success: true, outputText: 'ACTION: COMPLETE:done' };
    });
    const task = await runStep(loop, wu.id);

    expect(task.parameters.workspaceRoot).toMatch(new RegExp(`^/proc/${process.pid}/fd/\\d+$`));
    expect(capabilityRealRoot).toBe(wsRoot);
  });

  it('unbound WorkUnit → no workspaceRoot passed (unchanged behavior)', async () => {
    const loop = new AgentLoop(makeRole(), fileStore);
    const wu = await workUnitService.create({ scope: 'unbound task', channelId: null });

    const task = await runStep(loop, wu.id);

    expect(task.parameters.workspaceRoot).toBeUndefined();
  });

  it('运行时旧输入指向缺失 workspace 记录 → no workspaceRoot (fallback, no crash)', async () => {
    const loop = new AgentLoop(makeRole(), fileStore);
    const input = { scope: 'stale binding', channelId: null, workspaceId: 'ws-f6-missing' };
    const wu = await workUnitService.create(input);

    const task = await runStep(loop, wu.id);

    expect(task.parameters.workspaceRoot).toBeUndefined();
  });

  describe('idle heartbeat (F6-fix)', () => {
    async function setupLoopWithInstance(): Promise<{ loop: AgentLoop; instanceId: string }> {
      const instanceId = `inst-f6-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const now = new Date().toISOString();
      const state: RuntimeStateData = {
        id: instanceId, roleId: 'role-f6', sessionId: null, status: 'idle',
        currentWorkUnitId: null, startedAt: now, terminatedAt: null,
        lastHeartbeat: null, metadata: null, pid: process.pid,
      };
      await getAgentStore().createState(instanceId, state);
      const loop = new AgentLoop(makeRole(), fileStore, { instance: state });
      return { loop, instanceId };
    }

    it('idle branch updates lastHeartbeat (agent-timeout-scan keeps it alive)', async () => {
      const { loop, instanceId } = await setupLoopWithInstance();

      await loop.updateIdleState();

      const state = await getAgentStore().getState(instanceId);
      expect(state!.status).toBe('idle');
      expect(state!.lastHeartbeat).toBeTruthy();
    });

    it('heartbeat is throttled — second idle tick within 45s does not rewrite it', async () => {
      const { loop, instanceId } = await setupLoopWithInstance();

      await loop.updateIdleState();
      const hb1 = (await getAgentStore().getState(instanceId))!.lastHeartbeat;

      await loop.updateIdleState();
      const state = await getAgentStore().getState(instanceId);
      // status 仍更新，但心跳被节流（同一时间戳）
      expect(state!.status).toBe('idle');
      expect(state!.lastHeartbeat).toBe(hb1);
    });

    it('heartbeat refreshes again after the throttle interval', async () => {
      vi.useFakeTimers();
      const { loop, instanceId } = await setupLoopWithInstance();

      await loop.updateIdleState();
      // 把已存心跳回拨到 60s 前，并模拟上次心跳发生在 46s 前（超过 45s 节流窗口）
      await getAgentStore().updateState(instanceId, { lastHeartbeat: new Date(Date.now() - 60_000).toISOString() });
      vi.setSystemTime(Date.now() + 46_000);

      await loop.updateIdleState();

      const hb = (await getAgentStore().getState(instanceId))!.lastHeartbeat!;
      expect(new Date(hb).getTime()).toBeGreaterThan(Date.now() - 10_000);
    });
  });
});
