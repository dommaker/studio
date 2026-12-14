/**
 * run-facts — harness 检查结果到五轴事实的接线层（Phase 0b 双运行时）。
 *
 * - 稳定版 6.x：直接调用包根 collectConstraintFacts(context, { source, traceRecorder })，
 *   采信报告 executionSuccessful/evaluationComplete，incomplete 由结构化事实投影；
 *   v2 trace 由 harness 经 traceRecorder 直接落盘（ADR-0046）。函数缺失视为包损坏抛错，
 *   真实检查故障不吞、不降级。
 * - 稳定版 <6（如 5.1）：legacy collectConstraints 结果归一化为 facts，并用 onTrace
 *   手转 v1 trace。归一化绝不假绿：skipped → unknown（ReadOnlyPolicy → not_run 且无
 *   finding），required 未评估 ⇒ evaluationComplete=false。
 * - 稳定版 >6 超出依赖范围（>=5.1.0 <7）明确抛错待复核适配；prerelease/畸形版本明确拒绝。
 *
 * trace 收集器按项目根锚定（per-root Map 缓存），同根复用、异根隔离，null 显式关闭。
 *
 * wire 双模型：旧键 passed/errors/warnings/warningCount 保留，新增
 * schemaVersion/facts/结构化 incomplete。incomplete 非空 ⇒ passed=false；unknown
 * 以 satisfied:false + skipped:true 投影；只有 not_applicable 允许 satisfied:true+skipped:true。
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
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

/** 单条检查事实（wire 形；harness 6.0 CheckFact 判别联合可赋给本结构，编译期锚定见 run-facts.types.test.ts） */
export interface CheckFactWire {
  ruleId: string;
  required: boolean;
  execution: ExecutionState;
  finding?: FindingKind;
  severity?: 'error' | 'warning' | 'info';
  reasonCode?: ReasonCode;
  evidence: string[];
  /** 人读消息（6.0 CheckFact.message 与 legacy ConstraintResult.message 均原样透传） */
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

/** harness 6.0 RunFactReport 在本层的结构边界（lock 5.1 类型面未导出该接口，保留结构兼容） */
export interface HarnessFactReport {
  schemaVersion: 2;
  runId: string;
  source: FactSource;
  policyHash: string;
  executionSuccessful: boolean;
  evaluationComplete: boolean;
  items: CheckFactWire[];
}

/** 一次 run 的规范化事实报告（= harness RunFactReport + 由事实结构化投影的 incomplete） */
export interface RunFactsWire extends HarnessFactReport {
  incomplete: IncompleteItem[];
}

/** legacy 汇总口径（与 harness summarizeRunFacts 同式；仅 <6 fallback 的 normalizeLegacyResult 使用） */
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

/** trace 记录器最小形（与 harness 6.0 TraceRecorder 结构兼容；lock 5.1 包根未导出该接口） */
export interface TraceRecorderLike {
  record(trace: import('@dommaker/harness').ExecutionTrace): void;
}

export interface CollectConstraintFactsOptions {
  /**
   * trace 记录器测试/调用方注入缝。缺省走按项目根锚定的收集器缓存（见
   * recorderForRoot：同根复用、异根隔离）；传 null 显式关闭落盘。
   * 6.0 新路径透传给 harness.collectConstraintFacts 写 v2 trace；<6 fallback 走 onTrace。
   */
  traceRecorder?: TraceRecorderLike | null;
}

/** 本层消费的 harness 包根最小面（兼容 5.1 无 collectConstraintFacts 的类型面） */
export interface HarnessRuntimeModuleLike {
  collectConstraintFacts?: (
    context: ConstraintContext,
    options?: { source?: FactSource; traceRecorder?: TraceRecorderLike },
  ) => Promise<HarnessFactReport>;
  collectConstraints: (
    context: ConstraintContext,
    options?: { onTrace?: (result: ConstraintResult) => void },
  ) => Promise<ConstraintCheckResult>;
  TraceCollector: new (config?: { projectPath?: string }) => TraceRecorderLike;
}

interface HarnessRuntime {
  version: string;
  module: HarnessRuntimeModuleLike;
  factsSupported: boolean;
}

type HarnessRuntimeResolver = () => Promise<{ version: string; module: HarnessRuntimeModuleLike }>;

const STABLE_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/;

/** 仅稳定 major.minor.patch（可带 build metadata）受支持：6.x 走新路径，<6 legacy，>6 待复核适配 */
function isFactsApiSupported(version: string): boolean {
  const match = STABLE_VERSION_RE.exec(version.trim());
  if (!match) {
    throw new Error(
      `Unsupported @dommaker/harness version "${version}": expected stable major.minor.patch (prerelease versions are not supported)`,
    );
  }
  const major = Number(match[1]);
  if (major > 6) {
    throw new Error(
      `Unsupported @dommaker/harness version "${version}": exceeds supported range (>=5.1.0 <7); review adapter compatibility before allowing ${major}.x`,
    );
  }
  return major === 6;
}

/** 经 createRequire.resolve 定位入口文件，向上查找同名 package.json（不依赖 subpath export） */
function readHarnessVersion(): string {
  const require = createRequire(import.meta.url);
  let dir = dirname(require.resolve('@dommaker/harness'));
  for (;;) {
    const pkgFile = join(dir, 'package.json');
    if (fs.existsSync(pkgFile)) {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf-8')) as { name?: string; version?: string };
      if (pkg.name === '@dommaker/harness' && typeof pkg.version === 'string') return pkg.version;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Unable to locate @dommaker/harness package.json from resolved entry');
}

async function defaultRuntimeResolver(): Promise<{ version: string; module: HarnessRuntimeModuleLike }> {
  const version = readHarnessVersion();
  const module = await import('@dommaker/harness');
  return { version, module };
}

let customResolverForTesting: HarnessRuntimeResolver | null = null;
let cachedRuntime: Promise<HarnessRuntime> | null = null;

function resolveHarnessRuntime(): Promise<HarnessRuntime> {
  if (!cachedRuntime) {
    const pending = (customResolverForTesting ?? defaultRuntimeResolver)().then(({ version, module }) => {
      const factsSupported = isFactsApiSupported(version);
      if (factsSupported && typeof module.collectConstraintFacts !== 'function') {
        throw new Error(
          `@dommaker/harness ${version} requires collectConstraintFacts but the package export is missing (corrupted installation)`,
        );
      }
      return { version, module, factsSupported };
    });
    cachedRuntime = pending;
    pending.catch(() => {
      if (cachedRuntime === pending) cachedRuntime = null;
    });
  }
  return cachedRuntime;
}

/** 测试缝：注入自定义运行时解析器并清空进程内缓存；传 null 恢复真实解析 */
export function setHarnessRuntimeResolverForTesting(resolver: HarnessRuntimeResolver | null): void {
  customResolverForTesting = resolver;
  cachedRuntime = null;
}

/** 测试缝：直接钉定运行时版本与包根模块；传 null 恢复真实解析 */
export function setHarnessRuntimeForTesting(
  override: { version: string; module: HarnessRuntimeModuleLike } | null,
): void {
  setHarnessRuntimeResolverForTesting(override ? async () => override : null);
}

// ── 按项目根锚定的 trace 收集器缓存 ──
// 复用同根收集器（同一 traces.log 文件句柄与滚动状态），不同项目根相互隔离——
// 绝不能把项目 B 的检查轨迹写进进程 cwd 项目 A。不经 runtime.getCollector() 全局
// 单例：该单例锚定进程 cwd、服务 /traces 等读取面，本层不改动它的消费语义。
const collectorsByRoot = new Map<string, TraceRecorderLike>();

/** 取（或建）锚定 projectRoot 的收集器；path.resolve 归一 key，同根必复用同一实例 */
function recorderForRoot(
  harness: HarnessRuntimeModuleLike,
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
 * skip/unknown 记 'skip' 带 skipReason，绝不丢「没查成」轨迹）。仅 <6 fallback 使用。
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
 * 6.x 直接采信 harness.collectConstraintFacts 报告并由结构化事实投影 incomplete；
 * <6 走 legacy collectConstraints 归一化；>6 超出支持范围抛错。trace 记录器按 context.projectPath 锚定；
 * 真实 harness 故障向上抛，由调用方决定 503/500/harnessUnavailable。
 */
export async function collectConstraintFacts(
  context: ConstraintContext,
  source: FactSource,
  options: CollectConstraintFactsOptions = {},
): Promise<RunFactsWire> {
  const runtime = await resolveHarnessRuntime();
  let recorder = options.traceRecorder;
  if (recorder === undefined) {
    recorder = recorderForRoot(runtime.module, context.projectPath ?? process.cwd());
  }
  if (runtime.factsSupported) {
    const report = await runtime.module.collectConstraintFacts!(context, {
      source,
      traceRecorder: recorder ?? undefined,
    });
    return { ...report, incomplete: buildIncomplete(report.items) };
  }
  const result = await runtime.module.collectConstraints(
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
