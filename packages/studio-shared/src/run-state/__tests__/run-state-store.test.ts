import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  RUN_STATE_SCHEMA_VERSION,
  RunStateStore,
  RunStateValidationError,
  emptyRunHistoryWatermarks,
  type RunSnapshotBase,
} from '../index';
import type { AtomicWriteHooks } from '../../file-io';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const RUN_STATE_ENTRY = pathToFileURL(path.resolve(__dirname, '..', 'index.ts')).href;

interface TestSnapshot extends RunSnapshotBase {
  title: string;
  mergeIntent?: { id: string; state: string };
  mergeReceipt?: { id: string; merged: boolean };
  effects?: Array<{ id: string; idempotencyKey: string; status: string }>;
  effectReceipts?: Array<{ id: string; effectId: string; idempotencyKey: string; outcome: string }>;
}

function makeSnapshot(id: string, overrides: Partial<TestSnapshot> = {}): TestSnapshot {
  const now = '2026-12-11T00:00:00.000Z';
  return {
    id,
    status: 'active',
    title: `Run ${id}`,
    createdAt: now,
    updatedAt: now,
    currentAssignmentId: 'att-1',
    assignments: [
      { id: 'att-1', workUnitId: id, attempt: 1, status: 'running', createdAt: now, updatedAt: now },
    ],
    ...overrides,
  };
}

function statePath(root: string, runId: string): string {
  return path.join(root, 'workunits', 'runs', runId, 'state.json');
}

function logPath(root: string, log: string): string {
  return path.join(root, 'workunits', 'runs', 'run-1', `${log}.jsonl`);
}

function runDirEntries(root: string, runId: string): string[] {
  return fs.readdirSync(path.join(root, 'workunits', 'runs', runId));
}

let roots: string[];
let clock: number;

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-state-store-'));
  roots.push(root);
  return root;
}

function makeStore(root: string, hooks?: AtomicWriteHooks): RunStateStore<TestSnapshot> {
  return new RunStateStore<TestSnapshot>({
    dataDir: root,
    lockDir: false,
    now: () => new Date(++clock).toISOString(),
    hooks,
  });
}

