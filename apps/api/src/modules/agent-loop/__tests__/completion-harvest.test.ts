// per-WU-type COMPLETE 收割注册表单测（#542）：表驱动直测 harvestCompletionMetadata，
// 不构造 AgentLoop、不 mock 执行器（对称 step-guards/completion-gates 的可测试性契约）。
// 覆盖：六种收割分支逐 type 命中/落空、plan 复用 analysis 契约、inspection 变体标记、
// 未注册 type 空获、单个收割器抛错不阻断其余收割器（失败语义决议）。
import { describe, it, expect, afterEach } from 'vitest';
import {
  harvestCompletionMetadata,
  COMPLETION_HARVEST_REGISTRY,
  type CompletionHarvestContext,
} from '../completion-harvest';
import type { WorkUnitMetadata } from '../../workunit/workunit.types.js';

function ctx(overrides: Partial<CompletionHarvestContext> = {}): CompletionHarvestContext {
  return { wuId: 'wu-1', wuType: 'task', metadata: {} as WorkUnitMetadata, ...overrides };
}

describe('harvestCompletionMetadata', () => {
  it.each([
    ['task'], ['feature'], ['bug'], ['unknown-type'],
  ])('未注册 type（%s）→ 空 updates', (wuType) => {
    expect(harvestCompletionMetadata('REVIEW_RESULT: {"verdict":"pass"}', ctx({ wuType }))).toEqual({});
  });

  describe('review', () => {
    it.each([
      {
        name: 'REVIEW_RESULT pass 行 → reviewReport.approved=true',
        text: '评审完毕\nREVIEW_RESULT: {"verdict":"pass","summary":"LGTM"}',
        expected: { reviewReport: { verdict: 'pass', approved: true, reason: 'LGTM' } },
      },
      {
        name: 'REVIEW_RESULT reject 行 → reviewReport.approved=false',
        text: 'REVIEW_RESULT: {"verdict":"reject","summary":"缺测试"}',
        expected: { reviewReport: { verdict: 'reject', approved: false, reason: '缺测试' } },
      },
      {
        name: '#720 reject issue 保留交付腿，供修复 WU 精确分腿',
        text: 'REVIEW_RESULT: {"verdict":"reject","issues":[{"severity":"error","message":"接口不一致","leg":"PMO-1-a"}]}',
        expected: {
          reviewReport: {
            verdict: 'reject', approved: false,
            issues: [{ severity: 'error', message: '接口不一致', leg: 'PMO-1-a' }],
          },
        },
      },
      {
        name: 'M3：needs-info → 结构化转人工结论落档（approved=false，不是 reject 打回）',
        text: 'REVIEW_RESULT: {"verdict":"needs-info","summary":"diff 取不到基线"}',
        expected: { reviewReport: { verdict: 'needs-info', approved: false, reason: 'diff 取不到基线' } },
      },
      {
        name: '无 REVIEW_RESULT 行 → 空（转人工，不误拒）',
        text: '随便一段没有结论的输出',
        expected: {},
      },
      {
        name: 'M3：无 REVIEW_RESULT 行、仅尾部 verdict 关键词 → 空（关键词兜底已删，不自动 reject）',
        text: '综上所述本实现存在问题。verdict: reject，建议返工',
        expected: {},
      },
      {
        name: 'M3：REVIEW_RESULT JSON 损坏 → 空（转人工）',
        text: 'REVIEW_RESULT: {bad json',
        expected: {},
      },
      {
        name: 'M3：verdict 非法值 → 空（严格词表，转人工）',
        text: 'REVIEW_RESULT: {"verdict":"approve","summary":"看起来可以"}',
        expected: {},
      },
      {
        name: 'M3：summary 非字符串丢弃、issues 非法条目（未知 severity/非串 message）整条丢弃',
        text: 'REVIEW_RESULT: {"verdict":"reject","summary":42,'
          + '"issues":[{"severity":"blocker","message":"严重"},{"severity":"error","message":7},{"severity":"warn","message":"建议补测试"}]}',
        expected: {
          reviewReport: {
            verdict: 'reject', approved: false,
            issues: [{ severity: 'warn', message: '建议补测试' }],
          },
        },
      },
    ])('$name', ({ text, expected }) => {
      expect(harvestCompletionMetadata(text, ctx({ wuType: 'review' }))).toEqual(expected);
    });
  });

  describe.each(['analysis', 'plan'])('%s（plan 复用 analysis 契约）', (wuType) => {
    it.each([
      {
        name: 'TASK: 拆分行 → analysisTasks',
        text: '分析结论\nTASK: 拆出登录接口\nTASK: 补齐鉴权测试',
        metadata: {},
        expected: { analysisTasks: ['拆出登录接口', '补齐鉴权测试'] },
      },
      {
        name: 'FOG:+DESTINATION: → analysisFog + analysisDestination',
        text: 'DESTINATION: 上线支付\nFOG: 用哪家通道？\nFOG: 额度怎么定？',
        metadata: {},
        expected: { analysisFog: ['用哪家通道？', '额度怎么定？'], analysisDestination: '上线支付' },
      },
      {
        name: '有 FOG 无 DESTINATION → 只落 analysisFog（destination 不单独落档）',
        text: 'FOG: 用哪家通道？',
        metadata: {},
        expected: { analysisFog: ['用哪家通道？'] },
      },
      {
        name: 'inspection=true + OPPORTUNITY: 行 → opportunities（opp-N/pending）',
        text: 'OPPORTUNITY: {"problem":"构建慢","suggestion":"开缓存","estimate":"1d"}',
        metadata: { inspection: true },
        expected: {
          opportunities: [{ id: 'opp-1', problem: '构建慢', suggestion: '开缓存', estimate: '1d', status: 'pending' }],
        },
      },
      {
        name: '无 inspection 标记 → OPPORTUNITY 行不收割',
        text: 'OPPORTUNITY: {"problem":"构建慢","suggestion":"开缓存"}',
        metadata: {},
        expected: {},
      },
      {
        name: '无任何协议行 → 空（不阻断完成）',
        text: '就是一段普通结论文本',
        metadata: {},
        expected: {},
      },
      {
        name: '三类协议行同现 → 全部落档',
        text: 'TASK: 拆接口\nFOG: 通道选型？\nOPPORTUNITY: {"problem":"构建慢","suggestion":"开缓存"}',
        metadata: { inspection: true },
        expected: {
          analysisTasks: ['拆接口'],
          analysisFog: ['通道选型？'],
          opportunities: [{ id: 'opp-1', problem: '构建慢', suggestion: '开缓存', status: 'pending' }],
        },
      },
    ])('$name', ({ text, metadata, expected }) => {
      expect(harvestCompletionMetadata(text, ctx({ wuType, metadata: metadata as WorkUnitMetadata }))).toEqual(expected);
    });
  });

  it('#767：仅文档语义审查收割有证据的 DOC_ISSUE，不收割普通分析输出', () => {
    const issue = {
      repository: '/repo/studio', directory: 'docs', problem: '部署文档与实际命令不一致', mode: 'update',
      documents: [{ path: 'docs/deploy.md', currentClaim: '使用旧命令', codeActual: '代码只支持新命令', evidence: ['bin/studio.mjs', '#767'] }],
      exclusions: ['不修改部署配置'],
    };
    const output = `DOC_ISSUE: ${JSON.stringify(issue)}`;
    expect(harvestCompletionMetadata(output, ctx({
      wuType: 'analysis', metadata: { triggerId: 'doc-semantic-review' },
    }))).toEqual({ docIssues: [issue] });
    expect(harvestCompletionMetadata(output, ctx({ wuType: 'analysis', metadata: {} }))).toEqual({});
  });

  it('#700：plan 的 TASK 逐条收割 AC，同时保留字符串任务清单', () => {
    expect(harvestCompletionMetadata(
      'TASK: 实现存储层 | AC: 单测覆盖 | AC: 通过 typecheck\nTASK: 接通派工 | AC: 子单可认领',
      ctx({ wuType: 'plan' }),
    )).toEqual({
      analysisTasks: ['实现存储层', '接通派工'],
      analysisTaskDetails: [
        { title: '实现存储层', ac: ['单测覆盖', '通过 typecheck'], blockedBy: [] },
        { title: '接通派工', ac: ['子单可认领'], blockedBy: [] },
      ],
    });
  });

  it('#701：plan 收割 LEG/none 依赖；重复 LEG 留下缺失归属供确认澄清', () => {
    expect(harvestCompletionMetadata(
      'TASK: 实现存储层 | LEG: /repo/api | AC: 单测覆盖 | BLOCKEDBY: none\n'
      + 'TASK: 歧义任务 | LEG: /repo/api | LEG: /repo/web | AC: 不派生 | BLOCKEDBY: wu-1',
      ctx({ wuType: 'plan' }),
    )).toEqual({
      analysisTasks: ['实现存储层', '歧义任务'],
      analysisTaskDetails: [
        { title: '实现存储层', ac: ['单测覆盖'], leg: '/repo/api', blockedBy: [] },
        { title: '歧义任务', ac: ['不派生'], blockedBy: ['wu-1'] },
      ],
    });
  });

  describe('decision', () => {
    it.each([
      {
        name: '## 结论摘要 段 → decisionSuggestion',
        text: '分析过程……\n## 结论摘要\n建议走方案 A。\n## 其他\n无关内容',
        expected: { decisionSuggestion: '建议走方案 A。' },
      },
      {
        name: '无结论摘要段 → 空（确认弹窗空手填）',
        text: '没有任何标题的正文',
        expected: {},
      },
    ])('$name', ({ text, expected }) => {
      expect(harvestCompletionMetadata(text, ctx({ wuType: 'decision' }))).toEqual(expected);
    });
  });

  describe('spec', () => {
    it.each([
      {
        name: 'TASK: 物化行（含 AC/BLOCKEDBY/LEG 段）→ specTasks',
        text: 'TASK: 登录接口 | AC: 返回 token | BLOCKEDBY: wu-0, wu-1 | LEG: api',
        expected: { specTasks: [{ title: '登录接口', ac: ['返回 token'], blockedBy: ['wu-0', 'wu-1'], leg: 'api' }] },
      },
      {
        name: '无 TASK 行 → 空（不阻断完成）',
        text: '普通 spec 结论文本',
        expected: {},
      },
    ])('$name', ({ text, expected }) => {
      expect(harvestCompletionMetadata(text, ctx({ wuType: 'spec' }))).toEqual(expected);
    });
  });

  describe('失败语义：单个收割器抛错不阻断收割链', () => {
    afterEach(() => {
      delete COMPLETION_HARVEST_REGISTRY['throwing-type'];
    });

    it('抛错的收割器被跳过，同 type 其余收割器照常收割', () => {
      COMPLETION_HARVEST_REGISTRY['throwing-type'] = [
        () => { throw new Error('boom'); },
        () => ({ analysisTasks: ['幸存'] }),
      ];
      expect(harvestCompletionMetadata('whatever', ctx({ wuType: 'throwing-type' })))
        .toEqual({ analysisTasks: ['幸存'] });
    });
  });

  it('新 type 收割 = 注册一行（注册表驱动，无 type 分支）', () => {
    COMPLETION_HARVEST_REGISTRY['ad-hoc-type'] = [(text) => text.includes('X') ? { customField: 1 } : {}];
    try {
      expect(harvestCompletionMetadata('has X', ctx({ wuType: 'ad-hoc-type' }))).toEqual({ customField: 1 });
      expect(harvestCompletionMetadata('no marker', ctx({ wuType: 'ad-hoc-type' }))).toEqual({});
    } finally {
      delete COMPLETION_HARVEST_REGISTRY['ad-hoc-type'];
    }
  });
});
