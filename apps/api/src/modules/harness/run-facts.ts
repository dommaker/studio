/**
 * run-facts — harness 五轴检查事实接线层（harness RunFacts 架构评估 studio 侧采用，
 * docs/plans/2026-12-harness-run-facts-adoption.md）。
 *
 * 本地定义 RunFacts 结构类型（兼容已发布 @dommaker/harness 5.1 的类型面——它还没有
 * CheckFact/RunFactReport），运行时动态探测 createProjectHarness：
 * - 新 API 存在（未发布的 6.0.0，公共面 breaking）：直接消费核心 RunFactReport
 *   （同一 merged 项目配置由 RunFactory 装配，入口装配分叉收口）；trace 记录器
 *   经 options 注入（真实 TraceCollector 锚定项目根，source=http/mcp 的 v2 trace
 *   由 RunFactory 的 traceRunMeta 落盘）；
 * - 缺新 API（当前 5.1）：安全降级——legacy collectConstraints 结果归一化为五轴
 *   facts，同时用执行中 onTrace 把每条 ConstraintResult 转成 trace 落盘（checker
 *   recordTrace 同式映射，skip/unknown 不丢）。归一化口径绝不制造假绿：skipped 项 →
 *   finding='unknown'（绝不 satisfied:true），ReadOnlyPolicy 类跳过 → execution=
 *   'not_run' 且 finding 缺省（没执行就没有判定，不是 completed+unknown），
 *   evaluationComplete 本地重算（required 项未评估 ⇒ false ⇒ passed=false）。
 *
 * trace 收集器按项目根锚定（per-root Map 缓存）：复用同根收集器，不同根的
 * checks 各落各的 <projectPath>/.harness/logs/traces.log——绝不把项目 B 的轨迹
 * 写进进程 cwd 项目 A。不经 runtime.getCollector() 全局单例（它锚定进程 cwd、服务
 * /traces 读取面），本层不改动该单例的其它消费语义。
 *
 * wire 双模型（§8.6）：旧键 passed/errors/warnings/warningCount 保留，新增
 * schemaVersion/facts/结构化 incomplete。两模型不矛盾——incomplete 非空 ⇒ passed=false；
 * unknown 项在旧桶里以 satisfied:false + skipped:true 投影（保持对旧消费方可见，
 * 但不伪装成通过）；只有 not_applicable（约定未采用）允许 satisfied:true+skipped:true。
 */

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { ConstraintContext, ConstraintCheckResult, ConstraintResult } from '@dommaker/harness';

/** 执行状态轴：检查跑了吗？工具自身故障了吗？ */
export type ExecutionState = 'not_run' | 'completed' | 'failed';

/** 检查结果轴：仅 execution='completed' 时存在 */
export type FindingKind = 'pass' | 'fail' | 'not_applicable' | 'unknown';

/** 机器可读原因码（词表与 harness ADR-0044 对齐；5.1 降级归一化只用其中 unknown 组） */
export type ReasonCode =
  | 'FailFastStopped'
  | 'ReadOnlyPolicy'
  | 'EvidenceMissing'
  | 'ChangedFilesNotWired'
  | 'MtimeTie'
  | 'ConventionAbsent'
  | 'CheckerException'
  | 'ConfigInvalid'
  | 'CheckerUnregistered'
  | 'CommandSpawnFailed'
  | 'CommandTimedOut';

export type FactSource = 'cli' | 'http' | 'mcp' | 'library';

/** 单条检查事实（wire 形；与 harness CheckFact 结构兼容） */
export interface CheckFactWire {
  ruleId: string;
  required: boolean;
  execution: ExecutionState;
  finding?: FindingKind;
  severity?: 'error' | 'warning' | 'info';
  reasonCode?: ReasonCode;
  evidence: string[];
  /**
   * 人读消息（legacy 归一化透传原 ConstraintResult.message；新 API 的 CheckFact
   * 无此字段，wire 投影退回 evidence/reasonCode 拼装）
   */
  message?: string;
}

/** 结构化 incomplete 条目（required 项未完成的显式清单，旧 satisfied 模型的替代） */
export interface IncompleteItem {
  ruleId: string;
  required: boolean;
  reasonCode: ReasonCode;
  message: string;
  execution: ExecutionState;
}

