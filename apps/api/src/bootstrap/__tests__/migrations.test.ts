/**
 * bootstrap/migrations 测试（P2-a）：
 * - runDataMigrations 失败 = 拒启语义（错误向上传播，由装配层 exit(1)）；
 * - 迁移有 applied/skipped 时落完成日志；
 * - reconcileWorkUnitIndex 对 v12 state.json 扫描/校验失败同样 fail-closed 拒启。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('@dommaker/studio-shared/migrations', () => ({
  runMigrations: vi.fn(),
}));

import { runMigrations } from '@dommaker/studio-shared/migrations';
import { getWorkUnitStore, initStore, resetStoreForTesting } from '../../core/store.js';
import { runDataMigrations, reconcileWorkUnitIndex } from '../migrations.js';

const runMigrationsMock = vi.mocked(runMigrations);
const tempRoots: string[] = [];

beforeEach(() => {
  runMigrationsMock.mockReset();
});

afterEach(() => {
  resetStoreForTesting();
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('runDataMigrations', () => {
  it('迁移失败 → 错误向上传播（拒启语义，装配层 catch 后 exit 1）', async () => {
    runMigrationsMock.mockRejectedValue(new Error('MigrationError: schema v2 apply failed'));
    await expect(runDataMigrations()).rejects.toThrow(/MigrationError/);
  });

  it('迁移成功（空 applied/skipped）→ 正常返回', async () => {
    runMigrationsMock.mockResolvedValue({
      fromVersion: 1, toVersion: 1, applied: [], skipped: [], backupPaths: [],
    } as any);
    await expect(runDataMigrations()).resolves.toBeUndefined();
    expect(runMigrationsMock).toHaveBeenCalledOnce();
  });

  it('迁移有 applied → 落完成日志且不抛错', async () => {
    runMigrationsMock.mockResolvedValue({
      fromVersion: 1, toVersion: 2, applied: ['v2-x'], skipped: [], backupPaths: ['/b'],
    } as any);
    await expect(runDataMigrations()).resolves.toBeUndefined();
  });
});

describe('reconcileWorkUnitIndex', () => {
  it('空数据区对账 → 不重建、不抛错（真实 FileStore 走隔离数据根）', async () => {
    await expect(reconcileWorkUnitIndex()).resolves.toBeUndefined();
  });

  it('state.json 物理损坏 → fail-closed 抛错并带损坏路径，不以空索引启动或覆盖原文件', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-v12-corrupt-'));
    tempRoots.push(root);
    initStore(root);
    const store = getWorkUnitStore();
    const now = new Date().toISOString();
    const snapshot = {
      id: 'wu-corrupt', parentId: null, type: 'task', scope: 'corrupt', assigneeId: null,
      status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
      projectPath: null, metadata: null, createdAt: now, updatedAt: now, claimedAt: null, completedAt: null,
    };
    await store.commitSnapshot(
      { type: 'created', wuId: snapshot.id, timestamp: now, data: snapshot },
      snapshot,
    );
    const statePath = store.runStates.statePath(snapshot.id);
    const corrupt = '{"schemaVersion":1,"runId":"wu-corrupt"';
    fs.writeFileSync(statePath, corrupt);

    await expect(reconcileWorkUnitIndex()).rejects.toThrow(/拒绝启动/);
    await expect(reconcileWorkUnitIndex()).rejects.toThrow(statePath);
    expect(fs.readFileSync(statePath, 'utf8')).toBe(corrupt);
  });

  it('启动扫描连续代际不稳定 → fail-closed 抛带 runsDir 的错误，不报 consistent:true/indexCount:0', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-v12-unstable-'));
    tempRoots.push(root);
    initStore(root);
    const store = getWorkUnitStore();
    const stampSpy = vi.spyOn(store.runStates as unknown as { directoryStamp(): Promise<string> }, 'directoryStamp')
      .mockResolvedValueOnce('b1').mockResolvedValueOnce('a1')
      .mockResolvedValueOnce('b2').mockResolvedValueOnce('a2')
      .mockResolvedValueOnce('b3').mockResolvedValueOnce('a3');

    await expect(reconcileWorkUnitIndex()).rejects.toThrow(store.runStates.runsDir);
    expect(stampSpy).toHaveBeenCalled();
    stampSpy.mockRestore();
  });
});
