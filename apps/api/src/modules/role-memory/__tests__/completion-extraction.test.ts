/**
 * completion-extraction (#99) — WU 收尾批量提取钩子单测
 *
 * 覆盖（对应 #99 AC + 设计要点）：
 *   AC1: WU done → 触发提取，产出写入角色记忆草稿区（appendDraft）
 *   AC2: 提取输入来自归档器 committed transcript（拼接 rawOutput），非逐步埋点
 *   AC3: 提取失败可观测 + 不阻塞收尾 + 不推进水位，恢复后可重试
 *   - 去重：memoryExtractedAt 成功哨兵，重复 done 事件不重复提取
 *   - roleId 取不到 → 跳过（no-role-id 事件）
 *   - 熔断：每日 token 预算超限 → 跳过（budget-exhausted 事件），不落哨兵可重试
 *   - 非 done 状态 → 忽略；启动 recoverPending 续扫完成 WU
 *
 * mock getSystemExecutor（真实 LLM 不可测）；transcript 与 roleMemoryStore
 * 走真实实现（测试环境隔离目录）。
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore, eventBus } from '@dommaker/studio-shared';
import { ExecutionJournal, WorkUnitService, type WorkUnitData, type WorkUnitSnapshot } from '../../workunit/index.js';
import { appendTranscriptStep, finalizeTranscriptAssignment, transcriptsDir } from '../../transcripts/transcript-archive.js';
import { roleMemoryRoot, roleMemoryStore } from '../role-memory.js';
import { roleMemoryMaintenance } from '../maintenance.js';
import { resetDailyTokenBudgetState, tokenBudgetGuardEnabled, resolveDailyTokenBudget, getDailyTokenUsage } from '../../agent-loop/daily-token-budget.js';
import { registerRoleMemoryTokenBudgetPort } from '../token-budget-port.js';
import { logger } from '@dommaker/studio-shared/node';

const { mockRun, mockSubmit } = vi.hoisted(() => ({ mockRun: vi.fn(), mockSubmit: vi.fn() }));

vi.mock('../../agents/system-executor.js', () => ({
  getSystemExecutor: () => ({ run: mockRun }),
  StudioRoleNotConfiguredError: class StudioRoleNotConfiguredError extends Error {
    constructor() {
      super('studio role provider not configured; open UI to configure');
      this.name = 'StudioRoleNotConfiguredError';
    }
  },
}));

// #353 两档路由：manual 档经 review-adapter.submitMemoryProposal 发卡（正本生命周期行为级测试在 review-adapter.test.ts）。
// mock 实现保留「条目落 draft.jsonl」的写盘副作用（发卡副作用剔除），让草稿 pending 断言仍走真实存储。
vi.mock('../review-adapter.js', () => ({
  submitMemoryProposal: mockSubmit,
  registerMemoryReviewAdapter: vi.fn(),
}));

import {
  WuCompletionExtractor,
  buildCompletionLearningMetadata,
  buildTranscriptText,
  normalizeDraftInput,
  MEMORY_EXTRACTION_SYSTEM_PROMPT,
} from '../completion-extraction.js';
import { getAgentStore, initStore } from '../../../core/store.js';

// 仅在直接依赖测试消除 barrel 冷启动；生产加载顺序与 AC 的 3s 窗口均不变。
// M4 T4 起 role-memory→agent-loop 边改装配期 DI（token-budget-port），agent-loop barrel 不再被本模块触达。
beforeAll(async () => {
  await import('../../agents/index.js');
});

const ROLE_MEMORY_TEST_ROOT = roleMemoryRoot();
const TRANSCRIPTS_TEST_DIR = transcriptsDir();

let tmpDir: string;
let fileStore: FileStore;
let wuService: WorkUnitService;
let eventsFile: string;
let extractor: WuCompletionExtractor;
// 清理清单（#135 起根目录已 per-进程隔离，这里仍只删本文件写入的角色目录 / transcript 文件）
let createdRoleIds: string[] = [];
let createdWuIds: string[] = [];

/** 轮询等待异步事件处理落定（同 analysis-handoff 姊妹测试） */
async function waitFor(cond: () => Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return false;
}

