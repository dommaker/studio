import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  RunStateStore,
  type RunHistoryMap,
} from '../index';
import type { AtomicWriteHooks } from '../../file-io';
import type { RunSnapshotBase } from '../types';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const RUN_STATE_ENTRY = pathToFileURL(path.resolve(__dirname, '..', 'index.ts')).href;

interface TestSnapshot extends RunSnapshotBase {
  title: string;
}

interface TestHistory extends RunHistoryMap {
  attempts: { id: string; attempt: number; status: string };
  steps: { id: string; attemptId: string; summary: string };
  receipts: { id: string; effectId: string; outcome: string };
}

const NOW = '2026-12-15T00:00:00.000Z';
let roots: string[];
let clock: number;

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-state-history-'));
  roots.push(root);
  return root;
}

function makeSnapshot(id: string, overrides: Partial<TestSnapshot> = {}): TestSnapshot {
  return {
    id,
    status: 'active',
    title: `Run ${id}`,
    createdAt: NOW,
    updatedAt: NOW,
    currentAssignmentId: 'att-1',
    assignments: [{ id: 'att-1', attempt: 1, status: 'running' }],
    ...overrides,
  };
}

function makeStore(root: string, hooks?: AtomicWriteHooks): RunStateStore<TestSnapshot, TestHistory> {
  return new RunStateStore<TestSnapshot, TestHistory>({
    dataDir: root,
    lockDir: false,
    now: () => new Date(++clock).toISOString(),
    hooks,
  });
}

function runDir(root: string, runId = 'run-1'): string {
  return path.join(root, 'workunits', 'runs', runId);
}

function logPath(root: string, log: 'attempts' | 'steps' | 'receipts', runId = 'run-1'): string {
  return path.join(runDir(root, runId), `${log}.jsonl`);
}

