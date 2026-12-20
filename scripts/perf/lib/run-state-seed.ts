/**
 * M7 测量用 v12 Run 真实形态合成种子（2026-12-12）。
 *
 * 明确口径：这是「真实形态合成数据」——字段形状/分布按当前 v12 协议与生产写路径
 * （issueMandate / ExecutionJournal / EffectService 产出的结构）合成，用固定种子 PRNG
 * 保证可复现；它不是实测真实历史数据，不含任何真实业务内容。
 *
 * 每 Run 含：Mandate、多 Attempt（assignments，含 progress/evidence）、
 * 长 StepRecord（commands/decisions/artifacts/modifiedFiles/acProgress）、
 * typed 分区（execution/wait/approval/delivery）、Effect + EffectReceipt、
 * outbox（created + status_changed，已处理条目带 activity 摘要）。
 * done 单必须带 mergeReceipt——否则服务端启动期 #710 legacy 迁移会 spawn 修复单污染测量。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { FileStoreCore } from '../../../packages/studio-shared/src/file-io.js';
import { createFileStoreCore } from '../../../packages/studio-shared/src/file-io.js';
import { RUN_STATE_SCHEMA_VERSION, type RunOutboxEntry } from '../../../packages/studio-shared/src/run-state/types.js';
import type {
  AssignmentRecord,
  EffectRecord,
  EffectReceipt,
  MandateRecord,
  StepRecord,
  WorkUnitSnapshot,
} from '../../../apps/api/src/modules/workunit/persistence-types.js';
import { issueMandate } from '../../../apps/api/src/modules/workunit/mandate.js';

/** mulberry32：固定种子的确定性 PRNG，种子相同则全量语料字节级一致。 */
export function createRunSeedRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface RunSeedOptions {
  runs: number;
  seed?: number;
  now?: Date;
}

const TYPES = ['task', 'task', 'task', 'task', 'task', 'task', 'task', 'bug', 'feature', 'refactor', 'analysis', 'plan'];
const STATUS_WEIGHTS: Array<[string, number]> = [
  ['done', 35], ['active', 15], ['unassigned', 20], ['blocked', 8], ['in_review', 7], ['pending', 5], ['closed', 10],
];
const ASSIGNMENT_STATUSES = ['succeeded', 'failed', 'superseded', 'waiting'] as const;
const EFFECT_KINDS = ['review-dispatch', 'merge', 'external-reply', 'knowledge-extraction', 'pmo-review-dispatch'] as const;
const STEP_ACTIONS = ['progress', 'progress', 'progress', 'complete', 'need_input'];
const MODIFIED_FILES = [
  'apps/api/src/modules/workunit/persistence.ts', 'apps/api/src/modules/channels/persistence/message-query.ts',
  'packages/studio-shared/src/run-state/run-state-store.ts', 'apps/api/src/modules/agent-loop/loop/loop-observe.ts',
  'apps/web/src/components/channel/ChannelMemberManager.tsx', 'scripts/perf/scale.ts',
  'apps/api/src/modules/knowledge/knowledge-consume.ts', 'apps/api/src/core/store.ts',
];
const COMMANDS = [
  { command: 'pnpm test', status: 'passed' }, { command: 'pnpm typecheck', status: 'passed' },
  { command: 'pnpm perf:gate --quick', status: 'passed' }, { command: 'pnpm build', status: 'failed' },
  { command: 'git rebase master', status: 'unknown' }, { command: 'pnpm lint', status: 'passed' },
] as const;
const DECISIONS = [
  '选择单文件原子提交而非分片存储：崩溃恢复语义已由 envelope revision 承载',
  '回复水位按频道增量偏移推进，稳态每轮一次 fstat',
  '认领互斥用 mkdir 锁内单写，避免乐观锁重试风暴',
  '知识注入按成熟度排序截断，超预算记 inject-trimmed 事件',
  '冷启动扫描取目录代际三元组比对，代际不稳 fail-closed 重扫',
];

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)];
}

function pickStatus(rand: () => number): string {
  const total = STATUS_WEIGHTS.reduce((sum, [, w]) => sum + w, 0);
  let roll = rand() * total;
  for (const [status, weight] of STATUS_WEIGHTS) {
    roll -= weight;
    if (roll <= 0) return status;
  }
  return 'unassigned';
}

function isoAt(nowMs: number, offsetSec: number): string {
  return new Date(nowMs - offsetSec * 1000).toISOString();
}

