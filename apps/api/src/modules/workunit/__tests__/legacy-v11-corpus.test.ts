import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { LegacyV11WorkUnitStore as WorkUnitStore } from '../persistence/legacy-v11-store.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

const FIXTURES = path.join(__dirname, 'fixtures', 'legacy-v11');
const temporaryRoots: string[] = [];

interface ExpectedCorpus {
  schemaVersion: number;
  snapshots: WorkUnitSnapshot[];
  deletedIds: string[];
}

function loadCorpus(name: string): { root: string; expected: ExpectedCorpus } {
  const fixture = path.join(FIXTURES, name);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `workunit-v11-${name}-`));
  temporaryRoots.push(root);
  fs.cpSync(path.join(fixture, 'data'), root, { recursive: true });
  const expected = JSON.parse(fs.readFileSync(path.join(fixture, 'expected.json'), 'utf8')) as ExpectedCorpus;
  expect(expected.schemaVersion).toBe(11);
  expect(JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).schemaVersion).toBe(11);
  return { root, expected };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('v11 固定磁盘语料', () => {
  it('事件正本在启动对账后保留执行、等待、审批、交付和副作用事实', async () => {
    const { root, expected } = loadCorpus('event-sourced');
    const store = new WorkUnitStore(createFileStoreCore(root));

    const reconciled = await store.reconcileIndex();

    expect(reconciled).toMatchObject({
      consistent: false,
      rebuilt: true,
      eventCount: 8,
      indexCount: 1,
      missingInIndex: 5,
      staleInIndex: 1,
      diverged: 0,
    });
    expect(await store.getIndex()).toEqual(expected.snapshots);
    for (const id of expected.deletedIds) expect(await store.getIndex({ id })).toEqual([]);
  });

  it('legacy pending 先于事件恢复，保留无事件直写且不制造新事件', async () => {
    const { root, expected } = loadCorpus('pending-index');
    const store = new WorkUnitStore(createFileStoreCore(root));

    const reconciled = await store.reconcileIndex();

    expect(reconciled).toMatchObject({
      consistent: true,
      rebuilt: true,
      eventCount: 0,
      indexCount: 1,
      missingInIndex: 0,
      staleInIndex: 0,
      diverged: 0,
    });
    expect(await store.getIndex()).toEqual(expected.snapshots);
    expect(fs.existsSync(path.join(root, 'workunits', 'current', 'legacy-pending.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'workunits', 'events.jsonl'))).toBe(false);
  });
});
