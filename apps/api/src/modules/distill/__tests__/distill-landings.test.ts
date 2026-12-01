/**
 * distill-landings (#145) — 蒸馏产物分类落地分流测试
 *
 * 覆盖（对应 #145 AC；constraint 桶 #625 退出后产物按未知类型回落）：
 *   - normalize 类型解析：skill/preference/execution-knowledge 直通；
 *     缺类型 / 未知类型（含 constraint）→ 回落 knowledge（#143 行为）
 *   - skill 类 → skills 库提案（skillStore draft + 正本 submitSkillProposal，sourceReferences 指针）
 *   - preference/execution-knowledge 类 → 角色记忆草稿（studio 系统角色，sourceRefs 指针）+ memory_proposal 卡
 *   - 落地通道抛错 / 未接线 → 回落知识条目，产物不丢、原料照归档
 *
 * mock 点：getSystemExecutor（LLM seam）+ channelMessageService + submitMemoryProposal（#353 正本发卡接缝）
 * + submitSkillProposal（#354 正本发卡接缝）+ skillStore（路径固定 ~/.studio，不可触真实数据区）；
 * 角色记忆走真实实现（tmpdir 重定向）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileStore, eventBus } from '@dommaker/studio-shared';
import { getAgentStore, getChannelConfigStore, initStore } from '../../../core/store.js';
import { FileKnowledgeStore, type KnowledgeEntry } from '@dommaker/harness';

const {
  mockRunJson,
  mockCreateCardMessage,
  mockSubmitMemory,
  mockSkillCreate,
  mockSkillList,
  mockSubmitSkill,
  mockRepostSkill,
} = vi.hoisted(() => ({
  mockRunJson: vi.fn(),
  mockCreateCardMessage: vi.fn(),
  mockSubmitMemory: vi.fn(),
  mockSkillCreate: vi.fn(),
  mockSkillList: vi.fn().mockReturnValue([]),
  mockSubmitSkill: vi.fn(),
  mockRepostSkill: vi.fn(),
}));

vi.mock('../../agents/system-executor.js', () => ({
  getSystemExecutor: () => ({ runJson: mockRunJson }),
}));

// #353：memory 落地经 review-adapter.submitMemoryProposal（正本发卡；其行为级测试在 role-memory/review-adapter.test.ts）。
// mock 实现保留「条目落 draft.jsonl」写盘副作用（真实 roleMemoryStore），剔除发卡。
vi.mock('../../role-memory/review-adapter.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return { ...actual, submitMemoryProposal: mockSubmitMemory };
});

// #354：skill 落地经 skills/review-adapter.submitSkillProposal（正本发卡；其行为级测试在 skills/review-adapter.test.ts，
// 含 skill_review_request 卡文案/cardData 断言——本文件不再重复断言卡片）。
vi.mock('../../skills/review-adapter.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return { ...actual, submitSkillProposal: mockSubmitSkill, repostSkillProposal: mockRepostSkill };
});

vi.mock('../../skills/skill-store.js', () => ({
  skillStore: { create: mockSkillCreate, list: mockSkillList },
}));

import {
  DistillService,
  normalizeDistillProducts,
  type DistillProposal,
} from '../distill-service.js';
import { approveProposal } from '../../review-proposal/service.js';
import { getReviewProposalAdapter } from '../../review-proposal/registry.js';
import { registerChannelCardPoster } from '../../review-proposal/card.js';

// #351：approve 走 review-proposal 正本生命周期（adapter 由 DistillService 构造注册）
const approve = (id: string) => approveProposal('distill', id);
const distillStore = () => getReviewProposalAdapter<DistillProposal>('distill')!.store;
import { createSkillLanding, createMemoryLanding } from '../distill-landings.js';
import { registerSkillReviewAdapter } from '../../skills/review-adapter.js';
import { registerMemoryReviewAdapter } from '../../role-memory/review-adapter.js';
import { roleMemoryRoot, roleMemoryStore } from '../../role-memory/role-memory.js';

let tmpDir: string;
let fileStore: FileStore;
let store: FileKnowledgeStore;
let dataDir: string;
let eventsFile: string;
let service: DistillService;
let companiesDir: string;
/** 本用例创建的角色记忆目录（tmpdir 重定向根下的 per-role 目录，外科式清理） */
const createdRoleIds: string[] = [];

