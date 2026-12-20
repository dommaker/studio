/**
 * Requirements 域 persistence 回归：从 shared FileStore 机械迁移的序号、恢复、
 * 枚举、过滤与不可变语义。直接经 RequirementStore 公开 seam 验证，不走业务 service。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { RequirementStore } from '../persistence.js';
import { formatRequirementId, type RequirementData } from '../persistence-types.js';

function makeRequirement(id: string, seq: number, overrides: Partial<RequirementData> = {}): RequirementData {
  return {
    id,
    seq,
    title: `需求 ${id}`,
    status: 'open',
    channelId: null,
    createdAt: '2026-11-29T00:00:00.000Z',
    createdBy: 'test',
    ...overrides,
  };
}

describe('RequirementStore persistence', () => {
  let tmpDir: string;
  let store: RequirementStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'requirement-persistence-'));
    store = new RequirementStore(createFileStoreCore(tmpDir));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('formats ids with at least four digits', () => {
    expect(formatRequirementId(1)).toBe('REQ-0001');
    expect(formatRequirementId(42)).toBe('REQ-0042');
    expect(formatRequirementId(12345)).toBe('REQ-12345');
  });

  it('allocates unique sequential seqs under concurrency', async () => {
    const seqs = await Promise.all(Array.from({ length: 10 }, () => store.allocateSeq()));
    expect(new Set(seqs).size).toBe(10);
    expect([...seqs].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('recovers allocation from a missing index using existing files', async () => {
    await store.create(makeRequirement('REQ-0007', 7));
    fs.rmSync(path.join(tmpDir, 'requirements', 'index.json'), { force: true });

    await expect(store.allocateSeq()).resolves.toBe(8);
  });

  it('recovers allocation from a corrupt index using existing files', async () => {
    await store.create(makeRequirement('REQ-0003', 3));
    fs.writeFileSync(path.join(tmpDir, 'requirements', 'index.json'), 'not-json{{{', 'utf8');

    await expect(store.allocateSeq()).resolves.toBe(4);
  });

  it('recovers allocation from a stale index using existing files', async () => {
    await store.create(makeRequirement('REQ-0009', 9));
    fs.writeFileSync(path.join(tmpDir, 'requirements', 'index.json'), JSON.stringify({ nextSeq: 2 }), 'utf8');

    await expect(store.allocateSeq()).resolves.toBe(10);
  });

  it('creates and gets entries, returning null for missing or corrupt files', async () => {
    const requirement = makeRequirement('REQ-0001', 1, { status: 'in-progress', channelId: 'ch-1' });
    await store.create(requirement);
    await expect(store.get(requirement.id)).resolves.toEqual(requirement);
    await expect(store.get('REQ-9999')).resolves.toBeNull();

    fs.writeFileSync(path.join(tmpDir, 'requirements', 'REQ-0002.json'), '{{{corrupt', 'utf8');
    await expect(store.get('REQ-0002')).resolves.toBeNull();
  });

  it('lists any valid *.json except index.json, skips bad entries and sorts by seq', async () => {
    await store.create(makeRequirement('REQ-0002', 2));
    await store.create(makeRequirement('REQ-0001', 1));
    const dir = path.join(tmpDir, 'requirements');
    fs.writeFileSync(path.join(dir, 'legacy.json'), JSON.stringify(makeRequirement('REQ-0003', 3)), 'utf8');
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(makeRequirement('REQ-0000', 0)), 'utf8');
    fs.writeFileSync(path.join(dir, 'REQ-0004.json'), 'broken', 'utf8');
    fs.writeFileSync(path.join(dir, 'REQ-0005.json'), JSON.stringify({ nope: true }), 'utf8');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore me', 'utf8');

    expect((await store.list()).map(requirement => requirement.id)).toEqual(['REQ-0001', 'REQ-0002', 'REQ-0003']);
  });

  it('preserves status and channelId filters', async () => {
    await store.create(makeRequirement('REQ-0001', 1, { status: 'open', channelId: 'ch-1' }));
    await store.create(makeRequirement('REQ-0002', 2, { status: 'done', channelId: 'ch-1' }));
    await store.create(makeRequirement('REQ-0003', 3, { status: 'open', channelId: 'ch-2' }));

    expect((await store.list({ status: 'open' })).map(requirement => requirement.id)).toEqual(['REQ-0001', 'REQ-0003']);
    expect((await store.list({ channelId: 'ch-1' })).map(requirement => requirement.id)).toEqual(['REQ-0001', 'REQ-0002']);
    expect((await store.list({ status: 'open', channelId: 'ch-2' })).map(requirement => requirement.id)).toEqual(['REQ-0003']);
  });

  it('keeps id and seq immutable on update', async () => {
    await store.create(makeRequirement('REQ-0001', 1));

    const updated = await store.update('REQ-0001', {
      status: 'done',
      title: '新标题',
      docs: ['docs/a.md'],
      id: 'REQ-9999',
      seq: 99,
    });

    expect(updated).toMatchObject({
      id: 'REQ-0001', seq: 1, status: 'done', title: '新标题', docs: ['docs/a.md'],
    });
    await expect(store.get('REQ-0001')).resolves.toEqual(updated);
  });

  it('keeps the domain-specific not-found error', async () => {
    await expect(store.update('REQ-9999', { status: 'done' })).rejects.toThrow('Requirement not found: REQ-9999');
  });
});