/** 手工发 status_changed（快照状态与 payload 一致，同 analysis-handoff） */
function emitStatus(wu: WorkUnitData, status: string): void {
  eventBus.publish('workunit.status_changed', { workunit: { ...wu, status } });
}

async function readExtractionEvents(): Promise<Array<Record<string, unknown>>> {
  const rows = await fileStore.readJsonl<Record<string, unknown>>(eventsFile);
  return rows.filter(r => r.type === 'knowledge:extraction');
}

beforeEach(async () => {
  vi.clearAllMocks();
  resetDailyTokenBudgetState();
  delete process.env.STUDIO_TOKEN_BUDGET_GUARD;
  delete process.env.STUDIO_DAILY_TOKEN_BUDGET;
  delete process.env.STUDIO_EVENTS_FILE;
  registerRoleMemoryTokenBudgetPort({
    guardEnabled: () => tokenBudgetGuardEnabled(),
    resolveDailyBudget: () => resolveDailyTokenBudget(),
    getDailyUsage: (opts) => getDailyTokenUsage(opts),
  });

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'completion-extraction-'));
  eventsFile = path.join(tmpDir, 'studio-events.jsonl');
  fileStore = initStore(tmpDir);
  wuService = new WorkUnitService();
  eventBus.unsubscribeAll?.('workunit.status_changed');
  extractor = new WuCompletionExtractor(fileStore, wuService, eventsFile);
  extractor.subscribeToEvents();
  // mock submit 保留写盘副作用（条目落 draft.jsonl = pending 提案），剔除发卡
  mockSubmit.mockImplementation(async (roleId: string, inputs: Array<Record<string, unknown>>) => {
    const out = [];
    for (const input of inputs) out.push(await roleMemoryStore.appendDraft(roleId, input as never));
    return out;
  });
  createdRoleIds = [];
  createdWuIds = [];
});

afterEach(() => {
  eventBus.unsubscribeAll?.('workunit.status_changed');
  resetDailyTokenBudgetState();
  registerRoleMemoryTokenBudgetPort(null);
  delete process.env.STUDIO_TOKEN_BUDGET_GUARD;
  delete process.env.STUDIO_DAILY_TOKEN_BUDGET;
  delete process.env.STUDIO_EVENTS_FILE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  // 只清理本文件写入的角色目录 / transcript 文件
  for (const rid of createdRoleIds) {
    fs.rmSync(path.join(ROLE_MEMORY_TEST_ROOT, rid), { recursive: true, force: true });
  }
  for (const wid of createdWuIds) {
    fs.rmSync(path.join(TRANSCRIPTS_TEST_DIR, `${wid}.jsonl`), { force: true });
  }
});