/** 一次 run 的规范化事实报告（schemaVersion 2；source 基线分源统计） */
export interface RunFactsWire {
  schemaVersion: 2;
  runId: string;
  source: FactSource;
  /** 生效配置内容哈希（5.1 降级无此口径 → 'legacy-5.1' 占位，绝不编造具体值） */
  policyHash: string;
  /** 工具/配置是否无故障（任一 execution='failed' 即 false） */
  executionSuccessful: boolean;
  /** required 项是否全部完成可判定的评估（false ⇒ 任何消费方不得外推放行） */
  evaluationComplete: boolean;
  items: CheckFactWire[];
  incomplete: IncompleteItem[];
}

/** 新 API RunFactReport 的最小结构形（本地断言，不 import harness 新类型） */
interface RunFactReportLike {
  schemaVersion: 2;
  runId: string;
  source: FactSource;
  policyHash: string;
  executionSuccessful: boolean;
  evaluationComplete: boolean;
  items: CheckFactWire[];
}

/** 汇总唯一口径（与 harness summarizeRunFacts 同式：消费方不各自实现） */
export function summarizeFacts(items: CheckFactWire[]): {
  executionSuccessful: boolean;
  evaluationComplete: boolean;
} {
  return {
    executionSuccessful: !items.some(item => item.execution === 'failed'),
    evaluationComplete: !items.some(
      item =>
        item.required &&
        (item.execution === 'failed' ||
          item.execution === 'not_run' ||
          item.finding === 'unknown'),
    ),
  };
}

function buildIncomplete(items: CheckFactWire[]): IncompleteItem[] {
  return items
    .filter(
      item =>
        item.required && (item.execution !== 'completed' || item.finding === 'unknown'),
    )
    .map(item => ({
      ruleId: item.ruleId,
      required: item.required,
      reasonCode: item.reasonCode ?? 'CheckerException',
      execution: item.execution,
      message: item.message || item.evidence.join('；') || item.reasonCode || '检查未完成',
    }));
}

function factMessage(fact: CheckFactWire): string {
  if (fact.message) return fact.message;
  return fact.evidence.join('；') || fact.reasonCode || '';
}

/** legacy 5.1 skip 文案 → 原因码启发（「没查成」≠「约定未采用」的分界） */
function guessSkipReasonCode(message: string): {
  reasonCode: ReasonCode;
  /** not_run 时缺省（没执行就没有判定结果） */
  finding?: FindingKind;
  /** ReadOnlyPolicy：检查根本没执行（不是查了但无法判定） → not_run */
  execution?: ExecutionState;
} {
  if (/未采用|不适用|约定缺失/.test(message)) {
    return { reasonCode: 'ConventionAbsent', finding: 'not_applicable' };
  }
  if (/未接线/.test(message)) return { reasonCode: 'ChangedFilesNotWired', finding: 'unknown' };
  if (/同刻|精度/.test(message)) return { reasonCode: 'MtimeTie', finding: 'unknown' };
  if (/未执行|read-?only/i.test(message)) {
    // 合法组合：execution='not_run' 时 finding 必须缺省——检查没跑，不存在判定轴
    return { reasonCode: 'ReadOnlyPolicy', execution: 'not_run' };
  }
  return { reasonCode: 'EvidenceMissing', finding: 'unknown' };
}

/** legacy ConstraintCheckResult（5.1）→ 五轴 facts 归一化（降级路径，绝不假绿） */
export function normalizeLegacyResult(
  result: ConstraintCheckResult,
  source: FactSource,
): RunFactsWire {
  const items: CheckFactWire[] = [];
  const buckets = [
    { key: 'errors' as const, required: true },
    { key: 'warnings' as const, required: false },
  ];
  for (const { key, required } of buckets) {
    for (const r of result[key]) {
      const evidence = Array.isArray(r.evidence) ? r.evidence.filter(e => typeof e === 'string') : [];
      const message = typeof r.message === 'string' && r.message ? { message: r.message } : {};
      if (r.satisfied && !(r as { skipped?: boolean }).skipped) {
        items.push({ ruleId: r.id, required, execution: 'completed', finding: 'pass', evidence, ...message });
      } else if (r.satisfied && (r as { skipped?: boolean }).skipped) {
        const { reasonCode, finding, execution } = guessSkipReasonCode(r.message ?? '');
        items.push({
          ruleId: r.id,
          required,
          execution: execution ?? 'completed',
          ...(finding ? { finding } : {}),
          reasonCode,
          evidence: finding === 'unknown' ? evidence : [],
          ...message,
        });
      } else {
        items.push({
          ruleId: r.id,
          required,
          execution: 'completed',
          finding: 'fail',
          severity: key === 'errors' ? 'error' : 'warning',
          evidence,
          ...message,
        });
      }
    }
  }
  const { executionSuccessful, evaluationComplete } = summarizeFacts(items);
  return {
    schemaVersion: 2,
    runId: randomUUID(),
    source,
    policyHash: 'legacy-5.1',
    executionSuccessful,
    evaluationComplete,
    items,
    incomplete: buildIncomplete(items),
  };
}

