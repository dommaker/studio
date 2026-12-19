import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileStore, parseFrontmatter, serializeFrontmatter } from '../file-store';

let tmpDir: string;
let store: FileStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filestore-test-'));
  store = new FileStore(tmpDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('FileStore 通用 JSON/JSONL', () => {
  it('原子写读 JSON，缺失与损坏返回 null', async () => {
    const file = path.join(tmpDir, 'nested', 'record.json');
    await store.writeJson(file, { version: 1 });
    expect(await store.readJson(file)).toEqual({ version: 1 });
    await store.writeJson(file, { version: 2 });
    expect(await store.readJson(file)).toEqual({ version: 2 });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['record.json']);
    expect(await store.readJson(path.join(tmpDir, 'missing.json'))).toBeNull();
    fs.writeFileSync(file, '{broken');
    expect(await store.readJsonUncached(file)).toBeNull();
  });

  it('JSONL 支持追加、批量覆盖、读取与坏行跳过', async () => {
    const file = path.join(tmpDir, 'events.jsonl');
    await store.appendJsonl(file, { id: 1 });
    await store.appendJsonlBatch(file, [{ id: 2 }, { id: 3 }]);
    expect(await store.readJsonl(file)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    fs.appendFileSync(file, '{broken\n');
    expect(await store.readJsonl(file)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    await store.writeJsonl(file, [{ id: 4 }]);
    expect(await store.readJsonl(file)).toEqual([{ id: 4 }]);
    expect(await store.readJsonl(path.join(tmpDir, 'missing.jsonl'))).toEqual([]);
  });

  it('listJsonInDir 只收 JSON、跳过坏文件，缺目录返回空且不建目录', async () => {
    const dir = path.join(tmpDir, 'records');
    expect(await store.listJsonInDir(dir)).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.json'), '{"id":"a"}');
    fs.writeFileSync(path.join(dir, 'b.json'), '{broken');
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'text');
    expect(await store.listJsonInDir(dir)).toEqual([{ id: 'a' }]);
  });
});

describe('FileStore Docs', () => {
  it('frontmatter、Markdown、索引和 changelog 往返', async () => {
    const dir = path.join(tmpDir, 'docs');
    await store.writeDoc(dir, 'spec', { title: 'Spec', tags: ['a', 'b'] }, 'Body');
    expect(await store.readDoc(dir, 'spec')).toEqual({
      meta: { title: 'Spec', tags: ['a', 'b'] }, body: 'Body',
    });
    expect(await store.readDoc(dir, 'missing')).toBeNull();
    expect(parseFrontmatter(serializeFrontmatter({ title: 'Spec' }, 'Body')).body).toBe('Body');

    await store.buildIndex(dir, ['title']);
    expect(await store.listDocs(dir)).toEqual(['spec']);
    await store.appendChangelog(dir, 'spec', 'first');
    await store.appendChangelog(dir, 'spec', 'second');
    const changelog = fs.readFileSync(path.join(dir, 'spec', 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('first');
    expect(changelog).toContain('second');
    await store.deleteDoc(dir, 'spec');
    expect(await store.readDoc(dir, 'spec')).toBeNull();
  });

  it('readDoc 缓存返回结构克隆，readdir 保留 ENOENT 语义', async () => {
    const dir = path.join(tmpDir, 'docs');
    await store.writeDoc(dir, 'spec', { tags: ['a'] }, 'Body');
    const first = await store.readDoc(dir, 'spec');
    (first!.meta.tags as string[]).push('b');
    expect(await store.readDoc(dir, 'spec')).toEqual({ meta: { tags: ['a'] }, body: 'Body' });
    expect((await store.readdir(dir)).map(entry => entry.name)).toContain('spec.md');
    await expect(store.readdir(path.join(tmpDir, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('FileStore baseDir', () => {
  it('显式 baseDir 优先，省略时读 STUDIO_DATA_DIR', () => {
    const previous = process.env.STUDIO_DATA_DIR;
    try {
      process.env.STUDIO_DATA_DIR = path.join(tmpDir, 'env-data');
      expect(new FileStore().getDataDir()).toBe(process.env.STUDIO_DATA_DIR);
      expect(new FileStore(tmpDir).getDataDir()).toBe(tmpDir);
    } finally {
      if (previous === undefined) delete process.env.STUDIO_DATA_DIR;
      else process.env.STUDIO_DATA_DIR = previous;
    }
  });
});