function longSummary(rand: () => number, i: number, step: number): string {
  const base = `第 ${step} 步：完成 perf 合成任务 wu-perf-${i} 的一批改动（读写路径、派生投影与事件桥），` +
    `验证命令全绿，边界条件按契约补齐；剩余风险与下一步已在 decisions 记录。`;
  // 长文本尾部：模拟真实 StepRecord 结果详述（数百字节级）。
  return base + ' 细节：' + DECISIONS[Math.floor(rand() * DECISIONS.length)].repeat(1 + Math.floor(rand() * 3));
}

function buildStepRecords(
  rand: () => number,
  runId: string,
  assignmentId: string,
  count: number,
  startStep: number,
  nowMs: number,
): StepRecord[] {
  const records: StepRecord[] = [];
  for (let s = 0; s < count; s++) {
    const modified = Array.from(new Set(
      Array.from({ length: 2 + Math.floor(rand() * 6) }, () => pick(rand, MODIFIED_FILES))));
    const commands = Array.from({ length: 2 + Math.floor(rand() * 4) }, () => pick(rand, COMMANDS))
      .map(c => ({ ...c }));
    records.push({
      id: `step-${runId}-${startStep + s}`,
      workUnitId: runId,
      assignmentId,
      step: startStep + s,
      action: pick(rand, STEP_ACTIONS),
      result: longSummary(rand, 0, startStep + s),
      at: isoAt(nowMs, 3600 - s * 120),
      acProgress: Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, k) => ({
        ac: `AC-${k + 1}：perf 合成验收项（批次 ${1 + Math.floor(rand() * 5)}）`,
        status: (k === 0 && rand() < 0.7 ? 'completed' : rand() < 0.5 ? 'in_progress' : 'pending') as 'pending' | 'in_progress' | 'completed',
        ...(rand() < 0.5 ? { note: 'perf 合成备注' } : {}),
      })),
      modifiedFiles: modified,
      commands,
      verification: rand() < 0.6 ? { status: 'passed' as const, commands: ['pnpm test'], at: isoAt(nowMs, 3500) } : null,
      decisions: Array.from({ length: 1 + Math.floor(rand() * 2) }, () => pick(rand, DECISIONS)),
      artifacts: rand() < 0.5 ? [`specs/perf-${runId}.md`, `reports/perf-${runId}.json`] : [],
      nextStep: null,
      transcriptRefs: rand() < 0.4 ? [`transcripts/${runId}/session-1.jsonl`] : [],
    });
  }
  return records;
}

function buildAssignments(
  rand: () => number,
  runId: string,
  status: string,
  nowMs: number,
): { assignments: AssignmentRecord[]; currentAssignmentId: string | null; stepBase: number } {
  const attempts = status === 'unassigned' ? 0 : 1 + Math.floor(rand() * 3); // 1-3 轮（历史轮 + 当前轮）
  const assignments: AssignmentRecord[] = [];
  let stepBase = 1;
  for (let a = 0; a < attempts; a++) {
    const isLast = a === attempts - 1;
    const id = `assign-${runId}-${a + 1}`;
    const progressCount = 1 + Math.floor(rand() * 4);
    const finalStatus = !isLast ? pick(rand, ASSIGNMENT_STATUSES)
      : status === 'active' ? 'running'
        : status === 'in_review' ? 'succeeded'
          : status === 'blocked' ? 'waiting'
            : status === 'done' || status === 'closed' ? 'succeeded'
              : 'cancelled';
    assignments.push({
      id,
      workUnitId: runId,
      attempt: a + 1,
      previousAssignmentId: a === 0 ? null : `assign-${runId}-${a}`,
      status: finalStatus,
      reason: a === 0 ? 'claim' : pick(rand, ['retry', 'recovery'] as const),
      createdAt: isoAt(nowMs, 7200 - a * 1800),
      updatedAt: isoAt(nowMs, 7100 - a * 1800),
      ...(finalStatus !== 'queued' ? { startedAt: isoAt(nowMs, 7190 - a * 1800) } : {}),
      ...(finalStatus === 'waiting' ? { waitingAt: isoAt(nowMs, 3600) } : {}),
      ...(['succeeded', 'failed', 'cancelled', 'superseded'].includes(finalStatus)
        ? { endedAt: isoAt(nowMs, 7000 - a * 1800) } : {}),
      provider: 'claude',
      ...(rand() < 0.7 ? { sessionId: `perf-session-${runId}-${a + 1}` } : {}),
      ...(rand() < 0.3 ? { cliSessionId: `perf-cli-${runId}-${a + 1}` } : {}),
      tokenCount: Math.floor(rand() * 400_000),
      transcriptCount: Math.floor(rand() * 5),
      progress: Array.from({ length: progressCount }, (_, p) => ({
        step: stepBase + p,
        action: p === progressCount - 1 && finalStatus === 'succeeded' ? 'complete' : 'progress',
        summary: `perf 合成进度 ${p + 1}：推进 wu-perf 任务批次`,
        at: isoAt(nowMs, 7150 - a * 1800 - p * 60),
        ...(rand() < 0.6 ? { assignmentId: id } : {}),
      })),
      evidence: finalStatus === 'succeeded' ? [
        { level: 'l1', verdict: 'approved', at: isoAt(nowMs, 6900 - a * 1800) },
        ...(rand() < 0.4 ? [{ level: 'l2', verdict: 'approved', at: isoAt(nowMs, 6890 - a * 1800) }] : []),
      ] : [],
      ...(finalStatus === 'failed' && rand() < 0.8 ? { lastError: 'perf 合成失败样例：验证命令 pnpm build 未通过' } : {}),
    });
    stepBase += progressCount;
  }
  return {
    assignments,
    currentAssignmentId: attempts > 0 ? `assign-${runId}-${attempts}` : null,
    stepBase,
  };
}