/** 新 API RunFactReport → wire 形（incomplete/evaluationComplete 本地重算，单一口径） */
export function normalizeReport(report: RunFactReportLike, source: FactSource): RunFactsWire {
  const items = report.items.map(item => ({ ...item, evidence: [...item.evidence] }));
  const { executionSuccessful, evaluationComplete } = summarizeFacts(items);
  return {
    schemaVersion: 2,
    runId: report.runId,
    source,
    policyHash: report.policyHash,
    executionSuccessful,
    evaluationComplete,
    items,
    incomplete: buildIncomplete(items),
  };
}

/**
 * 安全探测 runtime 导出：vitest 的 mock 代理对未导出键的 get 会抛错（而非 undefined），
 * 真实 5.1 模块则是 undefined——两种形态都按「缺新 API」降级处理。
 */
export function probeHarnessExport<T>(mod: unknown, key: string): T | undefined {
  try {
    return (mod as Record<string, T | undefined>)[key];
  } catch {
    return undefined;
  }
}

/** trace 记录器最小形（与 harness TraceRecorder 结构兼容；5.1 类型面未导出该接口） */
export interface TraceRecorderLike {
  record(trace: import('@dommaker/harness').ExecutionTrace): void;
}

export interface CollectConstraintFactsOptions {
  /**
   * trace 记录器测试/调用方注入缝。缺省走按项目根锚定的收集器缓存（见
   * recorderForRoot：同根复用、异根隔离）；传 null 显式关闭落盘。
   */
  traceRecorder?: TraceRecorderLike | null;
}

// ── 按项目根锚定的 trace 收集器缓存 ──
// 复用同根收集器（同一 traces.log 文件句柄与滚动状态），不同项目根相互隔离——
// 绝不能把项目 B 的检查轨迹写进进程 cwd 项目 A。不经 runtime.getCollector() 全局
// 单例：该单例锚定进程 cwd、服务 /traces 等读取面，本层不改动它的消费语义。
const collectorsByRoot = new Map<string, TraceRecorderLike>();

/** 取（或建）锚定 projectRoot 的收集器；path.resolve 归一 key，同根必复用同一实例 */
function recorderForRoot(
  harness: typeof import('@dommaker/harness'),
  projectRoot: string,
): TraceRecorderLike {
  const root = resolve(projectRoot);
  let recorder = collectorsByRoot.get(root);
  if (!recorder) {
    recorder = new harness.TraceCollector({ projectPath: root });
    collectorsByRoot.set(root, recorder);
  }
  return recorder;
}

/**
 * legacy ConstraintResult → ExecutionTrace 映射（与 harness checker recordTrace 同式：
 * skip/unknown 记 'skip' 带 skipReason，绝不丢「没查成」轨迹）。
 */
function legacyTraceOf(result: ConstraintResult, context: ConstraintContext) {
  return {
    constraintId: result.id,
    severity: result.severity,
    timestamp: Date.now(),
    result: (result.skipped ? 'skip' : result.satisfied ? 'pass' : 'fail') as
      'pass' | 'fail' | 'skip',
    operation: context.operation,
    projectPath: context.projectPath,
    sessionId: context.sessionId,
    evidence: result.evidence,
    skipReason: result.skipped ? result.skipReason : undefined,
  };
}

/**
 * 执行约束检查并返回规范化五轴事实。
 *
 * 新 API 可用 → createProjectHarness（同一 merged 项目配置，按 context 项目根锚定，
 * source 透传 RunFactory——v2 trace 带 runId/source 落盘）；否则 legacy 归一化
 * （onTrace 把每条结果转 trace 落盘）。trace 记录器按 context.projectPath 锚定
 * （缺省 per-root 缓存，同根复用异根隔离）。真实 harness 故障（导入失败/抛错）
 * 向上抛——由调用方决定 503/500/harnessUnavailable。
 */
