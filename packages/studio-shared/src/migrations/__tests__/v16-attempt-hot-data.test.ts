import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CURRENT_SCHEMA_VERSION,
  MigrationError,
  MIN_SUPPORTED_SCHEMA_VERSION,
  readSchemaVersion,
  runMigrations,
  runMigrationsExplicitly,
} from '../index';

const NOW = '2026-12-16T00:00:00.000Z';
let roots: string[];

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v16-migration-'));
  roots.push(root);
  return root;
}

function stateFile(root: string, id: string): string {
  return path.join(root, 'data', 'workunits', 'runs', id, 'state.json');
}

function seedV15Area(root: string): void {
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 15, updatedAt: NOW }));
}

interface RunSeed {
  snapshot: Record<string, unknown>;
  outbox?: unknown[];
  revision?: number;
  updatedAt?: string;
}

function writeRun(root: string, id: string, seed: RunSeed): void {
  const dir = path.dirname(stateFile(root, id));
  fs.mkdirSync(dir, { recursive: true });
  const state = {
    schemaVersion: 1,
    runId: id,
    revision: seed.revision ?? 3,
    updatedAt: seed.updatedAt ?? NOW,
    snapshot: { id, status: 'active', createdAt: NOW, updatedAt: NOW, ...seed.snapshot },
    outbox: seed.outbox ?? [],
    history: {
      attempts: { offset: 0, count: 0 },
      steps: { offset: 0, count: 0 },
      receipts: { offset: 0, count: 0 },
      activities: { offset: 0, count: 0 },
    },
  };
  fs.writeFileSync(stateFile(root, id), JSON.stringify(state));
}

function readState(root: string, id: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(stateFile(root, id), 'utf8'));
}

function metadataOf(state: Record<string, any>): Record<string, unknown> {
  return JSON.parse(state.snapshot.metadata);
}