function buildEffects(
  rand: () => number,
  runId: string,
  status: string,
  nowMs: number,
): { effects: EffectRecord[]; receipts: EffectReceipt[] } {
  const effects: EffectRecord[] = [];
  const receipts: EffectReceipt[] = [];
  const count = Math.floor(rand() * 3); // 0-2 个
  for (let e = 0; e < count; e++) {
    const kind = pick(rand, EFFECT_KINDS);
    const failed = kind === 'external-reply' && rand() < 0.5;
    const queued = kind === 'merge' && (status === 'active' || status === 'in_review') && rand() < 0.5;
    const id = `effect-${runId}-${e + 1}`;
    const idempotencyKey = `${kind}:${runId}:${e + 1}`;
    effects.push({
      id,
      workUnitId: runId,
      kind,
      idempotencyKey,
      ...(kind === 'external-reply' ? { payload: { text: 'perf 合成外发回复内容', meta: { cardType: 'perf' } } } : {}),
      trigger: rand() < 0.7 ? 'automatic' : 'manual',
      status: queued ? 'queued' : failed ? 'failed' : 'succeeded',
      attempts: failed ? 2 : 1,
      maxAttempts: 3,
      createdAt: isoAt(nowMs, 6000 - e * 500),
      updatedAt: isoAt(nowMs, 5900 - e * 500),
      ...(queued ? { nextAttemptAt: isoAt(nowMs, -3600) } : {}),
      ...(failed ? { lastError: 'perf 合成外发通道不可用' } : {}),
    });
    receipts.push({
      id: `receipt-${runId}-${e + 1}`,
      effectId: id,
      idempotencyKey,
      outcome: failed ? 'retrying' : 'succeeded',
      at: isoAt(nowMs, 5800 - e * 500),
      attempts: failed ? 2 : 1,
      ...(failed ? { error: 'perf 合成回执：通道超时，排队重试' } : {}),
    });
  }
  return { effects, receipts };
}

function buildOutbox(
  rand: () => number,
  runId: string,
  status: string,
  revision: number,
  nowMs: number,
): RunOutboxEntry[] {
  const outbox: RunOutboxEntry[] = [{
    id: `outbox:${runId}:1:created`,
    kind: 'workunit.created',
    payload: { activity: { revision: 1, type: 'created', timestamp: isoAt(nowMs, 8000) } },
    createdAt: isoAt(nowMs, 8000),
    processedAt: isoAt(nowMs, 7990),
  }];
  const changes = Math.min(revision - 1, 1 + Math.floor(rand() * 3));
  for (let c = 0; c < changes; c++) {
    const rev = 2 + c;
    outbox.push({
      id: `outbox:${runId}:${rev}:status_changed`,
      kind: 'workunit.status_changed',
      payload: { activity: { revision: rev, type: pick(rand, ['claimed', 'updated', 'completed'] as const),
        timestamp: isoAt(nowMs, 7000 - c * 900), ...(rand() < 0.5 ? { assigneeId: `inst-${runId}` } : {}) } },
      createdAt: isoAt(nowMs, 7000 - c * 900),
      // 大部分已处理；少量未处理留给启动续投路径真实工作。
      ...(rand() < 0.8 ? { processedAt: isoAt(nowMs, 6990 - c * 900) } : {}),
    });
  }
  void status;
  return outbox;
}

