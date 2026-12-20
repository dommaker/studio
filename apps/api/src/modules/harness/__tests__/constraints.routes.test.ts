/**
 * constraints.routes 路由测试（T3 拆分新增，pre-commit TDD 门禁）。
 *
 * mock @dommaker/harness（getEffectiveConstraints + listRetiredConstraints +
 * reactivateConstraint 包 vi.fn + 6.0 新路径 collectConstraintFacts），挂载 constraintsRoutes 覆盖：
 * GET /constraints、GET /constraints/stats、GET /constraints/retired、GET /constraints/:id、
 * POST rollback（#766 起直调 harness reactivateConstraint 库函数 + FileKnowledgeStore
 * 注入——真实临时目录验证 config.yml 墓碑摘除与知识落点；异常经 harness 公共缝 mock
 * 注入）、POST /check-constraints（含 5.1 legacy fallback 用例）。
 * beforeAll chdir 到临时目录隔离 .harness/；HOME 同样指向临时目录隔离 knowledge 落盘链路。
 * 注：degrade/schedule 端点及 ConstraintRegistry mock 已随 harness 0.17.0 移除（ADR-0001 决策 8）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import yaml from 'js-yaml';
import { setHarnessRuntimeResolverForTesting } from '../run-facts.js';

const { mockCreateCardMessage, collectConstraintsCalls, mockReactivateConstraint, mockListRetiredConstraints } = vi.hoisted(() => ({
  mockCreateCardMessage: vi.fn(),
  collectConstraintsCalls: [] as Array<Record<string, unknown>>,
  mockReactivateConstraint: vi.fn(),
  mockListRetiredConstraints: vi.fn(),
}));

// propose-upgrade 端点建卡走 review-proposal 正本发卡（ADR-0033 子项 8）；
// Phase 5 SCC 第一刀 #3：正本发卡改装配注入的 ChannelCardPoster，测试内注册（channels mock 仅留 createAgentMessage）
vi.mock('../../channels/channel-message.service.js', () => ({
  getChannelMessageService: () => ({ createAgentMessage: vi.fn() }),
}));

vi.mock('@dommaker/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dommaker/harness')>();
  mockListRetiredConstraints.mockImplementation(actual.listRetiredConstraints);
  mockReactivateConstraint.mockImplementation(actual.reactivateConstraint);
  const store = [
    { id: 'c-safe', severity: 'error', rule: 'R1', message: 'm1', trigger: 'code_implementation', enforcement: 'test' },
    { id: 'c-quality', severity: 'warning', rule: 'R2', message: 'm2', trigger: 'code_implementation', enforcement: 'custom' },
  ];
  return {
    ...actual,
    getEffectiveConstraints: () => store,
    listRetiredConstraints: mockListRetiredConstraints,
    reactivateConstraint: mockReactivateConstraint,
    collectConstraints: async (opts: { operation: string }, options?: { onTrace?: (r: unknown) => void }) => {
      collectConstraintsCalls.push(opts as Record<string, unknown>);
      const emit = (result: { errors: unknown[]; warnings: unknown[] }) => {
        // 镜像真实 5.1 包根快捷函数：执行后逐条回调 onTrace（trace 落盘通道）
        if (options?.onTrace) {
          for (const r of result.errors) options.onTrace(r);
          for (const r of result.warnings) options.onTrace(r);
        }
        return result;
      };
      if (opts.operation === 'simulate-violation') {
        return emit({
          passed: false,
          operation: opts.operation,
          errors: [
            {
              id: 'no_completion_without_verification',
              severity: 'error',
              satisfied: false,
              message: '禁止无验证声明完成，必须有晚于最新变更的验证证据',
              evidence: ['未运行验证：.harness/evidence 无测试输出记录'],
              checkedAt: new Date(),
            },
            { id: 'second_error', severity: 'error', satisfied: false, message: '第二个错误', checkedAt: new Date() },
          ],
          warnings: [
            { id: 'first_warning', severity: 'warning', satisfied: false, message: '第一个警告', checkedAt: new Date() },
            { id: 'second_warning', severity: 'warning', satisfied: false, message: '第二个警告', checkedAt: new Date() },
          ],
          warningCount: 2,
        });
      }
      if (opts.operation === 'simulate-error') throw new Error('harness down');
      if (opts.operation === 'simulate-skip') {
        return emit({
          passed: true,
          operation: opts.operation,
          errors: [{
            id: 'no_completion_without_verification',
            severity: 'error',
            satisfied: true,
            skipped: true,
            message: '变更清单未接线，无法核对证据新鲜度，本次未评估',
            evidence: [],
            checkedAt: new Date(),
          }],
          warnings: [],
          warningCount: 0,
        });
      }
      return emit({ passed: true, operation: opts.operation, errors: [], warnings: [], warningCount: 0 });
    },
    // harness 6.0 新路径：直接返回 RunFactReport，并经 traceRecorder 写 ADR-0046 v2 trace
    collectConstraintFacts: async (
      opts: { operation: string; projectPath?: string },
      options?: {
        source?: 'cli' | 'http' | 'mcp' | 'library';
        traceRecorder?: { record: (trace: Record<string, unknown>) => void };
      },
    ) => {
      collectConstraintsCalls.push(opts as Record<string, unknown>);
      const runId = `route-run-${opts.operation}`;
      const source = options?.source ?? 'library';
      const emitFacts = (items: Array<Record<string, unknown>>) => {
        for (const item of items) {
          const execution = item.execution as string;
          const finding = item.finding as string | undefined;
          options?.traceRecorder?.record({
            schemaVersion: 2,
            runId,
            source,
            constraintId: item.ruleId,
            severity: item.severity ?? (item.required ? 'error' : 'warning'),
            timestamp: Date.now(),
            result: execution === 'completed' ? (finding === 'fail' ? 'fail' : finding === 'pass' ? 'pass' : 'skip') : 'skip',
            execution,
            ...(finding ? { finding } : {}),
            ...(item.reasonCode ? { reasonCode: item.reasonCode } : {}),
            operation: opts.operation,
            projectPath: opts.projectPath ?? process.cwd(),
            ...(item.message ? { skipReason: item.message } : {}),
          });
        }
        return {
          schemaVersion: 2 as const,
          runId,
          source,
          policyHash: 'route-hash',
          executionSuccessful: !items.some(i => i.execution === 'failed'),
          evaluationComplete: !items.some(
            i => i.required && (i.execution !== 'completed' || i.finding === 'unknown'),
          ),
          items,
        };
      };
      if (opts.operation === 'simulate-violation') {
        return emitFacts([
          {
            ruleId: 'no_completion_without_verification',
            required: true,
            execution: 'completed',
            finding: 'fail',
            severity: 'error',
            message: '禁止无验证声明完成，必须有晚于最新变更的验证证据',
            evidence: ['未运行验证：.harness/evidence 无测试输出记录'],
          },
          { ruleId: 'second_error', required: true, execution: 'completed', finding: 'fail', severity: 'error', message: '第二个错误', evidence: [] },
          { ruleId: 'first_warning', required: false, execution: 'completed', finding: 'fail', severity: 'warning', message: '第一个警告', evidence: [] },
          { ruleId: 'second_warning', required: false, execution: 'completed', finding: 'fail', severity: 'warning', message: '第二个警告', evidence: [] },
        ]);
      }
      if (opts.operation === 'simulate-error') throw new Error('harness down');
      if (opts.operation === 'simulate-skip') {
        return emitFacts([{
          ruleId: 'no_completion_without_verification',
          required: true,
          execution: 'completed',
          finding: 'unknown',
          reasonCode: 'ChangedFilesNotWired',
          message: '变更清单未接线，无法核对证据新鲜度，本次未评估',
          evidence: [],
        }]);
      }
      return emitFacts([]);
    },
  };
});

let tmpHome: string;
let prevHome: string | undefined;
let prevCwd: string;
let server: Server;
let base: string;
type CoreChannelConfigReadPort = import('../../../core/channel-config-read-port.js').CoreChannelConfigReadPort;

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function seedConfig(content: string): void {
  const dir = path.join(process.cwd(), '.harness');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.yml'), content, 'utf-8');
}

beforeAll(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-constraints-routes-'));
  prevHome = process.env.HOME;
  process.env.HOME = tmpHome;
  prevCwd = process.cwd();
  process.chdir(tmpHome);

  const { constraintsRoutes } = await import('../constraints.routes.js');
  // 子项 8：propose-upgrade 需要 constraint adapter 已注册（生产 = EvolutionService 构造注册）
  const { FileStore } = await import('@dommaker/studio-shared');
  const { createFileStoreCore } = await import('@dommaker/studio-shared/file-io');
  const { ChannelConfigStore } = await import('../../channels/persistence.js');
  const { registerConstraintReviewAdapter } = await import('../../evolution/constraint-adapter.js');
  const core = createFileStoreCore(tmpHome);
  const fileStore = new FileStore(tmpHome, core);
  const now = new Date().toISOString();
  await new ChannelConfigStore(core).create({
    id: 'ch-sys', name: '#系统', type: 'system',
     defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null,
    members: '[]', createdAt: now, updatedAt: now,
  });
  registerConstraintReviewAdapter({ fileStore, dataDir: tmpHome });
  mockCreateCardMessage.mockResolvedValue({ id: 'msg-1' });
  // Phase 5 SCC 第一刀 #3：发卡经装配注入的 ChannelCardPoster（原 channels mock 的 createCardMessage 已死）
  const { registerChannelCardPoster } = await import('../../review-proposal/card.js');
  registerChannelCardPoster((post) =>
    mockCreateCardMessage(post.channelId, post.author, post.content, post.cardType, post.cardData),
  );

  // Phase 0b：默认按 harness 6.0.0 新路径分发到上方 collectConstraintFacts mock
  setHarnessRuntimeResolverForTesting(async () => ({
    version: '6.0.0',
    module: await import('@dommaker/harness'),
  }));

  const app = express();
  app.use(express.json());
  app.use('/api/v1/harness', constraintsRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/harness`;
});

beforeEach(async () => {
  // 全局 setup 会在每用例前复位端口；本文件的显式注册必须随后执行。
  const { registerChannelConfigReadPort } = await import('../../../core/channel-config-read-port.js');
  registerChannelConfigReadPort({
    get: vi.fn(),
    list: vi.fn().mockResolvedValue([{ id: 'ch-sys', name: '#系统', type: 'system' }]),
  } as CoreChannelConfigReadPort);
});

afterAll(async () => {
  setHarnessRuntimeResolverForTesting(null);
  const { clearReviewProposalAdapters } = await import('../../review-proposal/registry.js');
  clearReviewProposalAdapters();
  process.chdir(prevCwd);
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  await new Promise<void>(resolve => server.close(() => resolve()));
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('constraints.routes', () => {
  it('GET /constraints lists effective set (harness 3.0.0: kind 出清，投影不再带该字段)', async () => {
    const res = await api('GET', '/constraints');
    expect(res.status).toBe(200);
    // 列表壳内层 data 键改名词键 constraints（批次 6/7）
    expect(res.json.data.total).toBe(2);
    expect(res.json.data.constraints.map((c: any) => c.id).sort()).toEqual(['c-quality', 'c-safe']);
    expect(res.json.data.constraints[0]).not.toHaveProperty('kind');
    expect(res.json.data.constraints[0]).toHaveProperty('severity');
  });

  it('GET /constraints/stats aggregates by severity (not shadowed by /:id)', async () => {
    const res = await api('GET', '/constraints/stats');
    expect(res.status).toBe(200);
    expect(res.json.data).toEqual({
      total: 2,
      bySeverity: { error: 1, warning: 1 },
    });
  });

  it('GET /constraints/retired returns [] without config.yml', async () => {
    const res = await api('GET', '/constraints/retired');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ data: { retired: [], total: 0 } });
  });

  it('GET /constraints/retired lists retired metadata from config.yml', async () => {
    seedConfig([
      'constraints:',
      '  c-old:',
      '    enabled: false',
      '    retired:',
      '      at: "2026-08-01T00:00:00.000Z"',
      '      reason: "zero trigger"',
      '      stats: { total: 0, fail: 0, failRate: 0 }',
      '  c-active:',
      '    enabled: true',
      '',
    ].join('\n'));
    const res = await api('GET', '/constraints/retired');
    expect(res.status).toBe(200);
    expect(res.json.data.total).toBe(1);
    expect(res.json.data.retired[0].id).toBe('c-old');
    expect(res.json.data.retired[0].source).toBe('config');
    expect(res.json.data.retired[0].retired.reason).toBe('zero trigger');
    fs.rmSync(path.join(process.cwd(), '.harness'), { recursive: true, force: true });
  });

  it('GET /constraints/retired delegates to listRetiredConstraints', async () => {
    mockListRetiredConstraints.mockReturnValueOnce([
      { id: 'c-from-harness', enabled: false, retired: { reason: 'from harness' } },
    ]);
    const res = await api('GET', '/constraints/retired');
    expect(res.status).toBe(200);
    expect(mockListRetiredConstraints).toHaveBeenCalledWith(process.cwd());
    expect(res.json).toEqual({
      data: {
        retired: [{ id: 'c-from-harness', enabled: false, source: 'config', retired: { reason: 'from harness' } }],
        total: 1,
      },
    });
  });

  it('GET /constraints/:id 200 / 404', async () => {
    const ok = await api('GET', '/constraints/c-quality');
    expect(ok.status).toBe(200);
    expect(ok.json.data.id).toBe('c-quality');
    const miss = await api('GET', '/constraints/nope');
    expect(miss.status).toBe(404);
    expect(miss.json.error).toEqual({ code: 'NOT_FOUND', message: 'Constraint not found' });
  });

  it('POST /constraints/:id/rollback 404 without config.yml entry', async () => {
    const miss = await api('POST', '/constraints/nope/rollback', {});
    expect(miss.status).toBe(404);
  });

  it('POST /constraints/:id/rollback 404 on bare disable（无 retired 墓碑，#646 新口径）', async () => {
    seedConfig([
      'constraints:',
      '  c-disabled:',
      '    enabled: false',
      '',
    ].join('\n'));
    const res = await api('POST', '/constraints/c-disabled/rollback', {});
    expect(res.status).toBe(404);
    // 裸 disable 条目不被 rollback 动（写操作只走 harness reactivateConstraint）
    const written = fs.readFileSync(path.join(process.cwd(), '.harness', 'config.yml'), 'utf-8');
    expect(written).toContain('c-disabled');
    fs.rmSync(path.join(process.cwd(), '.harness'), { recursive: true, force: true });
  });

  it('POST /constraints/:id/rollback reactivates via harness reactivateConstraint（#766 库函数直调）', async () => {
    // 种子：constraints.yml 应用层约束（discipline 通道免 checker）+ config.yml retired 墓碑
    fs.mkdirSync(path.join(process.cwd(), '.harness'), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), '.harness', 'constraints.yml'), yaml.dump({
      constraints: [{ id: 'app_rb_target', rule: '回滚测试约束', severity: 'warning', channel: 'discipline' }],
    }), 'utf-8');
    seedConfig([
      'constraints:',
      '  app_rb_target:',
      '    enabled: false',
      '    retired: { at: "2026-08-01T00:00:00.000Z", reason: "r", stats: { total: 0, fail: 0, failRate: 0 } }',
      'scenes: []',
      '',
    ].join('\n'));
    const ok = await api('POST', '/constraints/app_rb_target/rollback', {});
    expect(ok.status).toBe(200);
    // 兄弟键 rolledBack 收进 data 内（批次 6/7）
    expect(ok.json.data.rolledBack).toBe(true);
    // app_rb_target 不在 mock 生效集中 → restored 为 null
    expect(ok.json.data.restored).toBeNull();
    // 复活沉淀经注入的 FileKnowledgeStore 落统一知识库正本（ADR-0034，与 retire 路径同纪律）
    const { UNIFIED_KNOWLEDGE_DIR } = await import('../../knowledge/knowledge-singletons.js');
    expect(mockReactivateConstraint).toHaveBeenCalledWith(
      process.cwd(),
      'app_rb_target',
      expect.objectContaining({ openKnowledgeStore: expect.any(Function) }),
    );
    expect(fs.existsSync(path.join(UNIFIED_KNOWLEDGE_DIR, 'decision-constraint-reactivated-app_rb_target.md'))).toBe(true);
    // config.yml 墓碑段已摘除；constraints.yml 应用层条目不动
    const written = fs.readFileSync(path.join(process.cwd(), '.harness', 'config.yml'), 'utf-8');
    expect(written).not.toContain('app_rb_target');
    expect(written).toContain('scenes');
    expect(fs.readFileSync(path.join(process.cwd(), '.harness', 'constraints.yml'), 'utf-8')).toContain('app_rb_target');
    fs.rmSync(path.join(process.cwd(), '.harness'), { recursive: true, force: true });
  });

  it('POST /constraints/:id/rollback 500 when reactivateConstraint throws', async () => {
    fs.mkdirSync(path.join(process.cwd(), '.harness'), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), '.harness', 'constraints.yml'), yaml.dump({
      constraints: [{ id: 'app_rb_fail', rule: '回滚失败测试约束', severity: 'warning', channel: 'discipline' }],
    }), 'utf-8');
    seedConfig([
      'constraints:',
      '  app_rb_fail:',
      '    enabled: false',
      '    retired: { at: "2026-08-01T00:00:00.000Z", reason: "r", stats: { total: 0, fail: 0, failRate: 0 } }',
      '',
    ].join('\n'));
    mockReactivateConstraint.mockImplementationOnce(() => { throw new Error('boom'); });
    const res = await api('POST', '/constraints/app_rb_fail/rollback', {});
    expect(res.status).toBe(500);
    // 失败不留半状态：墓碑仍在
    const written = fs.readFileSync(path.join(process.cwd(), '.harness', 'config.yml'), 'utf-8');
    expect(written).toContain('app_rb_fail');
    fs.rmSync(path.join(process.cwd(), '.harness'), { recursive: true, force: true });
  });

  it('POST /constraints/:id/rollback 500 when reactivate 报成功但墓碑未摘除（写后公共读口复查）', async () => {
    seedConfig([
      'constraints:',
      '  app_rb_ghost:',
      '    enabled: false',
      '    retired: { at: "2026-08-01T00:00:00.000Z", reason: "r", stats: { total: 0, fail: 0, failRate: 0 } }',
      '',
    ].join('\n'));
    // mock 返回成功但不真写盘 → 写后复查必须兜住，不冒报成功
    mockReactivateConstraint.mockReturnValueOnce({ id: 'app_rb_ghost', status: 'reactivated' });
    const res = await api('POST', '/constraints/app_rb_ghost/rollback', {});
    expect(res.status).toBe(500);
    const written = fs.readFileSync(path.join(process.cwd(), '.harness', 'config.yml'), 'utf-8');
    expect(written).toContain('app_rb_ghost');
    fs.rmSync(path.join(process.cwd(), '.harness'), { recursive: true, force: true });
  });

  it('POST /check-constraints 400 without operation / 200 with（RunFacts 双模型：旧键 + facts/incomplete）', async () => {
    const bad = await api('POST', '/check-constraints', {});
    expect(bad.status).toBe(400);
    // 必填收 zod（批次 6/7）：错误统一 { error: { code, message } }
    expect(bad.json.error.code).toBe('BAD_REQUEST');
    expect(bad.json.error.message).toContain('operation');

    const ok = await api('POST', '/check-constraints', { operation: 'create-requirement' });
    expect(ok.status).toBe(200);
    expect(ok.json.data).toMatchObject({
      passed: true, errors: [], warnings: [], warningCount: 0,
      schemaVersion: 2, source: 'http', evaluationComplete: true, executionSuccessful: true,
      facts: [], incomplete: [],
    });
    expect(ok.json.data.runId).toBeTruthy();
  });

  it('POST /check-constraints 剥离请求体自报的 hasRequirement（#641），响应标注降级', async () => {
    const res = await api('POST', '/check-constraints', { operation: 'create-requirement', hasRequirement: true });
    expect(res.status).toBe(200);
    const received = collectConstraintsCalls.at(-1) ?? {};
    expect(received.hasRequirement).toBeUndefined();
    expect(received.operation).toBe('create-requirement');
    // 标注键收进 data 内（批次 6/7）
    expect(res.json.data.strippedEvidenceFlags).toEqual(['hasRequirement']);
  });

  it('POST /check-constraints：收集模式返回全部 errors/warnings，不带部分视图标注', async () => {
    const res = await api('POST', '/check-constraints', { operation: 'simulate-violation' });
    expect(res.status).toBe(200);
    expect(res.json.data.passed).toBe(false);
    expect(res.json.data.errors.map((item: { id: string }) => item.id)).toEqual([
      'no_completion_without_verification',
      'second_error',
    ]);
    expect(res.json.data.warnings.map((item: { id: string }) => item.id)).toEqual([
      'first_warning',
      'second_warning',
    ]);
    expect(res.json.data.warningCount).toBe(2);
    expect(res.json.data.errors[0].message).toContain('禁止无验证声明完成');
    expect(res.json.data.errors[0].evidence).toEqual(['未运行验证：.harness/evidence 无测试输出记录']);
    expect(res.json.data).not.toHaveProperty('violationPartialView');
    // RunFacts 双模型：逐项事实与旧桶一致（fail 项 satisfied:false），incomplete 为空
    expect(res.json.data.schemaVersion).toBe(2);
    expect(res.json.data.incomplete).toEqual([]);
    expect(res.json.data.facts.filter((f: { finding: string }) => f.finding === 'fail').map((f: { ruleId: string }) => f.ruleId)).toEqual([
      'no_completion_without_verification',
      'second_error',
      'first_warning',
      'second_warning',
    ]);
  });

  it('POST /check-constraints：6.0 新路径 unknown 项直传——incomplete 非空且 passed=false（反假绿）', async () => {
    const res = await api('POST', '/check-constraints', { operation: 'simulate-skip' });
    expect(res.status).toBe(200);
    expect(res.json.data.passed).toBe(false);
    expect(res.json.data.evaluationComplete).toBe(false);
    expect(res.json.data.policyHash).toBe('route-hash');
    expect(res.json.data.incomplete).toEqual([
      expect.objectContaining({
        ruleId: 'no_completion_without_verification',
        required: true,
        reasonCode: 'ChangedFilesNotWired',
        message: '变更清单未接线，无法核对证据新鲜度，本次未评估',
      }),
    ]);
    // 旧桶可见但绝不 satisfied:true（unknown 以 satisfied:false+skipped:true 投影）
    const item = res.json.data.errors.find((e: { id: string }) => e.id === 'no_completion_without_verification');
    expect(item).toMatchObject({ satisfied: false, skipped: true });
    const fact = res.json.data.facts.find((f: { ruleId: string }) => f.ruleId === 'no_completion_without_verification');
    expect(fact).toMatchObject({ finding: 'unknown', reasonCode: 'ChangedFilesNotWired' });
  });

  it('POST /check-constraints：<6 运行时降级 legacy collectConstraints，skip 归一化 unknown 不放行', async () => {
    setHarnessRuntimeResolverForTesting(async () => ({
      version: '5.1.0',
      module: await import('@dommaker/harness'),
    }));
    try {
      const res = await api('POST', '/check-constraints', { operation: 'simulate-skip' });
      expect(res.status).toBe(200);
      expect(res.json.data.policyHash).toBe('legacy-5.1');
      expect(res.json.data.passed).toBe(false);
      expect(res.json.data.evaluationComplete).toBe(false);
      expect(res.json.data.incomplete).toEqual([
        expect.objectContaining({ ruleId: 'no_completion_without_verification', reasonCode: 'ChangedFilesNotWired' }),
      ]);
      expect(res.json.data.errors.find((e: { id: string }) => e.id === 'no_completion_without_verification'))
        .toMatchObject({ satisfied: false, skipped: true });
    } finally {
      setHarnessRuntimeResolverForTesting(async () => ({
        version: '6.0.0',
        module: await import('@dommaker/harness'),
      }));
    }
  });

  it('POST /check-constraints：新路径 v2 trace 经 traceRecorder 实际落盘（锚定请求项目根，带 runId/source/五轴）', async () => {
    const skipRes = await api('POST', '/check-constraints', { operation: 'simulate-skip' });
    const failRes = await api('POST', '/check-constraints', { operation: 'simulate-violation' });
    const logFile = path.join(process.cwd(), '.harness', 'logs', 'traces.log');
    expect(fs.existsSync(logFile)).toBe(true);
    const traces = fs.readFileSync(logFile, 'utf-8').trim().split('\n')
      .map(line => JSON.parse(line));
    const skipTrace = traces.find(t => t.constraintId === 'no_completion_without_verification' && t.result === 'skip');
    const failTrace = traces.find(t => t.constraintId === 'no_completion_without_verification' && t.result === 'fail');
    expect(skipTrace).toBeTruthy();
    expect(failTrace).toBeTruthy();
    expect(traces.some(t => t.constraintId === 'first_warning' && t.result === 'fail')).toBe(true);
    expect(skipTrace).toMatchObject({
      schemaVersion: 2,
      runId: skipRes.json.data.runId,
      source: 'http',
      execution: 'completed',
      finding: 'unknown',
      reasonCode: 'ChangedFilesNotWired',
      operation: 'simulate-skip',
      projectPath: process.cwd(),
    });
    expect(failTrace).toMatchObject({
      schemaVersion: 2,
      runId: failRes.json.data.runId,
      source: 'http',
      execution: 'completed',
      finding: 'fail',
    });
    for (const t of traces) {
      expect(['pass', 'fail', 'skip']).toContain(t.result);
      expect(String(t.operation)).toMatch(/^simulate-/);
    }
  });

  it('POST /check-constraints：违规路径保留 #641 strippedEvidenceFlags 标注', async () => {
    const res = await api('POST', '/check-constraints', { operation: 'simulate-violation', hasRequirement: true });
    expect(res.status).toBe(200);
    expect(res.json.data.strippedEvidenceFlags).toEqual(['hasRequirement']);
  });

  it('POST /check-constraints：非违规异常（真实调不通）仍 500', async () => {
    const res = await api('POST', '/check-constraints', { operation: 'simulate-error' });
    expect(res.status).toBe(500);
  });

  describe('POST /constraints/propose-upgrade（ADR-0033 子项 8）', () => {
    it('400：缺 constraintId / 非法字符；400：repoRoot 不存在', async () => {
      const missing = await api('POST', '/constraints/propose-upgrade', {});
      expect(missing.status).toBe(400);

      const badId = await api('POST', '/constraints/propose-upgrade', { constraintId: '../etc' });
      expect(badId.status).toBe(400);

      const badRoot = await api('POST', '/constraints/propose-upgrade', {
        constraintId: 'app_x', repoRoot: '/no/such/dir',
      });
      expect(badRoot.status).toBe(400);
      expect(badRoot.json.error.message).toContain('invalid repoRoot');
    });

    it('404：constraints.yml 无该条目（非应用层约束）', async () => {
      const res = await api('POST', '/constraints/propose-upgrade', { constraintId: 'app_nope' });
      expect(res.status).toBe(404);
      expect(res.json.error.message).toContain('not-an-app-constraint');
    });

    it('200：校验通过 → 建 constraint 卡（action=upgrade，带统计白话）并发 #系统', async () => {
      fs.mkdirSync(path.join(process.cwd(), '.harness'), { recursive: true });
      fs.writeFileSync(path.join(process.cwd(), '.harness', 'constraints.yml'), yaml.dump({
        constraints: [{
          id: 'app_no_internal_url', rule: '前端代码不得出现内网地址', checker: 'regex-scan',
          params: { pattern: 'https?://10\\.\\d+\\.' }, severity: 'warning', message: '检测到内网地址',
        }],
      }), 'utf-8');

      const res = await api('POST', '/constraints/propose-upgrade', { constraintId: 'app_no_internal_url' });
      expect(res.status).toBe(200);
      // success 标志退役（批次 6/7）
      expect(res.json.data.proposalId).toBeTruthy();
      expect(res.json.data.posted).toBe(true);

      // 发卡：constraint_proposal 卡，cardData 带 proposalId/action
      const call = mockCreateCardMessage.mock.calls.find(
        c => (c[4] as { proposalId?: string })?.proposalId === res.json.data.proposalId,
      );
      expect(call).toBeTruthy();
      expect(call![3]).toBe('constraint_proposal');
      const cardData = call![4] as { action: string; constraintId: string };
      expect(cardData.action).toBe('upgrade');
      expect(cardData.constraintId).toBe('app_no_internal_url');
      // 卡正文：条文 + 统计白话（零记录口径）
      expect(String(call![2])).toContain('约束升级提案');
      expect(String(call![2])).toContain('没有任何触发记录');

      fs.rmSync(path.join(process.cwd(), '.harness'), { recursive: true, force: true });
    });
  });
});
