import crypto from 'node:crypto';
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
import { projectMerge } from '../../../../../apps/api/src/modules/workunit/merge-projection';

const NOW = '2026-12-16T00:00:00.000Z';
let roots: string[];

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v17-migration-'));
  roots.push(root);
  return root;
}

function stateFile(root: string, id: string): string {
  return path.join(root, 'data', 'workunits', 'runs', id, 'state.json');
}

function seedV16Area(root: string): void {
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 16, updatedAt: NOW }));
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
    snapshot: { id, status: 'in_review', createdAt: NOW, updatedAt: NOW, ...seed.snapshot },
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

function metadataOf(state: Record<string, any>): Record<string, any> {
  return JSON.parse(state.snapshot.metadata);
}

const INTENT_BASE = {
  requestedAt: '2026-12-15T10:00:00.000Z',
  sourceBranch: 'feat/x',
  targetBranch: 'main',
};

function effectIdFor(wuId: string, key: string): string {
  return `effect-${crypto.createHash('sha256').update(`${wuId}:${key}`).digest('hex').slice(0, 32)}`;
}

beforeEach(() => {
  roots = [];
  vi.stubEnv('STUDIO_DATA_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('v17 merge 生命周期唯一正本显式迁移', () => {
  it('CURRENT/MIN 均为 17；v16 存量区正常启动 fail-closed 指向 studio migrate', async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(17);
    expect(MIN_SUPPORTED_SCHEMA_VERSION).toBe(17);
    const root = mkRoot();
    seedV16Area(root);
    const err = await runMigrations(root).catch((e) => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('studio migrate');
    expect(await readSchemaVersion(root)).toBe(16);
  });

  it('queued/running 且无 merge effect → 按 newMergeEffect 同规则补 effect 并删除 state/startedAt（delivery 分区）', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-1', {
      snapshot: {
        id: 'wu-1',
        delivery: {
          mergeIntent: { id: 'merge:wu-1', state: 'running', startedAt: NOW, ...INTENT_BASE },
        },
      },
    });

    const migrated = await runMigrationsExplicitly(root);
    expect(migrated.applied).toEqual(['v17-merge-lifecycle']);
    expect(migrated.backupPaths.some(p => p.includes('data.bak-'))).toBe(true);
    expect(await readSchemaVersion(root)).toBe(17);

    const state = readState(root, 'wu-1');
    const intent = state.snapshot.delivery.mergeIntent;
    expect(intent).toEqual({ id: 'merge:wu-1', ...INTENT_BASE });
    expect(state.snapshot.effects).toEqual([{
      id: effectIdFor('wu-1', 'merge:wu-1'),
      workUnitId: 'wu-1',
      kind: 'merge',
      idempotencyKey: 'merge:wu-1',
      trigger: 'automatic',
      status: 'queued',
      attempts: 0,
      maxAttempts: 3,
      createdAt: INTENT_BASE.requestedAt,
      updatedAt: INTENT_BASE.requestedAt,
    }]);
  });

  it('legacy metadata 里的 queued intent → 补 effect 并清理 metadata 中的 state/startedAt', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-legacy', {
      snapshot: {
        metadata: JSON.stringify({
          mergeIntent: { id: 'merge:wu-legacy', state: 'queued', ...INTENT_BASE },
          other: 'kept',
        }),
      },
    });

    await runMigrationsExplicitly(root);
    const state = readState(root, 'wu-legacy');
    const metadata = metadataOf(state);
    expect(metadata.mergeIntent).toEqual({ id: 'merge:wu-legacy', ...INTENT_BASE });
    expect(metadata.other).toBe('kept');
    expect(state.snapshot.effects).toHaveLength(1);
    expect(state.snapshot.effects[0]).toMatchObject({
      kind: 'merge',
      idempotencyKey: 'merge:wu-legacy',
      status: 'queued',
    });
  });

  it('delivery 无 state 且 legacy metadata 有 state → 用 metadata intent 迁移并剥离两处 state/startedAt', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-mixed', {
      snapshot: {
        delivery: { mergeIntent: { id: 'merge:wu-mixed', ...INTENT_BASE } },
        metadata: JSON.stringify({
          mergeIntent: { id: 'merge:wu-mixed', state: 'queued', startedAt: NOW, ...INTENT_BASE },
        }),
      },
    });

    await runMigrationsExplicitly(root);
    const state = readState(root, 'wu-mixed');
    expect(state.snapshot.delivery.mergeIntent).toEqual({ id: 'merge:wu-mixed', ...INTENT_BASE });
    expect(metadataOf(state).mergeIntent).toEqual({ id: 'merge:wu-mixed', ...INTENT_BASE });
    expect(state.snapshot.effects).toHaveLength(1);
    expect(state.snapshot.effects[0]).toMatchObject({
      kind: 'merge',
      idempotencyKey: 'merge:wu-mixed',
      status: 'queued',
    });
    expect(projectMerge(state.snapshot).stage).toBe('queued');

    const bytes = fs.readFileSync(stateFile(root, 'wu-mixed'), 'utf8');
    const repeat = await runMigrationsExplicitly(root);
    expect(repeat.applied).toEqual([]);
    expect(fs.readFileSync(stateFile(root, 'wu-mixed'), 'utf8')).toBe(bytes);
  });

  it('delivery 无 state 且 legacy metadata 为 failed（无 id）→ 补非空 receipt，projectMerge 仍为 failed', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-mixed-failed', {
      snapshot: {
        delivery: { mergeIntent: { ...INTENT_BASE } },
        metadata: JSON.stringify({
          mergeIntent: { state: 'failed', startedAt: NOW, ...INTENT_BASE },
        }),
      },
    });

    await runMigrationsExplicitly(root);
    const state = readState(root, 'wu-mixed-failed');
    expect(state.snapshot.delivery.mergeIntent).toEqual(INTENT_BASE);
    expect(metadataOf(state).mergeIntent).toEqual(INTENT_BASE);
    expect(state.snapshot.delivery.mergeReceipt).toEqual({
      id: 'merge:wu-mixed-failed',
      merged: false,
      targetBranch: 'main',
      verification: { status: 'not-run', ran: [] },
      failure: { kind: 'merge-error' },
    });
    const projection = projectMerge(state.snapshot);
    expect(projection.receipt?.id).toBe('merge:wu-mixed-failed');
    expect(projection.stage).toBe('failed');
  });

  it('legacy metadata failed intent 无 id → receipt.id 回退 merge:<workUnitId>，projectMerge 采纳且保持 failed', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-legacy-failed', {
      snapshot: {
        metadata: JSON.stringify({
          mergeIntent: { state: 'failed', startedAt: NOW, ...INTENT_BASE },
        }),
      },
    });

    await runMigrationsExplicitly(root);
    const state = readState(root, 'wu-legacy-failed');
    expect(metadataOf(state).mergeIntent).toEqual(INTENT_BASE);
    const receipt = metadataOf(state).mergeReceipt;
    expect(receipt.id).toBe('merge:wu-legacy-failed');
    expect(receipt.merged).toBe(false);
    const projection = projectMerge(state.snapshot);
    expect(projection.receipt?.id).toBe('merge:wu-legacy-failed');
    expect(projection.stage).toBe('failed');

    const bytes = fs.readFileSync(stateFile(root, 'wu-legacy-failed'), 'utf8');
    const repeat = await runMigrationsExplicitly(root);
    expect(repeat.applied).toEqual([]);
    expect(fs.readFileSync(stateFile(root, 'wu-legacy-failed'), 'utf8')).toBe(bytes);
  });

  it('已有同幂等键 merge effect → 不重复追加，只删除 intent.state', async () => {
    const root = mkRoot();
    seedV16Area(root);
    const existing = {
      id: effectIdFor('wu-1', 'merge:wu-1'),
      workUnitId: 'wu-1',
      kind: 'merge',
      idempotencyKey: 'merge:wu-1',
      trigger: 'automatic',
      status: 'running',
      attempts: 1,
      maxAttempts: 3,
      createdAt: NOW,
      updatedAt: NOW,
    };
    writeRun(root, 'wu-1', {
      snapshot: {
        delivery: { mergeIntent: { id: 'merge:wu-1', state: 'running', ...INTENT_BASE } },
        effects: [existing],
      },
    });

    await runMigrationsExplicitly(root);
    const state = readState(root, 'wu-1');
    expect(state.snapshot.effects).toEqual([existing]);
    expect(state.snapshot.delivery.mergeIntent).toEqual({ id: 'merge:wu-1', ...INTENT_BASE });
  });

  it('failed 且无 receipt → 补最小失败回执；已有 receipt 保持原样', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-failed-noreceipt', {
      snapshot: {
        delivery: { mergeIntent: { id: 'merge:wu-failed-noreceipt', state: 'failed', ...INTENT_BASE } },
      },
    });
    const receipt = {
      id: 'merge:wu-failed-receipt',
      merged: false,
      targetBranch: 'main',
      verification: { status: 'not-run', ran: [] },
      failure: { kind: 'conflict', detail: 'x', conflictFiles: ['a.ts'] },
    };
    writeRun(root, 'wu-failed-receipt', {
      snapshot: {
        delivery: {
          mergeIntent: { id: 'merge:wu-failed-receipt', state: 'failed', ...INTENT_BASE },
          mergeReceipt: receipt,
        },
      },
    });

    await runMigrationsExplicitly(root);
    const a = readState(root, 'wu-failed-noreceipt');
    expect(a.snapshot.delivery.mergeIntent).toEqual({ id: 'merge:wu-failed-noreceipt', ...INTENT_BASE });
    expect(a.snapshot.delivery.mergeReceipt).toEqual({
      id: 'merge:wu-failed-noreceipt',
      merged: false,
      targetBranch: 'main',
      verification: { status: 'not-run', ran: [] },
      failure: { kind: 'merge-error' },
    });
    const b = readState(root, 'wu-failed-receipt');
    expect(b.snapshot.delivery.mergeReceipt).toEqual(receipt);
    expect(b.snapshot.delivery.mergeIntent).toEqual({ id: 'merge:wu-failed-receipt', ...INTENT_BASE });
  });

  it('succeeded 有终态 receipt → 删 state；缺 receipt 或 receipt 非成功 → 拒绝抬版', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-done', {
      snapshot: {
        delivery: {
          mergeIntent: { id: 'merge:wu-done', state: 'succeeded', ...INTENT_BASE },
          mergeReceipt: {
            id: 'merge:wu-done',
            merged: true,
            mergedAt: NOW,
            mergeCommit: 'abc123',
            targetBranch: 'main',
            verification: { status: 'passed', ran: ['unit'] },
          },
        },
      },
    });
    await runMigrationsExplicitly(root);
    expect(readState(root, 'wu-done').snapshot.delivery.mergeIntent).toEqual({ id: 'merge:wu-done', ...INTENT_BASE });

    const bad = mkRoot();
    seedV16Area(bad);
    writeRun(bad, 'wu-bad', {
      snapshot: {
        delivery: { mergeIntent: { id: 'merge:wu-bad', state: 'succeeded', ...INTENT_BASE } },
      },
    });
    const err = await runMigrationsExplicitly(bad).catch((e) => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('succeeded');
    expect(await readSchemaVersion(bad)).toBe(16);
    expect(readState(bad, 'wu-bad').snapshot.delivery.mergeIntent.state).toBe('succeeded');
  });

  it('幂等：重复执行零副作用（state 字节不变、不新增备份）', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-1', {
      snapshot: {
        delivery: { mergeIntent: { id: 'merge:wu-1', state: 'queued', ...INTENT_BASE } },
      },
    });
    await runMigrationsExplicitly(root);
    const bytes = fs.readFileSync(stateFile(root, 'wu-1'), 'utf8');

    const repeat = await runMigrationsExplicitly(root);
    expect(repeat.applied).toEqual([]);
    expect(repeat.backupPaths).toEqual([]);
    expect(fs.readFileSync(stateFile(root, 'wu-1'), 'utf8')).toBe(bytes);
  });

  it('损坏 state 拒绝抬版，manifest 保持 v16', async () => {
    const root = mkRoot();
    seedV16Area(root);
    fs.mkdirSync(path.dirname(stateFile(root, 'wu-bad')), { recursive: true });
    fs.writeFileSync(stateFile(root, 'wu-bad'), '{"schemaVersion":1,"runId":"wu-bad"');
    const err = await runMigrationsExplicitly(root).catch((e) => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('v17');
    expect(await readSchemaVersion(root)).toBe(16);
  });

  it('无 mergeIntent 的 Run 不写盘（envelope revision/updatedAt 不变）', async () => {
    const root = mkRoot();
    seedV16Area(root);
    writeRun(root, 'wu-plain', { snapshot: { metadata: JSON.stringify({ foo: 'bar' }) } });
    const before = fs.readFileSync(stateFile(root, 'wu-plain'), 'utf8');
    await runMigrationsExplicitly(root);
    expect(fs.readFileSync(stateFile(root, 'wu-plain'), 'utf8')).toBe(before);
  });
});
