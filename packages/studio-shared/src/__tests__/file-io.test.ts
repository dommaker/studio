import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFileIo,
  createFileIoFromCore,
  createFileStoreCore,
  LockTimeoutError,
} from '@dommaker/studio-shared/file-io';
import { LockTimeoutError as LegacyLockTimeoutError } from '@dommaker/studio-shared';
import * as sharedRoot from '@dommaker/studio-shared';
import * as sharedWeb from '@dommaker/studio-shared/web';

const tmpDirs: string[] = [];

function mkTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-io-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('@dommaker/studio-shared/file-io', () => {
  it('独立提供通用 JSON/JSONL/readdir/Docs/lock，不携带业务 store 面', async () => {
    const root = mkTmpDir();
    const io = createFileIo(root);
    const jsonPath = path.join(root, 'record.json');
    const jsonlPath = path.join(root, 'events.jsonl');

    await io.writeJson(jsonPath, { id: 'one' });
    await io.appendJsonlBatch(jsonlPath, [{ id: 1 }, { id: 2 }]);
    await io.writeDoc(path.join(root, 'docs'), 'spec', { title: 'Spec' }, 'Body');

    expect(io.getDataDir()).toBe(root);
    expect(await io.readJson(jsonPath)).toEqual({ id: 'one' });
    expect(await io.readJsonUncached(jsonPath)).toEqual({ id: 'one' });
    expect(await io.readJsonl(jsonlPath)).toEqual([{ id: 1 }, { id: 2 }]);
    expect((await io.readdir(root)).map(entry => entry.name).sort()).toEqual(['docs', 'events.jsonl', 'record.json']);
    expect(await io.readDoc(path.join(root, 'docs'), 'spec')).toEqual({ meta: { title: 'Spec' }, body: 'Body' });
    await expect(io.readDoc(path.join(root, 'docs'), '../escape')).rejects.toThrow();
    await expect(io.withLock(path.join(root, 'lock'), async () => 'ok')).resolves.toBe('ok');
    expect(LockTimeoutError).toBe(LegacyLockTimeoutError);
    expect('getProfile' in io).toBe(false);
    expect('appendMessage' in io).toBe(false);
  });

  it('可从既有 FileStoreCore 组合，复用同一 IO 而非另建缓存实例', async () => {
    const core = createFileStoreCore(mkTmpDir());
    const readSpy = vi.spyOn(core.io, 'readJson');
    const io = createFileIoFromCore(core);

    const probePath = path.join(core.baseDir, 'probe.json');
    await io.readJson(probePath);

    expect(readSpy).toHaveBeenCalledWith(probePath);
  });

  it('新能力只经 file-io 子路径公开，不进入包根或 web', () => {
    expect('createFileIo' in sharedRoot).toBe(false);
    expect('getDefaultFileIo' in sharedRoot).toBe(false);
    expect('createFileIo' in sharedWeb).toBe(false);
    expect('getDefaultFileIo' in sharedWeb).toBe(false);
  });
});
