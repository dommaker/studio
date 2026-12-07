/**
 * SystemExecutor 单元测试
 *
 * AC-1.6 ~ AC-1.10
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getAgentStore, initStore } from '../../../core/store.js';
import type { AgentStore } from '../persistence.js';

// Mock @dommaker/studio-shared/node 的 execSh + provider helpers
const { mockExecSh, mockPrepareAgentSandbox } = vi.hoisted(() => ({
  mockExecSh: vi.fn(),
  mockPrepareAgentSandbox: vi.fn(),
}));
const { mockResolveProvider } = vi.hoisted(() => ({
  mockResolveProvider: vi.fn(),
}));
const { mockBuildArgs } = vi.hoisted(() => ({
  mockBuildArgs: vi.fn(),
}));

vi.mock('@dommaker/studio-shared/node', async (importOriginal) => ({
  ...await importOriginal<typeof import('@dommaker/studio-shared/node')>(),
  resolveWorkspacesDir: () => '/tmp/studio-test-workspaces',
  execSh: mockExecSh,
  prepareAgentSandbox: mockPrepareAgentSandbox,
  resolveProviderDefinition: mockResolveProvider,
  buildArgsFromTemplate: mockBuildArgs,
  // F1: default-provider → cli-scanner 模块初始化需要（返回空 = 本测试不涉及 CLI 探测）
  listScanProviders: vi.fn(() => []),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { SystemExecutor, StudioRoleNotConfiguredError, SystemExecutorJsonParseError } from '../system-executor.js';
import { ensureStudioProfile } from '../agent-profile.service.js';
import { isSystemRole } from '../../../core/system-role.js';
import { logger } from '@dommaker/studio-shared/node';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'system-executor-test-'));
}

describe('SystemExecutor', () => {
  let tmpDir: string;
  let agentStore: AgentStore;
  let eventsFile: string;
  let executor: SystemExecutor;

  beforeEach(() => {
    tmpDir = createTempDir();
    initStore(tmpDir);
    agentStore = getAgentStore();
    eventsFile = path.join(tmpDir, 'studio-events.jsonl');
    executor = new SystemExecutor(agentStore, eventsFile);

    // Default provider mock：claude provider
    mockResolveProvider.mockReturnValue({
      id: 'claude',
      displayName: 'Claude Code',
      binaries: ['claude'],
      spawn: { baseArgs: ['--print', '--output-format', '{outputFormat}'], defaultOutputFormat: 'json', promptViaStdin: true },
    });
    mockBuildArgs.mockReturnValue({
      args: ['--print', '--output-format', 'json'],
      promptViaStdin: true,
    });
    mockExecSh.mockReset();
    mockPrepareAgentSandbox.mockReset();
    mockPrepareAgentSandbox.mockImplementation(async ({ command, env }) => ({
      command, env: { ...env, STUDIO_AGENT_TOKEN: 'sta_fake_sec05' }, dispose: vi.fn().mockResolvedValue(undefined),
    }));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('AC-1.7 run()', () => {
    it('返回 SystemExecutorResult（output + usage + durationMs）', async () => {
      await ensureStudioProfile(agentStore);
      // 更新 studio 角色 provider=claude
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({
        stdout: JSON.stringify({ result: 'hello', usage: { input_tokens: 100, output_tokens: 50 } }),
        stderr: '',
      });

      const result = await executor.run('test prompt');
      expect(result.output).toContain('hello');
      expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('CLI 输出非 JSON 时 usage=undefined，output 返回原始 stdout', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: 'plain text output', stderr: '' });

      const result = await executor.run('test');
      expect(result.output).toBe('plain text output');
      expect(result.usage).toBeUndefined();
    });

    it('stream-json 数组输出时从末位 result 事件提取 usage（#364）', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({
        stdout: JSON.stringify([
          { type: 'system', subtype: 'init', session_id: 'x' },
          { type: 'result', subtype: 'success', is_error: false, result: '{}', usage: { input_tokens: 10, output_tokens: 5 } },
        ]),
        stderr: '',
      });

      const result = await executor.run('test');
      expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    });
  });

  describe('AC-1.8 runJson<T>()', () => {
    it('解析 JSON 输出返回 T', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      const mockResult = { duplicates: [{ keep: 'id1', merge: ['id2'], reason: 'same' }] };
      mockExecSh.mockResolvedValue({ stdout: JSON.stringify(mockResult), stderr: '' });

      const result = await executor.runJson<{ duplicates: unknown[] }>('dedup prompt');
      expect(result.duplicates).toHaveLength(1);
      expect((result.duplicates[0] as { keep: string }).keep).toBe('id1');
    });

    it('runJsonDetailed 保留解析值和真实 token usage', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });
      mockExecSh.mockResolvedValue({
        stdout: JSON.stringify({
          type: 'result',
          result: JSON.stringify({ questions: [{ query: 'fictional query' }] }),
          usage: { input_tokens: 12, output_tokens: 7 },
        }),
        stderr: '',
      });

      const result = await executor.runJsonDetailed<{ questions: unknown[] }>('candidate prompt');

      expect(result.value.questions).toHaveLength(1);
      expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 7 });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('claude --output-format json --verbose 输出为 stream-json 数组时，取末位 result 事件的 .result 解析', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      // 真实捕获形态（/tmp/e2e-351/claude-probe.json）：单行 JSON 数组，
      // 模型产出藏在末位 type=result 事件的 .result 字符串里
      const modelJson = JSON.stringify({ products: [{ title: 'P1' }] });
      mockExecSh.mockResolvedValue({
        stdout: JSON.stringify([
          { type: 'system', subtype: 'init', session_id: 'x' },
          { type: 'assistant', message: { content: [{ type: 'text', text: modelJson }] } },
          { type: 'result', subtype: 'success', is_error: false, result: modelJson, usage: { input_tokens: 10, output_tokens: 5 } },
        ]),
        stderr: '',
      });

      const result = await executor.runJson<{ products: unknown[] }>('distill prompt');
      expect(result.products).toHaveLength(1);
    });

    it('单 result envelope 形态（claude 无 --verbose）同样解包 .result', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      // 真实捕获形态（/tmp/e2e-351/claude-probe4.json）：{type:"result", result:"<json>", usage:{…}}
      const modelJson = JSON.stringify({ products: [] });
      mockExecSh.mockResolvedValue({
        stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: modelJson, usage: { input_tokens: 118, output_tokens: 47 } }),
        stderr: '',
      });

      const result = await executor.runJson<{ products: unknown[] }>('distill prompt');
      expect(result.products).toEqual([]);
    });

    it('stream-json 数组中无 result 事件时抛 SystemExecutorJsonParseError', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({
        stdout: JSON.stringify([{ type: 'system', subtype: 'init', session_id: 'x' }]),
        stderr: '',
      });

      await expect(executor.runJson('prompt')).rejects.toBeInstanceOf(SystemExecutorJsonParseError);
    });

    it('JSON parse 失败抛 SystemExecutorJsonParseError（含 rawOutput）', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: 'not json {', stderr: '' });

      await expect(executor.runJson('bad prompt')).rejects.toBeInstanceOf(SystemExecutorJsonParseError);
      try {
        await executor.runJson('bad prompt');
      } catch (e) {
        expect((e as SystemExecutorJsonParseError).rawOutput).toBe('not json {');
      }
    });
  });

  describe('AC-1.7 provider=null 抛 StudioRoleNotConfiguredError', () => {
    it('studio 角色 provider=null 时抛 StudioRoleNotConfiguredError', async () => {
      await ensureStudioProfile(agentStore);
      // L2 后 seed 自带缺省 provider，显式清空以覆盖未配置路径
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: null });
      await expect(executor.run('test')).rejects.toBeInstanceOf(StudioRoleNotConfiguredError);
      expect(mockExecSh).not.toHaveBeenCalled();
    });
  });

  describe('AC-1.10 写 system:tokens 事件', () => {
    it('run 完成后写 system:tokens 事件到 studio-events.jsonl', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({
        stdout: JSON.stringify({ result: 'ok', usage: { input_tokens: 200, output_tokens: 100 } }),
        stderr: '',
      });

      await executor.run('test prompt');

      // 读 studio-events.jsonl 验证
      const content = fs.readFileSync(eventsFile, 'utf-8');
      const lines = content.trim().split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(1);
      const evt = JSON.parse(lines[lines.length - 1]);
      expect(evt.type).toBe('system:tokens');
      expect(evt.source).toBe('system-executor');
      const payload = JSON.parse(evt.payload);
      expect(payload.provider).toBe('claude');
      expect(payload.inputTokens).toBe(200);
      expect(payload.outputTokens).toBe(100);
      expect(payload.promptSignature).toBeDefined();
      expect(typeof payload.promptSignature).toBe('string');
      expect(payload.promptSignature).toHaveLength(8);
    });

    it('usage 缺失时 inputTokens/outputTokens 记 null 不编造', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: 'no json', stderr: '' });

      await executor.run('test');

      const content = fs.readFileSync(eventsFile, 'utf-8');
      const evt = JSON.parse(content.trim().split('\n').pop()!);
      const payload = JSON.parse(evt.payload);
      expect(payload.inputTokens).toBeNull();
      expect(payload.outputTokens).toBeNull();
    });
  });

  describe('#370 写入打点与告警', () => {
    async function withStudioClaude(): Promise<void> {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });
    }

    it('写入成功后产生一行含 eventSource/provider/durationMs 的日志（显式与缺省 source）', async () => {
      await withStudioClaude();
      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      // logger 是模块级共享 mock：spyOn 复用同一 vi.fn，先清掉前序用例的累积调用
      const infoSpy = vi.spyOn(logger, 'info').mockClear();
      try {
        await executor.run('test', { eventSource: 'knowledge-maintenance' });
        expect(infoSpy).toHaveBeenCalledTimes(1);
        expect(infoSpy).toHaveBeenCalledWith(
          '[SystemExecutor] system:tokens event written',
          expect.objectContaining({
            eventSource: 'knowledge-maintenance',
            provider: 'claude',
            durationMs: expect.any(Number),
          }),
        );

        // 缺省 eventSource → 'system-executor'
        infoSpy.mockClear();
        await executor.run('test');
        expect(infoSpy).toHaveBeenCalledTimes(1);
        expect(infoSpy).toHaveBeenCalledWith(
          '[SystemExecutor] system:tokens event written',
          expect.objectContaining({ eventSource: 'system-executor', provider: 'claude' }),
        );
      } finally {
        infoSpy.mockRestore();
      }
    });

    it('写入失败 warn 带 eventSource（缺省 system-executor），且不影响 run 结果', async () => {
      await withStudioClaude();
      const stdout = JSON.stringify({ ok: true });
      mockExecSh.mockResolvedValue({ stdout, stderr: '' });

      // eventsFile 指向目录 → appendJsonl EISDIR，模拟写入静默失败
      const dirAsEventsFile = path.join(tmpDir, 'events-is-a-dir');
      fs.mkdirSync(dirAsEventsFile);
      const badExecutor = new SystemExecutor(getAgentStore(), dirAsEventsFile);

      const warnSpy = vi.spyOn(logger, 'warn').mockClear();
      try {
        const result = await badExecutor.run('test');
        expect(result.output).toBe(stdout);
        expect(warnSpy).toHaveBeenCalledWith(
          '[SystemExecutor] writeSystemTokenEvent failed',
          expect.objectContaining({ eventSource: 'system-executor', error: expect.any(String) }),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('写入失败 warn 的 eventSource 取调用方传入值', async () => {
      await withStudioClaude();
      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      const dirAsEventsFile = path.join(tmpDir, 'events-is-a-dir-2');
      fs.mkdirSync(dirAsEventsFile);
      const badExecutor = new SystemExecutor(getAgentStore(), dirAsEventsFile);

      const warnSpy = vi.spyOn(logger, 'warn').mockClear();
      try {
        await badExecutor.run('test', { eventSource: 'knowledge-distill' });
        expect(warnSpy).toHaveBeenCalledWith(
          '[SystemExecutor] writeSystemTokenEvent failed',
          expect.objectContaining({ eventSource: 'knowledge-distill' }),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('AC-1.9 SystemExecutorOptions', () => {
    it('传 cwd 时作为 execSh 的 cwd', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      await executor.run('test', { cwd: '/tmp/test-cwd' });

      expect(mockExecSh).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ cwd: '/tmp/test-cwd' }),
      );
    });

    it('SEC-05：SystemExecutor 不继承控制面秘密，且关闭 execSh 隐式环境继承', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });
      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });
      const saved = { ...process.env };
      process.env.JWT_SECRET = 'fake-jwt-secret-sec05';
      process.env.DEPLOY_WEBHOOK_SECRET = 'fake-deploy-secret-sec05';
      process.env.ANTHROPIC_API_KEY = 'fake-provider-secret-sec05';
      try {
        await executor.run('test');
        const opts = mockExecSh.mock.calls[0][1];
        expect(opts.inheritProcessEnv).toBe(false);
        expect(opts.env.JWT_SECRET).toBeUndefined();
        expect(opts.env.DEPLOY_WEBHOOK_SECRET).toBeUndefined();
        expect(opts.env.ANTHROPIC_API_KEY).toBe('fake-provider-secret-sec05');
        expect(opts.env.STUDIO_AGENT_TOKEN).toBe('sta_fake_sec05');
        expect(Object.values(opts.env)).not.toContain('fake-jwt-secret-sec05');
        expect(mockPrepareAgentSandbox).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude' }));
        const sandbox = await mockPrepareAgentSandbox.mock.results[0].value;
        expect(sandbox.dispose).toHaveBeenCalledTimes(1);
      } finally {
        process.env = saved;
      }
    });

    it('env 注入 IS_SANDBOX=1（root guard 放行；host 已设则尊重 host）', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });
      const prev = process.env.IS_SANDBOX;
      delete process.env.IS_SANDBOX;
      try {
        await executor.run('test');
        expect(mockExecSh.mock.calls[0][1].env.IS_SANDBOX).toBe('1');

        process.env.IS_SANDBOX = 'host-value';
        mockExecSh.mockClear();
        await executor.run('test');
        expect(mockExecSh.mock.calls[0][1].env.IS_SANDBOX).toBe('host-value');
      } finally {
        if (prev === undefined) delete process.env.IS_SANDBOX;
        else process.env.IS_SANDBOX = prev;
      }
    });

    it('传 systemPrompt 时合并到 stdin（systemPrompt + prompt）', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      await executor.run('user prompt', { systemPrompt: 'system instruction' });

      const callArgs = mockExecSh.mock.calls[0][1];
      expect(callArgs.stdin).toContain('system instruction');
      expect(callArgs.stdin).toContain('user prompt');
    });

    it('默认 timeoutMs=30000', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      await executor.run('test');

      expect(mockExecSh).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ timeoutMs: 30_000 }),
      );
    });

    // #369：按 eventSource 注册表解析默认超时
    it('eventSource 命中注册表时用表内默认超时（重 prompt 源 120s）', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      await executor.run('test', { eventSource: 'knowledge-maintenance' });

      expect(mockExecSh).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ timeoutMs: 120_000 }),
      );
    });

    it('eventSource 未命中注册表时走 30s 默认', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      await executor.run('test', { eventSource: 'some-light-source' });

      expect(mockExecSh).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ timeoutMs: 30_000 }),
      );
    });

    it('显式 timeoutMs 优先于注册表', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      await executor.run('test', { eventSource: 'knowledge-distill', timeoutMs: 15_000 });

      expect(mockExecSh).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ timeoutMs: 15_000 }),
      );
    });

    // #581：超时整树回收——恒开 killProcessGroup（#171 机制，runner-lightweight 先例）
    it('execSh 恒开 killProcessGroup（超时杀整进程组，不留孙进程孤儿）', async () => {
      await ensureStudioProfile(agentStore);
      const profiles = await agentStore.listProfiles();
      const studio = profiles.find(p => isSystemRole(p))!;
      await agentStore.updateProfile(studio.id, { provider: 'claude' });

      mockExecSh.mockResolvedValue({ stdout: '{}', stderr: '' });

      await executor.run('test');

      expect(mockExecSh).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ killProcessGroup: true }),
      );
    });
  });
});