beforeEach(() => {
  roots = [];
  clock = Date.parse('2026-12-11T01:00:00.000Z');
});

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('RunStateStore 单文件提交与读取', () => {
  it('create 只写 runs/<runId>/state.json，带 schemaVersion/runId/revision/updatedAt，权限 0700/0600', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));

    expect(created).toMatchObject({
      schemaVersion: RUN_STATE_SCHEMA_VERSION,
      runId: 'run-1',
      revision: 1,
      snapshot: { id: 'run-1', title: 'Run run-1' },
      outbox: [],
    });
    expect(created.updatedAt).toBe(created.snapshot.updatedAt);
    expect(fs.existsSync(statePath(root, 'run-1'))).toBe(true);
    expect(fs.statSync(path.dirname(statePath(root, 'run-1'))).mode & 0o777).toBe(0o700);
    expect(fs.statSync(statePath(root, 'run-1')).mode & 0o777).toBe(0o600);
    expect(await store.read('run-1')).toEqual(created);
    expect(fs.existsSync(path.join(root, 'workunits', 'events.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'workunits', 'index.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'workunits', 'current'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'manifest.json'))).toBe(false);
  });

  it('一次 update 无需 events/index/current/manifest 多文件提交，revision 单调递增', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));

    const updated = await store.update('run-1', current => ({
      snapshot: {
        ...current.snapshot,
        status: 'in_review',
        mergeIntent: { id: 'merge:run-1:attempt:1', state: 'queued' },
        effects: [{ id: 'eff-1', idempotencyKey: 'review:run-1:attempt:1', status: 'queued', attempts: 0, maxAttempts: 3 }],
        effectReceipts: [],
      },
    }), { expectedRevision: created.revision });

    expect(updated?.revision).toBe(2);
    expect(updated?.snapshot.status).toBe('in_review');
    expect(await store.read('run-1')).toEqual(updated);
    for (const legacy of ['events.jsonl', 'index.json', 'current', 'manifest.json']) {
      expect(fs.existsSync(path.join(root, 'workunits', legacy)), legacy).toBe(false);
    }
    expect(runDirEntries(root, 'run-1')).toEqual(['state.json']);
  });

  it('重复 create 抛 already-exists 冲突且不覆盖原状态', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));

    await expect(store.create(makeSnapshot('run-1', { title: 'other' }))).rejects.toMatchObject({
      name: 'RunStateConflictError',
      reason: 'already-exists',
    });
    expect(await store.read('run-1')).toEqual(created);
  });

  it('revision CAS：过期 expectedRevision 拒绝写入，磁盘保持原 revision', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));
    await store.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'v2' } }), { expectedRevision: 1 });

    await expect(store.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'stale' } }), { expectedRevision: 1 }))
      .rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'revision' });
    expect((await store.read('run-1'))?.snapshot.title).toBe('v2');
    expect(created.revision).toBe(1);
  });

  it('Attempt fencing：迟到轮次回写被拒绝，当前轮次放行；null 与字符串严格区分', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));
    const nextAssignment = { id: 'att-2', workUnitId: 'run-1', attempt: 2, status: 'running', createdAt: created.updatedAt, updatedAt: created.updatedAt };
    await store.update('run-1', c => ({
      snapshot: {
        ...c.snapshot,
        currentAssignmentId: 'att-2',
        assignments: [...(c.snapshot.assignments ?? []), nextAssignment],
      },
    }), { expectedRevision: 1, expectedAssignmentId: 'att-1' });

    await expect(store.update('run-1', c => ({
      snapshot: { ...c.snapshot, title: 'late attempt' },
    }), { expectedRevision: 2, expectedAssignmentId: 'att-1' }))
      .rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'fencing' });
    expect((await store.read('run-1'))?.snapshot.title).toBe('Run run-1');

    const unassignedRoot = mkRoot();
    const unassignedStore = makeStore(unassignedRoot);
    await unassignedStore.create(makeSnapshot('run-2', { currentAssignmentId: null, assignments: [] }));
    await expect(unassignedStore.update('run-2', c => ({ snapshot: { ...c.snapshot, title: 'x' } }), { expectedRevision: 1, expectedAssignmentId: 'att-1' }))
      .rejects.toMatchObject({ reason: 'fencing' });
    const ok = await unassignedStore.update('run-2', c => ({ snapshot: { ...c.snapshot, title: 'y' } }), { expectedRevision: 1, expectedAssignmentId: null });
    expect(ok?.revision).toBe(2);
  });

  it('mutator 返回 null 为 no-op；领域 validate 抛错时零写盘', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));
    const before = fs.readFileSync(statePath(root, 'run-1'), 'utf8');

    expect(await store.update('run-1', () => null, { expectedRevision: 1 })).toBeNull();
    await expect(store.update('run-1', c => ({ snapshot: { ...c.snapshot, status: 'done' } }), {
      expectedRevision: 1,
      validate: next => { if (next.snapshot.status === 'done') throw new Error('missing receipt'); },
    })).rejects.toThrow('missing receipt');
    expect(fs.readFileSync(statePath(root, 'run-1'), 'utf8')).toBe(before);
    expect(created.revision).toBe(1);
  });

  it('remove 支持 revision CAS，删除后 read 为 null', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));
    await expect(store.remove('run-1', { expectedRevision: 99 })).rejects.toMatchObject({ reason: 'revision' });
    expect(await store.remove('run-1', { expectedRevision: created.revision })).toBe(true);
    expect(await store.read('run-1')).toBeNull();
    expect(await store.remove('run-1')).toBe(false);
  });
});

