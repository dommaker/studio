import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStateStore } from '../run-state-store';
import type { RunSnapshotBase, RunSummaryIndexCodec } from '../index';

interface TitleSummary {
  title: string;
  status: string;
  historyCount: number;
}

const codec: RunSummaryIndexCodec<RunSnapshotBase, TitleSummary> = {
  summarize: state => ({
    title: (state.snapshot as { title?: string }).title ?? '',
    status: state.snapshot.status,
    historyCount: state.history?.steps.count ?? 0,
  }),
  parseSummary: value => {
    if (!value || typeof value !== 'object' || typeof (value as TitleSummary).title !== 'string') {
      throw new Error('bad summary');
    }
    return value as TitleSummary;
  },
};

const NOW = '2026-12-15T00:00:00.000Z';
let roots: string[];

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-summary-index-'));
  roots.push(root);
  return root;
}

function snapshot(id: string, title = id): RunSnapshotBase & { title: string } {
  return { id, status: 'active', title, createdAt: NOW, updatedAt: NOW };
}

function makeStore(root: string, checkpointEvery = 3): RunStateStore {
  return new RunStateStore({
    dataDir: root,
    persistentIndex: { dir: path.join(root, 'workunits', 'indexes'), codec, checkpointEvery },
  });
}

beforeEach(() => { roots = []; });
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('RunStateStore 可重建持久摘要索引', () => {
  it('写后只追加变化项并周期生成 checkpoint；新实例从 checkpoint+tail 恢复且不读任何 Run 历史 JSONL', async () => {
    const root = mkRoot();
    const first = makeStore(root);
    for (let i = 0; i < 5; i++) {
      await first.create(snapshot(`run-${i}`, `t${i}`));
      await first.update(`run-${i}`, c => ({ snapshot: c.snapshot }), {
        history: { steps: [{ id: `s-${i}`, step: 1 }] },
      });
    }
    const indexesDir = path.join(root, 'workunits', 'indexes');
    expect(fs.existsSync(path.join(indexesDir, 'changes.jsonl'))).toBe(true);
    expect(fs.readdirSync(indexesDir).some(f => /^snapshot-\d+\.json$/.test(f))).toBe(true);
    expect(fs.statSync(indexesDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(indexesDir, 'changes.jsonl')).mode & 0o777).toBe(0o600);

    const readSpy = vi.spyOn(fs.promises, 'readFile');
    const restarted = makeStore(root);
    const summaries = await restarted.listIndexedSummaries<TitleSummary>();
    expect(summaries).toHaveLength(5);
    expect(summaries.find(s => s.runId === 'run-4')?.summary).toEqual({ title: 't4', status: 'active', historyCount: 1 });
    const historyReads = readSpy.mock.calls.filter(call => String(call[0]).endsWith('.jsonl') && String(call[0]).includes(`${path.sep}runs${path.sep}`));
    expect(historyReads).toEqual([]);
  });

  it('稳态 listIndexedSummaries 只 stat changes.jsonl，不逐 Run stat；跨进程写入经增量尾立即可见', async () => {
    const root = mkRoot();
    const first = makeStore(root);
    await first.create(snapshot('run-1', 'v1'));
    expect((await first.listIndexedSummaries<TitleSummary>())[0]?.summary.title).toBe('v1');

    const second = makeStore(root);
    await second.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'v2' } }));

    const statSpy = vi.spyOn(fs.promises, 'stat');
    const summaries = await first.listIndexedSummaries<TitleSummary>();
    expect(summaries.map(s => [s.runId, s.revision, s.summary.title])).toEqual([['run-1', 2, 'v2']]);
    const runDirStats = statSpy.mock.calls.filter(call => path.dirname(String(call[0])) === path.join(root, 'workunits', 'runs'));
    expect(runDirStats).toEqual([]);
  });

  it('state 已提交但索引未追加的崩溃窗口：scan() 对账补读滞后的 state.json；删除/损坏索引后全量重建一致', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(snapshot('run-1', 'v1'));
    await store.create(snapshot('run-2', 'keep'));

    // 模拟崩溃窗口：直接改 state.json（不经索引），再扫描对账
    const stateFile = path.join(root, 'workunits', 'runs', 'run-1', 'state.json');
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    raw.revision = 2;
    raw.snapshot.title = 'crashed-before-index';
    fs.writeFileSync(stateFile, JSON.stringify(raw));

    const reconciled = makeStore(root);
    await reconciled.scan();
    expect((await reconciled.listIndexedSummaries<TitleSummary>()).find(s => s.runId === 'run-1')?.summary.title)
      .toBe('crashed-before-index');

    const indexesDir = path.join(root, 'workunits', 'indexes');
    fs.writeFileSync(path.join(indexesDir, 'changes.jsonl'), 'not-json\n');
    const rebuilt = await makeStore(root).listIndexedSummaries<TitleSummary>();
    expect(rebuilt.map(s => [s.runId, s.summary.title])).toEqual([
      ['run-1', 'crashed-before-index'],
      ['run-2', 'keep'],
    ]);

    fs.rmSync(indexesDir, { recursive: true, force: true });
    const afterDelete = await makeStore(root).listIndexedSummaries<TitleSummary>();
    expect(afterDelete.map(s => [s.runId, s.summary.title])).toEqual([
      ['run-1', 'crashed-before-index'],
      ['run-2', 'keep'],
    ]);
  });

  it('防回归：本地写后 list() 不对已 join 缓存二次 join；listBounded() 跨进程刷新后 list() 不读陈旧缓存', async () => {
    const root = mkRoot();
    const codecWithAttempts: RunSummaryIndexCodec<RunSnapshotBase & { assignments?: Array<{ id: string }> }, TitleSummary & { attemptIds: string[] }> = {
      summarize: state => ({
        title: (state.snapshot as { title?: string }).title ?? '',
        status: state.snapshot.status,
        historyCount: state.history?.steps.count ?? 0,
        attemptIds: (state.snapshot.assignments ?? []).map(a => a.id),
      }),
      parseSummary: value => value as TitleSummary & { attemptIds: string[] },
    };
    const snapshotCodec = {
      split: (current: RunSnapshotBase | null, next: RunSnapshotBase & { assignments?: Array<{ id: string }> }, ctx: import('../index').RunSnapshotSplitContext) => {
        const inline = next.assignments?.find(a => a.id === next.currentAssignmentId);
        const historical = (next.assignments ?? []).filter(a => a.id !== inline?.id);
        return {
          snapshot: { ...next, assignments: inline ? [inline] : [] },
          history: { attempts: historical.slice(ctx.currentWatermarks.attempts.count) },
        };
      },
      join: (state: { snapshot: RunSnapshotBase & { assignments?: Array<{ id: string }> } }, history: { attempts: Array<{ id: string }> }) => ({
        ...state.snapshot,
        assignments: [...history.attempts, ...(state.snapshot.assignments ?? [])],
      }),
    };
    const make = () => new RunStateStore({
      dataDir: root,
      snapshotCodec,
      persistentIndex: { dir: path.join(root, 'workunits', 'indexes'), codec: codecWithAttempts, checkpointEvery: 100 },
    });

    const first = make();
    await first.create({ ...snapshot('run-1', 'v1'), currentAssignmentId: 'a1', assignments: [{ id: 'a1', attempt: 1, status: 'running' }] });
    await first.update('run-1', c => ({
      snapshot: {
        ...c.snapshot,
        currentAssignmentId: 'a2',
        assignments: [
          { id: 'a1', attempt: 1, status: 'superseded' },
          { id: 'a2', attempt: 2, status: 'running' },
        ],
      },
    }));
    const listed = await first.list();
    expect(listed[0]?.snapshot.assignments?.map(a => a.id)).toEqual(['a1', 'a2']);

    const second = make();
    await second.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'v2' } }));
    await first.listBounded();
    expect((await first.list())[0]?.snapshot.title).toBe('v2');
  });

  it('索引全量重建生成更高代际并清理旧高 seq checkpoint，后续写入不重置 seq', async () => {
    const root = mkRoot();
    const first = makeStore(root);
    for (let i = 0; i < 5; i++) await first.create(snapshot(`run-${i}`, `v${i}`));
    const indexesDir = path.join(root, 'workunits', 'indexes');
    expect(fs.readdirSync(indexesDir).some(f => f === 'snapshot-3.json')).toBe(true);

    // 全部 checkpoint 损坏 + 增量流损坏 → 强制全量重建
    for (const f of fs.readdirSync(indexesDir)) {
      if (f.startsWith('snapshot-')) fs.writeFileSync(path.join(indexesDir, f), '{corrupt');
    }
    fs.writeFileSync(path.join(indexesDir, 'changes.jsonl'), '{corrupt\n');

    const rebuilt = makeStore(root);
    const summaries = await rebuilt.listIndexedSummaries<TitleSummary>();
    expect(summaries).toHaveLength(5);
    const checkpoints = fs.readdirSync(indexesDir).filter(f => f.startsWith('snapshot-'));
    expect(checkpoints).toEqual(['snapshot-8.json']);

    await rebuilt.update('run-0', c => ({ snapshot: { ...c.snapshot, title: 'after-rebuild' } }));
    const lines = fs.readFileSync(path.join(indexesDir, 'changes.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines.map(l => l.seq)).toEqual([9]);
    expect((await makeStore(root).listIndexedSummaries<TitleSummary>()).find(s => s.runId === 'run-0')?.summary.title)
      .toBe('after-rebuild');
  });

  it('读路径在索引健康时零写入；写锁回收死进程锁后自愈「state 已提交、索引未追加」窗口', async () => {
    const root = mkRoot();
    const first = makeStore(root);
    await first.create(snapshot('run-1', 'v1'));
    expect((await first.listIndexedSummaries<TitleSummary>())[0]?.summary.title).toBe('v1');

    // 模拟持锁写 state 后进程被 SIGKILL（锁目录残留死 pid，changes.jsonl 未追加）
    const lockDir = path.join(root, 'workunits', 'lock');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 99999999, hostname: os.hostname(), acquiredAt: Date.now() - 60_000 }));
    const stateFile = path.join(root, 'workunits', 'runs', 'run-1', 'state.json');
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    raw.revision = 2;
    raw.snapshot.title = 'committed-before-crash';
    fs.writeFileSync(stateFile, JSON.stringify(raw));

    const writer = makeStore(root);
    await writer.create(snapshot('run-2', 'new-run'));
    const titles = (await makeStore(root).listIndexedSummaries<TitleSummary>()).map(s => [s.runId, s.summary.title]);
    expect(titles).toEqual([['run-1', 'committed-before-crash'], ['run-2', 'new-run']]);

    // 索引健康时读路径不产生任何索引写盘
    const healthy = makeStore(root);
    await healthy.listIndexedSummaries();
    const before = fs.readFileSync(path.join(root, 'workunits', 'indexes', 'changes.jsonl'), 'utf8');
    await healthy.listIndexedSummaries();
    expect(fs.readFileSync(path.join(root, 'workunits', 'indexes', 'changes.jsonl'), 'utf8')).toBe(before);
  });

  it('索引尚未加载时删除 Run 也写 tombstone，重启不会从旧 checkpoint 复活', async () => {
    const root = mkRoot();
    const first = makeStore(root, 1);
    await first.create(snapshot('run-1', 'deleted'));
    expect((await first.listIndexedSummaries<TitleSummary>()).map(entry => entry.runId)).toEqual(['run-1']);

    const coldWriter = makeStore(root, 1);
    expect(await coldWriter.remove('run-1')).toBe(true);

    expect((await makeStore(root, 1).listIndexedSummaries<TitleSummary>()).map(entry => entry.runId)).toEqual([]);
  });

  it('checkpoint 真正保留最近 2 代：连续多代后中间代与最新代并存，最老代被清理', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    for (let i = 0; i < 9; i++) await store.create(snapshot(`run-${i}`, `v${i}`));
    const checkpoints = fs.readdirSync(path.join(root, 'workunits', 'indexes')).filter(f => f.startsWith('snapshot-')).sort();
    expect(checkpoints).toEqual(['snapshot-6.json', 'snapshot-9.json']);
  });
});
