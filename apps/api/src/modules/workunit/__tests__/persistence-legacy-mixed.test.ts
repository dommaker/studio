import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFileStoreCore, type FileStoreCore } from '@dommaker/studio-shared/file-io';
import { LegacyV11WorkUnitStore as WorkUnitStore } from '../persistence/legacy-v11-store.js';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../persistence-types.js';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const PERSISTENCE_TS = pathToFileURL(path.resolve(__dirname, '..', 'persistence', 'legacy-v11-store.ts')).href;
const PERSISTENCE_TYPES_TS = pathToFileURL(path.resolve(__dirname, '..', 'persistence-types.ts')).href;

function makeSnapshot(id: string, overrides?: Partial<WorkUnitSnapshot>): WorkUnitSnapshot {
  const now = new Date().toISOString();
  return {
    id, parentId: null, type: 'task', scope: `scope-${id}`, assigneeId: null,
    status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null,
    channelId: null, projectPath: null, metadata: null, createdAt: now, updatedAt: now,
    claimedAt: null, completedAt: null, ...overrides,
  };
}

function createdEvent(snapshot: WorkUnitSnapshot): WorkUnitEvent {
  return {
    type: 'created', wuId: snapshot.id, timestamp: new Date().toISOString(),
    data: snapshot as unknown as Record<string, unknown>,
  };
}