describe('RunStateStore 严格 schema 校验与损坏 fail-closed', () => {
  it.each([
    ['unsafe runId ../escape', '../escape'],
    ['unsafe runId a/b', 'a/b'],
    ['unsafe runId a\\b', 'a\\b'],
    ['empty runId', ''],
  ])('拒绝非法 runId：%s', async (_label, runId) => {
    const store = makeStore(mkRoot());
    await expect(store.create(makeSnapshot(runId))).rejects.toBeInstanceOf(RunStateValidationError);
  });

  it.each([
    ['截断 JSON', (raw: string) => raw.slice(0, raw.length - 12)],
    ['schemaVersion 不支持', (raw: string) => JSON.stringify({ ...JSON.parse(raw), schemaVersion: 99 })],
    ['runId 与目录不一致', (raw: string) => JSON.stringify({ ...JSON.parse(raw), runId: 'other' })],
    ['revision 非正整数', (raw: string) => JSON.stringify({ ...JSON.parse(raw), revision: 0 })],
    ['snapshot.id 不一致', (raw: string) => JSON.stringify({ ...JSON.parse(raw), snapshot: { ...JSON.parse(raw).snapshot, id: 'other' } })],
    ['assignment 缺 attempt', (raw: string) => JSON.stringify({ ...JSON.parse(raw), snapshot: { ...JSON.parse(raw).snapshot, assignments: [{ id: 'att-1', status: 'running' }] } })],
  ])('损坏 state.json（%s）read/update/scan 均 fail-closed，绝不覆盖', async (_label, corrupt) => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'));
    fs.writeFileSync(statePath(root, 'run-1'), corrupt(fs.readFileSync(statePath(root, 'run-1'), 'utf8')));

    await expect(store.read('run-1')).rejects.toBeInstanceOf(RunStateValidationError);
    await expect(store.scan()).rejects.toBeInstanceOf(RunStateValidationError);
    await expect(store.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'overwrite' } }), { expectedRevision: 1 }))
      .rejects.toBeInstanceOf(RunStateValidationError);
    expect(runDirEntries(root, 'run-1')).toEqual(['state.json']);
  });

  it('启动扫描忽略并清理孤儿临时文件，保留完整旧态', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));
    const orphan = `${statePath(root, 'run-1')}.tmp-9999-deadbeef`;
    fs.writeFileSync(orphan, '{"partial":');

    const scanned = await store.scan();
    expect(scanned).toEqual([created]);
    expect(fs.existsSync(orphan)).toBe(false);
  });
});

describe('RunStateStore 原子写故障点', () => {
  it.each(['afterTempWrite', 'afterFileSync'] as const)('%s 失败：旧 state.json 不变，临时文件清理', async point => {
    const root = mkRoot();
    const initial = await makeStore(root).create(makeSnapshot('run-1'));
    const store = makeStore(root, {
      [point]: () => { throw new Error(`boom at ${point}`); },
    });
    const before = fs.readFileSync(statePath(root, 'run-1'), 'utf8');

    await expect(store.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'new' } }), { expectedRevision: 1 }))
      .rejects.toThrow(`boom at ${point}`);
    expect(fs.readFileSync(statePath(root, 'run-1'), 'utf8')).toBe(before);
    expect((await store.read('run-1'))?.revision).toBe(initial.revision);
    expect(runDirEntries(root, 'run-1')).toEqual(['state.json']);
  });

  it.each(['afterRename', 'afterDirSync'] as const)('%s 抛错：rename 已生效，读到完整新态', async point => {
    const root = mkRoot();
    await makeStore(root).create(makeSnapshot('run-1'));
    const store = makeStore(root, {
      [point]: () => { throw new Error(`boom at ${point}`); },
    });

    await expect(store.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'new' } }), { expectedRevision: 1 }))
      .rejects.toThrow(`boom at ${point}`);
    const loaded = await makeStore(root).read('run-1');
    expect(loaded?.revision).toBe(2);
    expect(loaded?.snapshot.title).toBe('new');
    expect(runDirEntries(root, 'run-1')).toEqual(['state.json']);
  });

  it('真实文件系统故障：目标 run 路径被普通文件占用（ENOTDIR），已有旧态完整且无 tmp 残留', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'));
    fs.rmSync(statePath(root, 'run-1'));
    fs.rmdirSync(path.dirname(statePath(root, 'run-1')));
    fs.writeFileSync(path.dirname(statePath(root, 'run-1')), 'not-a-dir');

    await expect(store.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'new' } }), { expectedRevision: 1 }))
      .rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(fs.readFileSync(path.dirname(statePath(root, 'run-1')), 'utf8')).toBe('not-a-dir');
    expect(created.revision).toBe(1);
    expect(fs.readdirSync(path.join(root, 'workunits', 'runs'))).toEqual(['run-1']);
  });
});