let oreSeq = 0;
function seedOre(over: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  oreSeq += 1;
  const now = new Date().toISOString();
  const entry: KnowledgeEntry = {
    id: over.id ?? `ore-${oreSeq}`,
    type: 'guideline',
    title: `[Session Fix] ore ${oreSeq}`,
    content: `Commit: abc${oreSeq}\nMessage: fix something\nFiles: a.ts`,
    maturity: 'active',
    layer: 'project',
    created: now,
    lastReferenced: now,
    contributors: ['session-summary'],
    projects: [],
    tags: ['session-summary'],
    applicablePhases: [],
    sourceReferences: [],
    referencedBy: [],
    executionResults: [],
    consumptionMode: 'signal',
    origin: 'agent',
    ...over,
  };
  store.save(entry);
  return entry;
}

/** 造矿石 → 门槛 → 发卡，返回 pending 提案 */
async function propose(oreCount = 3): Promise<DistillProposal & { status: string }> {
  for (let i = 0; i < oreCount; i++) seedOre();
  await service.maybePropose({ workUnitId: 'wu-1' });
  const proposals = await distillStore().listProposals();
  expect(proposals).toHaveLength(1);
  expect(proposals[0].status).toBe('pending');
  return proposals[0];
}

function knowledgeProducts(): KnowledgeEntry[] {
  return store.list().filter(e => e.tags.includes('distilled'));
}

beforeEach(async () => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-landings-'));
  dataDir = path.join(tmpDir, 'distill');
  eventsFile = path.join(tmpDir, 'studio-events.jsonl');
  companiesDir = path.join(tmpDir, 'companies');
  fs.mkdirSync(companiesDir, { recursive: true });
  fs.writeFileSync(path.join(companiesDir, 'c1.json'), JSON.stringify({ id: 'c1', name: 'Default' }));
  fileStore = initStore(tmpDir);
  store = new FileKnowledgeStore({ baseDir: path.join(tmpDir, 'knowledge') });
  registerSkillReviewAdapter({ fileStore, dataDir: path.join(tmpDir, 'skill-review') });
  const now = new Date().toISOString();
  await getChannelConfigStore().create({
    id: 'ch-system', name: '#系统', type: 'system',
     defaultPath: null, discordChannelId: null, discordWebhookUrl: null,
    members: '[]', createdAt: now, updatedAt: now,
  });
  service = new DistillService({ store, fileStore, dataDir, eventsFile });
  mockCreateCardMessage.mockResolvedValue({ id: 'msg-1' });
  // Phase 5 SCC 第一刀 #3：发卡经装配注入的 ChannelCardPoster（原 channels mock 已死）
  registerChannelCardPoster((post) =>
    mockCreateCardMessage(post.channelId, post.author, post.content, post.cardType, post.cardData),
  );
  mockSubmitMemory.mockImplementation(async (roleId: string, inputs: Array<Record<string, unknown>>) => {
    const out = [];
    for (const input of inputs) out.push(await roleMemoryStore.appendDraft(roleId, input as never));
    return out;
  });
  mockSkillCreate.mockReturnValue({ id: 'skill-1' });
  mockSubmitSkill.mockResolvedValue({ proposalId: 'sp-1', posted: true });
  mockRepostSkill.mockResolvedValue({ posted: true });
});

afterEach(() => {
  eventBus.unsubscribeAll?.('workunit.status_changed');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  for (const roleId of createdRoleIds.splice(0)) {
    fs.rmSync(path.join(roleMemoryRoot(), roleId), { recursive: true, force: true });
  }
});

describe('normalizeDistillProducts 类型解析', () => {
  it('三类合法 type 直通', () => {
    const out = normalizeDistillProducts({
      products: [
        { type: 'skill', title: 's', content: 'c', tags: [] },
        { type: 'preference', title: 'p', content: 'c', tags: [] },
        { type: 'execution-knowledge', title: 'e', content: 'c', tags: [] },
      ],
    });
    expect(out.map(p => p.type)).toEqual(['skill', 'preference', 'execution-knowledge']);
  });

  it('缺 type / 未知 type → 回落 knowledge', () => {
    const out = normalizeDistillProducts({
      products: [
        { title: 'no-type', content: 'c', tags: [] },
        { type: 'wat', title: 'bad-type', content: 'c', tags: [] },
      ],
    });
    expect(out.map(p => p.type)).toEqual(['knowledge', 'knowledge']);
  });

  it('constraint 类型（含历史 change 字段）→ 按未知类型回落 knowledge（#625 桶退出）', () => {
    const out = normalizeDistillProducts({
      products: [
        { type: 'constraint', title: 'a', content: 'c', tags: [] },
        {
          type: 'constraint', title: 'b', content: 'c', tags: [],
          change: { action: 'retire', constraintId: 'old-rule' },
        },
      ],
    });
    expect(out.map(p => p.type)).toEqual(['knowledge', 'knowledge']);
  });
});

