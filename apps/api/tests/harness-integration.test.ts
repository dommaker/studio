/**
 * AS-003: harness 约束检查集成测试
 *
 * 注意：Trigger 解耦后，各约束用特定操作测试，避免跨约束干扰。
 *
 * harness 1.15.0（harness#183 证据源重构）适配：no_completion_without_verification
 * 不再读 ConstraintContext.hasVerificationEvidence 自报标志（字段已退役），
 * 证据源 = <projectPath>/.harness/evidence/ 目录。新鲜度三态（harness#195 起）：
 * 证据严格晚于全部可读变更 → pass；等值 → skip（时钟精度内不可判，不放行也不
 * 违规）；变更严格晚于证据 → fail。合规/违规场景一律以 tmp 工程 + 证据落盘构造，
 * 与本仓工作区解耦。
 *
 * harness 3.0.0（ADR-0041）：剩余证据标志（hasTest/hasSingleTask/hasRequirement 等）
 * 随「从不置位的死证据标志管道」整体出清，context 不再携带这些键。
 *
 * harness 6.0.0：no_hardcoded_credentials 对空 changedFiles 要求 staged diff 可得
 * 才算清单证据可用；tmp fixture 一律 git init（见 mkProject）。
 */
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as harnessPkg from '@dommaker/harness';
import { checkConstraints, ConstraintViolationError, runAndRecord } from '@dommaker/harness';
import {
  collectConstraintFacts,
  normalizeLegacyResult,
  toCheckConstraintsWire,
} from '../src/modules/harness/index.js';

type HarnessFactsBaseline = (
  context: Parameters<typeof checkConstraints>[0],
  options?: {
    source?: 'cli' | 'http' | 'mcp' | 'library';
    traceRecorder?: { record(trace: import('@dommaker/harness').ExecutionTrace): void };
  },
) => Promise<{
  runId: string;
  source: string;
  policyHash: string;
  executionSuccessful: boolean;
  evaluationComplete: boolean;
  items: Array<{ ruleId: string; required: boolean; execution: string; finding?: string; reasonCode?: string }>;
}>;
const harnessFactsApi = (harnessPkg as unknown as { collectConstraintFacts?: HarnessFactsBaseline })
  .collectConstraintFacts;
const supportsFactsApi = typeof harnessFactsApi === 'function';

// 合规 context 基座（全部 error 级约束字段通过；projectPath 由各场景注入）
const PASSING_CTX = {
  operation: 'code_implementation' as const,
  taskDescription: 'Test task',
};

/**
 * harness 6.0.0（no_hardcoded_credentials 输入契约收紧）：空 changedFiles 只有
 * 在 staged diff 可得（真 git 仓）时才算「清单证据可用」判 pass；非 git 目录
 * 两路证据均不可得 → unknown + EvidenceMissing → 合规 fixture 反而 passed=false。
 * 故 tmp 工程须 git init（空仓即可，git diff --cached 退出码 0 = diff 可用）。
 */
async function mkProject(withEvidence: boolean): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ctx-trigger-'));
  execSync('git init -q', { cwd: root });
  if (withEvidence) {
    await runAndRecord({
      command: 'node -e "process.exit(0)"',
      cwd: root,
      evidenceDir: path.join(root, '.harness', 'evidence'),
    });
  }
  return root;
}

function evidenceFileOf(root: string): string {
  const dir = path.join(root, '.harness', 'evidence');
  const files = fs.readdirSync(dir).filter(file => file.startsWith('test-') && file.endsWith('.json'));
  expect(files).toHaveLength(1);
  return path.join(dir, files[0]);
}

async function expectViolation(fn: () => Promise<unknown>): Promise<ConstraintViolationError> {
  let threw: unknown = null;
  try {
    await fn();
  } catch (e) {
    threw = e;
  }
  expect(threw).toBeInstanceOf(ConstraintViolationError);
  return threw as ConstraintViolationError;
}