describe('RunStateStore 真实子进程 SIGKILL 中断恢复', () => {
  it.each([
    ['afterTempWrite', 1, 'Run run-1'],
    ['afterFileSync', 1, 'Run run-1'],
    ['afterRename', 2, 'after-crash'],
    ['afterDirSync', 2, 'after-crash'],
  ] as const)('%s 处 kill -9：重启后旧/新二选一且无撕裂', async (point, expectedRevision, expectedTitle) => {
    const root = mkRoot();
    await makeStore(root).create(makeSnapshot('run-1'));
    const worker = path.join(root, 'crash-worker.ts');
    fs.writeFileSync(worker, `
import fs from 'node:fs';
import { RunStateStore } from ${JSON.stringify(RUN_STATE_ENTRY)};
const [root, point] = process.argv.slice(2);
const store = new RunStateStore({
  dataDir: root,
  lockDir: false,
  hooks: {
    [point]: async () => {
      fs.writeFileSync(root + '/crashed.marker', '1');
      process.kill(process.pid, 'SIGKILL');
    },
  },
});
store.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'after-crash' } }), { expectedRevision: 1 })
  .then(() => { console.error('unexpected success'); process.exit(2); })
  .catch(err => { console.error(err); process.exit(3); });
`);

    await new Promise<void>((resolve, reject) => {
      const child = spawn(TSX_BIN, [worker, root, point], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', (code, signal) => {
        if ((signal === 'SIGKILL' || code === 137) && fs.existsSync(path.join(root, 'crashed.marker'))) resolve();
        else reject(new Error(`unexpected exit code=${code} signal=${signal}: ${stderr}`));
      });
    });

    const restarted = makeStore(root);
    const loaded = await restarted.read('run-1');
    expect(loaded?.revision).toBe(expectedRevision);
    expect(loaded?.snapshot.title).toBe(expectedTitle);
    expect((await restarted.scan()).map(s => s.runId)).toEqual(['run-1']);

    const next = await restarted.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'recovered-write' } }), { expectedRevision });
    expect(next?.revision).toBe(expectedRevision + 1);
    expect((await restarted.read('run-1'))?.snapshot.title).toBe('recovered-write');
  }, 20_000);
});