describe('分类路由（注入 fake landings）', () => {
  it('skill 产物走 skill 通道：sourceReferences 指针 + 原料归档 + 运行记录分布', async () => {
    const skillLanding = vi.fn().mockResolvedValue('sp-1');
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: skillLanding },
    });
    const proposal = await propose();
    const materialIds = proposal.materialIds;

    mockRunJson.mockResolvedValue({
      products: [{ type: 'skill', title: 'TDD 接缝模式', content: '过程性知识正文', tags: ['tdd'] }],
    });
    const result = await approve(proposal.id);
    expect(result.kind).toBe('executed');

    // 通道调用：产物 + 原料指针
    expect(skillLanding).toHaveBeenCalledTimes(1);
    const [product, ctx] = skillLanding.mock.calls[0];
    expect(product.type).toBe('skill');
    expect(ctx.materialIds.sort()).toEqual(materialIds.slice().sort());
    expect(ctx.proposalId).toBe(proposal.id);

    // 不落知识条目；原料归档；运行记录带分布
    expect(knowledgeProducts()).toHaveLength(0);
    for (const id of materialIds) expect(store.get(id)?.maturity).toBe('archived');
    const runs = await service.listRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].landings?.skill).toEqual(['sp-1']);
    expect(runs[0].productIds).toContain('sp-1');
  });

  it('混合产物：skill + preference + 无类型各一 → 三路各得其所，lastConsumedAt 推进', async () => {
    const skillLanding = vi.fn().mockResolvedValue('sp-1');
    const memoryLanding = vi.fn().mockResolvedValue('draft-1');
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: skillLanding, memory: memoryLanding },
    });
    const proposal = await propose();

    mockRunJson.mockResolvedValue({
      products: [
        { type: 'skill', title: 's', content: 'c', tags: [] },
        { type: 'preference', title: 'p', content: 'c', tags: [] },
        { title: 'k', content: 'c', tags: [] },
      ],
    });
    const result = await approve(proposal.id);
    expect(result.kind).toBe('executed');
    expect(memoryLanding).toHaveBeenCalledTimes(1);
    expect(knowledgeProducts()).toHaveLength(1);

    const runs = await service.listRuns();
    expect(runs[0].landings).toEqual({ knowledge: [knowledgeProducts()[0].id], skill: ['sp-1'], memory: ['draft-1'] });
    // productIds 含全部落地产物 id → 消费基线推进（下轮不重复提案本批原料）
    expect(runs[0].productIds).toHaveLength(3);
  });

  it('落地通道不可用（返回 null）→ 回落知识条目，产物不丢、原料照归档', async () => {
    const skillLanding = vi.fn().mockResolvedValue(null);
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: skillLanding },
    });
    const proposal = await propose();

    mockRunJson.mockResolvedValue({
      products: [{ type: 'skill', title: 's', content: 'c', tags: [] }],
    });
    const result = await approve(proposal.id);
    expect(result.kind).toBe('executed');

    const products = knowledgeProducts();
    expect(products).toHaveLength(1);
    expect(products[0].title).toBe('s');
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('archived');
  });
});

