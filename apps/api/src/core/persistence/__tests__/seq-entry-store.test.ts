import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import { SeqEntryStore } from '../seq-entry-store.js';

interface TestEntry {
  id: string;
  seq: number;
  status: string;
}

describe('SeqEntryStore', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq-entry-store-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('由调用域提供路径、枚举、过滤与错误语义，锁内 index 使用裸读', async () => {
    const dir = path.join(tmpDir, 'custom');
    const core = createFileStoreCore(tmpDir);
    const cachedRead = vi.spyOn(core.io, 'readJson');
    const uncachedRead = vi.spyOn(core.base, 'readJson');
    const store = new SeqEntryStore<TestEntry, { status?: string }>(core, {
      dir,
      lockDir: path.join(dir, 'lock'),
      indexPath: path.join(dir, 'index.json'),
      seqFilePattern: /^ITEM-(\d+)\.json$/,
      listFileFilter: name => /^ITEM-\d+\.json$/.test(name),
      matchesFilter: (entry, filter) => !filter?.status || entry.status === filter.status,
      notFound: id => `Custom entry not found: ${id}`,
    });

    expect(await store.allocateSeq()).toBe(1);
    expect(uncachedRead).toHaveBeenCalledWith(path.join(dir, 'index.json'));
    expect(cachedRead).not.toHaveBeenCalled();
    await store.create({ id: 'ITEM-0001', seq: 1, status: 'open' });
    fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify({ id: 'OTHER', seq: 2, status: 'open' }), 'utf8');

    await expect(store.get('ITEM-0001')).resolves.toEqual({ id: 'ITEM-0001', seq: 1, status: 'open' });
    await expect(store.list({ status: 'open' })).resolves.toEqual([{ id: 'ITEM-0001', seq: 1, status: 'open' }]);
    await expect(store.update('ITEM-9999', { status: 'done' })).rejects.toThrow('Custom entry not found: ITEM-9999');
  });
});
