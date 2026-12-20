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
import { RunStateStore, type RunHistoryMap, type RunSnapshotBase } from '../../run-state';

interface HistoryMap extends RunHistoryMap {
  attempts: { id: string; attempt: number; status: string };
  steps: { id: string; step: number };
  receipts: { id: string; effectId: string; outcome: string };
  activities: { id: string; revision: number; type: string; timestamp: string };
}

const NOW = '2026-12-15T00:00:00.000Z';
let roots: string[];

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v14-migration-'));
  roots.push(root);
  return root;
}

function stateFile(root: string, id = 'run-1'): string {
  return path.join(root, 'data', 'workunits', 'runs', id, 'state.json');
}

function runDir(root: string, id = 'run-1'): string {
  return path.join(root, 'data', 'workunits', 'runs', id);
}

function snapshot(id: string): RunSnapshotBase {
  return { id, status: 'active', createdAt: NOW, updatedAt: NOW };
}

/**
 * 造一个 v13 形态 Run：已处理 activity 以压缩形态留在 state outbox（30 天窗口内不受 cap 截断），
 * history 为三键水位；manifest v13。这正是 greenfield M1 之前 v13 代码的落盘形状。
 */
async function seedV13Run(root: string, id = 'run-1'): Promise<void> {
  const store = new RunStateStore({ dataDir: path.join(root, 'data'), lockDir: false });
  await store.create(snapshot(id), {
    outbox: [
      {
        id: `outbox:${id}:1:status_changed`, kind: 'workunit.status_changed',
        payload: {
          activity: { revision: 1, type: 'created', timestamp: NOW },
          history: { attempts: { offset: 0, count: 0 }, steps: { offset: 0, count: 0 }, receipts: { offset: 0, count: 0 } },
        },
        createdAt: NOW, processedAt: NOW,
      },
      {
        id: `outbox:${id}:2:status_changed`, kind: 'workunit.status_changed',
        payload: { activity: { revision: 2, type: 'claimed', timestamp: NOW, assigneeId: 'inst-1' } },
        createdAt: NOW, processedAt: NOW,
      },
      {
        id: `outbox:${id}:3:status_changed`, kind: 'workunit.status_changed',
        payload: {},
        createdAt: NOW, processedAt: NOW,
      },
      {
        id: `outbox:${id}:4:status_changed`, kind: 'workunit.status_changed',
        payload: { activity: { revision: 4, type: 'blocked', timestamp: NOW, waitingForInput: true, waitingReason: 'clarify' } },
        createdAt: NOW,
      },
    ],
  });
  // 手写 v13 形状：三键 history（v14 起缺 activities 一律 fail-closed）
  const raw = JSON.parse(fs.readFileSync(stateFile(root, id), 'utf8'));
  raw.history = {
    attempts: { offset: 0, count: 0 },
    steps: { offset: 0, count: 0 },
    receipts: { offset: 0, count: 0 },
  };
  fs.writeFileSync(stateFile(root, id), JSON.stringify(raw));
  fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 13, updatedAt: NOW }));
}