export interface SeededRun {
  runId: string;
  stateJson: string;
  bytes: number;
}

/** 生成 runs 条 v12 Run 语料（state.json 字节级确定性）。 */
export function buildRunSeedFixtures(opts: RunSeedOptions): SeededRun[] {
  const rand = createRunSeedRandom(opts.seed ?? 20261212);
  const nowMs = (opts.now ?? new Date('2026-12-12T00:00:00.000Z')).getTime();
  const fixtures: SeededRun[] = [];
  for (let i = 0; i < opts.runs; i++) {
    const runId = `wu-perf-${i}`;
    const type = pick(rand, TYPES);
    const status = pickStatus(rand);
    const createdAt = isoAt(nowMs, 86400 - i * 7);
    const updatedAt = isoAt(nowMs, 43200 - i * 5);
    const { assignments, currentAssignmentId, stepBase } = buildAssignments(rand, runId, status, nowMs);
    const stepCount = assignments.length > 0 ? 2 + Math.floor(rand() * 6) : 0;
    const currentAssignment = assignments[assignments.length - 1];
    const stepRecords = currentAssignment
      ? buildStepRecords(rand, runId, currentAssignment.id, stepCount, stepBase, nowMs)
      : [];
    const waitingForInput = status === 'blocked' && rand() < 0.6;
    const { effects, receipts } = buildEffects(rand, runId, status, nowMs);
    const revision = 1 + (assignments.length > 0 ? assignments.length : 0) + effects.length;
    const mandate: MandateRecord = issueMandate({
      workUnitId: runId,
      metadata: {
        title: `perf 合成任务 ${i}`,
        priority: rand() < 0.3 ? 'high' : 'normal',
        files: Array.from(new Set(Array.from({ length: Math.floor(rand() * 4) }, () => pick(rand, MODIFIED_FILES)))),
        ac: ['perf 合成验收：测量可复现', 'perf 合成验收：无真实数据'],
      },
      now: new Date(nowMs),
    });
    const snapshot: WorkUnitSnapshot = {
      id: runId,
      parentId: null,
      type,
      scope: `perf 合成任务 ${i}：${pick(rand, ['实现', '修复', '重构'])} ${pick(rand, MODIFIED_FILES)} 的某能力`,
      assigneeId: status === 'active' || status === 'in_review' ? `inst-${runId}` : null,
      status,
      failureType: null,
      retryCount: assignments.filter(a => a.status === 'failed').length,
      timeoutAt: status === 'active' ? isoAt(nowMs, -300) : null,
      channelId: 'perf-channel',
      projectPath: null,
      metadata: JSON.stringify({
        title: `perf 合成任务 ${i}`,
        count: 0,
        files: Array.from(new Set(Array.from({ length: Math.floor(rand() * 3) }, () => pick(rand, MODIFIED_FILES)))),
      }),
      createdAt,
      updatedAt,
      claimedAt: assignments.length > 0 ? isoAt(nowMs, 7200) : null,
      completedAt: status === 'done' || status === 'closed' ? isoAt(nowMs, 4000) : null,
      ...(status === 'closed' ? { closedAt: isoAt(nowMs, 3000) } : {}),
      mandate,
      ...(currentAssignmentId ? { currentAssignmentId } : {}),
      ...(assignments.length > 0 ? { assignments } : {}),
      ...(stepRecords.length > 0 ? { stepRecords } : {}),
      ...(effects.length > 0 ? { effects } : {}),
      ...(receipts.length > 0 ? { effectReceipts: receipts } : {}),
      ...(assignments.length > 0 ? { execution: {
        stepCount: stepBase + stepCount,
        sessionCount: Math.max(1, Math.floor(rand() * 3)),
        ...(rand() < 0.5 ? { worktreePath: `/tmp/perf-worktree-${runId}` } : {}),
        ...(rand() < 0.5 ? { worktreeBranch: `perf/${runId}` } : {}),
        ...(rand() < 0.3 ? { tokenBudget: 1_000_000 } : {}),
        ...(rand() < 0.4 ? { matchedSkills: ['tdd', 'code-review'] } : {}),
        ...(rand() < 0.3 ? { sessionSummary: 'perf 合成会话摘要：任务按计划推进，验证全绿。' } : {}),
      } } : {}),
      ...(waitingForInput ? { wait: {
        waitingForInput: true,
        waitingQuestion: `perf 合成问题 ${i}：请选择实现口径 A 或 B？`,
        waitingSince: isoAt(nowMs, 3600),
        ...(rand() < 0.5 ? { pendingReplies: ['perf 合成回复：选 A'] } : {}),
        resumeCount: Math.floor(rand() * 2),
      } } : status === 'blocked' ? { wait: {
        blockReason: 'perf 合成阻塞：等待依赖任务完成',
        blockedAt: isoAt(nowMs, 3500),
      } } : {}),
      ...(status === 'in_review' ? { approval: {
        attestations: { l1: { verdict: 'approved', by: 'perf-reviewer', at: isoAt(nowMs, 3900), kind: 'verify' } },
        ...(rand() < 0.5 ? { reviewReport: { verdict: 'approved', summary: 'perf 合成评审通过' } } : {}),
      } } : {}),
      ...(status === 'done' || status === 'closed' ? { delivery: { mergeReceipt: {
        id: `perf-merge:${runId}`,
        merged: true,
        mergedAt: isoAt(nowMs, 4000),
        targetBranch: 'master',
        verification: { status: 'passed', ran: ['pnpm test', 'pnpm typecheck'] },
      } } } : {}),
    };
    const stateJson = JSON.stringify({
      schemaVersion: RUN_STATE_SCHEMA_VERSION,
      runId,
      revision,
      updatedAt,
      snapshot,
      outbox: buildOutbox(rand, runId, status, revision, nowMs),
    });
    fixtures.push({ runId, stateJson, bytes: Buffer.byteLength(stateJson) });
  }
  return fixtures;
}

