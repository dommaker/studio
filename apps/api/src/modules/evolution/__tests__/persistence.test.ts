/**
 * Evolution 域 persistence 回归：直接经 EvolutionProposalStore 验证序号、恢复、
 * 严格 EP 文件枚举、过滤、排序与不可变语义，不走业务 service 或旧 FileStore。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { EvolutionProposalStore } from '../persistence.js';
import { formatEvolutionId, type EvolutionProposalData } from '../persistence-types.js';

function makeProposal(id: string, seq: number, overrides: Partial<EvolutionProposalData> = {}): EvolutionProposalData {
  return {
    id,
    seq,
    targetType: 'guideline',
    targetId: 'monorepo_app_boundary',
    action: 'amend',
    constraintChange: 'retire',
    currentText: '旧文案',
    proposedText: '新文案',
    rationale: '测试理由',
    evidence: { windowHours: 24, eventCounts: { constraintTraces: 8 } },
    status: 'pending',
    source: 'test',
    createdAt: '2026-11-29T00:00:00.000Z',
    ...overrides,
  };
}

describe('EvolutionProposalStore persistence', () => {
  let tmpDir: string;
  let store: EvolutionProposalStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-persistence-'));
    store = new EvolutionProposalStore(createFileStoreCore(tmpDir));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('formats ids with at least four digits', () => {
    expect(formatEvolutionId(1)).toBe('EP-0001');
    expect(formatEvolutionId(42)).toBe('EP-0042');
    expect(formatEvolutionId(12345)).toBe('EP-12345');
  });

  it('allocates unique sequential seqs under concurrency', async () => {
    const seqs = await Promise.all(Array.from({ length: 10 }, () => store.allocateSeq()));
    expect(new Set(seqs).size).toBe(10);
    expect([...seqs].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('recovers allocation from a missing index using existing files', async () => {
    await store.create(makeProposal('EP-0007', 7));
    fs.rmSync(path.join(tmpDir, 'evolution', 'index.json'), { force: true });

    await expect(store.allocateSeq()).resolves.toBe(8);
  });

  it('recovers allocation from a corrupt index using existing files', async () => {
    await store.create(makeProposal('EP-0003', 3));
    fs.writeFileSync(path.join(tmpDir, 'evolution', 'index.json'), 'not-json{{{', 'utf8');

    await expect(store.allocateSeq()).resolves.toBe(4);
  });

  it('recovers allocation from a valid but stale index using existing files', async () => {
    await store.create(makeProposal('EP-0009', 9));
    fs.writeFileSync(path.join(tmpDir, 'evolution', 'index.json'), JSON.stringify({ nextSeq: 2 }), 'utf8');

    await expect(store.allocateSeq()).resolves.toBe(10);
  });

  it('creates and gets entries, returning null for missing or corrupt files', async () => {
    const proposal = makeProposal('EP-0001', 1, { status: 'approved', targetRepo: '/repo' });
    await store.create(proposal);
    await expect(store.get(proposal.id)).resolves.toEqual(proposal);
    await expect(store.get('EP-9999')).resolves.toBeNull();

    fs.writeFileSync(path.join(tmpDir, 'evolution', 'EP-0002.json'), '{{{corrupt', 'utf8');
    await expect(store.get('EP-0002')).resolves.toBeNull();
  });

  it('lists only strict EP-<digits>.json files, skips bad entries and sorts by seq', async () => {
    await store.create(makeProposal('EP-0002', 2));
    await store.create(makeProposal('EP-0001', 1));
    const dir = path.join(tmpDir, 'evolution');
    fs.writeFileSync(path.join(dir, 'legacy.json'), JSON.stringify(makeProposal('EP-0003', 3)), 'utf8');
    fs.writeFileSync(path.join(dir, 'EP-extra.json'), JSON.stringify(makeProposal('EP-0004', 4)), 'utf8');
    fs.writeFileSync(path.join(dir, 'EP-0005.json'), 'broken', 'utf8');
    fs.writeFileSync(path.join(dir, 'EP-0006.json'), JSON.stringify({ nope: true }), 'utf8');
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(makeProposal('EP-0000', 0)), 'utf8');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore me', 'utf8');

    expect((await store.list()).map(proposal => proposal.id)).toEqual(['EP-0001', 'EP-0002']);
  });

  it('preserves status and targetType filters', async () => {
    await store.create(makeProposal('EP-0001', 1, { status: 'pending', targetType: 'guideline' }));
    await store.create(makeProposal('EP-0002', 2, { status: 'rejected', targetType: 'guideline' }));
    await store.create(makeProposal('EP-0003', 3, { status: 'pending', targetType: 'role-preset', targetId: 'developer' }));

    expect((await store.list({ status: 'pending' })).map(proposal => proposal.id)).toEqual(['EP-0001', 'EP-0003']);
    expect((await store.list({ targetType: 'guideline' })).map(proposal => proposal.id)).toEqual(['EP-0001', 'EP-0002']);
    expect((await store.list({ status: 'pending', targetType: 'role-preset' })).map(proposal => proposal.id)).toEqual(['EP-0003']);
  });

  it('keeps id and seq immutable on update', async () => {
    await store.create(makeProposal('EP-0001', 1));

    const updated = await store.update('EP-0001', {
      status: 'applied',
      appliedAt: '2026-11-29T01:00:00.000Z',
      id: 'EP-9999',
      seq: 99,
    });

    expect(updated).toMatchObject({
      id: 'EP-0001', seq: 1, status: 'applied', appliedAt: '2026-11-29T01:00:00.000Z',
    });
    await expect(store.get('EP-0001')).resolves.toEqual(updated);
  });

  it('keeps the exact domain-specific not-found error', async () => {
    await expect(store.update('EP-9999', { status: 'rejected' }))
      .rejects.toThrow('Evolution proposal not found: EP-9999');
  });
});