beforeEach(() => {
  roots = [];
  clock = Date.parse('2026-12-15T01:00:00.000Z');
});

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('RunStateStore 同事务历史 append 与提交水位读取', () => {
  it('updateWithHistory 在同一事务追加三类 JSONL 并提交水位；readHistory/readHistoryLog 返回已提交记录', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'));

    const updated = await store.updateWithHistory('run-1', current => ({
      snapshot: { ...current.snapshot, status: 'in_review' },
    }), {
      expectedRevision: 1,
      expectedAssignmentId: 'att-1',
      history: {
        attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }],
        steps: [{ id: 'step-1', attemptId: 'att-1', summary: '实现完成' }],
        receipts: [{ id: 'rcpt-1', effectId: 'eff-1', outcome: 'succeeded' }],
      },
    });

    expect(updated?.revision).toBe(2);
    expect(updated?.snapshot.status).toBe('in_review');
    for (const log of ['attempts', 'steps', 'receipts'] as const) {
      const wm = updated!.history![log];
      expect(wm.count).toBe(1);
      expect(wm.offset).toBeGreaterThan(0);
      expect(fs.statSync(logPath(root, log)).size).toBe(wm.offset);
      expect(fs.statSync(logPath(root, log)).mode & 0o777).toBe(0o600);
    }
    expect(fs.statSync(runDir(root)).mode & 0o777).toBe(0o700);

    const all = await store.readHistory('run-1');
    expect(all).toEqual({
      attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }],
      steps: [{ id: 'step-1', attemptId: 'att-1', summary: '实现完成' }],
      receipts: [{ id: 'rcpt-1', effectId: 'eff-1', outcome: 'succeeded' }],
      activities: [],
    });
    expect(await store.readHistoryLog('run-1', 'steps')).toEqual([
      { id: 'step-1', attemptId: 'att-1', summary: '实现完成' },
    ]);
  });

  it('普通 update / ackOutbox 原样保留历史水位，不重写历史文件；无历史 run 读取为空', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'), {
      outbox: [{ id: 'ob-1', kind: 'workunit.created', payload: {}, createdAt: NOW }],
    });
    expect(await store.readHistory('run-1')).toEqual({ attempts: [], steps: [], receipts: [], activities: [] });

    const withHistory = await store.updateWithHistory('run-1', c => ({
      snapshot: { ...c.snapshot, title: 'v2' },
    }), {
      expectedRevision: 1,
      history: current => ({
        attempts: [{ id: `att-${current.revision}`, attempt: current.revision, status: 'succeeded' }],
      }),
    });
    const attemptsBefore = fs.readFileSync(logPath(root, 'attempts'), 'utf8');

    const updated = await store.update('run-1', c => ({ snapshot: { ...c.snapshot, title: 'v3' } }), { expectedRevision: 2 });
    expect(updated?.history).toEqual(withHistory?.history);
    const acked = await store.ackOutbox('run-1', ['ob-1'], { expectedRevision: 3 });
    expect(acked?.history).toEqual(withHistory?.history);
    expect(fs.readFileSync(logPath(root, 'attempts'), 'utf8')).toBe(attemptsBefore);
    expect((await store.readHistoryLog('run-1', 'attempts')).map(e => e.id)).toEqual(['att-1']);
    expect(fs.existsSync(logPath(root, 'steps'))).toBe(false);
    expect(fs.existsSync(logPath(root, 'receipts'))).toBe(false);
  });

  it('CAS 失败、Attempt fencing 拒绝、mutator 返回 null、validate 抛错或条目缺 id 时均零历史写入', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'));

    await expect(store.updateWithHistory('run-1', c => ({ snapshot: { ...c.snapshot, title: 'stale' } }), {
      expectedRevision: 99,
      history: { attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }] },
    })).rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'revision' });

    await expect(store.updateWithHistory('run-1', c => ({ snapshot: { ...c.snapshot, title: 'late' } }), {
      expectedRevision: 1,
      expectedAssignmentId: 'att-late',
      history: { attempts: [{ id: 'att-late', attempt: 2, status: 'succeeded' }] },
    })).rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'fencing' });

    expect(await store.updateWithHistory('run-1', () => null, {
      history: { attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }] },
    })).toBeNull();

    await expect(store.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
      history: { steps: [{ summary: 'no id' } as never] },
    })).rejects.toMatchObject({ name: 'RunStateValidationError' });

    expect(fs.readdirSync(runDir(root))).toEqual(['state.json']);

    await expect(store.updateWithHistory('run-1', c => ({ snapshot: { ...c.snapshot, status: 'done' } }), {
      validate: () => { throw new Error('missing receipt'); },
      history: { attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }] },
    })).rejects.toThrow('missing receipt');

    expect((await store.read('run-1'))?.revision).toBe(1);
    expect(await store.readHistory('run-1')).toEqual({ attempts: [], steps: [], receipts: [], activities: [] });
  });

  it('create 支持同事务初始历史；readHistoryLog 支持 ids/offset/limit 过滤；remove 清理历史文件且不污染同名重建', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'), {
      history: {
        steps: [
          { id: 's1', attemptId: 'att-1', summary: '一' },
          { id: 's2', attemptId: 'att-1', summary: '二' },
          { id: 's3', attemptId: 'att-2', summary: '三' },
        ],
      },
    });

    expect((await store.readHistoryLog('run-1', 'steps', { ids: ['s3', 's1'] })).map(e => e.id)).toEqual(['s1', 's3']);
    expect((await store.readHistoryLog('run-1', 'steps', { offset: 1, limit: 1 })).map(e => e.id)).toEqual(['s2']);
    expect(await store.readHistory('missing-run')).toEqual({ attempts: [], steps: [], receipts: [], activities: [] });
    expect(await store.readHistoryLog('missing-run', 'attempts')).toEqual([]);

    expect(await store.remove('run-1', { expectedRevision: 1 })).toBe(true);
    expect(fs.existsSync(runDir(root))).toBe(false);
    await store.create(makeSnapshot('run-1'));
    expect(await store.readHistory('run-1')).toEqual({ attempts: [], steps: [], receipts: [], activities: [] });
  });

  it('create 同时收到 codec 与显式历史时合并两路增量', async () => {
    const root = mkRoot();
    const store = new RunStateStore<TestSnapshot, TestHistory>({
      dataDir: root,
      lockDir: false,
      snapshotCodec: {
        split: (_current, next) => ({
          snapshot: next,
          history: { steps: [{ id: 'codec-step', attemptId: 'att-1', summary: 'codec' }] },
        }),
        join: state => state.snapshot,
      },
    });

    await store.create(makeSnapshot('run-1'), {
      history: { steps: [{ id: 'explicit-step', attemptId: 'att-1', summary: 'explicit' }] },
    });

    expect((await store.readHistoryLog('run-1', 'steps')).map(entry => entry.id))
      .toEqual(['codec-step', 'explicit-step']);
  });
});