describe('RunStateStore outbox 确认、压缩与跨进程新鲜度', () => {
  it('ackOutbox 把已处理条目移出 state outbox 并递增 envelope revision，不改写业务快照；重复 ack 为 no-op', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const created = await store.create(makeSnapshot('run-1'), {
      outbox: [{ id: 'ob-1', kind: 'workunit.created', payload: { id: 'run-1' }, createdAt: createdAt() }],
    });

    const acked = await store.ackOutbox('run-1', ['ob-1']);
    expect(acked?.revision).toBe(2);
    expect(acked?.snapshot).toEqual(created.snapshot);
    // M1（greenfield 反方改造）：已处理条目不再以压缩形态留在 state outbox。
    expect(acked?.outbox).toHaveLength(0);
    expect(acked?.history).toEqual(emptyRunHistoryWatermarks());

    const again = await store.ackOutbox('run-1', ['ob-1']);
    expect(again?.revision).toBe(2);
    expect(fs.existsSync(path.join(root, 'workunits', 'events.jsonl'))).toBe(false);
  });

  it('ack 后已处理条目全部移出 state（不再按保留期/条数 cap 留存），未处理项始终保留', async () => {
    const root = mkRoot();
    let nowMs = Date.parse('2026-12-11T00:00:00.000Z');
    const store = new RunStateStore<TestSnapshot>({
      dataDir: root,
      lockDir: false,
      now: () => new Date(nowMs).toISOString(),
    });
    const oldProcessed = Array.from({ length: 55 }, (_, i) => ({
      id: `old-${i}`,
      kind: 'workunit.status_changed',
      payload: {},
      createdAt: new Date(nowMs).toISOString(),
    }));
    await store.create(makeSnapshot('run-1'), {
      outbox: [
        ...oldProcessed,
        { id: 'pending-1', kind: 'workunit.created', payload: {}, createdAt: new Date(nowMs).toISOString() },
      ],
    });
    await store.ackOutbox('run-1', oldProcessed.map(entry => entry.id));
    expect((await store.read('run-1'))?.outbox.map(entry => entry.id)).toEqual(['pending-1']);

    nowMs += 8 * 24 * 60 * 60 * 1000;
    const updated = await store.update('run-1', current => ({
      snapshot: { ...current.snapshot, title: 'next-day' },
    }), { expectedRevision: 2 });
    expect(updated?.outbox.map(entry => entry.id)).toEqual(['pending-1']);
  });

  it('另一进程实例写盘后，本实例 list() 经目录代际检测自动重建内存索引', async () => {
    const root = mkRoot();
    const first = makeStore(root);
    const second = makeStore(root);
    await first.create(makeSnapshot('run-1'));
    expect((await second.list()).map(s => s.runId)).toEqual(['run-1']);

    await first.update('run-1', current => ({ snapshot: { ...current.snapshot, title: 'from-first' } }), { expectedRevision: 1 });
    await first.create(makeSnapshot('run-2'));
    expect((await second.list()).map(s => [s.runId, s.snapshot.title])).toEqual([
      ['run-1', 'from-first'],
      ['run-2', 'Run run-2'],
    ]);
  });

  it('损坏的 outbox processedAt / attempts 校验 fail-closed', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'));
    const raw = JSON.parse(fs.readFileSync(statePath(root, 'run-1'), 'utf8'));
    raw.outbox = [{ id: 'ob-1', kind: 'k', payload: {}, createdAt: new Date().toISOString(), processedAt: 'not-a-date' }];
    fs.writeFileSync(statePath(root, 'run-1'), JSON.stringify(raw));
    await expect(store.read('run-1')).rejects.toBeInstanceOf(RunStateValidationError);
  });
});

function createdAt(): string {
  return new Date().toISOString();
}

describe('RunStateStore 并发扫描与临时文件保护', () => {
  it('scan() 不删除当前活进程正在写入的 state.json.tmp-*', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'));
    const liveTmp = `${statePath(root, 'run-1')}.tmp-${process.pid}-livewrite`;
    fs.writeFileSync(liveTmp, '{"partial":');

    await store.scan();
    expect(fs.existsSync(liveTmp)).toBe(true);
    fs.unlinkSync(liveTmp);
  });
});

