import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { LegacyV11WorkUnitStore } from '../legacy-v11-store.js';
import type { WorkUnitSnapshot } from '../../persistence-types.js';

function snapshot(id: string, overrides: Partial<WorkUnitSnapshot> = {}): WorkUnitSnapshot {
  const now = '2026-12-10T00:00:00.000Z';
  return {
    id, parentId: null, type: 'task', scope: id, assigneeId: null, status: 'unassigned',
    failureType: null, retryCount: 0, timeoutAt: null, channelId: null, projectPath: null,
    metadata: null, createdAt: now, updatedAt: now, claimedAt: null, completedAt: null,
    ...overrides,
  };
}

describe('LegacyV11WorkUnitStore（v11→v12 迁移参照实现）', () => {
  let root: string;
  let store: LegacyV11WorkUnitStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-v11-ref-'));
    store = new LegacyV11WorkUnitStore(createFileStoreCore(root));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('基本提交/点读/删除写入 v11 事件正本与索引，不创建 v12 runs/ 目录', async () => {
    const initial = snapshot('wu-1');
    await store.commitSnapshot(
      { type: 'created', wuId: initial.id, timestamp: initial.createdAt, data: initial as unknown as Record<string, unknown> },
      initial,
    );
    expect((await store.getIndex({ id: 'wu-1' }))[0]).toEqual(initial);
    expect(fs.existsSync(path.join(root, 'workunits', 'events.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'workunits', 'runs'))).toBe(false);

    const updated = await store.updateMetadata('wu-1', current => ({ ...current, stepCount: 1 }));
    expect(JSON.parse(updated!.metadata!)).toEqual({ stepCount: 1 });

    await store.commitRemoval(
      { type: 'closed', wuId: 'wu-1', timestamp: new Date().toISOString(), data: { deleted: true } },
      'wu-1',
    );
    expect(await store.getIndex()).toEqual([]);
    const rebuilt = await store.rebuildIndex();
    expect(rebuilt).toEqual([]);
    const events = fs.readFileSync(path.join(root, 'workunits', 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(events.map(e => e.type)).toEqual(['created', 'updated', 'closed']);
    expect(events[2].data).toMatchObject({ deleted: true });
  });

  it('reconcileIndex 从 legacy pending 恢复无事件直写索引，作为迁移前对账参照', async () => {
    const direct = snapshot('legacy-only', { status: 'active' });
    const wuDir = path.join(root, 'workunits');
    fs.mkdirSync(path.join(wuDir, 'current'), { recursive: true });
    fs.writeFileSync(path.join(wuDir, 'index.json'), `${JSON.stringify(direct)}\n`);
    fs.writeFileSync(path.join(wuDir, 'current', 'legacy-pending.json'), '{"version":1}\n');

    const result = await store.reconcileIndex();
    expect(result.rebuilt).toBe(true);
    expect(await store.getIndex()).toEqual([direct]);
    expect(fs.existsSync(path.join(wuDir, 'current', 'legacy-pending.json'))).toBe(false);
  });
});
