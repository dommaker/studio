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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v15-migration-'));
  roots.push(root);
  return root;
}

function stateFile(root: string, id: string): string {
  return path.join(root, 'data', 'workunits', 'runs', id, 'state.json');
}

function seedAgent(root: string, id: string, files: { profile?: unknown; state?: unknown }): void {
  const dir = path.join(root, 'data', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  if (files.profile !== undefined) fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(files.profile));
  if (files.state !== undefined) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(files.state));
}

function seedRegistry(root: string): void {
  seedAgent(root, 'role-1', { profile: { id: 'role-1', name: 'Role One' } });
  seedAgent(root, 'inst-1', { state: { id: 'inst-1', roleId: 'role-1', pid: 100 } });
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

function seedV14Area(root: string): void {
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 14, updatedAt: NOW }));
}

function readState(root: string, id: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(stateFile(root, id), 'utf8'));
}

beforeEach(() => {
  roots = [];
  vi.stubEnv('STUDIO_DATA_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('v15 归属字段去双语义显式迁移', () => {
  it('CURRENT/MIN 均为 15；v14 存量区正常启动 fail-closed 指向 studio migrate', async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(17);
    expect(MIN_SUPPORTED_SCHEMA_VERSION).toBe(17);
    const root = mkRoot();
    seedV14Area(root);

    const err = await runMigrations(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('studio migrate');
    expect(await readSchemaVersion(root)).toBe(14);
    expect(err.backupPaths).toEqual([]);
  });

  it('显式迁移按登记表区分角色/实例：三字段落盘、outbox snapshot 同步、历史活动与 revision 不变、逐项对账', async () => {
    const root = mkRoot();
    seedV14Area(root);
    seedRegistry(root);
    const activity = { revision: 2, type: 'claimed', timestamp: NOW, assigneeId: 'inst-1' };
    writeRun(root, 'wu-legacy-instance', {
      snapshot: { assigneeId: 'inst-1', assigneeRoleId: 'role-1' },
      outbox: [{
        id: 'outbox:1', kind: 'workunit.claimed', createdAt: NOW,
        payload: {
          snapshot: { id: 'wu-legacy-instance', status: 'active', assigneeId: 'inst-1', assigneeRoleId: 'role-1' },
          activity,
        },
      }],
    });
    writeRun(root, 'wu-instance-only', { snapshot: { assigneeId: 'inst-1' } });
    writeRun(root, 'wu-profile-only', { snapshot: { assigneeId: 'role-1', assigneeRoleId: 'role-1' } });
    writeRun(root, 'wu-unassigned', { snapshot: { assigneeId: null, assigneeRoleId: null } });

    const migrated = await runMigrationsExplicitly(root);
    expect(migrated.applied).toEqual(['v15-assignment-identity', 'v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(migrated.backupPaths.some(p => p.includes('data.bak-'))).toBe(true);
    expect(await readSchemaVersion(root)).toBe(17);

    const legacy = readState(root, 'wu-legacy-instance');
    expect(legacy.snapshot.assigneeId).toBe('role-1');
    expect(legacy.snapshot.assigneeRoleId).toBe('role-1');
    expect(legacy.snapshot.assigneeInstanceId).toBe('inst-1');
    expect(legacy.revision).toBe(3);
    expect(legacy.updatedAt).toBe(NOW);
    expect(legacy.outbox[0].payload.snapshot.assigneeId).toBe('role-1');
    expect(legacy.outbox[0].payload.snapshot.assigneeRoleId).toBe('role-1');
    expect(legacy.outbox[0].payload.snapshot.assigneeInstanceId).toBe('inst-1');
    expect(legacy.outbox[0].payload.activity).toEqual(activity);

    const instanceOnly = readState(root, 'wu-instance-only').snapshot;
    expect(instanceOnly.assigneeId).toBe('role-1');
    expect(instanceOnly.assigneeRoleId).toBe('role-1');
    expect(instanceOnly.assigneeInstanceId).toBe('inst-1');

    const profileOnly = readState(root, 'wu-profile-only').snapshot;
    expect(profileOnly.assigneeId).toBe('role-1');
    expect(profileOnly.assigneeRoleId).toBe('role-1');
    expect(profileOnly.assigneeInstanceId).toBeNull();

    const unassigned = readState(root, 'wu-unassigned').snapshot;
    expect(unassigned.assigneeId).toBeNull();
    expect(unassigned.assigneeRoleId).toBeNull();
    expect(unassigned.assigneeInstanceId).toBeNull();
  });

  it('幂等：重复执行零副作用（state 字节不变、不新增备份）', async () => {
    const root = mkRoot();
    seedV14Area(root);
    seedRegistry(root);
    writeRun(root, 'wu-1', { snapshot: { assigneeId: 'inst-1', assigneeRoleId: 'role-1' } });
    await runMigrationsExplicitly(root);
    const bytes = fs.readFileSync(stateFile(root, 'wu-1'), 'utf8');

    const repeat = await runMigrationsExplicitly(root);
    expect(repeat.applied).toEqual([]);
    expect(repeat.backupPaths).toEqual([]);
    expect(fs.readFileSync(stateFile(root, 'wu-1'), 'utf8')).toBe(bytes);
  });

  it('可重入：中断现场（run-1 已迁、run-2 未迁）续跑只补剩余 Run', async () => {
    const root = mkRoot();
    seedV14Area(root);
    seedRegistry(root);
    writeRun(root, 'wu-1', { snapshot: { assigneeId: 'inst-1', assigneeRoleId: 'role-1' } });
    await runMigrationsExplicitly(root);
    const migratedBytes = fs.readFileSync(stateFile(root, 'wu-1'), 'utf8');

    fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 14, updatedAt: NOW }));
    writeRun(root, 'wu-2', { snapshot: { assigneeId: 'role-1', assigneeRoleId: 'role-1' } });
    const resumed = await runMigrationsExplicitly(root);
    expect(resumed.applied).toEqual(['v15-assignment-identity', 'v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(fs.readFileSync(stateFile(root, 'wu-1'), 'utf8')).toBe(migratedBytes);
    expect(readState(root, 'wu-2').snapshot.assigneeInstanceId).toBeNull();
  });

  it.each([
    ['角色冲突', { assigneeId: 'inst-1', assigneeRoleId: 'role-2' }],
    ['未知归属（既非 profile 也非已登记实例）', { assigneeId: 'ghost-user' }],
    ['已迁移快照角色不一致', { assigneeId: 'role-1', assigneeRoleId: 'role-2', assigneeInstanceId: 'inst-1' }],
  ])('%s：拒绝抬版并报出 WU ID，manifest 保持 v14', async (_label, snapshot) => {
    const root = mkRoot();
    seedV14Area(root);
    seedRegistry(root);
    writeRun(root, 'wu-conflict', { snapshot });

    const err = await runMigrationsExplicitly(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('wu-conflict');
    expect(err.message).toContain('拒绝抬版');
    expect(await readSchemaVersion(root)).toBe(14);
  });

  it('损坏 state / 登记表冲突 fail-closed 拒抬版', async () => {
    const root = mkRoot();
    seedV14Area(root);
    seedRegistry(root);
    fs.mkdirSync(path.dirname(stateFile(root, 'wu-bad')), { recursive: true });
    fs.writeFileSync(stateFile(root, 'wu-bad'), '{"schemaVersion":1,"runId":"wu-bad","revision":');
    const err = await runMigrationsExplicitly(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(await readSchemaVersion(root)).toBe(14);

    fs.rmSync(path.dirname(stateFile(root, 'wu-bad')), { recursive: true, force: true });
    seedAgent(root, 'inst-2', { state: { id: 'inst-1', roleId: 'role-2' } });
    writeRun(root, 'wu-1', { snapshot: { assigneeId: null, assigneeRoleId: null } });
    const conflict = await runMigrationsExplicitly(root).catch(e => e);
    expect(conflict).toBeInstanceOf(MigrationError);
    expect(conflict.message).toContain('实例登记冲突');
    expect(await readSchemaVersion(root)).toBe(14);
  });

  it('无归属字段的旧夹具快照保持原样（向前兼容既有迁移测试语料）', async () => {
    const root = mkRoot();
    seedV14Area(root);
    writeRun(root, 'wu-plain', { snapshot: {} });
    await runMigrationsExplicitly(root);
    const snapshot = readState(root, 'wu-plain').snapshot;
    expect(snapshot.assigneeId).toBeUndefined();
    expect(snapshot.assigneeInstanceId).toBeUndefined();
  });
});