/** 经 FileStoreCore 原子写把语料落 dataDir/workunits/runs/<id>/state.json（写后由 scan 校验兜底）。 */
export async function writeRunSeedFixtures(core: FileStoreCore, fixtures: SeededRun[]): Promise<void> {
  const runsDir = path.join(core.baseDir, 'workunits', 'runs');
  await core.base.ensureDir(runsDir);
  for (const fixture of fixtures) {
    const filePath = path.join(runsDir, fixture.runId, 'state.json');
    await core.base.ensureDir(path.dirname(filePath));
    await core.base.writeJsonAtomic(filePath, JSON.parse(fixture.stateJson));
  }
}

export interface SeedSummary {
  runs: number;
  totalBytes: number;
  perRun: { mean: number; p50: number; p95: number; max: number; min: number };
}

export function summarizeSeedFixtures(fixtures: SeededRun[]): SeedSummary {
  const bytes = fixtures.map(f => f.bytes).sort((a, b) => a - b);
  const total = bytes.reduce((sum, b) => sum + b, 0);
  const at = (q: number) => bytes[Math.min(bytes.length - 1, Math.floor(bytes.length * q))] ?? 0;
  return {
    runs: fixtures.length,
    totalBytes: total,
    perRun: {
      mean: fixtures.length ? Math.round(total / fixtures.length) : 0,
      p50: at(0.5), p95: at(0.95), max: bytes.at(-1) ?? 0, min: bytes[0] ?? 0,
    },
  };
}

/** 测试/测量共用：建隔离数据区 + 迁移链 + 种子。返回 core 与摘要。 */
export async function seedRunStateDataDir(dataDir: string, opts: RunSeedOptions): Promise<{
  core: FileStoreCore;
  fixtures: SeededRun[];
  summary: SeedSummary;
}> {
  const core = createFileStoreCore(dataDir);
  const fixtures = buildRunSeedFixtures(opts);
  await writeRunSeedFixtures(core, fixtures);
  return { core, fixtures, summary: summarizeSeedFixtures(fixtures) };
}

export function fixtureRunIds(fixtures: SeededRun[]): string[] {
  return fixtures.map(f => f.runId);
}

export function statePathFor(dataDir: string, runId: string): string {
  return path.join(dataDir, 'workunits', 'runs', runId, 'state.json');
}

export function readFixtureState(dataDir: string, runId: string): unknown {
  return JSON.parse(fs.readFileSync(statePathFor(dataDir, runId), 'utf8'));
}