beforeEach(() => {
  roots = [];
  vi.stubEnv('STUDIO_DATA_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('v16 当前 Attempt 热数据唯一正本显式迁移', () => {
  it('CURRENT/MIN 均为 17；v15 存量区正常启动 fail-closed 指向 studio migrate', async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(17);
    expect(MIN_SUPPORTED_SCHEMA_VERSION).toBe(17);
    const root = mkRoot();
    seedV15Area(root);

    const err = await runMigrations(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('studio migrate');
    expect(await readSchemaVersion(root)).toBe(15);
    expect(err.backupPaths).toEqual([]);
  });

  it('归属明确：legacy execution/metadata 的 session/worktree 字段搬到当前 Assignment 并清旧键，envelope 与 outbox 不变', async () => {
    const root = mkRoot();
    seedV15Area(root);
    const assignment = { id: 'a-current', status: 'running' };
    const outbox = [{
      id: 'outbox:1', kind: 'workunit.activity', createdAt: NOW,
      payload: { snapshot: { id: 'wu-1', execution: { worktreePath: '/legacy/wt' } } },
    }];
    writeRun(root, 'wu-1', {
      snapshot: {
        currentAssignmentId: 'a-current',
        assignments: [assignment, { id: 'a-old', status: 'failed' }],
        execution: {
          sessionId: 'sess-1', cliSessionId: 'cli-1', provider: 'claude',
          worktreePath: '/wt/one', worktreeBranch: 'feat/one',
          worktreeBaseBranch: 'main', worktreeBaseRepo: '/repo',
          stepCount: 4, consecutiveStuck: 1,
        },
        metadata: JSON.stringify({
          worktreePath: '/wt/one', sessionId: 'sess-1', progressLog: ['kept'],
        }),
      },
      outbox,
    });

    const migrated = await runMigrationsExplicitly(root);
    expect(migrated.applied).toEqual(['v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(migrated.backupPaths.some(p => p.includes('data.bak-'))).toBe(true);
    expect(await readSchemaVersion(root)).toBe(17);

    const state = readState(root, 'wu-1');
    const current = state.snapshot.assignments.find((a: any) => a.id === 'a-current');
    expect(current).toMatchObject({
      sessionId: 'sess-1', cliSessionId: 'cli-1',worktreePath: '/wt/one',
      worktreeBranch: 'feat/one', worktreeBaseBranch: 'main', worktreeBaseRepo: '/repo',
    });
    expect(state.snapshot.execution).toEqual({
      provider: 'claude', stepCount: 4, consecutiveStuck: 1,
    });
    const metadata = metadataOf(state);
    expect(metadata.worktreePath).toBeUndefined();
    expect(metadata.sessionId).toBeUndefined();
    expect(metadata.progressLog).toEqual(['kept']);
    expect(state.revision).toBe(3);
    expect(state.updatedAt).toBe(NOW);
    expect(state.outbox).toEqual(outbox);
    expect(state.snapshot.assignments.find((a: any) => a.id === 'a-old')).toEqual({ id: 'a-old', status: 'failed' });
  });

  it('归属歧义保留旧键不搬：execution/metadata 冲突、其它 Assignment 持有不同值、当前 Attempt 无法定位', async () => {
    const root = mkRoot();
    seedV15Area(root);
    writeRun(root, 'wu-conflict-value', {
      snapshot: {
        currentAssignmentId: 'a1',
        assignments: [{ id: 'a1' }],
        execution: { sessionId: 's-exec' },
        metadata: JSON.stringify({ sessionId: 's-meta' }),
      },
    });
    writeRun(root, 'wu-other-attempt', {
      snapshot: {
        currentAssignmentId: 'a1',
        assignments: [{ id: 'a1' }, { id: 'a0', worktreePath: '/old/wt' }],
        execution: { worktreePath: '/new/wt' },
      },
    });
    writeRun(root, 'wu-dangling', {
      snapshot: {
        currentAssignmentId: 'missing',
        assignments: [{ id: 'a1' }],
        execution: { sessionId: 'sess-x', worktreePath: '/wt/x' },
        metadata: JSON.stringify({ worktreeBranch: 'feat/x' }),
      },
    });
    writeRun(root, 'wu-no-current', {
      snapshot: {
        assignments: [{ id: 'a1' }],
        execution: { sessionId: 'sess-y' },
      },
    });

    const migrated = await runMigrationsExplicitly(root);
    expect(migrated.applied).toEqual(['v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(await readSchemaVersion(root)).toBe(17);

    const conflict = readState(root, 'wu-conflict-value');
    expect(conflict.snapshot.assignments).toEqual([{ id: 'a1' }]);
    expect(conflict.snapshot.execution.sessionId).toBe('s-exec');
    expect(metadataOf(conflict).sessionId).toBe('s-meta');

    const other = readState(root, 'wu-other-attempt');
    expect(other.snapshot.assignments).toEqual([{ id: 'a1' }, { id: 'a0', worktreePath: '/old/wt' }]);
    expect(other.snapshot.execution.worktreePath).toBe('/new/wt');

    for (const id of ['wu-dangling', 'wu-no-current']) {
      const state = readState(root, id);
      expect(state.snapshot.assignments).toEqual([{ id: 'a1' }]);
      expect(state.snapshot.execution.sessionId).toBeDefined();
    }
    expect(metadataOf(readState(root, 'wu-dangling')).worktreeBranch).toBe('feat/x');
  });

  it('幂等：重复执行零副作用（state 字节不变、不新增备份）', async () => {
    const root = mkRoot();
    seedV15Area(root);
    writeRun(root, 'wu-1', {
      snapshot: {
        currentAssignmentId: 'a1', assignments: [{ id: 'a1' }],
        execution: { sessionId: 'sess-1' }, metadata: JSON.stringify({ worktreeBranch: 'feat/one' }),
      },
    });
    await runMigrationsExplicitly(root);
    const bytes = fs.readFileSync(stateFile(root, 'wu-1'), 'utf8');

    const repeat = await runMigrationsExplicitly(root);
    expect(repeat.applied).toEqual([]);
    expect(repeat.backupPaths).toEqual([]);
    expect(fs.readFileSync(stateFile(root, 'wu-1'), 'utf8')).toBe(bytes);
  });

  it('可重入：中断现场（run-1 已迁、run-2 未迁）续跑只补剩余 Run', async () => {
    const root = mkRoot();
    seedV15Area(root);
    writeRun(root, 'wu-1', {
      snapshot: { currentAssignmentId: 'a1', assignments: [{ id: 'a1' }], execution: { sessionId: 'sess-1' } },
    });
    await runMigrationsExplicitly(root);
    const migratedBytes = fs.readFileSync(stateFile(root, 'wu-1'), 'utf8');

    fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 15, updatedAt: NOW }));
    writeRun(root, 'wu-2', {
      snapshot: { currentAssignmentId: 'a2', assignments: [{ id: 'a2' }], metadata: JSON.stringify({ worktreePath: '/wt/two' }) },
    });
    const resumed = await runMigrationsExplicitly(root);
    expect(resumed.applied).toEqual(['v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(fs.readFileSync(stateFile(root, 'wu-1'), 'utf8')).toBe(migratedBytes);
    expect(readState(root, 'wu-2').snapshot.assignments[0].worktreePath).toBe('/wt/two');
  });

  it('损坏 state / 非法 outbox 失败拒绝抬版，manifest 保持 v15', async () => {
    const root = mkRoot();
    seedV15Area(root);
    fs.mkdirSync(path.dirname(stateFile(root, 'wu-bad')), { recursive: true });
    fs.writeFileSync(stateFile(root, 'wu-bad'), '{"schemaVersion":1,"runId":"wu-bad","revision":');
    const err = await runMigrationsExplicitly(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(await readSchemaVersion(root)).toBe(15);

    fs.rmSync(path.dirname(stateFile(root, 'wu-bad')), { recursive: true, force: true });
    writeRun(root, 'wu-bad-outbox', {
      snapshot: { currentAssignmentId: 'a1', assignments: [{ id: 'a1' }], execution: { sessionId: 'sess-1' } },
      outbox: [{ id: 'bad', kind: 'x', payload: {}, createdAt: 'not-a-date' }],
    });
    const outboxErr = await runMigrationsExplicitly(root).catch(e => e);
    expect(outboxErr).toBeInstanceOf(MigrationError);
    expect(outboxErr.message).toContain('拒绝抬版');
    expect(await readSchemaVersion(root)).toBe(15);
  });

  it('无热字段的旧夹具快照保持原样', async () => {
    const root = mkRoot();
    seedV15Area(root);
    writeRun(root, 'wu-plain', { snapshot: {} });
    await runMigrationsExplicitly(root);
    const state = readState(root, 'wu-plain');
    expect(state.snapshot.execution).toBeUndefined();
    expect(state.snapshot.metadata).toBeUndefined();
    expect(state.snapshot.assignments).toBeUndefined();
  });
});