beforeEach(() => {
  roots = [];
  vi.stubEnv('STUDIO_DATA_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('v14 已处理 activity 搬移显式迁移与最低版本闸门', () => {
  it('CURRENT/MIN 均为 15；v13 存量区正常启动 fail-closed 指向 studio migrate', async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(17);
    expect(MIN_SUPPORTED_SCHEMA_VERSION).toBe(17);
    const root = mkRoot();
    await seedV13Run(root);

    const err = await runMigrations(root).catch(e => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect(err.message).toContain('studio migrate');
    expect(await readSchemaVersion(root)).toBe(13);
    expect(err.backupPaths).toEqual([]);
  });

  it('显式迁移搬移 processed activity 到 activities.jsonl：四键水位、outbox 只留未处理、envelope/快照不变、逐项对账', async () => {
    const root = mkRoot();
    await seedV13Run(root);
    const before = JSON.parse(fs.readFileSync(stateFile(root), 'utf8'));

    const migrated = await runMigrationsExplicitly(root);
    expect(migrated.applied).toEqual(['v14-activity-history', 'v15-assignment-identity', 'v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(migrated.backupPaths.some(p => p.includes('data.bak-'))).toBe(true);
    expect(await readSchemaVersion(root)).toBe(17);

    const raw = JSON.parse(fs.readFileSync(stateFile(root), 'utf8'));
    expect(raw.revision).toBe(before.revision);
    expect(raw.updatedAt).toBe(before.updatedAt);
    expect(raw.snapshot).toEqual(before.snapshot);
    // 已处理条目（含无 activity 的普通条目）全部移出 state；未处理条目永留
    expect(raw.outbox.map((e: { id: string }) => e.id)).toEqual(['outbox:run-1:4:status_changed']);
    expect(raw.history).toEqual({
      attempts: { offset: 0, count: 0 },
      steps: { offset: 0, count: 0 },
      receipts: { offset: 0, count: 0 },
      activities: { offset: fs.statSync(path.join(runDir(root), 'activities.jsonl')).size, count: 2 },
    });
    expect(fs.statSync(path.join(runDir(root), 'activities.jsonl')).mode & 0o777).toBe(0o600);

    // activities.jsonl：已处理条目的 activity 按 outbox 顺序搬移并加稳定 id
    //（无 activity 的普通条目跳过；未处理条目（revision 4）永留 outbox，不搬移）
    const lines = fs.readFileSync(path.join(runDir(root), 'activities.jsonl'), 'utf8').trim().split('\n');
    expect(lines.map(line => JSON.parse(line))).toEqual([
      { id: 'activity:run-1:1', revision: 1, type: 'created', timestamp: NOW },
      { id: 'activity:run-1:2', revision: 2, type: 'claimed', timestamp: NOW, assigneeId: 'inst-1' },
    ]);

    // 对账后新读口可读：RunStateStore 读取不再 fail-closed，activities 历史按水位返回
    const store = new RunStateStore<RunSnapshotBase, HistoryMap>({ dataDir: path.join(root, 'data'), lockDir: false });
    const state = await store.read('run-1');
    expect(state?.outbox).toHaveLength(1);
    const activities = await store.readHistoryLog('run-1', 'activities');
    expect(activities.map(a => a.id)).toEqual(['activity:run-1:1', 'activity:run-1:2']);

    // 幂等：重复执行零副作用（state 字节不变、不新增备份）
    const bytes = fs.readFileSync(stateFile(root), 'utf8');
    const repeat = await runMigrationsExplicitly(root);
    expect(repeat.applied).toEqual([]);
    expect(repeat.backupPaths).toEqual([]);
    expect(fs.readFileSync(stateFile(root), 'utf8')).toBe(bytes);
  });

  it('可重入：中断现场（run-1 已搬移、run-2 未搬）续跑只补剩余 Run；损坏 state fail-closed 拒抬版', async () => {
    const root = mkRoot();
    await seedV13Run(root, 'run-1');
    await runMigrationsExplicitly(root);
    const migratedBytes = fs.readFileSync(stateFile(root, 'run-1'), 'utf8');

    // 模拟中断：manifest 退回 v13，新增一个未迁移 Run
    fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 13, updatedAt: NOW }));
    await seedV13Run(root, 'run-2');
    const resumed = await runMigrationsExplicitly(root);
    expect(resumed.applied).toEqual(['v14-activity-history', 'v15-assignment-identity', 'v16-attempt-hot-data', 'v17-merge-lifecycle']);
    expect(fs.readFileSync(stateFile(root, 'run-1'), 'utf8')).toBe(migratedBytes);
    const raw2 = JSON.parse(fs.readFileSync(stateFile(root, 'run-2'), 'utf8'));
    expect(raw2.history.activities.count).toBe(2);
    expect(raw2.outbox).toHaveLength(1);

    // 损坏 state：迁移 fail-closed，manifest 保持 v13
    fs.writeFileSync(path.join(root, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 13, updatedAt: NOW }));
    fs.writeFileSync(stateFile(root, 'run-2'), '{"schemaVersion":1,"runId":"run-2","revision":');
    await expect(runMigrationsExplicitly(root)).rejects.toBeInstanceOf(MigrationError);
    expect(await readSchemaVersion(root)).toBe(13);
  });
});