describe('RunStateStore 未提交尾部隔离与稳定 ID 去重', () => {
  it('append 后 state 提交前抛错：超水位尾部对所有读口不可见；同稳定 ID 重试截断续写不重复', async () => {
    const root = mkRoot();
    await makeStore(root).create(makeSnapshot('run-1'));
    const crashing = makeStore(root, {
      afterAppend: filePath => {
        if (filePath.endsWith('attempts.jsonl')) throw new Error('crash-after-append');
      },
    });

    await expect(crashing.updateWithHistory('run-1', c => ({
      snapshot: { ...c.snapshot, title: 'uncommitted' },
    }), {
      expectedRevision: 1,
      history: {
        attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }],
        steps: [{ id: 'step-1', attemptId: 'att-1', summary: '未提交' }],
      },
    })).rejects.toThrow('crash-after-append');

    const restarted = makeStore(root);
    expect((await restarted.read('run-1'))?.revision).toBe(1);
    expect(await restarted.readHistory('run-1')).toEqual({ attempts: [], steps: [], receipts: [], activities: [] });
    expect((await restarted.scan()).map(s => s.revision)).toEqual([1]);
    expect(fs.readFileSync(logPath(root, 'attempts'), 'utf8')).toContain('att-1');

    const committed = await restarted.updateWithHistory('run-1', c => ({
      snapshot: { ...c.snapshot, title: 'committed' },
    }), {
      expectedRevision: 1,
      history: {
        attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }],
        steps: [{ id: 'step-1', attemptId: 'att-1', summary: '已提交' }],
      },
    });
    expect(committed?.revision).toBe(2);
    expect((await restarted.readHistoryLog('run-1', 'attempts')).map(e => e.id)).toEqual(['att-1']);
    expect(fs.readFileSync(logPath(root, 'attempts'), 'utf8').trim().split('\n')).toHaveLength(1);

    const idempotent = await restarted.updateWithHistory('run-1', c => ({
      snapshot: { ...c.snapshot, title: 'v3' },
    }), {
      expectedRevision: 2,
      history: { attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }] },
    });
    expect(idempotent?.history?.attempts).toEqual(committed?.history?.attempts);
    expect((await restarted.readHistoryLog('run-1', 'attempts')).map(e => e.id)).toEqual(['att-1']);

    await expect(restarted.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
      expectedRevision: 3,
      history: { attempts: [{ id: 'att-1', attempt: 1, status: 'failed' }] },
    })).rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'history-id' });
    expect((await restarted.readHistoryLog('run-1', 'attempts'))[0]?.status).toBe('succeeded');
  });

  it('显式历史重试在 64KiB 尾窗外仍按稳定 ID 幂等并拒绝异内容冲突', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    const first = { id: 'step-old', attemptId: 'att-1', summary: 'x'.repeat(70 * 1024) };
    await store.create(makeSnapshot('run-1'), {
      history: {
        steps: [first, { id: 'step-latest', attemptId: 'att-1', summary: 'latest' }],
      },
    });

    await store.updateWithHistory('run-1', current => ({ snapshot: current.snapshot }), {
      history: { steps: [first] },
    });
    expect((await store.readHistoryLog('run-1', 'steps')).map(entry => entry.id))
      .toEqual(['step-old', 'step-latest']);

    await expect(store.updateWithHistory('run-1', current => ({ snapshot: current.snapshot }), {
      history: { steps: [{ ...first, summary: 'conflicting retry' }] },
    })).rejects.toMatchObject({ name: 'RunStateConflictError', reason: 'history-id' });
    expect((await store.readHistoryLog('run-1', 'steps')).map(entry => entry.id))
      .toEqual(['step-old', 'step-latest']);
  });

  it('state rename 后故障（afterRename）：历史与水位已提交可见，重启可继续提交', async () => {
    const root = mkRoot();
    await makeStore(root).create(makeSnapshot('run-1'));
    const failing = makeStore(root, {
      afterRename: target => {
        if (target.endsWith('state.json')) throw new Error('boom-after-state-rename');
      },
    });
    await expect(failing.updateWithHistory('run-1', c => ({ snapshot: { ...c.snapshot, title: 'committed' } }), {
      expectedRevision: 1,
      history: { receipts: [{ id: 'rcpt-1', effectId: 'eff-1', outcome: 'succeeded' }] },
    })).rejects.toThrow('boom-after-state-rename');

    const restarted = makeStore(root);
    expect((await restarted.read('run-1'))?.revision).toBe(2);
    expect((await restarted.readHistory('run-1')).receipts).toEqual([{ id: 'rcpt-1', effectId: 'eff-1', outcome: 'succeeded' }]);
    expect((await restarted.scan()).map(s => s.revision)).toEqual([2]);
  });

  it('崩溃留下无换行的半行尾部时，后续提交先截断到水位再写入，JSONL 不粘连', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'));
    const first = await store.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
      history: { receipts: [{ id: 'rcpt-1', effectId: 'eff-1', outcome: 'succeeded' }] },
    });
    fs.appendFileSync(logPath(root, 'receipts'), '{"id":"rcpt-2","effectId":"eff');

    const second = await store.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
      expectedRevision: first!.revision,
      history: { receipts: [{ id: 'rcpt-2', effectId: 'eff-2', outcome: 'failed' }] },
    });
    expect(second?.history?.receipts.count).toBe(2);
    expect((await store.readHistoryLog('run-1', 'receipts')).map(e => e.id)).toEqual(['rcpt-1', 'rcpt-2']);
  });
});