describe('WorkUnit legacy mixed behavior', () => {
  let tmpDir: string;
  let core: FileStoreCore;
  let store: WorkUnitStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filestore-test-'));
    core = createFileStoreCore(tmpDir);
    store = new WorkUnitStore(core);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const indexPath = () => path.join(tmpDir, 'workunits', 'index.json');

  function writeTornIndex(content = '[{"id":"wu1",'): string {
    fs.mkdirSync(path.dirname(indexPath()), { recursive: true });
    fs.writeFileSync(indexPath(), content);
    return content;
  }

  describe('appendEvent / getIndex', () => {
    it('should filter index by status', async () => {
      const wu1 = makeSnapshot('wu1', { status: 'active' });
      const wu2 = makeSnapshot('wu2');
      await store.appendEvent(createdEvent(wu1));
      await store.appendEvent(createdEvent(wu2));
      await store.upsertSnapshot(wu1);
      await store.upsertSnapshot(wu2);

      const active = await store.getIndex({ status: 'active' });
      expect(active).toHaveLength(1);
      expect(active[0].id).toBe('wu1');
    });

    it('should return snapshots from getIndex when index.json exists', async () => {
      const wu1 = makeSnapshot('wu1');
      await store.appendEvent(createdEvent(wu1));
      await store.upsertSnapshot(wu1);

      const index = await store.getIndex();
      expect(index).toHaveLength(1);
      expect(index[0].id).toBe('wu1');
    });

    it('should return empty array when no events', async () => {
      expect(await store.getIndex()).toHaveLength(0);
    });
  });

  describe('claimWorkUnit', () => {
    it('should successfully claim an unassigned work unit', async () => {
      const wu1 = makeSnapshot('wu1');
      await store.appendEvent(createdEvent(wu1));
      await store.upsertSnapshot(wu1);

      expect(await store.claimWorkUnit('wu1', 'agent1')).toBe(true);
      const wu = (await store.getIndex()).find(row => row.id === 'wu1');
      expect(wu?.status).toBe('active');
      expect(wu?.assigneeId).toBe('agent1');
    });

    it('should not claim an already claimed work unit', async () => {
      const wu1 = makeSnapshot('wu1');
      await store.appendEvent(createdEvent(wu1));
      await store.upsertSnapshot(wu1);

      expect(await store.claimWorkUnit('wu1', 'agent1')).toBe(true);
      expect(await store.claimWorkUnit('wu1', 'agent2')).toBe(false);
    });

    it('should return false for non-existent work unit', async () => {
      expect(await store.claimWorkUnit('nonexistent', 'agent1')).toBe(false);
    });

    it('should handle concurrent claims using flock', async () => {
      const wu1 = makeSnapshot('wu1');
      await store.appendEvent(createdEvent(wu1));
      await store.upsertSnapshot(wu1);

      const results = await Promise.all([
        store.claimWorkUnit('wu1', 'agent1'),
        store.claimWorkUnit('wu1', 'agent2'),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('getIndex 损坏文件语义', () => {
    it('index.json 缺失 → 返回空数组', async () => {
      expect(await store.getIndex()).toEqual([]);
    });

    it('index.json 撕裂 → 抛出带路径的错误（不再静默当空）', async () => {
      writeTornIndex();
      await expect(store.getIndex()).rejects.toThrow(indexPath());
    });

    it('index.json 内容不是数组 → 同样抛错', async () => {
      writeTornIndex('{"not":"an array"}');
      await expect(store.getIndex()).rejects.toThrow(indexPath());
    });

    it('upsertSnapshot 遇到撕裂 index → 抛错且不覆盖原文件', async () => {
      const torn = writeTornIndex();
      await expect(store.upsertSnapshot(makeSnapshot('wu-x'))).rejects.toThrow('index.json');
      expect(fs.readFileSync(indexPath(), 'utf-8')).toBe(torn);
    });

    it('removeSnapshot 遇到撕裂 index → 抛错', async () => {
      writeTornIndex();
      await expect(store.removeSnapshot('wu1')).rejects.toThrow('index.json');
    });

    it('claimWorkUnit 遇到撕裂 index → 抛错而非幻影 false', async () => {
      writeTornIndex();
      await expect(store.claimWorkUnit('wu1', 'agent1')).rejects.toThrow('index.json');
    });
  });

  describe('upsertSnapshot/removeSnapshot 锁（同进程）', () => {
    it('并发 upsert 50 个不同 id 全部保留', async () => {
      await Promise.all(Array.from({ length: 50 }, (_, i) => store.upsertSnapshot(makeSnapshot(`c-${i}`))));
      const ids = (await store.getIndex()).map(row => row.id);
      expect(ids).toHaveLength(50);
      expect(new Set(ids).size).toBe(50);
    });

    it('并发 remove 与 upsert 混合不丢数据', async () => {
      for (let i = 0; i < 20; i++) await store.upsertSnapshot(makeSnapshot(`keep-${i}`));
      await Promise.all([
        ...Array.from({ length: 20 }, (_, i) => store.upsertSnapshot(makeSnapshot(`new-${i}`))),
        ...Array.from({ length: 10 }, (_, i) => store.removeSnapshot(`keep-${i}`)),
      ]);
      const ids = (await store.getIndex()).map(row => row.id);
      expect(ids).toHaveLength(30);
      for (let i = 10; i < 20; i++) expect(ids).toContain(`keep-${i}`);
      for (let i = 0; i < 20; i++) expect(ids).toContain(`new-${i}`);
    });
  });

  it('upsertSnapshot/removeSnapshot 后 getIndex 立即反映', async () => {
    const snap = makeSnapshot('wu1');
    await store.upsertSnapshot(snap);
    expect((await store.getIndex()).map(row => row.id)).toEqual(['wu1']);

    await store.upsertSnapshot({ ...snap, status: 'active' });
    expect((await store.getIndex())[0].status).toBe('active');

    await store.removeSnapshot('wu1');
    expect(await store.getIndex()).toEqual([]);
  });

  describe('getIndex 读穿缓存 (#314)', () => {
    it('index.json 未变化时重复 getIndex 不重读文件（stat 校验命中缓存）', async () => {
      await store.upsertSnapshot(makeSnapshot('wu1'));
      const readSpy = vi.spyOn(fs.promises, 'readFile');
      const indexReads = () => readSpy.mock.calls.filter(call => String(call[0]) === indexPath()).length;

      const first = await store.getIndex();
      expect(first.map(row => row.id)).toEqual(['wu1']);
      const readsAfterFirst = indexReads();
      expect(readsAfterFirst).toBe(1);

      await store.getIndex();
      await store.getIndex({ status: 'unassigned' });
      expect(indexReads()).toBe(readsAfterFirst);
    });

    it('外部写入（绕过 WorkUnitStore，mtime 变化）后 getIndex 不返回陈旧缓存', async () => {
      await store.upsertSnapshot(makeSnapshot('wu1'));
      expect((await store.getIndex()).map(row => row.id)).toEqual(['wu1']);

      fs.writeFileSync(indexPath(), JSON.stringify([makeSnapshot('wu1'), makeSnapshot('wu2-ext')]));
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(indexPath(), future, future);

      expect((await store.getIndex()).map(row => row.id)).toEqual(['wu1', 'wu2-ext']);
    });

    it('getIndex 缓存命中返回结构克隆，调用方原地 mutate 不污染缓存', async () => {
      await store.upsertSnapshot(makeSnapshot('wu1', { scope: 'pristine' }));
      const first = await store.getIndex();
      first[0].scope = 'mutated-by-caller';

      expect((await store.getIndex())[0].scope).toBe('pristine');
    });

    it('index.json 撕裂 → getIndex 仍抛带路径的错误（缓存不吞严格语义）', async () => {
      await store.upsertSnapshot(makeSnapshot('wu1'));
      expect(await store.getIndex()).toHaveLength(1);

      fs.writeFileSync(indexPath(), '[{"id":"wu1",');
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(indexPath(), future, future);

      await expect(store.getIndex()).rejects.toThrow(indexPath());
    });
  });

  describe('getIndex filter 下推 (#406)', () => {
    it('命中路径先按 filter 选行再克隆（structuredClone 只见命中子集）', async () => {
      await store.upsertSnapshot(makeSnapshot('wu1', { status: 'active' }));
      await store.upsertSnapshot(makeSnapshot('wu2'));
      await store.upsertSnapshot(makeSnapshot('wu3', { status: 'active' }));
      await store.getIndex();

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
      const active = await store.getIndex({ status: 'active' });
      expect(active.map(row => row.id)).toEqual(['wu1', 'wu3']);

      const clonedArrays = cloneSpy.mock.calls.map(call => call[0]).filter(value => Array.isArray(value));
      expect(clonedArrays).toHaveLength(1);
      expect(clonedArrays[0].map((row: WorkUnitSnapshot) => row.id)).toEqual(['wu1', 'wu3']);
    });

    it('filter 命中行仍为结构克隆，mutate 不污染缓存', async () => {
      await store.upsertSnapshot(makeSnapshot('wu1', { status: 'active', scope: 'pristine' }));
      await store.upsertSnapshot(makeSnapshot('wu2'));
      await store.getIndex();

      const active = await store.getIndex({ status: 'active' });
      active[0].scope = 'mutated-by-caller';

      expect((await store.getIndex({ status: 'active' }))[0].scope).toBe('pristine');
      expect((await store.getIndex()).find(row => row.id === 'wu1')!.scope).toBe('pristine');
    });

    it('id 点读只克隆命中单行，mutate 不污染缓存', async () => {
      await store.upsertSnapshot(makeSnapshot('wu1', { status: 'active', scope: 'pristine' }));
      await store.upsertSnapshot(makeSnapshot('wu2', { status: 'active' }));
      await store.getIndex();

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
      const hit = await store.getIndex({ id: 'wu1' });
      expect(hit.map(row => row.id)).toEqual(['wu1']);

      const clonedArrays = cloneSpy.mock.calls.map(call => call[0]).filter(value => Array.isArray(value));
      expect(clonedArrays).toHaveLength(1);
      expect(clonedArrays[0]).toHaveLength(1);

      hit[0].scope = 'mutated-by-caller';
      expect((await store.getIndex({ id: 'wu1' }))[0].scope).toBe('pristine');
      expect((await store.getIndex()).find(row => row.id === 'wu1')!.scope).toBe('pristine');
    });

    it('撕裂 index + filter 查询 → 仍抛带路径的错误（严格语义不因下推丢失）', async () => {
      await store.upsertSnapshot(makeSnapshot('wu1'));
      await store.getIndex();

      fs.writeFileSync(indexPath(), '[{"id":"wu1",');
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(indexPath(), future, future);

      await expect(store.getIndex({ status: 'active' })).rejects.toThrow(indexPath());
    });
  });

  describe('多进程并发压测', () => {
    function writeWorker(): string {
      const workerPath = path.join(tmpDir, 't6-worker.ts');
      fs.writeFileSync(workerPath, `
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { LegacyV11WorkUnitStore as WorkUnitStore } from ${JSON.stringify(PERSISTENCE_TS)};
import type { WorkUnitSnapshot } from ${JSON.stringify(PERSISTENCE_TYPES_TS)};

const [baseDir, mode, workerId, countStr] = process.argv.slice(2);
const count = parseInt(countStr, 10);
const store = new WorkUnitStore(createFileStoreCore(baseDir));

function makeSnapshot(id: string): WorkUnitSnapshot {
  const now = new Date().toISOString();
  return {
    id, parentId: null, type: 'task', scope: 'scope-' + id, assigneeId: null,
    status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null,
    channelId: null, projectPath: null, metadata: null,
    createdAt: now, updatedAt: now, claimedAt: null, completedAt: null,
  };
}

async function main() {
  for (let j = 0; j < count; j++) {
    const id = workerId + '-' + j;
    if (mode === 'upsert') await store.upsertSnapshot(makeSnapshot(id));
    else await store.removeSnapshot(id);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
`);
      return workerPath;
    }

    function runWorker(workerPath: string, args: string[]): Promise<void> {
      return new Promise((resolve, reject) => {
        const child = spawn(TSX_BIN, [workerPath, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on('error', reject);
        child.on('exit', code => {
          if (code === 0) resolve();
          else reject(new Error(`worker exited ${code}: ${stderr}`));
        });
      });
    }

    it('8 进程 × 25 upsert：无丢无重、无 tmp 残留', async () => {
      expect(fs.existsSync(TSX_BIN)).toBe(true);
      const PROCS = 8, PER = 25;
      const workerPath = writeWorker();
      await Promise.all(Array.from({ length: PROCS }, (_, i) =>
        runWorker(workerPath, [tmpDir, 'upsert', `w${i}`, String(PER)])));

      const ids = (await store.getIndex()).map(row => row.id);
      expect(ids).toHaveLength(PROCS * PER);
      expect(new Set(ids).size).toBe(PROCS * PER);
      for (let i = 0; i < PROCS; i++) {
        for (let j = 0; j < PER; j++) expect(ids).toContain(`w${i}-${j}`);
      }
      const leftovers = fs.readdirSync(path.join(tmpDir, 'workunits')).filter(file => file.includes('.tmp-'));
      expect(leftovers).toEqual([]);
    }, 30000);

    it('8 进程 × 25 remove：全部删除', async () => {
      expect(fs.existsSync(TSX_BIN)).toBe(true);
      const PROCS = 8, PER = 25;
      const seed: WorkUnitSnapshot[] = [];
      for (let i = 0; i < PROCS; i++) {
        for (let j = 0; j < PER; j++) seed.push(makeSnapshot(`w${i}-${j}`));
      }
      await core.io.writeJson(indexPath(), seed);

      const workerPath = writeWorker();
      await Promise.all(Array.from({ length: PROCS }, (_, i) =>
        runWorker(workerPath, [tmpDir, 'remove', `w${i}`, String(PER)])));

      expect(await store.getIndex()).toEqual([]);
    }, 30000);
  });
});
