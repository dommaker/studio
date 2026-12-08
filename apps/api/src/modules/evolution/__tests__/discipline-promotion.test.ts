/**
 * 纪律条款晋升机制测试（#640 Step 2）：阈值 → 晋升提案（默认 report-only）。
 *
 * 覆盖：
 *   - 阈值解析/判断纯函数：缺省无阈值永不提案、边界值（count === threshold）、
 *     同 ruleId 多条目取最小阈值、坏配置已在 loader 降级
 *   - 模式开关：EVOLUTION_DISCIPLINE_PROMOTE 只有显式 on 才发卡，缺省 report
 *   - report 静默：只出诊断（candidates），零提案零卡片零文件
 *   - on 开卡：kind='constraint' action='promote'，抑重键 promote:<ruleId>，
 *     任意状态（含 rejected）不重复提
 *   - 证据四样：频率 / 标注精确率（缺失 → null 待采集）/ 后果相关性（样本不足 → null）/
 *     checker dry-run（pending-step3，不编数据）；统计数字只进 evidence，卡面文案稳定
 *   - approve：aborted（待 Step 3 / harness#223），零配置写入、提案保持 pending
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import yaml from 'js-yaml';
import { execFileSync } from 'node:child_process';
import { getChannelConfigStore, initStore } from '../../../core/store.js';
import { FileStore } from '@dommaker/studio-shared';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { EvolutionProposalStore } from '../persistence.js';
import { resolveEvolutionPaths } from '../signals.js';
import { EvolutionService } from '../evolution.service.js';
import { approveProposal, getProposalStatus, rejectProposal } from '../../review-proposal/service.js';
import { clearReviewProposalAdapters } from '../../review-proposal/registry.js';
import { registerChannelCardPoster } from '../../review-proposal/card.js';
import {
  registerConstraintReviewAdapter,
  renderConstraintCard,
  type ConstraintProposal,
} from '../constraint-adapter.js';
import {
  aggregateDisciplinePromotionPrecision,
  DISCIPLINE_CONSEQUENCE_FOLLOW_HOURS,
  DISCIPLINE_CONSEQUENCE_MIN_SAMPLES,
  evaluateDisciplinePromotionThresholds,
  resolveDisciplinePromoteMode,
  scanDisciplinePromotions,
  summarizeDisciplineConsequence,
} from '../discipline-promotion.js';
import { disciplineSignalsConfigPath, type DisciplineSignalConfig, type DisciplineViolationCount } from '../discipline-signals.js';
import type { DisciplineLabelEntry } from '../discipline-labels.js';
import type { IncidentEntry, IncidentKind } from '../incident-ledger.js';

const mockCreateCardMessage = vi.fn();

const NOW = Date.parse('2026-12-08T00:00:00Z');
const DAY = 86_400_000;
const RULE = 'app_public_repo_sanitization';
const RULE_TEXT = '公开仓写入前必须脱敏自查';

let tmpDir: string;
let repoRoot: string;
let fileStore: FileStore;

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

function writeConstraint(): void {
  fs.mkdirSync(path.join(repoRoot, '.harness'), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, '.harness', 'constraints.yml'),
    yaml.dump({
      constraints: [{ id: RULE, rule: RULE_TEXT, severity: 'warning', channel: 'discipline', message: `违反纪律：${RULE_TEXT}` }],
    }),
    'utf-8',
  );
}

function writeSignals(yamlText: string): void {
  fs.mkdirSync(path.join(repoRoot, '.harness'), { recursive: true });
  fs.writeFileSync(disciplineSignalsConfigPath(repoRoot), yamlText, 'utf-8');
}

const configWith = (promoteThreshold?: number): DisciplineSignalConfig => ({
  signals: [{
    detector: 'test-deletion',
    ruleId: RULE,
    ...(promoteThreshold !== undefined ? { promoteThreshold } : {}),
  }],
});

const count = (n: number, repo = repoRoot): DisciplineViolationCount => ({
  repo,
  ruleId: RULE,
  count: n,
  evidenceRefs: ['commit:a', 'commit:b'],
  detectors: ['test-deletion'],
});

const violationEntry = (ref: string, msAgo: number): IncidentEntry => ({
  date: iso(msAgo),
  kind: 'incident-commit',
  ref,
  summary: 'x',
  source: `counter:${RULE}`,
  ruleId: RULE,
  detector: 'test-deletion',
  repo: repoRoot,
});

const consequenceEntry = (ref: string, msAgo: number, kind: IncidentKind = 'ci-red', repo: string | undefined = repoRoot): IncidentEntry => ({
  date: iso(msAgo),
  kind,
  ref,
  summary: 'x',
  source: 'bootstrap:2026-09',
  ...(repo !== undefined ? { repo } : {}),
});

const labelEntry = (ref: string, verdict: 'violation' | 'false-positive'): DisciplineLabelEntry => ({
  repo: repoRoot,
  ruleId: RULE,
  ref,
  verdict,
  labeledAt: iso(DAY),
  labeledBy: 'tester',
});

beforeEach(async () => {
  vi.clearAllMocks();
  mockCreateCardMessage.mockResolvedValue({ id: 'msg-1' });
  registerChannelCardPoster((post) =>
    mockCreateCardMessage(post.channelId, post.author, post.content, post.cardType, post.cardData),
  );
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discipline-promotion-'));
  repoRoot = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoRoot });
  writeConstraint();
  fileStore = initStore(tmpDir);
  const now = new Date().toISOString();
  await getChannelConfigStore().create({
    id: 'ch-sys', name: '#系统', type: 'system',
    defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null,
    members: '[]', createdAt: now, updatedAt: now,
  });
});

afterEach(() => {
  registerChannelCardPoster(null);
  clearReviewProposalAdapters();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('resolveDisciplinePromoteMode（report/on 开关）', () => {
  it('缺省 report；仅显式 on 才开卡', () => {
    expect(resolveDisciplinePromoteMode(undefined)).toBe('report');
    expect(resolveDisciplinePromoteMode('')).toBe('report');
    expect(resolveDisciplinePromoteMode('report')).toBe('report');
    expect(resolveDisciplinePromoteMode('true')).toBe('report');
    expect(resolveDisciplinePromoteMode('on')).toBe('on');
    expect(resolveDisciplinePromoteMode(' ON ')).toBe('on');
  });
});

describe('evaluateDisciplinePromotionThresholds（阈值纯函数）', () => {
  it('缺省无阈值 / 无配置 → 永不提案', () => {
    expect(evaluateDisciplinePromotionThresholds([count(99)], null)).toEqual([]);
    expect(evaluateDisciplinePromotionThresholds([count(99)], configWith())).toEqual([]);
  });

  it('边界：count === threshold 达阈值；count < threshold 不达', () => {
    expect(evaluateDisciplinePromotionThresholds([count(3)], configWith(3))).toEqual([{
      repo: repoRoot, ruleId: RULE, threshold: 3, count: 3, detectors: ['test-deletion'],
    }]);
    expect(evaluateDisciplinePromotionThresholds([count(2)], configWith(3))).toEqual([]);
  });

  it('同 ruleId 多条映射：取最小阈值；不同 ruleId 互不影响', () => {
    const config: DisciplineSignalConfig = {
      signals: [
        { detector: 'test-deletion', ruleId: RULE, promoteThreshold: 5 },
        { detector: 'fix-without-test', ruleId: RULE, promoteThreshold: 3 },
        { detector: 'ci-red', ruleId: 'app_other', promoteThreshold: 2 },
      ],
    };
    const candidates = evaluateDisciplinePromotionThresholds(
      [count(3), { ...count(1), ruleId: 'app_other' }],
      config,
    );
    expect(candidates.map(c => ({ ruleId: c.ruleId, threshold: c.threshold }))).toEqual([
      { ruleId: RULE, threshold: 3 },
    ]);
  });
});

describe('summarizeDisciplineConsequence（后果相关性）', () => {
  it('违规后 followHours 内的 ci-red/review-reject 计为已关联；窗口外/他仓/计数条目不算后果', () => {
    const incidents: IncidentEntry[] = [
      violationEntry('commit:v1', 10 * DAY),
      violationEntry('commit:v2', 8 * DAY),
      violationEntry('commit:v3', 20 * DAY),
      consequenceEntry('run:c1', 10 * DAY - 3600_000),
      consequenceEntry('wu:c2', 8 * DAY - 2 * 3600_000, 'review-reject'),
      consequenceEntry('run:c3', 5 * DAY),
      consequenceEntry('run:old', 40 * DAY),
      consequenceEntry('run:other-repo', 9 * DAY, 'ci-red', '/other/repo'),
      // 计数条目即使 kind=ci-red 也是违规事件本身，不是后果
      { ...violationEntry('commit:self', 9 * DAY), kind: 'ci-red' },
    ];
    const result = summarizeDisciplineConsequence(incidents, {
      repoRoot,
      ruleId: RULE,
      sinceMs: NOW - 30 * DAY,
      nowMs: NOW,
    });
    expect(result).toEqual({
      followHours: DISCIPLINE_CONSEQUENCE_FOLLOW_HOURS,
      violationEvents: 4,
      consequenceEvents: 3,
      linked: 2,
    });
  });

  it('样本不足（后果事件 < 最小样本数）→ null（待采集，不编数字）', () => {
    const incidents: IncidentEntry[] = [
      violationEntry('commit:v1', 10 * DAY),
      violationEntry('commit:v2', 8 * DAY),
      violationEntry('commit:v3', 20 * DAY),
      consequenceEntry('run:c1', 10 * DAY - 3600_000),
      consequenceEntry('run:c2', 5 * DAY),
    ];
    expect(incidents.filter(e => e.kind === 'ci-red' || e.kind === 'review-reject')).toHaveLength(2);
    expect(DISCIPLINE_CONSEQUENCE_MIN_SAMPLES).toBe(3);
    expect(summarizeDisciplineConsequence(incidents, {
      repoRoot, ruleId: RULE, sinceMs: NOW - 30 * DAY, nowMs: NOW,
    })).toBeNull();
  });
});

describe('aggregateDisciplinePromotionPrecision（标注精确率）', () => {
  it('无标注 → null；有标注按 ruleId 聚合（跨 detector 求和）', () => {
    const incidents: IncidentEntry[] = [
      { ...violationEntry('commit:a', DAY), detector: 'test-deletion' },
      { ...violationEntry('commit:b', DAY), detector: 'test-deletion' },
      { ...violationEntry('commit:c', DAY), detector: 'fix-without-test' },
    ];
    expect(aggregateDisciplinePromotionPrecision([], incidents, { repoRoot, ruleId: RULE })).toBeNull();
    const labels = [
      labelEntry('commit:a', 'violation'),
      labelEntry('commit:b', 'false-positive'),
      labelEntry('commit:c', 'violation'),
    ];
    expect(aggregateDisciplinePromotionPrecision(labels, incidents, { repoRoot, ruleId: RULE })).toEqual({
      labeled: 3,
      violations: 2,
      falsePositives: 1,
      precision: 0.667,
    });
  });
});

describe('scanDisciplinePromotions', () => {
  it('report（缺省）：只出诊断，零提案零卡片零文件', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const result = await scanDisciplinePromotions({
      adapter,
      repoRoot,
      counts: [count(5)],
      config: configWith(3),
      labels: [],
      incidents: [],
      mode: 'report',
      postCard: true,
      nowMs: NOW,
    });
    expect(result.mode).toBe('report');
    expect(result.candidates).toEqual([{
      repo: repoRoot,
      ruleId: RULE,
      threshold: 3,
      count: 5,
      precision: null,
      consequence: null,
    }]);
    expect(result.created).toEqual([]);
    expect(result.posted).toBe(0);
    expect(mockCreateCardMessage).not.toHaveBeenCalled();
    expect(await adapter.store.listProposals()).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, 'constraint-proposals.jsonl'))).toBe(false);
  });

  it('on：产 action=promote 提案（抑重键 promote:<ruleId>）并发卡；证据缺失分支显式标注', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const result = await scanDisciplinePromotions({
      adapter,
      repoRoot,
      counts: [count(13)],
      config: configWith(3),
      labels: [],
      incidents: [],
      mode: 'on',
      postCard: true,
      nowMs: NOW,
    });
    expect(result.created).toHaveLength(1);
    expect(result.posted).toBe(1);
    const p = result.created[0];
    expect(p.action).toBe('promote');
    expect(p.constraintId).toBe(RULE);
    expect(p.rule).toBe(RULE_TEXT);
    expect(p.dedupeKey).toBe(`promote:${RULE}`);
    expect(p.promotionEvidence).toEqual({
      windowDays: 30,
      frequency: 13,
      precision: null,
      consequence: null,
      checkerDryRun: 'pending-step3',
    });
    expect(mockCreateCardMessage).toHaveBeenCalledTimes(1);
    const cardData = mockCreateCardMessage.mock.calls[0][4] as Record<string, unknown>;
    expect(cardData.action).toBe('promote');
    expect(cardData.evidence).toEqual(p.promotionEvidence);
  });

  it('on：标注/后果样本齐备时证据带真实统计（不编数据）', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const incidents: IncidentEntry[] = [
      violationEntry('commit:a', 10 * DAY),
      violationEntry('commit:b', 8 * DAY),
      violationEntry('commit:c', 20 * DAY),
      consequenceEntry('run:c1', 10 * DAY - 3600_000),
      consequenceEntry('run:c2', 8 * DAY - 3600_000),
      consequenceEntry('run:c3', 5 * DAY),
    ];
    const labels = [
      labelEntry('commit:a', 'violation'),
      labelEntry('commit:b', 'violation'),
      labelEntry('commit:c', 'false-positive'),
    ];
    const result = await scanDisciplinePromotions({
      adapter,
      repoRoot,
      counts: [count(13)],
      config: configWith(3),
      labels,
      incidents,
      mode: 'on',
      postCard: false,
      nowMs: NOW,
    });
    expect(result.created[0].promotionEvidence).toMatchObject({
      frequency: 13,
      precision: { labeled: 3, violations: 2, falsePositives: 1, precision: 0.667 },
      consequence: { followHours: DISCIPLINE_CONSEQUENCE_FOLLOW_HOURS, violationEvents: 3, consequenceEvents: 3, linked: 2 },
      checkerDryRun: 'pending-step3',
    });
  });

  it('抑重：同 ruleId 已有任意状态（含 rejected）的 promote 提案 → 不再提、不重发卡', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const base = {
      adapter,
      repoRoot,
      counts: [count(5)],
      config: configWith(3),
      labels: [] as DisciplineLabelEntry[],
      incidents: [] as IncidentEntry[],
      mode: 'on' as const,
      postCard: true,
      nowMs: NOW,
    };
    const first = await scanDisciplinePromotions(base);
    expect(first.created).toHaveLength(1);
    expect(mockCreateCardMessage).toHaveBeenCalledTimes(1);

    const second = await scanDisciplinePromotions(base);
    expect(second.created).toEqual([]);
    expect(second.skipped).toEqual({ 'already-proposed': 1 });
    expect(mockCreateCardMessage).toHaveBeenCalledTimes(1);

    await rejectProposal('constraint', first.created[0].id);
    const third = await scanDisciplinePromotions(base);
    expect(third.created).toEqual([]);
    expect(third.skipped).toEqual({ 'already-proposed': 1 });
    expect(mockCreateCardMessage).toHaveBeenCalledTimes(1);
  });

  it('条款不在生效集 / 未达阈值 → 不提案（跳过或零候选）', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const notDiscipline = await scanDisciplinePromotions({
      adapter, repoRoot,
      counts: [count(5)],
      config: { signals: [{ detector: 'test-deletion', ruleId: 'app_missing', promoteThreshold: 3 }] },
      labels: [], incidents: [], mode: 'on', postCard: true, nowMs: NOW,
    });
    expect(notDiscipline.created).toEqual([]);
    expect(notDiscipline.candidates).toEqual([]);
  });
});

describe('renderConstraintCard（action=promote，文案稳定）', () => {
  const proposal = (frequency: number): ConstraintProposal => ({
    id: 'cp-promote-1',
    createdAt: new Date().toISOString(),
    action: 'promote',
    repoRoot,
    constraintId: RULE,
    rule: RULE_TEXT,
    checker: null,
    params: {},
    severity: 'warning',
    message: `违反纪律：${RULE_TEXT}`,
    dedupeKey: `promote:${RULE}`,
    promotionEvidence: {
      windowDays: 30,
      frequency,
      precision: null,
      consequence: null,
      checkerDryRun: 'pending-step3',
    },
  });

  it('卡面含证据四样标签与待补说明；统计数字不进卡面（只进 cardData.evidence）', () => {
    const a = renderConstraintCard(proposal(13));
    const b = renderConstraintCard(proposal(99));
    expect(a.content).toContain('纪律条款晋升提案');
    expect(a.content).toContain(RULE_TEXT);
    expect(a.content).toContain('频率');
    expect(a.content).toContain('标注精确率');
    expect(a.content).toContain('后果相关性');
    expect(a.content).toContain('checker dry-run');
    expect(a.content).toContain('待 Step 3');
    expect(a.content).toContain('harness#223');
    // 文案稳定：统计数字漂移不改卡面
    expect(a.content).toBe(b.content);
    expect(a.content).not.toMatch(/13\s*(条|次)/);
    expect((a.cardData.evidence as { frequency: number }).frequency).toBe(13);
  });
});

describe('approve（action=promote）——毕业写入归 Step 3', () => {
  it('approve → aborted（待 Step 3 / harness#223），零配置写入，提案保持 pending', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const result = await scanDisciplinePromotions({
      adapter, repoRoot,
      counts: [count(5)],
      config: configWith(3),
      labels: [], incidents: [], mode: 'on', postCard: false, nowMs: NOW,
    });
    const id = result.created[0].id;
    const beforeConstraints = fs.readFileSync(path.join(repoRoot, '.harness', 'constraints.yml'), 'utf-8');

    const outcome = await approveProposal('constraint', id);
    expect(outcome.kind).toBe('aborted');
    expect((outcome as { error?: string }).error).toMatch(/Step 3|harness#223/);
    expect(fs.readFileSync(path.join(repoRoot, '.harness', 'constraints.yml'), 'utf-8')).toBe(beforeConstraints);
    expect(fs.existsSync(disciplineSignalsConfigPath(repoRoot))).toBe(false);
    expect((await getProposalStatus('constraint', id)).status).toBe('pending');
  });
});

describe('EvolutionService.runScan 集成（默认 report 零卡零副作用）', () => {
  const commitLog = (...commits: Array<{ sha: string; date: string; files: string[] }>): string =>
    commits.map(c => `@@${c.sha}\t${c.date}\n${c.files.join('\n')}`).join('\n') + '\n';

  const runner = async (cmd: string): Promise<string> => {
    if (cmd !== 'git') throw new Error(`unexpected command: ${cmd}`);
    const now = Date.now();
    return commitLog(
      { sha: 'aaa111bbb', date: new Date(now - 2 * DAY).toISOString(), files: ['apps/api/src/x.test.ts'] },
      { sha: 'bbb222ccc', date: new Date(now - 4 * DAY).toISOString(), files: ['apps/web/src/y.test.ts'] },
      { sha: 'ccc333ddd', date: new Date(now - 6 * DAY).toISOString(), files: ['packages/z/__tests__/w.ts'] },
    );
  };

  function makeService(mode?: 'report' | 'on'): EvolutionService {
    const core = createFileStoreCore(tmpDir);
    return new EvolutionService({
      fileStore: new FileStore(tmpDir, core),
      proposalStore: new EvolutionProposalStore(core),
      paths: resolveEvolutionPaths({
        repoRoot,
        studioEventsFile: path.join(tmpDir, 'events.jsonl'),
      }),
      postCard: true,
      constraintDataDir: tmpDir,
      disciplineRunner: runner,
      ...(mode ? { disciplinePromote: mode } : {}),
    });
  }

  beforeEach(() => {
    writeSignals(
      `signals:\n  - detector: test-deletion\n    ruleId: ${RULE}\n    params:\n      sinceDays: 30\n    promoteThreshold: 2\n`,
    );
  });

  it('缺省 report：阈值达标只进诊断，不发卡、不改任何仓文件', async () => {
    const service = makeService();
    const constraintsBefore = fs.readFileSync(path.join(repoRoot, '.harness', 'constraints.yml'), 'utf-8');
    const signalsBefore = fs.readFileSync(disciplineSignalsConfigPath(repoRoot), 'utf-8');

    const result = await service.runScan(repoRoot);
    expect(result.disciplinePromotion?.mode).toBe('report');
    expect(result.disciplinePromotion?.candidates).toHaveLength(1);
    expect(result.disciplinePromotion?.candidates[0]).toMatchObject({ ruleId: RULE, threshold: 2, count: 3 });
    expect(result.disciplinePromotion?.created).toEqual([]);
    expect(mockCreateCardMessage).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(repoRoot, '.harness', 'constraints.yml'), 'utf-8')).toBe(constraintsBefore);
    expect(fs.readFileSync(disciplineSignalsConfigPath(repoRoot), 'utf-8')).toBe(signalsBefore);
  });

  it('runScan 注入 on：产晋升卡（constraint_proposal）', async () => {
    const service = makeService();
    const result = await service.runScan(repoRoot, { disciplinePromote: 'on' });
    expect(result.disciplinePromotion?.mode).toBe('on');
    expect(result.disciplinePromotion?.created).toHaveLength(1);
    expect(result.disciplinePromotion?.posted).toBe(1);
    expect(mockCreateCardMessage).toHaveBeenCalledTimes(1);
    expect(mockCreateCardMessage.mock.calls[0][3]).toBe('constraint_proposal');
    const cardData = mockCreateCardMessage.mock.calls[0][4] as { action?: string; constraintId?: string };
    expect(cardData.action).toBe('promote');
    expect(cardData.constraintId).toBe(RULE);
  });

  it('构造选项 disciplinePromote=on 生效；EVOLUTION_DISCIPLINE_PROMOTE 只认 on', async () => {
    const previous = process.env.EVOLUTION_DISCIPLINE_PROMOTE;
    try {
      process.env.EVOLUTION_DISCIPLINE_PROMOTE = 'true';
      const reportService = makeService();
      const report = await reportService.runScan(repoRoot);
      expect(report.disciplinePromotion?.mode).toBe('report');

      process.env.EVOLUTION_DISCIPLINE_PROMOTE = 'on';
      const onService = makeService();
      const on = await onService.runScan(repoRoot);
      expect(on.disciplinePromotion?.mode).toBe('on');
    } finally {
      if (previous === undefined) delete process.env.EVOLUTION_DISCIPLINE_PROMOTE;
      else process.env.EVOLUTION_DISCIPLINE_PROMOTE = previous;
    }
  });
});
