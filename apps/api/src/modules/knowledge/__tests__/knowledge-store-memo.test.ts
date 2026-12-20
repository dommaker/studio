/**
 * MtimeMemoKnowledgeStore 测试（#343：知识库存储栈过缓存 seam 决策树）
 *
 * 语义基线：包装后对外行为 = 底层 FileKnowledgeStore 逐字节等价，
 * 差异只有性能（同 manifest generation 重复读不重扫磁盘）。正确性锚点：
 * - 单点 index.json generation 校验 → 跨进程外部写（另一个 store 实例模拟）必被看见，
 *   稳态多次/多类读取只做 O(1) manifest stat，不做 readdir/逐条目 stat
 * - 本进程写穿透（save/update/delete/rebuildIndex 后立即可读新值）
 * - 返回对象按次深克隆（调用方变更不得污染 memo，保持底层 store 每次
 *   返回全新对象的既有语义——recordOutcome 等调用方会原地改嵌套数组）
 * - readEntriesFromDisk / snapshot / getSurvivalRate 直通（显式磁盘核对路径不缓存）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileKnowledgeStore } from '@dommaker/harness';
import type { KnowledgeEntry } from '@dommaker/harness';
import { setReadMetricsSink } from '@dommaker/studio-shared/read-metrics';
import { MtimeMemoKnowledgeStore } from '../knowledge-store-memo.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: vi.fn(actual.readdirSync),
    statSync: vi.fn(actual.statSync),
  };
});

function makeEntry(over: Partial<KnowledgeEntry> & { id: string }): KnowledgeEntry {
  return {
    type: 'guideline',
    title: `t-${over.id}`,
    content: `c-${over.id}`,
    maturity: 'active',
    layer: 'project',
    created: '2026-08-28T00:00:00.000Z',
    lastReferenced: '',
    contributors: [],
    projects: [],
    tags: ['seed'],
    applicablePhases: [],
    sourceReferences: [],
    referencedBy: [],
    consumptionMode: 'reference',
    origin: 'agent',
    ...over,
  } as KnowledgeEntry;
}

describe('MtimeMemoKnowledgeStore', () => {
  let dir: string;
  let raw: FileKnowledgeStore;
  let store: MtimeMemoKnowledgeStore;
  /** 模拟另一个进程：同一目录上的独立 store 实例 */
  let other: FileKnowledgeStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-memo-'));
    raw = new FileKnowledgeStore({ baseDir: dir });
    raw.save(makeEntry({ id: 'kb1' }));
    raw.save(makeEntry({ id: 'kb2', tags: ['seed', 'extra'] }));
    raw.save(makeEntry({ id: 'kb3', maturity: 'archived' }));
    other = new FileKnowledgeStore({ baseDir: dir });
    store = new MtimeMemoKnowledgeStore(raw);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    setReadMetricsSink(null);
  });

  it('passes getBaseDir through', () => {
    expect(store.getBaseDir()).toBe(raw.getBaseDir());
  });

  it('repeated list with the same filter does not rescan the underlying store', () => {
    const spy = vi.spyOn(raw, 'list');
    const first = store.list({});
    expect(first.map(e => e.id).sort()).toEqual(['kb1', 'kb2']);
    const second = store.list({});
    expect(second.map(e => e.id)).toEqual(first.map(e => e.id));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('distinct filters are memoized independently', () => {
    const spy = vi.spyOn(raw, 'list');
    store.list({ tags: ['seed'] });
    store.list({ tags: ['seed', 'extra'] });
    store.list({ tags: ['seed'] });
    store.list({ tags: ['seed', 'extra'] });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('steady-state reads validate only the manifest generation, independent of entry count', () => {
    for (let i = 0; i < 40; i++) raw.save(makeEntry({ id: `bulk-${i}` }));
    store.list({});
    store.list({ tags: ['seed'] });
    store.get('kb1');
    store.readIndex();

    const readdir = vi.mocked(fs.readdirSync);
    const stat = vi.mocked(fs.statSync);
    readdir.mockClear();
    stat.mockClear();
    for (let round = 0; round < 3; round++) {
      store.list({});
      store.list({ tags: ['seed'] });
      store.get('kb1');
      store.readIndex();
    }

    expect(readdir).not.toHaveBeenCalled();
    expect(stat).toHaveBeenCalledTimes(12);
    expect(stat.mock.calls.every(([file]) => file === path.join(dir, 'index.json'))).toBe(true);
  });

  it('sees external cross-process writes via manifest generation', () => {
    store.list({});
    other.update('kb1', { content: 'changed-external-longer-content' });
    const fresh = store.list({});
    expect(fresh.find(e => e.id === 'kb1')?.content).toBe('changed-external-longer-content');
  });

  it('sees externally added entries', () => {
    store.list({});
    other.save(makeEntry({ id: 'kb4' }));
    const ids = store.list({}).map(e => e.id);
    expect(ids).toContain('kb4');
  });

  it('sees externally deleted entries', () => {
    store.list({});
    expect(other.delete('kb2')).toBe(true);
    const ids = store.list({}).map(e => e.id);
    expect(ids).not.toContain('kb2');
  });

  it('write-through: save is immediately visible and busts the memo once', () => {
    const spy = vi.spyOn(raw, 'list');
    store.list({});
    store.save(makeEntry({ id: 'kb1', content: 'saved-through-wrapper' }));
    const fresh = store.list({});
    expect(fresh.find(e => e.id === 'kb1')?.content).toBe('saved-through-wrapper');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('write-through: update and delete are immediately visible', () => {
    store.update('kb1', { title: 'updated-title' });
    expect(store.get('kb1')?.title).toBe('updated-title');

    store.delete('kb2');
    expect(store.get('kb2')).toBeUndefined();
    expect(store.list({}).map(e => e.id)).not.toContain('kb2');
  });

  it('write-through: saveAll batch is immediately visible and busts the memo once', () => {
    const spy = vi.spyOn(raw, 'list');
    store.list({});
    store.saveAll([makeEntry({ id: 'kb10' }), makeEntry({ id: 'kb11' })]);
    const ids = store.list({}).map(e => e.id);
    expect(ids).toContain('kb10');
    expect(ids).toContain('kb11');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('write-through: applyAll (harness#134) patches entries and busts the memo', () => {
    const spy = vi.spyOn(raw, 'list');
    store.list({});
    store.applyAll([{ id: 'kb1', partial: { title: 'patched-title' } }]);
    const fresh = store.list({}); // 写后首读 = memo 已失效重扫，非旧值
    expect(fresh.find(e => e.id === 'kb1')?.title).toBe('patched-title');
    expect(spy).toHaveBeenCalledTimes(2);
    // 不存在的 id 被底层跳过，不抛错
    expect(() => store.applyAll([{ id: 'kb-missing', partial: { title: 'x' } }])).not.toThrow();
  });

  it('getConsumptionStats (harness#134) passes through without caching', () => {
    expect(store.getConsumptionStats()).toBeUndefined();
    const spy = vi.spyOn(raw, 'getConsumptionStats');
    store.getConsumptionStats();
    store.getConsumptionStats();
    expect(spy).toHaveBeenCalledTimes(2);
    fs.writeFileSync(path.join(dir, '.consumption-stats.json'), JSON.stringify({ date: '2026-01-01', dailyEvents: 3, searchHits: 2 }), 'utf-8');
    expect(store.getConsumptionStats()).toEqual({ dailyEvents: 3 });
  });

  it('write-through: rebuildIndex picks up hand-written files', () => {
    const orphan = makeEntry({ id: 'kb9' });
    const frontmatter = [
      '---',
      `id: ${orphan.id}`,
      `type: ${orphan.type}`,
      `title: ${orphan.title}`,
      `maturity: ${orphan.maturity}`,
      `layer: ${orphan.layer}`,
      `created: ${orphan.created}`,
      '---',
      '',
      orphan.content,
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'guideline-kb9.md'), frontmatter, 'utf-8');
    store.rebuildIndex();
    expect(store.list({}).map(e => e.id)).toContain('kb9');
  });

  it('get is memoized and invalidated by external writes', () => {
    const spy = vi.spyOn(raw, 'get');
    expect(store.get('kb1')?.id).toBe('kb1');
    expect(store.get('kb1')?.id).toBe('kb1');
    expect(spy).toHaveBeenCalledTimes(1);
    other.update('kb1', { content: 'external-get-update' });
    expect(store.get('kb1')?.content).toBe('external-get-update');
  });

  it('returns deep-fresh objects per read — caller mutation never poisons the memo', () => {
    const first = store.list({});
    first[0].tags.push('mutated-list');
    first[0].referencedBy.push('mutated-ref');
    const again = store.list({});
    expect(again[0].tags).toEqual(['seed']);
    expect(again[0].referencedBy).toEqual([]);

    const g1 = store.get('kb2');
    g1?.tags.push('mutated-get');
    expect(store.get('kb2')?.tags).toEqual(['seed', 'extra']);
  });

  it('readIndex is memoized and invalidated by external index rewrites', () => {
    const spy = vi.spyOn(raw, 'readIndex');
    expect(store.readIndex().length).toBe(3);
    expect(store.readIndex().length).toBe(3);
    expect(spy).toHaveBeenCalledTimes(1);
    other.save(makeEntry({ id: 'kb5' }));
    expect(store.readIndex().map(e => e.id)).toContain('kb5');
  });

  it('readEntriesFromDisk stays a raw passthrough (explicit disk audit path)', () => {
    const spy = vi.spyOn(raw, 'readEntriesFromDisk');
    store.readEntriesFromDisk();
    store.readEntriesFromDisk();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('兼容 harness 原子写：index.json 经 tmp+rename 重写（换 inode）必被 generation 指纹看见', () => {
    // RunFacts Phase 4 预备（架构评估 §8.10）：harness 知识存储改原子替换后，
    // index.json 写路径变为 tmp+renameSync——rename 换新 inode，memo 的
    // dev/ino/mtimeNs/ctimeNs/size 指纹必须随之失效，绝不能 stale-hit 旧快照。
    const spy = vi.spyOn(raw, 'readIndex');
    expect(store.readIndex().length).toBe(3);
    expect(store.readIndex().length).toBe(3);
    expect(spy).toHaveBeenCalledTimes(1);

    const indexPath = path.join(dir, 'index.json');
    const tmpPath = `${indexPath}.tmp-atomic`;
    // 格式无关：5.1 裸数组 / 新版 {schemaVersion, generation, entries} 包装都支持
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as {
      entries?: Array<Record<string, unknown>>;
    } & Array<Record<string, unknown>>;
    const list = Array.isArray(parsed) ? parsed : parsed.entries!;
    list[0].title = 'atomic-renamed-title';
    fs.writeFileSync(tmpPath, JSON.stringify(parsed), 'utf-8');
    fs.renameSync(tmpPath, indexPath);

    const fresh = store.readIndex();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(fresh.some(e => e.title === 'atomic-renamed-title')).toBe(true);
  });

  it('兼容 harness 原子写：rebuild 后 atomic rename 的 index（条目增减）list 不复用旧 memo', () => {
    store.list({});
    const indexPath = path.join(dir, 'index.json');
    const tmpPath = `${indexPath}.tmp-atomic`;
    // 模拟 rebuildIndex 原子落盘：条目集合缩小（kb3 被移出索引）
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as {
      entries?: Array<{ id?: string }>;
    } & Array<{ id?: string }>;
    const kept = (Array.isArray(parsed) ? parsed : parsed.entries!).filter(e => e.id !== 'kb3');
    if (Array.isArray(parsed)) fs.writeFileSync(tmpPath, JSON.stringify(kept), 'utf-8');
    else fs.writeFileSync(tmpPath, JSON.stringify({ ...parsed, entries: kept }), 'utf-8');
    fs.renameSync(tmpPath, indexPath);

    const ids = store.list({}).map(e => e.id);
    expect(ids).not.toContain('kb3');
    expect(ids).toContain('kb1');
  });

  it('snapshot and getSurvivalRate pass through', () => {
    const snapPath = store.snapshot();
    expect(fs.existsSync(snapPath)).toBe(true);
    const today = new Date().toISOString().slice(0, 10);
    expect(store.getSnapshot(today)?.length).toBe(3);
    expect(store.getSurvivalRate(0)?.total).toBe(3);
  });

  it('emits knowledge-read read-metrics with cacheHit semantics', () => {
    const events: Array<{ op: string; file: string; cacheHit: boolean }> = [];
    setReadMetricsSink(e => events.push({ op: e.op, file: e.file, cacheHit: e.cacheHit }));
    store.list({});
    store.list({});
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ op: 'knowledgeRead', file: dir, cacheHit: false });
    expect(events[1]).toMatchObject({ op: 'knowledgeRead', file: dir, cacheHit: true });
  });
});
