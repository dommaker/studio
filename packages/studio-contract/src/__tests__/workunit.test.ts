/**
 * workunit 域契约测试：实体/请求/响应 schema 的接受-拒绝边界 +
 * 与后端 wire 行为对齐的关键形状（正本 = workunit-crud.ts WorkUnitData + 路由实测）。
 */

import { describe, it, expect } from 'vitest';
import {
  workUnitSchema,
  type WorkUnit,
  listWorkUnitsQuerySchema,
  lastDoneQuerySchema,
  createWorkUnitBodySchema,
  updateWorkUnitBodySchema,
  fromMessageBodySchema,
  claimBodySchema,
  transitionStatusBodySchema,
  reviewConfirmPayloadSchema,
  reviewPassedBodySchema,
  verifyBodySchema,
  planRulingPayloadSchema,
  planDirectionPayloadSchema,
  postMessageBodySchema,
  patchMessageBodySchema,
  verifyResultSchema,
  discussionMessagesResultSchema,
  adoptOpportunityResultSchema,
  workUnitResponseSchema,
  workUnitListResponseSchema,
  lastDoneResponseSchema,
  mergeIntentSchema,
  mergeReceiptSchema,
  taskSpecSchema,
  inspectionOpportunitySchema,
} from '../workunit.js';
import * as contractIndex from '../index.js';

/** 后端 snapshotToData JSON 序列化后的最小合法形状（类型 = z.infer 同源，编译期锚定） */
const wuRow = {
  id: 'wu-1',
  parentId: null,
  type: 'task',
  scope: '实现登录',
  assigneeId: null,
  status: 'unassigned',
  failureType: null,
  retryCount: 0,
  timeoutAt: null,
  channelId: 'ch-1',
  projectPath: null,
  reqId: null,
  assigneeRoleId: null,
  metadata: null,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  claimedAt: null,
  completedAt: null,
} satisfies WorkUnit;