describe('产物恢复清单与 durable 后归档', () => {
  it('落地存储异常 → 保留 pending 清单并 retry-after；重试不重跑模型，durable 后才归档', async () => {
    const skillLanding = vi.fn()
      .mockRejectedValueOnce(new Error('skill store temporarily unavailable'))
      .mockResolvedValueOnce('sp-1');
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: skillLanding }, retryDelayMs: 60_000,
    });
    const proposal = await propose();
    mockRunJson.mockResolvedValue({
      products: [{ type: 'skill', title: 's', content: 'c', tags: ['t'] }],
    });

    expect((await approve(proposal.id)).kind).toBe('skipped');
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('active');
    expect(knowledgeProducts()).toHaveLength(0);
    const retrying = (await service.listRuns())[0];
    expect(retrying.outcome).toBe('retry-after');
    expect(retrying.products).toHaveLength(1);
    expect(retrying.products?.[0]).toMatchObject({ type: 'skill', title: 's', status: 'pending' });

    expect((await approve(proposal.id)).kind).toBe('executed');
    expect(mockRunJson).toHaveBeenCalledTimes(1);
    expect(skillLanding).toHaveBeenCalledTimes(2);
    const succeeded = (await service.listRuns())[0];
    expect(succeeded).toMatchObject({ id: retrying.id, outcome: 'succeeded', attempts: 2 });
    expect(succeeded.products?.[0]).toMatchObject({ id: retrying.products?.[0].id, status: 'durable', landingId: 'sp-1' });
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('archived');
  });

  it('恢复认养已 durable 的 skill，不重复落地；补齐 knowledge 后才归档并完成提案', async () => {
    const skillLanding = vi.fn().mockResolvedValue('sp-existing');
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: skillLanding }, retryDelayMs: 60_000,
    });
    const proposal = await propose();
    mockRunJson.mockResolvedValue({
      products: [
        { type: 'skill', title: 's', content: 'c', tags: [] },
        { title: 'k', content: 'c', tags: [] },
      ],
    });
    const save = vi.spyOn(store, 'save');
    const originalSave = save.getMockImplementation()!;
    save.mockImplementation(entry => {
      if (entry.tags.includes('distilled') && entry.title === 'k' && save.mock.calls.filter(([e]) => e.title === 'k').length === 1) {
        throw new Error('knowledge store temporarily unavailable');
      }
      return originalSave(entry);
    });

    expect((await approve(proposal.id)).kind).toBe('skipped');
    expect(skillLanding).toHaveBeenCalledTimes(1);
    expect(knowledgeProducts()).toHaveLength(0);
    const retrying = (await service.listRuns())[0];
    expect(retrying.products?.map(p => [p.title, p.status])).toEqual([['s', 'durable'], ['k', 'pending']]);
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('active');

    save.mockRestore();
    // 模拟进程在 running 期间崩溃：启动恢复应立即认养，而非等待 retry-after 定时器。
    await fileStore.appendJsonl(path.join(dataDir, 'runs.jsonl'), {
      ...retrying, outcome: 'running', nextAttemptAt: undefined,
    });
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: skillLanding }, retryDelayMs: 60_000,
    });
    await service.recoverPendingRuns();

    expect(mockRunJson).toHaveBeenCalledTimes(1);
    expect(skillLanding).toHaveBeenCalledTimes(1);
    expect(knowledgeProducts()).toHaveLength(1);
    expect((await service.listRuns())[0].outcome).toBe('succeeded');
    expect((await distillStore().getProposal(proposal.id))?.status).toBe('executed');
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('archived');
  });

  it('card-failed 落地结果不算 durable；恢复携带已有 landingId 重发卡而非归档', async () => {
    const skillLanding = vi.fn()
      .mockResolvedValueOnce({ id: 'sp-card', durable: false })
      .mockResolvedValueOnce({ id: 'sp-card', durable: true });
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: skillLanding }, retryDelayMs: 60_000,
    });
    const proposal = await propose();
    mockRunJson.mockResolvedValue({ products: [{ type: 'skill', title: 's', content: 'c', tags: [] }] });

    expect((await approve(proposal.id)).kind).toBe('skipped');
    expect((await service.listRuns())[0].products?.[0]).toMatchObject({ status: 'pending', landingId: 'sp-card' });
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('active');

    expect((await approve(proposal.id)).kind).toBe('executed');
    expect(skillLanding.mock.calls[1][1]).toMatchObject({ landingId: 'sp-card', recovery: true });
    expect(mockRunJson).toHaveBeenCalledTimes(1);
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('archived');
  });
});