describe('AS-003: harness 约束检查集成', () => {
  describe('checkConstraints 调用', () => {
    it('全字段合规应该通过', async () => {
      const root = await mkProject(true);
      try {
        const result = await checkConstraints({ ...PASSING_CTX, projectPath: root, changedFiles: [] });
        expect(result).toBeDefined();
        expect(result.passed).toBe(true);
        expect(result.errors).toBeDefined();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('severity=warning 违规应该返回警告（不阻断）', async () => {
      // harness 1.12.0（ADR-0032）：no_hardcoded_credentials 升 error 级后，
      // code_implementation 域内已无 warning 级约束（harness 同款先例 ac09266：
      // 触发域改 module_modification）。存活 warning 载体改走 governance_presence：
      // tmp 项目放 .harness/config.yml（视为采用 harness 治理）但不放治理正本
      // （AGENTS.md PRESERVE:governance 段 / CLAUDE.md Governance Rules 块），
      // 该 warning 约束判违规且 checkConstraints 不抛。
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'governance-presence-trigger-'));
      try {
        fs.mkdirSync(path.join(tmpRoot, '.harness'));
        fs.writeFileSync(path.join(tmpRoot, '.harness', 'config.yml'), 'preset: standard\n', 'utf-8');
        const result = await checkConstraints({
          ...PASSING_CTX,
          operation: 'module_modification' as const,
          projectPath: tmpRoot,
        });
        expect(result.warningCount).toBeGreaterThan(0);
        expect(
          result.warnings.some(g => g.id === 'governance_presence' && !g.satisfied),
        ).toBe(true);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('no_hardcoded_credentials 违规应该阻断（harness 1.12.0 起为 error 级）', async () => {
      // ADR-0032：安全底线 warning 不阻断等于没有——升 error 级，违规即抛。
      // 钉 studio 依赖面采纳该行为：凭证赋值模式命中 → ConstraintViolationError。
      // 值为合成假凭证，非真实密钥。源码以 ${...} 占位形态直写：本仓 pre-commit
      // 凭证扫描对该形态豁免（判据与 harness checker 一致，见 studio#608）；
      // 落盘 tmp 文件是形似赋值、可被 checker 检出。
      // 本 tmp 工程须先有新鲜证据，否则 no_completion 抢先抛、干扰 result.id
      // 断言——checker 独立于被检约束本身。违规条件是「变更严格晚于证据」，
      // 等值只是 skip 不放行（harness#195）；故证据 mtime 显式推后，不把断言
      // 建立在两次写入恰好同毫秒上（合跑负载下跨 1ms 即翻红，2026-09-28 实测）。
      const tmpRoot = await mkProject(true);
      const fakeSecret = 'Sup3rSecretValue99';
      const leakLine = `const password = "${fakeSecret}";`;
      fs.writeFileSync(path.join(tmpRoot, 'leak.ts'), leakLine + '\n', 'utf-8');
      const evidenceFile = evidenceFileOf(tmpRoot);
      const freshAt = Date.now() / 1000 + 1;
      fs.utimesSync(evidenceFile, freshAt, freshAt);
      try {
        const threw = await expectViolation(() =>
          checkConstraints({
            ...PASSING_CTX,
            projectPath: tmpRoot,
            changedFiles: ['leak.ts'],
          })
        );
        expect(threw.result.id).toBe('no_hardcoded_credentials');
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('no_completion_without_verification 合规应该通过', async () => {
      // 1.15.0 新口径：证据存在且晚于全部可读变更（changedFiles=[] = 真无变更）→ pass
      const root = await mkProject(true);
      try {
        const result = await checkConstraints({ ...PASSING_CTX, projectPath: root, changedFiles: [] });
        expect(result.passed).toBe(true);
        expect(result.errors.find(il => il.id === 'no_completion_without_verification')?.satisfied).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('no_completion_without_verification 违规应该阻止', async () => {
      // 1.15.0 新口径触发方式：证据目录缺失（从未验证）→ error 级阻断。
      // （原实现靠自报 hasVerificationEvidence=false，该标志已退役。）
      const root = await mkProject(false);
      try {
        const threw = await expectViolation(() =>
          checkConstraints({ ...PASSING_CTX, projectPath: root, changedFiles: [] })
        );
        expect(threw.result.id).toBe('no_completion_without_verification');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('验证证据新鲜度（1.15.0 证据源口径）', () => {
    it('证据早于最新变更 → 过期 fail 并点名晚于证据的变更文件', async () => {
      // 取代原「hasVerificationEvidence=false 触发」用例：新机制里能触发的
      // 两个真实形态是缺失/过期，过期分支另行覆盖（mtime 可控）。
      const root = await mkProject(true);
      const staleEvidence = evidenceFileOf(root);
      const past = Date.now() / 1000 - 3600; // 证据回拨到 1 小时前
      fs.utimesSync(staleEvidence, past, past);
      fs.writeFileSync(path.join(root, 'late.ts'), 'export const x = 1;\n', 'utf-8');
      try {
        const threw = await expectViolation(() =>
          checkConstraints({ ...PASSING_CTX, projectPath: root, changedFiles: ['late.ts'] })
        );
        expect(threw.result.id).toBe('no_completion_without_verification');
        expect(JSON.stringify(threw.result)).toContain('late.ts');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('变更清单未接线（changedFiles 缺省）→ 未评估不放行：unknown + passed=false（翻转旧假绿）', async () => {
      // 旧断言（passed=true + skipped satisfied:true）固化了「没查成=放行」假绿链
      // （架构评估 §3.2 点名本用例标题与断言相反）。RunFacts 接线后归一化层必须判
      // unknown：evaluationComplete=false、wire passed=false，且绝不 satisfied:true。
      const root = await mkProject(true);
      try {
        const facts = await collectConstraintFacts(
          { ...PASSING_CTX, projectPath: root },
          'library',
        );
        expect(facts.evaluationComplete).toBe(false);
        expect(facts.incomplete).toEqual([
          expect.objectContaining({ ruleId: 'no_completion_without_verification' }),
        ]);
        const wire = toCheckConstraintsWire(facts);
        expect(wire.passed).toBe(false);
        const item = wire.errors.find(e => e.id === 'no_completion_without_verification');
        expect(item).toMatchObject({ satisfied: false, skipped: true });
        expect(wire.facts.find(f => f.ruleId === 'no_completion_without_verification'))
          .toMatchObject({ finding: 'unknown' });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('跨入口规范化事实一致（HTTP/MCP/包根同一 fixture）', () => {
    it('同 fixture 逐项五轴事实一致（以包根 collectConstraintFacts 为基准；runId/source 等合理差异除外）', async () => {
      const root = await mkProject(true);
      try {
        const ctx = { ...PASSING_CTX, projectPath: root, changedFiles: [] as string[] };
        const http = await collectConstraintFacts(ctx, 'http');
        const mcp = await collectConstraintFacts(ctx, 'mcp');
        if (harnessFactsApi) {
          // Phase 0b（>=6）：直接以包根 collectConstraintFacts 报告为基准，逐项比对
          // required/execution/finding/reasonCode 与 run 级汇总（runId/source 按入口不同）
          const baseline = await harnessFactsApi(ctx, { source: 'library' });
          const itemShape = (f: { items: Array<{ ruleId: string; required: boolean; execution: string; finding?: string; reasonCode?: string }> }) =>
            f.items
              .map(i => `${i.ruleId}|${i.required}|${i.execution}|${i.finding ?? ''}|${i.reasonCode ?? ''}`)
              .sort();
          expect(itemShape(http)).toEqual(itemShape(baseline));
          expect(itemShape(mcp)).toEqual(itemShape(baseline));
          expect(http.evaluationComplete).toBe(baseline.evaluationComplete);
          expect(http.executionSuccessful).toBe(baseline.executionSuccessful);
          expect(http.policyHash).toBe(baseline.policyHash);
          expect(baseline.source).toBe('library');
        } else {
          // <6 fallback：以包根 collectConstraints + legacy 归一化为基准
          const lib = normalizeLegacyResult(await checkConstraints(ctx), 'library');
          const shape = (f: typeof lib) =>
            f.items
              .map(i => `${i.ruleId}|${i.required}|${i.execution}|${i.finding ?? ''}`)
              .sort();
          expect(shape(http)).toEqual(shape(lib));
          expect(shape(mcp)).toEqual(shape(lib));
          expect(http.evaluationComplete).toBe(lib.evaluationComplete);
          expect(http.executionSuccessful).toBe(lib.executionSuccessful);
        }
        expect(http.source).toBe('http');
        expect(mcp.source).toBe('mcp');
        // 合规 fixture：评估完整 ⇒ 各入口 passed 均 true
        expect(toCheckConstraintsWire(http).passed).toBe(true);
        expect(toCheckConstraintsWire(mcp).passed).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('同 fixture 含未评估项时：与包根 collectConstraintFacts 的 reasonCode/incomplete 语义一致', async () => {
      const root = await mkProject(true);
      try {
        const ctx = { ...PASSING_CTX, projectPath: root }; // changedFiles 缺省 = 未接线
        const http = await collectConstraintFacts(ctx, 'http');
        if (harnessFactsApi) {
          const baseline = await harnessFactsApi(ctx, { source: 'library' });
          const unknownOf = (items: Array<{ ruleId: string; finding?: string; reasonCode?: string }>) =>
            items.filter(i => i.finding === 'unknown').map(i => `${i.ruleId}:${i.reasonCode}`).sort();
          expect(unknownOf(http.items)).toEqual(unknownOf(baseline.items));
          expect(unknownOf(http.items)).toContain('no_completion_without_verification:ChangedFilesNotWired');
        }
        expect(http.evaluationComplete).toBe(false);
        expect(toCheckConstraintsWire(http).passed).toBe(false);
        expect(http.incomplete.map(i => i.ruleId))
          .toContain('no_completion_without_verification');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('同 fixture 含未评估项时：HTTP/MCP 两入口 passed 均 false（绝不放行 unknown）', async () => {
      const root = await mkProject(true);
      try {
        const ctx = { ...PASSING_CTX, projectPath: root }; // changedFiles 缺省 = 未接线
        const http = await collectConstraintFacts(ctx, 'http');
        const mcp = await collectConstraintFacts(ctx, 'mcp');
        for (const facts of [http, mcp]) {
          expect(facts.evaluationComplete).toBe(false);
          expect(toCheckConstraintsWire(facts).passed).toBe(false);
          expect(facts.incomplete.map(i => i.ruleId))
            .toContain('no_completion_without_verification');
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('trace 落盘（RunFacts 接线注入真实 TraceCollector，按项目根锚定）', () => {
    it('source=http 的检查把 trace 实际写进项目根 traces.log；skip/unknown 不丢', async () => {
      // 验收：HTTP/MCP 入口的 v2 trace 真正落盘。注入缝显式给一枚锚定 tmp 项目根的
      // 真实 TraceCollector（不写全局 cwd）——生产默认装配 = per-root 收集器缓存，
      // 按 context.projectPath 锚定（同根复用、异根隔离，不经 runtime 全局单例）。
      // changedFiles 缺省 = 未接线：no_completion 判 skip/unknown，轨迹必须落盘（「没查成」不丢）。
      const root = await mkProject(true);
      try {
        const harness = await import('@dommaker/harness');
        const recorder = new harness.TraceCollector({ projectPath: root });
        const facts = await collectConstraintFacts(
          { ...PASSING_CTX, projectPath: root },
          'http',
          { traceRecorder: recorder },
        );
        expect(facts.evaluationComplete).toBe(false);

        const logFile = path.join(root, '.harness', 'logs', 'traces.log');
        expect(fs.existsSync(logFile)).toBe(true);
        const traces = fs.readFileSync(logFile, 'utf-8').trim().split('\n')
          .map(line => JSON.parse(line));
        expect(traces.length).toBeGreaterThan(0);
        for (const t of traces) {
          expect(t.constraintId).toBeTruthy();
          expect(t.operation).toBe('code_implementation');
          expect(t.projectPath).toBe(root);
          expect(['pass', 'fail', 'skip']).toContain(t.result);
        }
        // 「没查成」不丢：至少一条 skip 轨迹（no_completion 未接线）
        expect(traces.some(t => t.result === 'skip')).toBe(true);
        if (supportsFactsApi) {
          // ADR-0046 v2 trace：由 harness 直接写出，带 schemaVersion/runId/source/五轴
          for (const t of traces) {
            expect(t.schemaVersion).toBe(2);
            expect(t.runId).toBe(facts.runId);
            expect(t.source).toBe('http');
            expect(['completed', 'not_run', 'failed']).toContain(t.execution);
          }
          const skipTrace = traces.find(t => t.constraintId === 'no_completion_without_verification' && t.result === 'skip');
          expect(skipTrace).toMatchObject({
            execution: 'completed',
            finding: 'unknown',
            reasonCode: 'ChangedFilesNotWired',
          });
          expect(skipTrace.finding).toBe(
            facts.items.find(i => i.ruleId === 'no_completion_without_verification')?.finding,
          );
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('默认装配按 context.projectPath 锚定：两个项目根各写各的 traces.log，同根复用、异根隔离', async () => {
      // 终审残留修复：默认 trace 记录器必须锚定被检项目根——不能把项目 B 的轨迹
      // 写进进程 cwd 项目 A。不显式传 traceRecorder（走 per-root 收集器缓存），
      // 也不 chdir：rootA/rootB 都必须各自落自己的 .harness/logs/traces.log。
      const rootA = await mkProject(true);
      const rootB = await mkProject(true);
      const readTraces = (root: string) =>
        fs.readFileSync(path.join(root, '.harness', 'logs', 'traces.log'), 'utf-8')
          .trim().split('\n').map(line => JSON.parse(line));
      try {
        await collectConstraintFacts({ ...PASSING_CTX, projectPath: rootA, changedFiles: [] }, 'http');
        await collectConstraintFacts({ ...PASSING_CTX, projectPath: rootB, changedFiles: [] }, 'mcp');

        const logA = path.join(rootA, '.harness', 'logs', 'traces.log');
        const logB = path.join(rootB, '.harness', 'logs', 'traces.log');
        expect(fs.existsSync(logA)).toBe(true);
        expect(fs.existsSync(logB)).toBe(true);
        const tracesA = readTraces(rootA);
        const tracesB = readTraces(rootB);
        expect(tracesA.length).toBeGreaterThan(0);
        expect(tracesB.length).toBeGreaterThan(0);
        // 异根隔离：每条轨迹只带自己项目根，零串写
        expect(tracesA.every(t => t.projectPath === rootA)).toBe(true);
        expect(tracesB.every(t => t.projectPath === rootB)).toBe(true);

        // 同根复用：再跑 rootA，仍累积进同一文件（同一收集器实例，不是每跑新建）
        await collectConstraintFacts({ ...PASSING_CTX, projectPath: rootA, changedFiles: [] }, 'http');
        expect(readTraces(rootA).length).toBeGreaterThan(tracesA.length);
        // rootB 不被 rootA 的复跑影响
        expect(readTraces(rootB).length).toBe(tracesB.length);
      } finally {
        fs.rmSync(rootA, { recursive: true, force: true });
        fs.rmSync(rootB, { recursive: true, force: true });
      }
    });

    it('traceRecorder:null 显式关闭落盘（调用方控副作用授权）', async () => {
      const root = await mkProject(true);
      try {
        await collectConstraintFacts(
          { ...PASSING_CTX, projectPath: root, changedFiles: [] },
          'mcp',
          { traceRecorder: null },
        );
        expect(fs.existsSync(path.join(root, '.harness', 'logs', 'traces.log'))).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('Studio 集成场景', () => {
    it('正常 dispatch 前检查通过', async () => {
      // 原用例指向一条本机不存在的绝对路径，旧口径靠自报标志放行；
      // 1.15.0 起证据源在 projectPath 下，改用带新鲜证据的 tmp 工程。
      const root = await mkProject(true);
      try {
        const result = await checkConstraints({
          ...PASSING_CTX,
          projectPath: root,
          changedFiles: [],
          sessionId: 'test-execution-id',
        });
        expect(result.passed).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