describe('workUnitSchema', () => {
  it('接受后端 wire 形状（含可选项缺失/claimable 列表标记）', () => {
    expect(workUnitSchema.parse(wuRow)).toEqual(wuRow);
    expect(workUnitSchema.parse({ ...wuRow, claimable: true }).claimable).toBe(true);
    const { reqId: _r, assigneeRoleId: _a, ...sparse } = wuRow;
    expect(workUnitSchema.safeParse(sparse).success).toBe(true);
  });

  it('M1 additive 读模型与原始 metadata 可同时通过 wire 契约', () => {
    const readModels = {
      task: { title: '公开标题' },
      waiting: {
        waitingForInput: true,
        waitingQuestion: '选择哪个方案？',
        waitingReason: 'plan-ruling',
        planRulings: [{ question: '存储选型？', suggestion: '文件存储' }],
      },
      execution: {
        current: null,
        assignments: [],
        stepCount: 2,
        progressLog: [{ step: 2, action: 'progress', summary: '执行中', at: '2026-09-01T00:00:00.000Z' }],
        hasWorktree: true,
        totals: { tokenCount: 0, transcriptCount: 0, progressCount: 1, evidenceCount: 0 },
      },
    };
    const parsed = workUnitSchema.parse({ ...wuRow, metadata: '{"legacy":true}', ...readModels });

    expect(parsed).toMatchObject(readModels);
    expect(parsed.metadata).toBe('{"legacy":true}');
    expect(workUnitSchema.safeParse({
      ...wuRow,
      execution: { ...readModels.execution, hasWorktree: '/private/path' },
    }).success).toBe(false);
  });

  it('M2-B1 additive 读模型：task 依赖/归因、approval、delivery、analysis、execution.staleSleeping 过 wire 契约', () => {
    const readModels = {
      task: {
        title: '公开标题',
        ac: ['单测通过'],
        blockedBy: ['wu-0'],
        pmoId: 'PMO-1',
        fogId: 'fog-1',
      },
      approval: {
        attestations: {
          l1: { verdict: 'approved', by: 'dev', at: '2026-09-01T00:00:00.000Z', kind: 'verify' },
          l2: {
            verdict: 'approved', by: 'reviewer', at: '2026-09-01T01:00:00.000Z',
            kind: 'agent-review', selfReview: true, summary: '通过',
          },
        },
        selfReview: true,
      },
      delivery: {
        mergeIntent: {
          id: 'merge-1', state: 'queued', requestedAt: '2026-09-01T00:00:00.000Z',
          sourceBranch: 'task/wu-1', targetBranch: 'main',
        },
        mergeReceipt: {
          id: 'receipt-1', merged: true, mergedAt: '2026-09-01T02:00:00.000Z',
          mergeCommit: 'abc123', sourceCommit: 'def456', targetBranch: 'main',
          verification: { status: 'passed', ran: ['pnpm test'] },
        },
      },
      analysis: {
        opportunities: [{ id: 'opp-1', problem: '重复代码', suggestion: '抽取函数', status: 'pending' }],
        analysisTasks: ['实现存储层'],
        analysisTaskDetails: [{ title: '实现存储层', ac: ['单测通过'], blockedBy: [] }],
        analysisFog: ['存储选型用哪个？'],
        analysisDestination: '三仓特性联动上线',
        specTasks: [{ title: '物化任务', ac: ['验收'], blockedBy: ['wu-9'], leg: '/repo/api' }],
        decisionSuggestion: '选型用 SQLite',
      },
      execution: {
        current: null,
        assignments: [],
        stepCount: 0,
        progressLog: [],
        hasWorktree: false,
        staleSleeping: true,
        totals: { tokenCount: 0, transcriptCount: 0, progressCount: 0, evidenceCount: 0 },
      },
    };
    const parsed = workUnitSchema.parse({ ...wuRow, metadata: '{"legacy":true}', ...readModels });

    expect(parsed).toMatchObject(readModels);
    expect(parsed.metadata).toBe('{"legacy":true}');
    // 拒绝面：枚举非法 / 形状漂移 / staleSleeping 非布尔
    expect(workUnitSchema.safeParse({
      ...wuRow,
      analysis: { opportunities: [{ id: 'o', problem: 'p', suggestion: 's', status: 'bogus' }] },
    }).success).toBe(false);
    expect(workUnitSchema.safeParse({
      ...wuRow,
      delivery: { mergeIntent: { id: 'm', state: 'bogus', requestedAt: 't', sourceBranch: 'a', targetBranch: 'b' } },
    }).success).toBe(false);
    expect(workUnitSchema.safeParse({
      ...wuRow,
      delivery: { mergeReceipt: { id: 'r', merged: true, targetBranch: 'main', verification: { status: 'maybe', ran: [] } } },
    }).success).toBe(false);
    expect(mergeReceiptSchema.parse({
      id: 'r', merged: true, mergeCommit: 'abc', targetBranch: 'main',
      verification: { status: 'unavailable', ran: ['test'], missing: ['lint'], unavailable: ['typecheck'], reason: 'bwrap missing' },
    }).verification).toEqual({ status: 'unavailable', ran: ['test'], missing: ['lint'], unavailable: ['typecheck'], reason: 'bwrap missing' });
    expect(workUnitSchema.safeParse({ ...wuRow, task: { title: 't', ac: 'not-array' } }).success).toBe(false);
    expect(workUnitSchema.safeParse({
      ...wuRow,
      execution: { ...readModels.execution, staleSleeping: 'yes' },
    }).success).toBe(false);
    expect(workUnitSchema.safeParse({
      ...wuRow,
      approval: { attestations: { l1: { verdict: 'maybe', by: 'x', at: 't', kind: 'verify' } } },
    }).success).toBe(false);
  });

  it('legacy workspaceId 不进入实体或创建/更新输入的公开解析结果', () => {
    expect(workUnitSchema.parse({ ...wuRow, workspaceId: 'ws-legacy' })).not.toHaveProperty('workspaceId');
    expect(createWorkUnitBodySchema.parse({ scope: 'x', workspaceId: 'ws-legacy' })).not.toHaveProperty('workspaceId');
    expect(updateWorkUnitBodySchema.parse({ workspaceId: 'ws-legacy' })).not.toHaveProperty('workspaceId');
  });

  it('缺必填字段/类型错误 → 拒绝', () => {
    expect(workUnitSchema.safeParse({ ...wuRow, scope: 1 }).success).toBe(false);
    const { id: _id, ...noId } = wuRow;
    expect(workUnitSchema.safeParse(noId).success).toBe(false);
    expect(workUnitSchema.safeParse({ ...wuRow, parentId: undefined }).success).toBe(false);
  });
});