export async function collectConstraintFacts(
  context: ConstraintContext,
  source: FactSource,
  options: CollectConstraintFactsOptions = {},
): Promise<RunFactsWire> {
  const harness = await import('@dommaker/harness');
  const createProjectHarness = probeHarnessExport<
    (options?: Record<string, unknown>) => {
      checkConstraints: (request: {
        context: ConstraintContext;
        mode?: 'block' | 'collect';
      }) => Promise<RunFactReportLike>;
    }
  >(harness, 'createProjectHarness');

  let recorder = options.traceRecorder;
  if (recorder === undefined) {
    recorder = recorderForRoot(harness, context.projectPath ?? process.cwd());
  }

  if (typeof createProjectHarness === 'function') {
    const report = await createProjectHarness({
      projectPath: context.projectPath ?? process.cwd(),
      ...(recorder ? { traceRecorder: recorder } : {}),
      source,
    }).checkConstraints({ context, mode: 'collect' });
    return normalizeReport(report, source);
  }
  const result = await harness.collectConstraints(
    context,
    recorder
      ? { onTrace: (r: ConstraintResult) => recorder!.record(legacyTraceOf(r, context)) }
      : undefined,
  );
  return normalizeLegacyResult(result, source);
}

/** wire 双模型投影：/check-constraints 响应 = 旧键 + 新 facts/incomplete */
export type ConstraintResultWireItem = {
  id: string;
  satisfied: boolean;
  message: string;
  severity: 'error' | 'warning' | 'info';
  evidence: string[];
  skipped?: boolean;
  reasonCode?: ReasonCode;
};

export interface CheckConstraintsWire {
  passed: boolean;
  errors: ConstraintResultWireItem[];
  warnings: ConstraintResultWireItem[];
  warningCount: number;
  schemaVersion: 2;
  runId: string;
  source: FactSource;
  policyHash: string;
  executionSuccessful: boolean;
  evaluationComplete: boolean;
  facts: CheckFactWire[];
  incomplete: IncompleteItem[];
}

export function toCheckConstraintsWire(facts: RunFactsWire): CheckConstraintsWire {
  const errors: ConstraintResultWireItem[] = [];
  const warnings: ConstraintResultWireItem[] = [];
  for (const fact of facts.items) {
    const base = {
      id: fact.ruleId,
      severity: fact.severity ?? (fact.required ? 'error' as const : 'warning' as const),
      evidence: [...fact.evidence],
    };
    if (fact.execution === 'failed' || fact.execution === 'not_run') {
      // 反假绿底线：工具故障/只读未执行绝不 satisfied:true——以 satisfied:false+
      // skipped:true+reasonCode 进对应桶（required→errors，非 required→warnings），
      // 双模型不矛盾（§8.6）；两模型一致性测试钉死（run-facts.test.ts）。
      const item = {
        ...base,
        satisfied: false,
        skipped: true,
        reasonCode: fact.reasonCode ??
          (fact.execution === 'not_run' ? 'ReadOnlyPolicy' : 'CheckerException'),
        message: factMessage(fact),
      };
      (fact.required ? errors : warnings).push(item);
    } else if (fact.finding === 'fail') {
      const item = { ...base, satisfied: false, message: factMessage(fact) };
      (fact.required ? errors : warnings).push(item);
    } else if (fact.finding === 'unknown') {
      // 反假绿底线：unknown 绝不投影 satisfied:true——以 satisfied:false+skipped:true
      // 进 error 桶保持对旧消费方可见（§8.6：双模型不得矛盾）。
      errors.push({
        ...base,
        satisfied: false,
        skipped: true,
        reasonCode: fact.reasonCode ?? 'EvidenceMissing',
        message: factMessage(fact),
      });
    } else if (fact.finding === 'not_applicable') {
      const item = {
        ...base,
        satisfied: true,
        skipped: true,
        reasonCode: fact.reasonCode ?? 'ConventionAbsent',
        message: factMessage(fact),
      };
      (fact.required ? errors : warnings).push(item);
    } else {
      const item = { ...base, satisfied: true, message: factMessage(fact) };
      (fact.required ? errors : warnings).push(item);
    }
  }
  return {
    passed:
      facts.evaluationComplete &&
      !facts.items.some(item => item.required && item.finding === 'fail'),
    errors,
    warnings,
    warningCount: warnings.length,
    schemaVersion: 2,
    runId: facts.runId,
    source: facts.source,
    policyHash: facts.policyHash,
    executionSuccessful: facts.executionSuccessful,
    evaluationComplete: facts.evaluationComplete,
    facts: facts.items,
    incomplete: facts.incomplete,
  };
}