describe('RunStateStore 终审回归：锁内代际、原子 upsert、scan 拒扫、remove fsync 与 activity 保留', () => {
  it('锁内取样代际：本实例写后他实例立即写入新 Run，list() 不会把未见的写误标为新鲜', async () => {
    const root = mkRoot();
    const first = new RunStateStore<TestSnapshot>({ dataDir: root });
    const second = new RunStateStore<TestSnapshot>({ dataDir: root });
    await first.create(makeSnapshot('run-1'));
    await second.create(makeSnapshot('run-2'));
    await second.update('run-2', current => ({ snapshot: { ...current.snapshot, title: 'second-write' } }), { expectedRevision: 1 });

    const listed = await first.list();
    expect(listed.map(s => [s.runId, s.snapshot.title])).toEqual([
      ['run-1', 'Run run-1'],
      ['run-2', 'second-write'],
    ]);

    // 可控交错：first 的写钩子内让出事件循环，second 在 first 放锁瞬间立即写入 run-3
    let releaseHook!: () => void;
    const gate = new Promise<void>(resolve => { releaseHook = resolve; });
    let hookEntered!: () => void;
    const entered = new Promise<void>(resolve => { hookEntered = resolve; });
    const racing = new RunStateStore<TestSnapshot>({
      dataDir: root,
      hooks: {
        afterDirSync: async () => {
          hookEntered();
          await gate;
        },
      },
    });
    const pending = racing.update('run-1', current => ({ snapshot: { ...current.snapshot, title: 'racing' } }), { expectedRevision: 1 });
    await entered;
    const writerB = second.create(makeSnapshot('run-3'));
    releaseHook();
    await Promise.all([pending, writerB]);
    expect((await racing.list()).map(s => s.runId)).toEqual(['run-1', 'run-2', 'run-3']);
    expect((await first.list()).map(s => s.runId)).toEqual(['run-1', 'run-2', 'run-3']);
  });

  it('upsert 原子 CAS：目标被并发删除后，带 expectedUpdatedAt 的提交抛冲突而非静默返回', async () => {
    const root = mkRoot();
    const store = new RunStateStore<TestSnapshot>({ dataDir: root });
    await store.create(makeSnapshot('run-1'));
    await store.remove('run-1');

    await expect(store.upsert(makeSnapshot('run-1', { title: 'phantom' }), {
      expectedUpdatedAt: '2026-12-11T00:00:00.000Z',
    })).rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'revision' });
    expect(await store.read('run-1')).toBeNull();

    await expect(store.upsert(makeSnapshot('run-1', { title: 'late-attempt' }), {
      expectedAssignmentId: 'att-1',
    })).rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'fencing' });
    await expect(store.upsert(makeSnapshot('run-1', { title: 'null-fence' }), {
      expectedAssignmentId: null,
    })).rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'fencing' });
    expect(await store.read('run-1')).toBeNull();
    expect(fs.existsSync(statePath(root, 'run-1'))).toBe(false);

    const recreated = await store.upsert(makeSnapshot('run-1', { title: 'fresh-create' }));
    expect(recreated.revision).toBe(1);
  });

  it('scan() 连续 3 次代际不稳定时抛带 runsDir 的错误，绝不返回空索引冒充成功', async () => {
    const root = mkRoot();
    const store = new RunStateStore<TestSnapshot>({ dataDir: root, lockDir: false });
    await store.create(makeSnapshot('run-1'));
    const stampSpy = vi.spyOn(store as unknown as { directoryStamp(): Promise<string> }, 'directoryStamp')
      .mockResolvedValueOnce('before-1')
      .mockResolvedValueOnce('after-1')
      .mockResolvedValueOnce('before-2')
      .mockResolvedValueOnce('after-2')
      .mockResolvedValueOnce('before-3')
      .mockResolvedValueOnce('after-3');

    const err = await store.scan().catch(e => e);
    expect(err).toBeInstanceOf(RunStateValidationError);
    expect((err as Error).message).toContain(path.join(root, 'workunits', 'runs'));
    stampSpy.mockRestore();
  });

  it('remove() 对父目录执行 fsync；afterUnlink / afterDirSync 故障注入后删除幂等且不复活撕裂态', async () => {
    const root = mkRoot();
    const calls: string[] = [];
    const store = new RunStateStore<TestSnapshot>({
      dataDir: root,
      lockDir: false,
      hooks: {
        afterUnlink: () => { calls.push('unlink'); },
        afterDirSync: () => { calls.push('dirSync'); },
      },
    });
    await store.create(makeSnapshot('run-1'));
    calls.length = 0;
    expect(await store.remove('run-1', { expectedRevision: 1 })).toBe(true);
    expect(calls).toEqual(['unlink', 'dirSync']);
    expect(await store.remove('run-1')).toBe(false);
    expect(await store.scan()).toEqual([]);

    const failingRoot = mkRoot();
    await new RunStateStore<TestSnapshot>({ dataDir: failingRoot, lockDir: false }).create(makeSnapshot('run-1'));
    const failing = new RunStateStore<TestSnapshot>({
      dataDir: failingRoot,
      lockDir: false,
      hooks: { afterDirSync: () => { throw new Error('boom-remove-dir-sync'); } },
    });
    await expect(failing.remove('run-1')).rejects.toThrow('boom-remove-dir-sync');
    expect(fs.existsSync(statePath(failingRoot, 'run-1'))).toBe(false);
    expect(await failing.remove('run-1')).toBe(false);
    expect(await failing.scan()).toEqual([]);
  });

  it('remove() 真实子进程 SIGKILL（afterUnlink / afterDirSync）：重启后旧/新二选一且删除幂等', async () => {
    for (const point of ['afterUnlink', 'afterDirSync'] as const) {
      const root = mkRoot();
      await new RunStateStore<TestSnapshot>({ dataDir: root }).create(makeSnapshot('run-1'));
      const worker = path.join(root, 'remove-crash-worker.ts');
      fs.writeFileSync(worker, `
import fs from 'node:fs';
import { RunStateStore } from ${JSON.stringify(RUN_STATE_ENTRY)};
const [root, point] = process.argv.slice(2);
const store = new RunStateStore({
  dataDir: root,
  hooks: { [point]: () => { fs.writeFileSync(root + '/remove-crashed.marker', '1'); process.kill(process.pid, 'SIGKILL'); } },
});
store.remove('run-1', { expectedRevision: 1 })
  .then(() => process.exit(2))
  .catch(() => process.exit(3));
`);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(TSX_BIN, [worker, root, point], { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += String(chunk); });
        child.on('error', reject);
        child.on('exit', (code, signal) => {
          if ((signal === 'SIGKILL' || code === 137) && fs.existsSync(path.join(root, 'remove-crashed.marker'))) resolve();
          else reject(new Error(`unexpected exit code=${code} signal=${signal}: ${stderr}`));
        });
      });

      const restarted = new RunStateStore<TestSnapshot>({ dataDir: root });
      const loaded = await restarted.read('run-1');
      expect(loaded === null || loaded.revision === 1).toBe(true);
      expect(await restarted.remove('run-1')).toBe(false);
      expect(await restarted.scan()).toEqual([]);
    }
  }, 25_000);

  it('M1 ack 搬移：activity 条目追加进 activities.jsonl 并推进第四类水位，普通已处理条目与未处理项按规则处理', async () => {
    const root = mkRoot();
    let nowMs = Date.parse('2026-12-11T01:00:00.000Z');
    const store = new RunStateStore<TestSnapshot>({
      dataDir: root,
      lockDir: false,
      now: () => new Date(nowMs).toISOString(),
      processedActivityFromEntry: entry => entry.payload.activity
        ? { id: `activity:run-1:${(entry.payload.activity as { revision: number }).revision}`, ...(entry.payload.activity as object) }
        : null,
    });
    const activities = Array.from({ length: 230 }, (_, i) => ({
      id: `act-${i}`,
      kind: 'workunit.status_changed',
      payload: { activity: { revision: i + 1, type: 'updated', timestamp: new Date(nowMs).toISOString() } },
      createdAt: new Date(nowMs).toISOString(),
    }));
    const plain = Array.from({ length: 5 }, (_, i) => ({
      id: `plain-${i}`,
      kind: 'other',
      payload: {},
      createdAt: new Date(nowMs).toISOString(),
    }));
    const pending = { id: 'pending-1', kind: 'workunit.created', payload: {}, createdAt: new Date(nowMs).toISOString() };
    await store.create(makeSnapshot('run-1'), { outbox: [...activities, ...plain, pending] });
    await store.ackOutbox('run-1', [...activities, ...plain].map(entry => entry.id));

    const kept = (await store.read('run-1'))!.outbox;
    // 已处理条目（含 activity 与普通条目）全部移出 state；未处理项保留且永不压缩。
    expect(kept.map(entry => entry.id)).toEqual(['pending-1']);
    // activity 历史不受 30 天/条数 cap 约束，长期追加供 Overview 90 天投影重建。
    const committed = await store.readHistoryLog('run-1', 'activities');
    expect(committed).toHaveLength(230);
    expect(committed[0]).toMatchObject({ id: 'activity:run-1:1', revision: 1, type: 'updated' });
    const state = await store.read('run-1');
    expect(state?.history?.activities.count).toBe(230);
    expect(state?.history?.activities.offset).toBe(fs.statSync(logPath(root, 'activities')).size);

    // 崩溃于「append 已 fsync、state 未提交」的重试语义：同 ID 重 ack 不重复追加。
    const raw = JSON.parse(fs.readFileSync(statePath(root, 'run-1'), 'utf8'));
    raw.outbox = [
      ...raw.outbox,
      { id: 'act-retry', kind: 'workunit.status_changed', payload: { activity: { revision: 999, type: 'updated', timestamp: new Date(nowMs).toISOString() } }, createdAt: new Date(nowMs).toISOString() },
    ];
    fs.writeFileSync(statePath(root, 'run-1'), JSON.stringify(raw));
    await store.ackOutbox('run-1', ['act-retry']);
    await store.ackOutbox('run-1', ['act-retry']);
    expect(await store.readHistoryLog('run-1', 'activities', { ids: ['activity:run-1:999'] })).toHaveLength(1);
  });

  it('崩溃窗口：activities append+fsync 后 state 提交前失败，重试先截断未提交尾部再续写，不重复不丢', async () => {
    const root = mkRoot();
    let failAppend = true;
    const activityHook = (entry: import('../index').RunOutboxEntry): import('../index').RunHistoryEntry | null => entry.payload.activity
      ? { id: `activity:run-1:${(entry.payload.activity as { revision: number }).revision}`, ...(entry.payload.activity as object) }
      : null;
    const store = new RunStateStore<TestSnapshot>({
      dataDir: root,
      lockDir: false,
      now: () => new Date().toISOString(),
      hooks: {
        afterAppend: () => {
          if (failAppend) throw new Error('injected crash after activities append+fsync');
        },
      },
      processedActivityFromEntry: activityHook,
    });
    await store.create(makeSnapshot('run-1'), {
      outbox: [{
        id: 'ob-crash', kind: 'workunit.status_changed',
        payload: { activity: { revision: 1, type: 'updated', timestamp: new Date().toISOString() } },
        createdAt: new Date().toISOString(),
      }],
    });

    // 第一次 ack：JSONL 已 append+fsync，afterAppend 注入崩溃 → state 未提交，outbox 条目原样保留
    await expect(store.ackOutbox('run-1', ['ob-crash'])).rejects.toThrow('injected crash');
    const logFile = logPath(root, 'activities');
    expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toHaveLength(1);
    const crashed = JSON.parse(fs.readFileSync(statePath(root, 'run-1'), 'utf8'));
    expect(crashed.outbox.map((entry: { id: string }) => entry.id)).toEqual(['ob-crash']);
    expect(crashed.history?.activities?.count ?? 0).toBe(0);

    // 重启重试：同稳定 ID 先按旧水位截断未提交尾部再续写——日志无重复，state 一次提交成功
    failAppend = false;
    const restarted = new RunStateStore<TestSnapshot>({ dataDir: root, lockDir: false, processedActivityFromEntry: activityHook });
    await restarted.ackOutbox('run-1', ['ob-crash']);
    expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toHaveLength(1);
    const state = await restarted.read('run-1');
    expect(state?.outbox).toEqual([]);
    expect(state?.history?.activities).toMatchObject({ count: 1 });
    expect(fs.statSync(logFile).size).toBe(state?.history?.activities.offset);
  });
});
