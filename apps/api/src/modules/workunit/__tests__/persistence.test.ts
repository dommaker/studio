import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { WorkUnitSnapshotConflictError, WorkUnitStore } from '../persistence.js';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../persistence-types.js';

function snapshot(id: string, updatedAt = new Date().toISOString()): WorkUnitSnapshot {
  return {
    id,
    parentId: null,
    type: 'task',
    scope: id,
    assigneeId: null,
    status: 'unassigned',
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: null,
    projectPath: null,
    metadata: null,
    createdAt: updatedAt,
    updatedAt,
    claimedAt: null,
    completedAt: null,
  };
}

function createdEvent(value: WorkUnitSnapshot): WorkUnitEvent {
  return {
    type: 'created',
    wuId: value.id,
    timestamp: value.updatedAt,
    data: value as unknown as Record<string, unknown>,
  };
}

describe('WorkUnit persistence', () => {
  let root: string;
  let store: WorkUnitStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'workunit-persistence-'));
    store = new WorkUnitStore(createFileStoreCore(root));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects a stale CAS write without changing the committed snapshot', async () => {
    const original = snapshot('wu-1', '2026-01-01T00:00:00.000Z');
    await store.commitSnapshot(createdEvent(original), original);
    const accepted = { ...original, scope: 'accepted', updatedAt: '2026-01-01T00:00:01.000Z' };
    await store.commitSnapshot({ type: 'updated', wuId: original.id, timestamp: accepted.updatedAt, data: accepted as unknown as Record<string, unknown> }, accepted, {
      expectedUpdatedAt: original.updatedAt,
    });

    const rejected = { ...original, scope: 'rejected', updatedAt: '2026-01-01T00:00:02.000Z' };
    await expect(store.commitSnapshot(
      { type: 'updated', wuId: original.id, timestamp: rejected.updatedAt, data: rejected as unknown as Record<string, unknown> },
      rejected,
      { expectedUpdatedAt: original.updatedAt },
    )).rejects.toBeInstanceOf(WorkUnitSnapshotConflictError);

    expect(await store.getIndex({ id: original.id })).toEqual([accepted]);
  });
});

