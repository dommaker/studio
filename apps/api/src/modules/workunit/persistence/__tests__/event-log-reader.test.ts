import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { FileWorkUnitEventLogReader } from '../event-log-reader.js';
import type { WorkUnitEvent } from '../../persistence-types.js';

const ISO = '2026-11-01T11:00:00.000Z';

function event(id: string): WorkUnitEvent {
  return { type: 'created', wuId: id, timestamp: ISO };
}

describe('FileWorkUnitEventLogReader', () => {
  let root: string;
  let eventsFile: string;
  let reader: FileWorkUnitEventLogReader;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-event-log-reader-'));
    eventsFile = path.join(root, 'workunits', 'events.jsonl');
    reader = new FileWorkUnitEventLogReader(createFileStoreCore(root));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(content: string): void {
    fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
    fs.writeFileSync(eventsFile, content);
  }

  it('只暴露稳定 sourceId；ENOENT 与空文件返回 null head', async () => {
    expect(reader.sourceId).toMatch(/^[a-f0-9]{64}$/);
    expect(reader.sourceId).not.toContain(root);
    expect(new FileWorkUnitEventLogReader(createFileStoreCore(root)).sourceId).toBe(reader.sourceId);
    await expect(reader.readCommitted(null)).resolves.toEqual({ head: null, events: [], reset: false });

    write('');
    await expect(reader.readCommitted(null)).resolves.toEqual({ head: null, events: [], reset: false });
  });

  it('只读完整行、跳过坏行，半行完成后再提交增量', async () => {
    write(`${JSON.stringify(event('wu-1'))}\nnot-json\n${JSON.stringify({ ...event('bad-date'), timestamp: 'bad' })}\n{"type":"created"`);

    const first = await reader.readCommitted(null);
    expect(first.reset).toBe(false);
    expect(first.events.map(row => row.wuId)).toEqual(['wu-1']);
    expect(first.head?.offset).toBe(fs.readFileSync(eventsFile).lastIndexOf('{"type":"created"'));

    await expect(reader.readCommitted(first.head)).resolves.toEqual({ head: first.head, events: [], reset: false });

    fs.appendFileSync(eventsFile, `,"wuId":"wu-2","timestamp":"${ISO}"}\n${JSON.stringify(event('wu-3'))}\n`);
    const second = await reader.readCommitted(first.head);
    expect(second.reset).toBe(false);
    expect(second.events.map(row => row.wuId)).toEqual(['wu-2', 'wu-3']);
    expect(second.head?.offset).toBe(fs.statSync(eventsFile).size);
  });

  it('换 inode 或 offset 回退时 reset 并从零重读', async () => {
    write(`${JSON.stringify(event('old'))}\n`);
    const initial = await reader.readCommitted(null);

    const replacement = `${eventsFile}.next`;
    fs.writeFileSync(replacement, `${JSON.stringify(event('new-1'))}\n${JSON.stringify(event('new-2'))}\n`);
    fs.renameSync(replacement, eventsFile);
    const rotated = await reader.readCommitted(initial.head);
    expect(rotated.reset).toBe(true);
    expect(rotated.events.map(row => row.wuId)).toEqual(['new-1', 'new-2']);

    write(`${JSON.stringify(event('short'))}\n`);
    const truncated = await reader.readCommitted(rotated.head);
    expect(truncated.reset).toBe(true);
    expect(truncated.events.map(row => row.wuId)).toEqual(['short']);
  });

  it('旧 offset 非行边界时保持 fail-closed，不提交重放结果', async () => {
    write(`${JSON.stringify(event('wu-1'))}\n${JSON.stringify(event('wu-2'))}\n`);
    const initial = await reader.readCommitted(null);
    const invalid = { ...initial.head!, offset: initial.head!.offset - 2 };

    await expect(reader.readCommitted(invalid)).rejects.toThrow('WorkUnit event projection offset is not a line boundary');
  });

  it('projection 锁继续使用原 events.jsonl.overview.lock 路径', async () => {
    await reader.withProjectionLock(async () => {
      expect(fs.existsSync(`${eventsFile}.overview.lock`)).toBe(true);
    });
  });
});

describe('FileWorkUnitEventLogReader v12 outbox 活动读口', () => {
  it('纯 v12 根按 revision 游标增量返回 created/claimed/blocked，重启与 ack 压缩后不重复不丢窗口', async () => {
    const { WorkUnitStore } = await import('../../persistence.js');
    const { getWorkUnitStore, initStore, resetStoreForTesting } = await import('../../../../core/store.js');
    const v12Root = fs.mkdtempSync(path.join(os.tmpdir(), 'wu-v12-event-reader-'));
    try {
      resetStoreForTesting();
      initStore(v12Root);
      const serviceStore = getWorkUnitStore();
      const baseTime = Date.now();
      const base = {
        id: 'wu-v12', parentId: null, type: 'task', scope: 'v12', assigneeId: null,
        status: 'unassigned', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
        projectPath: null, metadata: null,
        createdAt: new Date(baseTime).toISOString(), updatedAt: new Date(baseTime).toISOString(),
        claimedAt: null, completedAt: null,
      };
      await serviceStore.commitSnapshot(
        { type: 'created', wuId: base.id, timestamp: base.createdAt, data: base },
        base,
      );
      await serviceStore.claimWorkUnit(base.id, 'inst-1');
      const blockedAt = new Date(baseTime + 2000).toISOString();
      await serviceStore.commitSnapshot(
        { type: 'blocked', wuId: base.id, timestamp: blockedAt },
        {
          ...base, status: 'blocked', assigneeId: 'inst-1',
          updatedAt: blockedAt, claimedAt: blockedAt,
          metadata: JSON.stringify({ waitingForInput: true, waitingReason: 'clarify' }),
        },
        { notify: 'status_changed' },
      );
      const state = JSON.parse(fs.readFileSync(serviceStore.runStates.statePath(base.id), 'utf8'));
      state.outbox = state.outbox.map((entry: { id: string; payload: Record<string, unknown> }) => ({
        ...entry, processedAt: blockedAt, payload: { activity: entry.payload.activity },
      }));
      fs.writeFileSync(serviceStore.runStates.statePath(base.id), JSON.stringify(state));

      const v12Reader = new FileWorkUnitEventLogReader(createFileStoreCore(v12Root), { runStates: serviceStore.runStates });
      const first = await v12Reader.readCommitted(null);
      expect(first.reset).toBe(false);
      expect(first.events.map(e => e.type)).toEqual(['created', 'claimed', 'blocked']);
      expect(first.events[1].data?.assigneeId).toBe('inst-1');

      const restartedStore = new WorkUnitStore(createFileStoreCore(v12Root));
      const restartedReader = new FileWorkUnitEventLogReader(createFileStoreCore(v12Root), { runStates: restartedStore.runStates });
      const second = await restartedReader.readCommitted(first.head);
      expect(second.events).toEqual([]);
      expect(second.reset).toBe(false);

      await serviceStore.updateMetadata(base.id, latest => ({ ...latest, touched: true }));
      const third = await restartedReader.readCommitted(second.head);
      expect(third.events).toEqual([]);
    } finally {
      resetStoreForTesting();
      fs.rmSync(v12Root, { recursive: true, force: true });
    }
  });
});