async function createProfile(roleId: string): Promise<void> {
  createdRoleIds.push(roleId);
  await getAgentStore().createProfile({
    id: roleId,
    name: `role-${roleId}`,
    description: null,
    channels: '[]',
    status: 'active',
    provider: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

async function createDoneWu(roleId: string): Promise<WorkUnitData> {
  const wu = await wuService.create({
    type: 'task',
    scope: '实现登录功能',
    status: 'active',
    assigneeId: roleId, // profile id 直通形态（未认领指名）
  });
  createdWuIds.push(wu.id);
  return wu;
}

describe('buildTranscriptText / normalizeDraftInput（纯函数）', () => {
  it('rawOutput 逐行拼接（step/action 标注），非逐步埋点', () => {
    const text = buildTranscriptText([
      { workUnitId: 'wu-1', step: 1, action: 'progress', rawOutput: 'thinking a', createdAt: 'x' },
      { workUnitId: 'wu-1', step: 2, action: 'complete', rawOutput: 'DONE b', createdAt: 'x' },
      { workUnitId: 'wu-1', step: 3, rawOutput: '   ', createdAt: 'x' }, // 空 rawOutput 跳过
    ]);
    expect(text).toContain('[step 1/progress] thinking a');
    expect(text).toContain('[step 2/complete] DONE b');
    expect(text).not.toContain('step 3');
  });

  it('normalizeDraftInput：kind 白名单外回落 execution-knowledge；review 白名单外回落 manual；缺 title/content 返回 null', () => {
    expect(normalizeDraftInput({ kind: 'preference', title: ' 用空格 ', content: ' body ', topicSlug: ' code-style ', review: 'manual' }))
      .toEqual({ kind: 'preference', title: '用空格', content: 'body', topicSlug: 'code-style', review: 'manual' });
    expect(normalizeDraftInput({ kind: 'weird', title: 't', content: 'c', review: 'auto' }))
      .toEqual({ kind: 'execution-knowledge', title: 't', content: 'c', review: 'auto' });
    expect(normalizeDraftInput({ kind: 'execution-knowledge', title: 't', content: 'c' }))
      .toEqual({ kind: 'execution-knowledge', title: 't', content: 'c', review: 'manual' });
    expect(normalizeDraftInput({ title: 't', content: 'c', review: 'bogus' }))
      .toEqual({ kind: 'execution-knowledge', title: 't', content: 'c', review: 'manual' });
    expect(normalizeDraftInput({ title: '', content: 'c' })).toBeNull();
    expect(normalizeDraftInput({ title: 't', content: '' })).toBeNull();
  });
});

describe('buildCompletionLearningMetadata（#718）', () => {
  it('从最终 snapshot 取当前 Assignment/StepRecord、repo 来源与最终结果', () => {
    const snapshot = {
      id: 'wu-learning',
      type: 'task',
      projectPath: '/workspace/project-path',
      metadata: JSON.stringify({
        worktreeBaseRepo: '/repo/base',
        workspaceRoot: '/repo/worktree',
        pmoId: 'PMO-1',
        lastCommitHash: 'abc123',
      }),
      currentAssignmentId: 'assignment-final',
      assignments: [
        { id: 'assignment-old', status: 'succeeded' },
        { id: 'assignment-final', status: 'succeeded' },
      ],
      stepRecords: [
        { id: 'step-old', assignmentId: 'assignment-old' },
        {
          id: 'step-final',
          assignmentId: 'assignment-final',
          verification: { status: 'passed' },
          transcriptRefs: ['transcript/final.jsonl'],
          artifacts: ['evidence/final.txt'],
        },
      ],
    } as WorkUnitSnapshot;

    expect(buildCompletionLearningMetadata(snapshot, 'role-a')).toEqual({
      scope: { kind: 'repo', id: '/repo/base' },
      workUnitId: 'wu-learning',
      assignmentId: 'assignment-final',
      stepRecordId: 'step-final',
      repo: '/repo/base',
      commit: 'abc123',
      transcriptRefs: ['transcript/final.jsonl'],
      evidenceRefs: ['evidence/final.txt'],
      extractionVersion: 'memory-1',
      revision: 1,
      outcome: { execution: 'succeeded', verification: 'passed', delivery: 'unmerged' },
    });
  });

  it('scope 依次回退 project/role；缺 Assignment/StepRecord 不伪造 id 或 verification', () => {
    const base = {
      id: 'wu-fallback', type: 'decision', projectPath: null, status: 'done',
    } as WorkUnitSnapshot;
    expect(buildCompletionLearningMetadata({ ...base, metadata: JSON.stringify({ pmoId: 'PMO-9' }) }, 'role-a'))
      .toMatchObject({
        scope: { kind: 'project', id: 'PMO-9' },
        assignmentId: undefined,
        stepRecordId: undefined,
        outcome: { execution: 'succeeded', verification: 'unknown', delivery: 'not-required' },
      });
    expect(buildCompletionLearningMetadata({ ...base, metadata: null }, 'role-a').scope)
      .toEqual({ kind: 'role', id: 'role-a' });
  });

  it('auto 与 manual 草稿携带同一份最终执行 LearningMetadata', async () => {
    const roleId = `role-${Date.now()}-learning`;
    await createProfile(roleId);
    const wu = await wuService.create({ type: 'task', scope: '带来源提取', status: 'done', assigneeId: roleId });
    createdWuIds.push(wu.id);
    const at = new Date().toISOString();
    const journal = new ExecutionJournal();
    const started = await journal.beginStep({ wu, provider: 'test' });
    const assignmentId = started!.currentAssignmentId!;
    const recorded = await journal.recordStepResult({
      wu,
      metadata: {},
      action: 'complete',
      result: {
        action: 'complete', summary: 'done', assignmentId, transcriptRecorded: true,
        stepRecord: {
          verification: { status: 'passed', commands: ['pnpm test'], at },
          artifacts: ['evidence.txt'], transcriptRefs: ['transcript.jsonl'],
        },
      },
      guardUpdates: {},
      freshnessUpdates: {},
      bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
    });
    const stepRecordId = recorded!.stepRecords![0].id;
    await appendTranscriptStep({
      workUnitId: wu.id, assignmentId, step: 1, action: 'complete', rawOutput: 'LEARNING-RAW',
    });
    await finalizeTranscriptAssignment({ workUnitId: wu.id, assignmentId, status: 'succeeded' });
    mockRun.mockResolvedValue({
      output: JSON.stringify({ entries: [
        { kind: 'execution-knowledge', title: 'Auto Learning', content: 'auto', review: 'auto' },
        { kind: 'preference', title: 'Manual Learning', content: 'manual', review: 'manual' },
      ] }),
      usage: undefined,
    });

    await extractor.maybeExtract(wu);

    const auto = await roleMemoryStore.readTopic(roleId, 'auto-learning');
    const manual = await roleMemoryStore.readDraft(roleId);
    expect(auto?.learning).toMatchObject({
      workUnitId: wu.id,
      assignmentId,
      stepRecordId,
      extractionVersion: 'memory-1',
      outcome: { execution: 'succeeded', verification: 'passed', delivery: 'unmerged' },
    });
    expect(manual).toHaveLength(1);
    expect(manual[0].learning).toEqual(auto?.learning);
  });
});

describe('WuCompletionExtractor（#99 AC）', () => {
  it('AC1: done → 触发提取，LLM 产出写入角色记忆草稿区 + 落 memoryExtractedAt 哨兵', async () => {
    const roleId = `role-${Date.now()}-a`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({ workUnitId: wu.id, step: 1, action: 'progress', rawOutput: 'REAL-TRANSCRIPT-RAW' });

    mockRun.mockResolvedValue({
      output: JSON.stringify({
        entries: [
          { kind: 'execution-knowledge', title: '登录 OAuth 坑', content: '根因+责任+预防' },
        ],
      }),
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => (await roleMemoryStore.readDraft(roleId)).length === 1);
    expect(ok).toBe(true);

    const drafts = await roleMemoryStore.readDraft(roleId);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      roleId,
      kind: 'execution-knowledge',
      title: '登录 OAuth 坑',
      content: '根因+责任+预防',
    });

    // 成功副作用落定后再写成功哨兵。
    const marked = await waitFor(async () => {
      const fresh = await wuService.getById(wu.id);
      return Boolean(JSON.parse(fresh!.metadata ?? '{}').memoryExtractedAt);
    });
    expect(marked).toBe(true);
  });

  it('AC2: 提取输入来自归档器 transcript（readTranscript 全文），LLM 收到拼接 rawOutput', async () => {
    const roleId = `role-${Date.now()}-b`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({ workUnitId: wu.id, step: 1, action: 'progress', rawOutput: 'FROM-ARCHIVE-STEP-1' });
    await appendTranscriptStep({ workUnitId: wu.id, step: 2, action: 'complete', rawOutput: 'FROM-ARCHIVE-STEP-2' });

    mockRun.mockResolvedValue({ output: JSON.stringify({ entries: [] }), usage: undefined });

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => mockRun.mock.calls.length === 1);
    expect(ok).toBe(true);

    const transcript = mockRun.mock.calls[0][0] as string;
    expect(transcript).toContain('FROM-ARCHIVE-STEP-1');
    expect(transcript).toContain('FROM-ARCHIVE-STEP-2');
    expect(mockRun.mock.calls[0][1]).toMatchObject({ systemPrompt: MEMORY_EXTRACTION_SYSTEM_PROMPT });
  });

  it('写入中的 Assignment 不触发完成提取，也不落成功哨兵', async () => {
    const roleId = `role-${Date.now()}-writing`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({
      workUnitId: wu.id, assignmentId: 'still-writing', step: 1, action: 'complete', rawOutput: 'PARTIAL',
    });

    await extractor.maybeExtract(wu);
    expect(mockRun).not.toHaveBeenCalled();
    const fresh = await wuService.getById(wu.id);
    expect(JSON.parse(fresh!.metadata ?? '{}').memoryExtractedAt).toBeUndefined();
  });

  it('已有 committed 段但另一 Assignment 仍在写入时，不提前落完成哨兵', async () => {
    const roleId = `role-${Date.now()}-mixed`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({ workUnitId: wu.id, assignmentId: 'committed-a', step: 1, rawOutput: 'COMMITTED' });
    await finalizeTranscriptAssignment({ workUnitId: wu.id, assignmentId: 'committed-a', status: 'succeeded' });
    await appendTranscriptStep({ workUnitId: wu.id, assignmentId: 'writing-a', step: 2, rawOutput: 'PARTIAL' });
    mockRun.mockResolvedValue({ output: JSON.stringify({ entries: [] }), usage: undefined });

    await extractor.maybeExtract(wu);
    expect(mockRun).toHaveBeenCalledTimes(1);
    let fresh = await wuService.getById(wu.id);
    expect(JSON.parse(fresh!.metadata ?? '{}').memoryExtractedAt).toBeUndefined();

    await finalizeTranscriptAssignment({ workUnitId: wu.id, assignmentId: 'writing-a', status: 'waiting' });
    await extractor.maybeExtract(fresh!);
    expect(mockRun).toHaveBeenCalledTimes(2);
    fresh = await wuService.getById(wu.id);
    expect(JSON.parse(fresh!.metadata ?? '{}').memoryExtractedAt).toBeTruthy();
  });

  it('AC3: 提取失败不抛且不推进水位，恢复后可重试', async () => {
    const roleId = `role-${Date.now()}-c`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({ workUnitId: wu.id, step: 1, action: 'progress', rawOutput: 'SOME-OUTPUT' });

    mockRun.mockRejectedValueOnce(new Error('LLM down'));

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => {
      const events = await readExtractionEvents();
      return events.some(e => {
        const p = JSON.parse(String(e.payload));
        return p.outcome === 'failed' && p.reason === 'LLM down';
      });
    });
    expect(ok).toBe(true);

    const failed = await wuService.getById(wu.id);
    expect(JSON.parse(failed!.metadata ?? '{}').memoryExtractedAt).toBeUndefined();
    expect(await roleMemoryStore.readDraft(roleId)).toHaveLength(0);

    mockRun.mockResolvedValueOnce({ output: JSON.stringify({ entries: [] }), usage: undefined });
    await extractor.maybeExtract(failed!);
    expect(mockRun).toHaveBeenCalledTimes(2);
    const recovered = await wuService.getById(wu.id);
    expect(JSON.parse(recovered!.metadata ?? '{}').memoryExtractedAt).toBeTruthy();
  });

  it('去重：memoryExtractedAt 哨兵已存在 → 不重复提取', async () => {
    const roleId = `role-${Date.now()}-d`;
    await createProfile(roleId);
    const wu = await wuService.create({
      type: 'task', scope: 's', status: 'active', assigneeId: roleId,
      metadata: { memoryExtractedAt: new Date().toISOString() },
    });
    createdWuIds.push(wu.id);

    emitStatus(wu, 'done');
    await new Promise(r => setTimeout(r, 100));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('roleId 取不到（assigneeId 空）→ 跳过，落 no-role-id 事件，不落哨兵', async () => {
    const wu = await wuService.create({ type: 'task', scope: 's', status: 'active', assigneeId: null });
    createdWuIds.push(wu.id);

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => {
      const events = await readExtractionEvents();
      return events.some(e => JSON.parse(String(e.payload)).reason === 'no-role-id');
    });
    expect(ok).toBe(true);
    expect(mockRun).not.toHaveBeenCalled();

    const fresh = await wuService.getById(wu.id);
    expect(JSON.parse(fresh!.metadata ?? '{}').memoryExtractedAt).toBeUndefined();
  });

  it('熔断：每日 token 预算超限 → 跳过，落 budget-exhausted 事件，不落哨兵', async () => {
    process.env.STUDIO_TOKEN_BUDGET_GUARD = 'on';
    process.env.STUDIO_DAILY_TOKEN_BUDGET = '1000';
    // 当日已耗 2000（billed 口径）→ 超限
    await fileStore.appendJsonl(eventsFile, {
      type: 'workunit:tokens',
      payload: JSON.stringify({ billedTokens: 2000 }),
      createdAt: new Date().toISOString(),
    });

    const roleId = `role-${Date.now()}-e`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => {
      const events = await readExtractionEvents();
      return events.some(e => JSON.parse(String(e.payload)).reason === 'budget-exhausted');
    });
    expect(ok).toBe(true);
    expect(mockRun).not.toHaveBeenCalled();

    const fresh = await wuService.getById(wu.id);
    expect(JSON.parse(fresh!.metadata ?? '{}').memoryExtractedAt).toBeUndefined();
  });

  it('M4 T4：预算 port 未注册 → warn 一次 + fail-open（不熔断，提取照常完成）', async () => {
    registerRoleMemoryTokenBudgetPort(null);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    // 即使环境要求熔断，未注册也必须 fail-open
    process.env.STUDIO_TOKEN_BUDGET_GUARD = 'on';
    process.env.STUDIO_DAILY_TOKEN_BUDGET = '1000';
    await fileStore.appendJsonl(eventsFile, {
      type: 'workunit:tokens',
      payload: JSON.stringify({ billedTokens: 2000 }),
      createdAt: new Date().toISOString(),
    });

    const roleId = `role-${Date.now()}-t4`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({ workUnitId: wu.id, step: 1, action: 'complete', rawOutput: 'SOME-OUTPUT' });
    mockRun.mockResolvedValue({ output: JSON.stringify({ entries: [{ kind: 'pitfall', title: 't', content: 'c' }] }), usage: undefined });

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => {
      const events = await readExtractionEvents();
      return events.some(e => JSON.parse(String(e.payload)).outcome === 'completed');
    });
    expect(ok).toBe(true);
    expect(mockRun).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('RoleMemoryTokenBudgetPort 未注册'));
    warn.mockRestore();

    // completed 事件先于哨兵落盘（emitEvent → markMemoryExtracted 顺序），轮询等哨兵落定再断言
    const marked = await waitFor(async () => {
      const fresh = await wuService.getById(wu.id);
      return Boolean(JSON.parse(fresh!.metadata ?? '{}').memoryExtractedAt);
    });
    expect(marked).toBe(true);
  });

  it('done 上补证据（previousStatus=done）不重复触发学习提取', async () => {
    const roleId = `role-${Date.now()}-evidence`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);

    eventBus.publish('workunit.status_changed', { workunit: { ...wu, status: 'done' }, previousStatus: 'done' });
    await new Promise(r => setTimeout(r, 100));
    expect(mockRun).not.toHaveBeenCalled();
    expect(await readExtractionEvents()).toHaveLength(0);
  });

  it('非 done 状态 → 忽略，不触发', async () => {
    const roleId = `role-${Date.now()}-f`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);

    emitStatus(wu, 'in_review');
    await new Promise(r => setTimeout(r, 100));
    expect(mockRun).not.toHaveBeenCalled();
    expect(await readExtractionEvents()).toHaveLength(0);
  });
});