describe('请求 schema', () => {
  it('list query：全可选宽松透传（attributed=bogus 不 400，由 handler 归一）', () => {
    expect(listWorkUnitsQuerySchema.parse({})).toEqual({});
    expect(listWorkUnitsQuerySchema.parse({ attributed: 'bogus', q: ' x ', page: '2' }))
      .toEqual({ attributed: 'bogus', q: ' x ', page: '2' });
  });

  it('last-done query：assigneeIds 必填非空', () => {
    expect(lastDoneQuerySchema.parse({ assigneeIds: 'a,b' })).toEqual({ assigneeIds: 'a,b' });
    expect(lastDoneQuerySchema.safeParse({}).success).toBe(false);
    expect(lastDoneQuerySchema.safeParse({ assigneeIds: '' }).success).toBe(false);
  });

  it('create body：scope 必填非空；metadata 是对象（前端手抄版的 string 声明是漂移）', () => {
    expect(createWorkUnitBodySchema.parse({ scope: 'x' })).toEqual({ scope: 'x' });
    expect(createWorkUnitBodySchema.safeParse({}).success).toBe(false);
    expect(createWorkUnitBodySchema.safeParse({ scope: '' }).success).toBe(false);
    expect(createWorkUnitBodySchema.safeParse({ scope: 'x', metadata: '{"a":1}' }).success).toBe(false);
    expect(createWorkUnitBodySchema.safeParse({ scope: 'x', metadata: { a: 1 } }).success).toBe(true);
  });

  it('update body：全可选；assigneeId null = 显式释放', () => {
    expect(updateWorkUnitBodySchema.parse({})).toEqual({});
    expect(updateWorkUnitBodySchema.parse({ assigneeId: null })).toEqual({ assigneeId: null });
  });

  it('from-message body：messageId 必填', () => {
    expect(fromMessageBodySchema.parse({ messageId: 'm-1' })).toEqual({ messageId: 'm-1' });
    expect(fromMessageBodySchema.safeParse({}).success).toBe(false);
  });

  it('REST metadata：执行记录与自定义验证命令只能由服务端写入', () => {
    for (const metadata of [
      { worktreePath: '/tmp/forged' },
      { verifyCommands: ['touch /tmp/forbidden'] },
      { mergeIntent: { state: 'queued' } },
      { mergeReceipt: { merged: true } },
      { mergedAt: '2026-01-01T00:00:00Z' },
      { mergeCommit: 'forged' },
    ]) {
      expect(createWorkUnitBodySchema.safeParse({ scope: 'x', metadata }).success).toBe(false);
      expect(updateWorkUnitBodySchema.safeParse({ metadata }).success).toBe(false);
      expect(fromMessageBodySchema.safeParse({ messageId: 'm-1', metadata }).success).toBe(false);
    }
  });

  it('claim body：agentId 可省略（缺省 = 会话用户）；空对象合法', () => {
    expect(claimBodySchema.parse({})).toEqual({});
    expect(claimBodySchema.safeParse({ agentId: '' }).success).toBe(false);
  });

  it('status body：status 必填非空；authorType 为 A2A 自声明身份可附带', () => {
    expect(transitionStatusBodySchema.parse({ status: 'done' })).toEqual({ status: 'done' });
    expect(transitionStatusBodySchema.parse({ status: 'done', authorType: 'agent' }).authorType).toBe('agent');
    expect(transitionStatusBodySchema.safeParse({}).success).toBe(false);
  });

  it('review-passed confirm：四形态 discriminatedUnion；未知 kind 拒绝', () => {
    expect(reviewConfirmPayloadSchema.parse({ kind: 'decision', conclusion: 'x' }).kind).toBe('decision');
    expect(reviewConfirmPayloadSchema.parse({ kind: 'spec', tasks: [{ title: 't' }] }).kind).toBe('spec');
    expect(reviewConfirmPayloadSchema.parse({ kind: 'analysis', fog: ['q'] }).kind).toBe('analysis');
    expect(reviewConfirmPayloadSchema.parse({ kind: 'plan' }).kind).toBe('plan');
    expect(reviewConfirmPayloadSchema.parse({
      kind: 'plan',
      tasks: [{ title: '多仓任务', ac: ['验收'], leg: '/repo/api', blockedBy: ['wu-1'] }],
    })).toEqual({
      kind: 'plan',
      tasks: [{ title: '多仓任务', ac: ['验收'], leg: '/repo/api', blockedBy: ['wu-1'] }],
    });
    expect(reviewConfirmPayloadSchema.safeParse({ kind: 'task' }).success).toBe(false);
    // 容忍形态：decision 无 conclusion / spec 无 tasks（语义归一在 confirm-payload.ts）
    expect(reviewConfirmPayloadSchema.safeParse({ kind: 'decision' }).success).toBe(true);
    expect(reviewConfirmPayloadSchema.safeParse({ kind: 'spec' }).success).toBe(true);
    expect(reviewPassedBodySchema.parse({ confirm: { kind: 'decision' } })).toEqual({ confirm: { kind: 'decision' } });
  });

  it('verify body：只接受服务端已登记检查，拒绝调用方自定义 commands', () => {
    expect(verifyBodySchema.parse({})).toEqual({});
    expect(verifyBodySchema.safeParse({ commands: ['pnpm test'] }).success).toBe(false);
    expect(verifyBodySchema.safeParse({ commands: ['a', 42] }).success).toBe(false);
  });

  it('ruling payload：items 非空；action ∈ accept/reopen', () => {
    expect(planRulingPayloadSchema.parse({ items: [{ question: 'q', action: 'accept', conclusion: 'c' }] }))
      .toEqual({ items: [{ question: 'q', action: 'accept', conclusion: 'c' }] });
    expect(planRulingPayloadSchema.safeParse({ items: [] }).success).toBe(false);
    expect(planRulingPayloadSchema.safeParse({ items: [{ question: 'q', action: 'maybe' }] }).success).toBe(false);
    // accept 缺 conclusion 过形状校验（语义 400 由 plan-ruling PlanRulingError 兜）
    expect(planRulingPayloadSchema.safeParse({ items: [{ question: 'q', action: 'accept' }] }).success).toBe(true);
  });

  it('direction payload：choice 必填非空', () => {
    expect(planDirectionPayloadSchema.parse({ choice: '自研' })).toEqual({ choice: '自研' });
    expect(planDirectionPayloadSchema.safeParse({}).success).toBe(false);
  });

  it('post message body：content trim 后非空', () => {
    expect(postMessageBodySchema.parse({ content: '  hi  ' })).toEqual({ content: 'hi' });
    expect(postMessageBodySchema.safeParse({ content: '   ' }).success).toBe(false);
  });

  it('patch message body：content/meta 全可选（至少其一由 handler 守卫）', () => {
    expect(patchMessageBodySchema.parse({})).toEqual({});
    expect(patchMessageBodySchema.parse({ meta: '{"a":1}' })).toEqual({ meta: '{"a":1}' });
    expect(patchMessageBodySchema.parse({ meta: { a: 1 } })).toEqual({ meta: { a: 1 } });
  });
});