describe('landing 落账前崩溃的认养', () => {
  it('recovery 没有 landingId 时按 productId 找到原 Skill/提案，不重复创建；executed 同样 durable', async () => {
    const adapter = registerSkillReviewAdapter({ fileStore, dataDir: path.join(tmpDir, 'skill-review') });
    mockSkillList.mockReturnValue([{ id: 'skill-1', metadata: JSON.stringify({ distillProductId: 'product-1' }) }]);
    await adapter.store.appendProposal({
      id: 'sp-existing', createdAt: new Date().toISOString(), skillId: 'skill-1',
      name: 's', description: 'c', proposedBy: 'distill',
    });
    mockRepostSkill.mockResolvedValue({ posted: true });
    const landing = createSkillLanding({ fileStore, companiesDir });
    const product = { id: 'product-1', type: 'skill' as const, title: 's', content: 'c', tags: [], status: 'pending' as const };
    const ctx = { materialIds: [], proposalId: 'dp', runId: 'dr', productId: 'product-1', recovery: true };

    await expect(landing(product, ctx)).resolves.toEqual({ id: 'sp-existing', durable: true });
    expect(mockSkillCreate).not.toHaveBeenCalled();
    expect(mockSubmitSkill).not.toHaveBeenCalled();
    expect(mockRepostSkill).toHaveBeenCalledWith('sp-existing');

    await adapter.store.appendStatus('sp-existing', 'executed');
    await expect(landing(product, ctx)).resolves.toEqual({ id: 'sp-existing', durable: true });
    expect(mockRepostSkill).toHaveBeenCalledTimes(1);
  });

  it('memory rejected 不是可恢复发布状态，不能判 durable', async () => {
    const roleId = 'role-rejected';
    createdRoleIds.push(roleId);
    const adapter = registerMemoryReviewAdapter({ fileStore });
    await roleMemoryStore.appendDraft(roleId, {
      id: 'memory-1', kind: 'preference', title: 'p', content: 'c', review: 'manual',
    });
    await adapter.store.appendStatus('memory-1', 'rejected');
    const landing = createMemoryLanding({ fileStore });

    await expect(landing(
      { id: 'memory-1', type: 'preference', title: 'p', content: 'c', tags: [], status: 'pending' },
      { materialIds: [], proposalId: 'dp', runId: 'dr', productId: 'memory-1', landingId: 'memory-1', recovery: true },
    )).resolves.toEqual({ id: 'memory-1', durable: false });
  });
});

describe('constraint 桶退出后的回落（#625）', () => {
  it('constraint 类产物 → 回落知识条目，产物不丢、原料照归档', async () => {
    const proposal = await propose();

    mockRunJson.mockResolvedValue({
      products: [{
        type: 'constraint', title: '禁止跳级推理', content: '数字异常先验证含义再定根因', tags: ['debug'],
        change: { action: 'retire', constraintId: 'old-rule' },
      }],
    });
    const result = await approve(proposal.id);
    expect(result.kind).toBe('executed');

    const products = knowledgeProducts();
    expect(products).toHaveLength(1);
    expect(products[0].title).toBe('禁止跳级推理');
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('archived');
    const runs = await service.listRuns();
    expect(runs[0].landings?.knowledge).toEqual([products[0].id]);
  });
});

describe('memory 通道（真实 roleMemoryStore + mock 发卡）', () => {
  it('preference 产物 → studio 系统角色记忆草稿（sourceRefs 指针）+ memory_proposal 卡', async () => {
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { memory: createMemoryLanding({ fileStore }) },
    });
    const proposal = await propose();

    mockRunJson.mockResolvedValue({
      products: [{ type: 'preference', title: '回复用电报风', content: '砍掉废话', tags: ['style'] }],
    });
    const result = await approve(proposal.id);
    expect(result.kind).toBe('executed');
    expect(knowledgeProducts()).toHaveLength(0);

    // studio 系统角色 = 唯一 profile
    const profiles = await getAgentStore().listProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0].name).toBe('studio');
    createdRoleIds.push(profiles[0].id);

    const drafts = await roleMemoryStore.readDraft(profiles[0].id);
    expect(drafts).toHaveLength(1);
    expect(drafts[0].kind).toBe('preference');
    expect(drafts[0].title).toBe('回复用电报风');
    expect(drafts[0].review).toBe('manual');
    expect(drafts[0].sourceRefs?.sort()).toEqual(proposal.materialIds.slice().sort());

    // memory 落地经正本 submit（#353）：系统角色 + 条目入参 + source
    expect(mockSubmitMemory).toHaveBeenCalledTimes(1);
    const [submitRoleId, inputs, ctx] = mockSubmitMemory.mock.calls[0];
    expect(submitRoleId).toBe(profiles[0].id);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ kind: 'preference', title: '回复用电报风', review: 'manual' });
    expect(ctx.source).toBe('distill');
  });

  it('memory 发卡失败不归档；恢复重发原草稿卡，不重复写 draft', async () => {
    mockSubmitMemory.mockImplementation(async (roleId: string, inputs: Array<Record<string, unknown>>) => {
      const { registerMemoryReviewAdapter } = await import('../../role-memory/review-adapter.js');
      const adapter = registerMemoryReviewAdapter({ fileStore });
      const out = [];
      for (const input of inputs) {
        const entry = await roleMemoryStore.appendDraft(roleId, input as never);
        await adapter.store.appendStatus(entry.id, 'card-failed');
        out.push(entry);
      }
      return out;
    });
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { memory: createMemoryLanding({ fileStore }) }, retryDelayMs: 60_000,
    });
    const proposal = await propose();
    mockRunJson.mockResolvedValue({
      products: [{ type: 'preference', title: 'p', content: 'c', tags: [] }],
    });

    expect((await approve(proposal.id)).kind).toBe('skipped');
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('active');
    const profiles = await getAgentStore().listProfiles();
    createdRoleIds.push(profiles[0].id);
    expect(await roleMemoryStore.readDraft(profiles[0].id)).toHaveLength(0); // card-failed 是待恢复，不是可审 pending

    expect((await approve(proposal.id)).kind).toBe('executed');
    expect(mockSubmitMemory).toHaveBeenCalledTimes(1);
    expect(await roleMemoryStore.readDraft(profiles[0].id)).toHaveLength(1);
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('archived');
  });
});