describe('两档路由（#101：auto→promote / manual→卡）', () => {
  it('AC1-2: auto 条目直接 promote 进索引，不产卡', async () => {
    const roleId = `role-${Date.now()}-g`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({ workUnitId: wu.id, step: 1, action: 'progress', rawOutput: 'AUTO-RAW' });

    mockRun.mockResolvedValue({
      output: JSON.stringify({
        entries: [{ kind: 'execution-knowledge', title: 'Testing Command', content: 'pnpm test:api', review: 'auto' }],
      }),
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => (await roleMemoryStore.readIndex(roleId)).includes('testing-command'));
    expect(ok).toBe(true);

    // 自动进索引：topic + 索引已写，草稿无 pending，不发卡
    const topic = await roleMemoryStore.readTopic(roleId, 'testing-command');
    expect(topic?.body).toContain('pnpm test:api');
    expect(await roleMemoryStore.readDraft(roleId)).toHaveLength(0);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(await roleMemoryMaintenance.listRuns(roleId)).toEqual([
      expect.objectContaining({ status: 'succeeded', operation: { type: 'promote', entryIds: [expect.any(String)] } }),
    ]);
  });

  it('AC2-1: manual 条目发 memory_proposal 卡（不自动 promote），草稿留 pending', async () => {
    const roleId = `role-${Date.now()}-h`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({ workUnitId: wu.id, step: 1, action: 'progress', rawOutput: 'MANUAL-RAW' });

    mockRun.mockResolvedValue({
      output: JSON.stringify({
        entries: [{ kind: 'preference', title: '命名约定', content: '分支名 feat/<n>-<slug>', review: 'manual' }],
      }),
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => mockSubmit.mock.calls.length === 1);
    expect(ok).toBe(true);

    // 发卡（不自动进索引）；草稿仍 pending 待 approve
    const [, inputs, ctx] = mockSubmit.mock.calls[0];
    expect(inputs).toHaveLength(1);
    expect(inputs[0].review).toBe('manual');
    expect(ctx.workUnitId).toBe(wu.id);
    expect(await roleMemoryStore.readIndex(roleId)).toBe('');
    expect(await roleMemoryStore.readDraft(roleId)).toHaveLength(1);
  });

  it('混合：auto 直接进索引 + manual 发卡', async () => {
    const roleId = `role-${Date.now()}-i`;
    await createProfile(roleId);
    const wu = await createDoneWu(roleId);
    await appendTranscriptStep({ workUnitId: wu.id, step: 1, action: 'progress', rawOutput: 'MIX-RAW' });

    mockRun.mockResolvedValue({
      output: JSON.stringify({
        entries: [
          { kind: 'execution-knowledge', title: 'Auto Fact', content: 'auto-content', review: 'auto' },
          { kind: 'execution-knowledge', title: 'Manual Lesson', content: 'manual-content', review: 'manual' },
        ],
      }),
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    emitStatus(wu, 'done');
    const ok = await waitFor(async () => mockSubmit.mock.calls.length === 1);
    expect(ok).toBe(true);

    const index = await roleMemoryStore.readIndex(roleId);
    expect(index).toContain('auto-fact');
    expect(index).not.toContain('manual-lesson');
    const manualInputs = mockSubmit.mock.calls[0][1];
    expect(manualInputs).toHaveLength(1);
    expect(manualInputs[0].title).toBe('Manual Lesson');
  });

  it('启动恢复从持久 watermark 续读完成 WU', async () => {
    const roleId = `role-${Date.now()}-recovery`;
    await createProfile(roleId);
    const wu = await wuService.create({ type: 'task', scope: 's', status: 'done', assigneeId: roleId });
    createdWuIds.push(wu.id);
    await appendTranscriptStep({ workUnitId: wu.id, step: 1, action: 'complete', rawOutput: 'RECOVERY-RAW' });
    mockRun.mockResolvedValue({ output: JSON.stringify({ entries: [] }), usage: undefined });

    await extractor.recoverPending();
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun.mock.calls[0][0]).toContain('RECOVERY-RAW');
    const fresh = await wuService.getById(wu.id);
    expect(JSON.parse(fresh!.metadata ?? '{}').memoryExtractedAt).toBeTruthy();
  });

  it('启动恢复隔离单个 WU 失败，继续处理其余完成任务', async () => {
    const first = await wuService.create({ type: 'task', scope: 'first', status: 'done' });
    const second = await wuService.create({ type: 'task', scope: 'second', status: 'done' });
    createdWuIds.push(first.id, second.id);
    const maybeExtract = vi.spyOn(extractor, 'maybeExtract')
      .mockRejectedValueOnce(new Error('first failed'))
      .mockResolvedValue(undefined);

    await expect(extractor.recoverPending()).resolves.toBeUndefined();
    expect(maybeExtract).toHaveBeenCalledTimes(2);
    expect(new Set(maybeExtract.mock.calls.map(call => call[0].id))).toEqual(new Set([first.id, second.id]));
  });
});