describe('WorkUnitStore 原子 commitSnapshot / remove 竞争', () => {
  let root: string;
  let store: WorkUnitStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'workunit-persistence-race-'));
    store = new WorkUnitStore(createFileStoreCore(root));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('CAS 提交与删除同锁交错：删除先获锁则 CAS 抛冲突；CAS 先获锁则落完整新版后由删除移除，无幻影成功', async () => {
    const original = snapshot('wu-race', '2026-01-01T00:00:00.000Z');
    await store.commitSnapshot(createdEvent(original), original);

    // 1) 删除先拿到锁（在 CAS 提交进入锁前完成）：带 expectedUpdatedAt 的提交必须抛冲突
    const deletedFirst = snapshot('wu-race', '2026-01-01T00:00:05.000Z');
    await store.commitRemoval({ type: 'closed', wuId: original.id, timestamp: deletedFirst.updatedAt, data: { deleted: true } }, original.id);
    await expect(store.commitSnapshot(
      { type: 'updated', wuId: original.id, timestamp: deletedFirst.updatedAt },
      deletedFirst,
      { expectedUpdatedAt: original.updatedAt },
    )).rejects.toBeInstanceOf(WorkUnitSnapshotConflictError);
    expect(await store.getIndex({ id: original.id })).toEqual([]);

    // 2) 可控交错：CAS 提交持锁卡在 afterTempWrite，删除排队等锁；CAS 落盘后删除执行，提交方拿到真实 revision
    await store.commitSnapshot(createdEvent(original), original);
    const core = createFileStoreCore(root);
    let releaseWrite!: () => void;
    const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
    let enteredWrite!: () => void;
    const entered = new Promise<void>(resolve => { enteredWrite = resolve; });
    const gatedStore = new WorkUnitStore(core, {
      runStateStore: new (await import('@dommaker/studio-shared/run-state')).RunStateStore({
        core,
        hooks: {
          afterTempWrite: async (_tmp, target) => {
            if (String(target).endsWith(`${path.sep}runs${path.sep}wu-race${path.sep}state.json`)) {
              enteredWrite();
              await gate;
            }
          },
        },
      }),
    });
    const casCommit = gatedStore.commitSnapshot(
      { type: 'updated', wuId: original.id, timestamp: deletedFirst.updatedAt },
      deletedFirst,
      { expectedUpdatedAt: original.updatedAt },
    );
    await entered;
    const removal = store.commitRemoval(
      { type: 'closed', wuId: original.id, timestamp: '2026-01-01T00:00:06.000Z', data: { deleted: true } },
      original.id,
    );
    releaseWrite();
    await Promise.all([casCommit, removal]);
    expect(await store.getIndex({ id: original.id })).toEqual([]);
  });

  it('跨进程删除与迟到 Attempt fencing 可控交错：remove 先获锁后迟到回写抛冲突，不复活 Run、不写 state/outbox', async () => {
    const { spawn } = await import('node:child_process');
    const { pathToFileURL } = await import('node:url');
    const original = snapshot('wu-late', '2026-01-01T00:00:00.000Z');
    original.currentAssignmentId = 'att-1';
    original.assignments = [{
      id: 'att-1', workUnitId: original.id, attempt: 1, previousAssignmentId: null,
      status: 'running', reason: 'claim', createdAt: original.createdAt, updatedAt: original.updatedAt,
      tokenCount: 0, transcriptCount: 0, progress: [], evidence: [],
    }];
    original.status = 'active';
    original.assigneeId = 'inst-1';
    original.claimedAt = original.createdAt;
    await store.commitSnapshot(createdEvent(original), original);

    const repoRoot = path.resolve(__dirname, '../../../../../..');
    const entry = pathToFileURL(path.resolve(__dirname, '..', 'persistence.ts')).href;
    const worker = path.join(root, 'remove-worker.mjs');
    fs.writeFileSync(worker, `
      const { createFileStoreCore } = await import(${JSON.stringify(pathToFileURL(path.resolve(repoRoot, 'packages/studio-shared/src/file-io.ts')).href)});
      const { WorkUnitStore } = await import(${JSON.stringify(entry)});
      await new WorkUnitStore(createFileStoreCore(process.argv[2])).commitRemoval(
        { type: 'closed', wuId: 'wu-late', timestamp: new Date().toISOString(), data: { deleted: true } },
        'wu-late',
      );
    `);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), worker, root], {
        cwd: repoRoot,
        env: { ...process.env, STUDIO_DATA_DIR: root },
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`remove worker exited ${code}: ${stderr}`)));
    });

    const late = {
      ...original,
      scope: 'late-attempt-write',
      updatedAt: '2026-01-01T00:00:10.000Z',
      metadata: JSON.stringify({ late: true }),
    };
    await expect(store.commitSnapshot(
      { type: 'updated', wuId: original.id, timestamp: late.updatedAt },
      late,
      { expectedUpdatedAt: original.updatedAt, expectedAssignmentId: 'att-1', notify: 'status_changed' },
    )).rejects.toBeInstanceOf(WorkUnitSnapshotConflictError);

    expect(await store.getIndex({ id: original.id })).toEqual([]);
    expect(fs.existsSync(path.join(root, 'workunits', 'runs', original.id, 'state.json'))).toBe(false);
    const eventsPath = path.join(root, 'workunits', 'events.jsonl');
    expect(fs.existsSync(eventsPath)).toBe(false);
  }, 20_000);

  it('upsertSnapshot 与 removeSnapshot 并发交错：不存在锁外预读覆盖窗口，最终态与串行顺序严格一致', async () => {
    const initial = snapshot('wu-upsert', '2026-01-01T00:00:00.000Z');
    await store.upsertSnapshot(initial);
    await Promise.all([
      store.upsertSnapshot({ ...initial, scope: 'concurrent-upsert', updatedAt: '2026-01-01T00:00:01.000Z' }),
      store.removeSnapshot(initial.id),
    ]);
    const after = await store.getIndex({ id: initial.id });
    expect(after.length === 0 || after[0]?.scope === 'concurrent-upsert').toBe(true);
  });
});