describe('skill 通道（真实 createSkillLanding + mock store）', () => {
  it('skill 产物 → skillStore draft（metadata 带原料指针）+ 正本 submitSkillProposal（#354）', async () => {
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: createSkillLanding({ fileStore, companiesDir }) },
    });
    const proposal = await propose();

    mockRunJson.mockResolvedValue({
      products: [{ type: 'skill', title: '迁移执行法', content: 'Round 分解 → 转换 → 验证', tags: ['migration'] }],
    });
    const result = await approve(proposal.id);
    expect(result.kind).toBe('executed');

    expect(mockSkillCreate).toHaveBeenCalledTimes(1);
    const skillInput = mockSkillCreate.mock.calls[0][0];
    expect(skillInput.companyId).toBe('c1');
    expect(skillInput.status).toBe('draft');
    expect(skillInput.source).toBe('distill');
    const meta = JSON.parse(skillInput.metadata);
    expect(meta.sourceReferences.sort()).toEqual(proposal.materialIds.slice().sort());

    // #354：提案存取/发卡归 review-proposal 正本——本用例断言 submit 入参，
    // skill_review_request 卡文案/cardData 的行为断言在 skills/__tests__/review-adapter.test.ts
    expect(mockSubmitSkill).toHaveBeenCalledTimes(1);
    const submitInput = mockSubmitSkill.mock.calls[0][0];
    expect(submitInput.skillId).toBe('skill-1');
    expect(submitInput.name).toBe('迁移执行法');
    expect(submitInput.description).toBe('Round 分解 → 转换 → 验证');
    expect(submitInput.proposedBy).toBe('distill');
    expect(submitInput.sourceGoalIds.sort()).toEqual(proposal.materialIds.slice().sort());
  });

  it('skill 发卡失败不归档；恢复复用 proposalId 重发卡，不重复建 draft/提案', async () => {
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: createSkillLanding({ fileStore, companiesDir }) }, retryDelayMs: 60_000,
    });
    const proposal = await propose();
    mockRunJson.mockResolvedValue({ products: [{ type: 'skill', title: 's', content: 'c', tags: [] }] });
    mockSubmitSkill.mockImplementationOnce(async input => {
      const adapter = registerSkillReviewAdapter({ fileStore, dataDir: path.join(tmpDir, 'skill-review') });
      await adapter.store.appendProposal({ ...input, id: 'sp-card', createdAt: new Date().toISOString() });
      await adapter.store.appendStatus('sp-card', 'card-failed');
      return { proposalId: 'sp-card', posted: false };
    });

    expect((await approve(proposal.id)).kind).toBe('skipped');
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('active');

    expect((await approve(proposal.id)).kind).toBe('executed');
    expect(mockSkillCreate).toHaveBeenCalledTimes(1);
    expect(mockSubmitSkill).toHaveBeenCalledTimes(1);
    expect(mockRepostSkill).toHaveBeenCalledWith('sp-card');
    for (const id of proposal.materialIds) expect(store.get(id)?.maturity).toBe('archived');
  });

  it('无可用公司 → 通道返回 null → 回落知识条目', async () => {
    fs.rmSync(companiesDir, { recursive: true, force: true });
    fs.mkdirSync(companiesDir, { recursive: true });
    service = new DistillService({
      store, fileStore, dataDir, eventsFile,
      landings: { skill: createSkillLanding({ fileStore, companiesDir }) },
    });
    const proposal = await propose();

    mockRunJson.mockResolvedValue({
      products: [{ type: 'skill', title: 's', content: 'c', tags: [] }],
    });
    const result = await approve(proposal.id);
    expect(result.kind).toBe('executed');
    expect(mockSkillCreate).not.toHaveBeenCalled();
    expect(knowledgeProducts()).toHaveLength(1);
  });
});