describe('响应 schema', () => {
  it('单实体壳：{ data: WorkUnit }', () => {
    expect(workUnitResponseSchema.parse({ data: wuRow })).toEqual({ data: wuRow });
    expect(workUnitResponseSchema.safeParse(wuRow).success).toBe(false);
  });

  it('列表壳：{ data, pagination }', () => {
    const body = { data: [wuRow], pagination: { page: 1, limit: 20, total: 1, totalPages: 1 } };
    expect(workUnitListResponseSchema.parse(body)).toEqual(body);
  });

  it('last-done 壳：{ data: Record<assigneeId, WorkUnit | null> }', () => {
    expect(lastDoneResponseSchema.parse({ data: { a1: wuRow, a2: null } }))
      .toEqual({ data: { a1: wuRow, a2: null } });
  });

  it('verify 结果：verified/failed/report/reason/hint 形状', () => {
    expect(verifyResultSchema.parse({ verified: true, report: { commands: ['x'] } }).verified).toBe(true);
    expect(verifyResultSchema.parse({ verified: false, failed: [{ command: 'c', tail: 't' }] }).failed).toHaveLength(1);
    expect(verifyResultSchema.parse({ verified: false, reason: 'no-commands', hint: 'h' }).reason).toBe('no-commands');
  });

  it('讨论区列表：{ messages, total, hasMore }（非 page/limit 分页壳）', () => {
    const result = { messages: [], total: 0, hasMore: false };
    expect(discussionMessagesResultSchema.parse(result)).toEqual(result);
    expect(discussionMessagesResultSchema.safeParse({ data: [], total: 0 }).success).toBe(false);
  });

  it('adopt 结果：{ workUnit, opportunities }', () => {
    const result = {
      workUnit: wuRow,
      opportunities: [{ id: 'opp-1', problem: 'p', suggestion: 's', status: 'adopted', wuId: 'wu-2' }],
    };
    expect(adoptOpportunityResultSchema.parse(result)).toEqual(result);
    expect(adoptOpportunityResultSchema.safeParse({
      ...result,
      opportunities: [{ id: 'o', problem: 'p', suggestion: 's', status: 'bogus' }],
    }).success).toBe(false);
  });
});

describe('index 出口', () => {
  it('re-export workunit 域符号', () => {
    expect(contractIndex.workUnitSchema).toBe(workUnitSchema);
    expect(contractIndex.createWorkUnitBodySchema).toBe(createWorkUnitBodySchema);
    expect(contractIndex.reviewConfirmPayloadSchema).toBe(reviewConfirmPayloadSchema);
  });

  it('投影层 sanitize 复用的最窄子 schema 经 index 出口（服务端 workunit-crud safeParse 正本）', () => {
    expect(contractIndex.inspectionOpportunitySchema).toBe(inspectionOpportunitySchema);
    expect(contractIndex.mergeIntentSchema).toBe(mergeIntentSchema);
    expect(contractIndex.mergeReceiptSchema).toBe(mergeReceiptSchema);
    expect(contractIndex.taskSpecSchema).toBe(taskSpecSchema);
  });
});
