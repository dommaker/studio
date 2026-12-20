import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { DirEntityStore } from '../dir-entity-store.js';

interface Entry {
  id: string;
  status: string;
  updatedAt: string;
}

describe('core/persistence/DirEntityStore', () => {
  let tmpDir: string;
  let store: DirEntityStore<Entry, { status?: string }>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'dir-entity-store-'));
    const core = createFileStoreCore(tmpDir);
    store = new DirEntityStore(core, {
      entityPath: id => path.join(tmpDir, 'entries', id, 'entry.json'),
      listDir: () => path.join(tmpDir, 'entries'),
      matchesFilter: (entry, filter) => !filter?.status || entry.status === filter.status,
      notFound: id => `Entry not found: ${id}`,
      alreadyExists: id => `Entry already exists: ${id}`,
      deleteWholeDir: false,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('provides the shared directory CRUD algorithm with domain-owned paths and messages', async () => {
    const entry = { id: 'one', status: 'active', updatedAt: '2026-01-01T00:00:00.000Z' };
    await store.create('one', entry);
    await expect(store.get('one')).resolves.toEqual(entry);
    await expect(store.list({ status: 'active' })).resolves.toEqual([entry]);
    await expect(store.create('one', entry)).rejects.toThrow('Entry already exists: one');

    await store.update('one', { status: 'inactive', updatedAt: '2000-01-01T00:00:00.000Z' });
    const updated = await store.get('one');
    expect(updated?.status).toBe('inactive');
    expect(updated?.updatedAt).not.toBe('2000-01-01T00:00:00.000Z');

    await store.delete('one');
    await expect(store.get('one')).resolves.toBeNull();
    await expect(store.delete('one')).rejects.toThrow('Entry not found: one');
  });
});