describe('RunStateStore 真实子进程 SIGKILL 与启动/读口 fail-closed', () => {
  it('afterAppend 处 kill -9（持真实跨进程锁）：state 未提交尾部不可见，重启重试同 ID 不重复', async () => {
    const root = mkRoot();
    await makeStore(root).create(makeSnapshot('run-1'));
    const worker = path.join(root, 'history-crash-worker.ts');
    fs.writeFileSync(worker, `
import fs from 'node:fs';
import { RunStateStore } from ${JSON.stringify(RUN_STATE_ENTRY)};
const root = process.argv[2];
const store = new RunStateStore({
  dataDir: root,
  hooks: {
    afterAppend: filePath => {
      if (filePath.endsWith('attempts.jsonl')) {
        fs.writeFileSync(root + '/crashed.marker', '1');
        process.kill(process.pid, 'SIGKILL');
      }
    },
  },
});
store.updateWithHistory('run-1', c => ({ snapshot: { ...c.snapshot, title: 'crashed' } }), {
  expectedRevision: 1,
  expectedAssignmentId: 'att-1',
  history: {
    attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }],
    steps: [{ id: 'step-1', attemptId: 'att-1', summary: '崩溃前写入' }],
  },
}).then(() => process.exit(2)).catch(() => process.exit(3));
`);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(TSX_BIN, [worker, root], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', (code, signal) => {
        if ((signal === 'SIGKILL' || code === 137) && fs.existsSync(path.join(root, 'crashed.marker'))) resolve();
        else reject(new Error(`unexpected exit code=${code} signal=${signal}: ${stderr}`));
      });
    });

    const restarted = makeStore(root);
    expect((await restarted.read('run-1'))?.revision).toBe(1);
    expect(fs.existsSync(logPath(root, 'attempts'))).toBe(true);
    expect(await restarted.readHistory('run-1')).toEqual({ attempts: [], steps: [], receipts: [], activities: [] });
    expect((await restarted.scan()).map(s => s.revision)).toEqual([1]);

    const committed = await restarted.updateWithHistory('run-1', c => ({
      snapshot: { ...c.snapshot, title: 'recovered' },
    }), {
      expectedRevision: 1,
      expectedAssignmentId: 'att-1',
      history: {
        attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }],
        steps: [{ id: 'step-1', attemptId: 'att-1', summary: '恢复后提交' }],
      },
    });
    expect(committed?.revision).toBe(2);
    expect((await restarted.readHistory('run-1')).attempts.map(e => e.id)).toEqual(['att-1']);
    expect(fs.readFileSync(logPath(root, 'attempts'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(fs.readFileSync(logPath(root, 'steps'), 'utf8').trim().split('\n')).toHaveLength(1);
  }, 20_000);

  it.each([
    ['已提交前缀为坏 JSON 行', (fp: string, offset: number) => {
      const raw = fs.readFileSync(fp, 'utf8');
      fs.writeFileSync(fp, 'BROKEN-LINE\n' + raw.slice('BROKEN-LINE\n'.length, offset));
    }],
    ['文件短于已提交水位', (fp: string, offset: number) => {
      fs.truncateSync(fp, offset - 1);
    }],
  ])('已提交历史损坏（%s）：readHistory/readHistoryLog/updateWithHistory/scan 全部 fail-closed 不覆盖', async (_label, corrupt) => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'));
    const committed = await store.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
      history: { attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }] },
    });
    const fp = logPath(root, 'attempts');
    const offset = committed!.history!.attempts.offset;
    const before = fs.readFileSync(fp, 'utf8');
    corrupt(fp, offset);
    const corrupted = fs.readFileSync(fp, 'utf8');
    expect(corrupted).not.toBe(before);

    await expect(store.readHistory('run-1')).rejects.toMatchObject({ name: 'RunStateValidationError' });
    await expect(store.readHistoryLog('run-1', 'attempts')).rejects.toMatchObject({ name: 'RunStateValidationError' });
    await expect(makeStore(root).scan()).rejects.toMatchObject({ name: 'RunStateValidationError' });
    await expect(store.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
      history: { attempts: [{ id: 'att-2', attempt: 2, status: 'succeeded' }] },
    })).rejects.toMatchObject({ name: 'RunStateValidationError' });
    expect(fs.readFileSync(fp, 'utf8')).toBe(corrupted);
    expect((await store.read('run-1'))?.revision).toBe(2);
  });

  it('水位未对齐行边界或条数与水位不符时 fail-closed', async () => {
    const root = mkRoot();
    const store = makeStore(root);
    await store.create(makeSnapshot('run-1'));
    await store.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
      history: { steps: [{ id: 's1', attemptId: 'att-1', summary: 'x' }] },
    });
    const stateFile = path.join(runDir(root), 'state.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state.history.steps.offset -= 1;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    await expect(store.readHistory('run-1')).rejects.toMatchObject({ name: 'RunStateValidationError' });
    await expect(store.scan()).rejects.toMatchObject({ name: 'RunStateValidationError' });
  });

  it('umask 022 下历史目录 0700/文件 0600；历史宽松权限在下次追加时修复', async () => {
    const root = mkRoot();
    const prevUmask = process.umask(0o022);
    try {
      const store = makeStore(root);
      await store.create(makeSnapshot('run-1'));
      await store.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
        history: { attempts: [{ id: 'att-1', attempt: 1, status: 'succeeded' }] },
      });
      expect(fs.statSync(runDir(root)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(logPath(root, 'attempts')).mode & 0o777).toBe(0o600);

      fs.chmodSync(runDir(root), 0o755);
      fs.chmodSync(logPath(root, 'attempts'), 0o644);
      await store.updateWithHistory('run-1', c => ({ snapshot: c.snapshot }), {
        history: { attempts: [{ id: 'att-2', attempt: 2, status: 'succeeded' }] },
      });
      expect(fs.statSync(runDir(root)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(logPath(root, 'attempts')).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(prevUmask);
    }
  });
});
