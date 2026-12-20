/**
 * constraint-adapter action='register' 测试（#640 Step 1.5 入池人闸）
 *
 * 覆盖：
 *   - 受理门槛：app_ 前缀/出处/dry-run 证据；dry-run 不可行（未知检测器/坏参数/命令失败）→ 构建报错
 *   - 防重复：同 ruleId 任意状态（含 rejected）不再提案，重复提交不触发第二次 dry-run
 *   - 卡面：未入池现状 / 条款+出处 / 检测器映射 / dry-run 证据 / 预计误报类 / 建议阈值
 *   - approve：双文件写入（constraints.yml channel=discipline + discipline-signals.yml 映射）
 *     + getEffectiveConstraints 复读验证 + git commit trailer；幂等短路；验证失败回滚
 *   - approve 只激活映射，不触发检测器首次运行；同窗口同参数 dry-run 与激活后计数一致
 *   - reject 零副作用
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import yaml from 'js-yaml';
import { execFileSync } from 'node:child_process';
import { getChannelConfigStore, initStore } from '../../../core/store.js';
import { FileStore } from '@dommaker/studio-shared';
import { approveProposal, rejectProposal, getProposalStatus } from '../../review-proposal/service.js';
import { clearReviewProposalAdapters } from '../../review-proposal/registry.js';
import { registerChannelCardPoster } from '../../review-proposal/card.js';
import {
  buildRegisterProposal,
  registerConstraintReviewAdapter,
  renderConstraintCard,
  submitRegisterProposal,
  type ConstraintProposal,
  type RegisterProposalInput,
} from '../constraint-adapter.js';
import {
  collectDisciplineIncidents,
  disciplineSignalsConfigPath,
  loadDisciplineSignalConfig,
  type DisciplineCommandRunner,
} from '../discipline-signals.js';

const mockCreateCardMessage = vi.fn();

let tmpDir: string;
let repoRoot: string;
let fileStore: FileStore;

const NOW = Date.parse('2026-12-08T00:00:00Z');
const DAY = 86_400_000;
const RULE = 'app_public_repo_sanitization';

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

function fakeRunner(impl: (cmd: string, args: string[]) => string | Promise<string>): DisciplineCommandRunner {
  return async (cmd, args) => impl(cmd, args);
}

const commitLog = (...commits: Array<{ sha: string; date: string; files: string[] }>): string =>
  commits.map(c => `@@${c.sha}\t${c.date}\n${c.files.join('\n')}`).join('\n') + '\n';

function makeRegisterProposal(over: Partial<ConstraintProposal> = {}): ConstraintProposal {
  return {
    id: 'cp-reg-1',
    createdAt: new Date().toISOString(),
    action: 'register',
    repoRoot,
    constraintId: RULE,
    rule: '公开仓写入前必须脱敏自查',
    checker: null,
    params: {},
    severity: 'warning',
    message: '违反纪律：公开仓写入前必须脱敏自查',
    source: { doc: 'AGENTS.md', anchor: 'public_repo_sanitization' },
    detector: { id: 'infra-shape-in-docs', params: { sinceDays: 30 } },
    dryRun: {
      windowDays: 30,
      hits: 2,
      sampleRefs: ['commit:abc1234', 'commit:def5678'],
      generatedAt: new Date().toISOString(),
    },
    expectedFalsePositiveClasses: ['测试夹具假值'],
    suggestedThreshold: 3,
    rationale: '治理段已声明但无机械观测，先入池计数',
    ...over,
  };
}

function makeRegisterInput(over: Partial<RegisterProposalInput> = {}): RegisterProposalInput {
  return {
    repoRoot,
    constraintId: RULE,
    rule: '公开仓写入前必须脱敏自查',
    source: { doc: 'AGENTS.md', anchor: 'public_repo_sanitization' },
    detector: { id: 'test-deletion', params: { sinceDays: 30 } },
    windowDays: 30,
    nowMs: NOW,
    ...over,
  };
}

function readConstraintsFile(): Array<Record<string, unknown>> {
  const file = path.join(repoRoot, '.harness', 'constraints.yml');
  const raw = (yaml.load(fs.readFileSync(file, 'utf-8')) as { constraints?: Array<Record<string, unknown>> }) ?? {};
  return raw.constraints ?? [];
}

function readSignalsFile(): { signals?: Array<Record<string, unknown>> } {
  return (yaml.load(fs.readFileSync(disciplineSignalsConfigPath(repoRoot), 'utf-8')) as { signals?: Array<Record<string, unknown>> }) ?? {};
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockCreateCardMessage.mockResolvedValue({ id: 'msg-1' });
  registerChannelCardPoster((post) =>
    mockCreateCardMessage(post.channelId, post.author, post.content, post.cardType, post.cardData),
  );
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'constraint-register-'));
  repoRoot = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(repoRoot, '.harness'), { recursive: true });
  execFileSync('git', ['init'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: repoRoot });
  fileStore = initStore(tmpDir);
  const now = new Date().toISOString();
  await getChannelConfigStore().create({
    id: 'ch-sys', name: '#系统', type: 'system',
    defaultPath: null,
    discordChannelId: null, discordWebhookUrl: null,
    members: '[]', createdAt: now, updatedAt: now,
  });
  registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
});

afterEach(() => {
  clearReviewProposalAdapters();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('buildRegisterProposal（受理门槛）', () => {
  it('生成 dry-run 证据并锁定立案字段', async () => {
    const runner = fakeRunner(() => commitLog(
      { sha: 'abc123def', date: iso(DAY), files: ['apps/api/src/foo.test.ts', 'docs/readme.md'] },
    ));
    const p = await buildRegisterProposal(makeRegisterInput({ runner }));
    expect(p.action).toBe('register');
    expect(p.constraintId).toBe(RULE);
    expect(p.severity).toBe('warning');
    expect(p.checker).toBeNull();
    expect(p.detector).toEqual({ id: 'test-deletion', params: { sinceDays: 30 } });
    expect(p.dryRun).toMatchObject({ windowDays: 30, hits: 1, sampleRefs: ['commit:abc123def'] });
    expect(Number.isFinite(Date.parse(p.dryRun!.generatedAt))).toBe(true);
  });

  it('无 dry-run 证据 / 非法 id / 缺出处 → 构建报错（不受理）', async () => {
    const runner = fakeRunner(() => '');
    await expect(buildRegisterProposal(makeRegisterInput({
      constraintId: 'no_app_prefix', runner,
    }))).rejects.toThrow(/app_/);
    await expect(buildRegisterProposal(makeRegisterInput({
      source: { doc: '  ' }, runner,
    }))).rejects.toThrow(/出处/);
    await expect(buildRegisterProposal(makeRegisterInput({
      detector: { id: 'no-such-detector' }, runner,
    }))).rejects.toThrow(/unknown discipline detector/);
    await expect(buildRegisterProposal(makeRegisterInput({
      detector: { id: 'protected-path-change', params: {} }, runner,
    }))).rejects.toThrow(/pathRegex/);
    await expect(buildRegisterProposal(makeRegisterInput({
      detector: { id: 'test-deletion' },
      runner: fakeRunner(() => { throw new Error('git log failed'); }),
    }))).rejects.toThrow(/git log failed/);
  });
});

describe('submitRegisterProposal（防重复）', () => {
  it('同 ruleId 任意状态（含 rejected）不重复提；重复提交不触发第二次 dry-run', async () => {
    let calls = 0;
    const runner = fakeRunner(() => { calls++; return ''; });
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const input = makeRegisterInput({ runner });

    const r1 = await submitRegisterProposal(adapter, input, { postCard: true });
    expect(r1.created).not.toBeNull();
    expect(r1.created!.constraintId).toBe(RULE);
    expect(mockCreateCardMessage).toHaveBeenCalledTimes(1);
    expect(calls).toBe(1);

    const r2 = await submitRegisterProposal(adapter, input, { postCard: true });
    expect(r2).toEqual({ created: null, skipped: 'already-proposed' });
    expect(calls).toBe(1);

    await rejectProposal('constraint', r1.created!.id);
    const r3 = await submitRegisterProposal(adapter, input, { postCard: true });
    expect(r3.created).toBeNull();
    expect(r3.skipped).toBe('already-proposed');
    expect(calls).toBe(1);
  });
});

describe('renderConstraintCard（action=register）', () => {
  it('卡面含未入池现状 / 条款与出处 / 检测器映射 / dry-run 证据 / 误报类与阈值', () => {
    const { content, cardData } = renderConstraintCard(makeRegisterProposal());
    expect(content).toContain('纪律条款入池提案 cp-reg-1');
    expect(content).toContain('现状：');
    expect(content).toContain('constraints.yml 无此条款');
    expect(content).toContain('discipline-signals.yml 无此映射');
    expect(content).toContain('公开仓写入前必须脱敏自查');
    expect(content).toContain('AGENTS.md');
    expect(content).toContain('public_repo_sanitization');
    expect(content).toContain('infra-shape-in-docs');
    expect(content).toContain('窗口 30 天');
    expect(content).toContain('命中 2');
    expect(content).toContain('测试夹具假值');
    expect(content).toContain('建议阈值：3');
    expect(content).toContain('approve 只激活');
    expect(cardData.action).toBe('register');
    expect(cardData.constraintId).toBe(RULE);
  });
});

describe('approve（action=register）', () => {
  it('双文件写入 + 生效集复读验证 + git commit 留痕 trailer', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const p = makeRegisterProposal();
    await adapter.store.appendProposal(p);

    const result = await approveProposal('constraint', p.id);
    expect(result.kind).toBe('executed');

    const constraints = readConstraintsFile();
    expect(constraints).toHaveLength(1);
    expect(constraints[0]).toMatchObject({
      id: RULE,
      rule: '公开仓写入前必须脱敏自查',
      severity: 'warning',
      channel: 'discipline',
    });
    expect(constraints[0]).not.toHaveProperty('checker');
    expect(constraints[0]).not.toHaveProperty('params');

    expect(readSignalsFile().signals).toEqual([{
      detector: 'infra-shape-in-docs',
      ruleId: RULE,
      params: { sinceDays: 30 },
    }]);

    const log = execFileSync('git', ['log', '--format=%B', '-1'], { cwd: repoRoot, encoding: 'utf-8' });
    expect(log).toContain(`register discipline constraint ${RULE} (${p.id})`);
    expect(log).toContain(`Governance-Approved: ${p.id}`);
    expect((result as { data?: { committed?: boolean } }).data?.committed).toBe(true);
    expect((await getProposalStatus('constraint', p.id)).status).toBe('executed');
  });

  it('批准只激活映射，不触发检测器首次运行', async () => {
    let calls = 0;
    const runner = fakeRunner(() => { calls++; return ''; });
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const r = await submitRegisterProposal(adapter, makeRegisterInput({ runner }), { postCard: false });
    expect(calls).toBe(1); // 仅 dry-run 一次

    const result = await approveProposal('constraint', r.created!.id);
    expect(result.kind).toBe('executed');
    expect(calls).toBe(1); // approve 未再跑检测器
  });

  it('同窗口同参数：dry-run 命中数与激活后采集计数一致', async () => {
    const runner = fakeRunner(() => commitLog(
      { sha: 'aaa111bbb', date: iso(DAY), files: ['apps/api/src/x.test.ts'] },
      { sha: 'bbb222ccc', date: iso(2 * DAY), files: ['docs/readme.md'] },
      { sha: 'ccc333ddd', date: iso(31 * DAY), files: ['apps/api/src/old.test.ts'] },
    ));
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const r = await submitRegisterProposal(adapter, makeRegisterInput({ runner }), { postCard: false });
    expect(r.created!.dryRun!.hits).toBe(1);

    const result = await approveProposal('constraint', r.created!.id);
    expect(result.kind).toBe('executed');

    const config = (await loadDisciplineSignalConfig(repoRoot))!;
    expect(config.signals).toEqual([{ detector: 'test-deletion', ruleId: RULE, params: { sinceDays: 30 } }]);
    const collected = await collectDisciplineIncidents({
      repoRoot,
      config,
      disciplineRuleIds: new Set([RULE]),
      windowHours: 30 * 24,
      nowMs: NOW,
      runner,
    });
    expect(collected.entries).toHaveLength(r.created!.dryRun!.hits);
    expect(collected.entries.map(e => e.ref)).toEqual(r.created!.dryRun!.sampleRefs);
  });

  it('两处均已存在 → 幂等短路（不重写、不新增 commit）', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const first = makeRegisterProposal();
    await adapter.store.appendProposal(first);
    expect((await approveProposal('constraint', first.id)).kind).toBe('executed');
    const commitsAfterFirst = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoRoot, encoding: 'utf-8' }).trim();

    const second = makeRegisterProposal({ id: 'cp-reg-2', dryRun: { ...first.dryRun!, hits: 99 } });
    await adapter.store.appendProposal(second);
    const result = await approveProposal('constraint', second.id);
    expect(result.kind).toBe('executed');
    expect((result as { data?: { detail?: string; committed?: boolean } }).data?.detail).toContain('already registered');
    expect((result as { data?: { committed?: boolean } }).data?.committed).toBe(false);
    expect(readConstraintsFile()).toHaveLength(1);
    expect(readSignalsFile().signals).toHaveLength(1);
    const commitsAfterSecond = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoRoot, encoding: 'utf-8' }).trim();
    expect(commitsAfterSecond).toBe(commitsAfterFirst);
  });

  it('写后验证失败 → 回滚两个文件（原有内容不变）', async () => {
    const constraintsFile = path.join(repoRoot, '.harness', 'constraints.yml');
    const original = yaml.dump({
      constraints: [{ id: 'bad_no_prefix', rule: '坏条目', severity: 'warning', channel: 'discipline' }],
    });
    fs.writeFileSync(constraintsFile, original, 'utf-8');

    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const p = makeRegisterProposal();
    await adapter.store.appendProposal(p);

    const result = await approveProposal('constraint', p.id);
    expect(result.kind).toBe('failed');
    expect((result as { error?: string }).error).toMatch(/restored backup/);
    expect(fs.readFileSync(constraintsFile, 'utf-8')).toBe(original);
    expect(fs.existsSync(disciplineSignalsConfigPath(repoRoot))).toBe(false);
  });

  it('git commit 失败 → 降级 committed:false，文件仍生效', async () => {
    const noGit = path.join(tmpDir, 'no-git-repo');
    fs.mkdirSync(noGit, { recursive: true });
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const p = makeRegisterProposal({ repoRoot: noGit });
    await adapter.store.appendProposal(p);

    const result = await approveProposal('constraint', p.id);
    expect(result.kind).toBe('executed');
    expect((result as { data?: { committed?: boolean } }).data?.committed).toBe(false);
    expect(fs.existsSync(path.join(noGit, '.harness', 'constraints.yml'))).toBe(true);
  });

  it('reject → rejected 零副作用', async () => {
    const adapter = registerConstraintReviewAdapter({ fileStore, dataDir: tmpDir });
    const p = makeRegisterProposal();
    await adapter.store.appendProposal(p);

    const r = await rejectProposal('constraint', p.id);
    expect(r.ok).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, '.harness', 'constraints.yml'))).toBe(false);
    expect(fs.existsSync(disciplineSignalsConfigPath(repoRoot))).toBe(false);
    expect((await getProposalStatus('constraint', p.id)).status).toBe('rejected');
  });
});
