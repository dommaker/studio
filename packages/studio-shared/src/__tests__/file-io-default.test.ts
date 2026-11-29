import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFileIo,
  getDefaultFileIo,
  resetDefaultFileIoForTesting,
  setDefaultFileIo,
} from '@dommaker/studio-shared/file-io';

const origDataDir = process.env.STUDIO_DATA_DIR;

function mkRoot(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'file-io-default-')), 'data');
}

afterEach(() => {
  resetDefaultFileIoForTesting();
  if (origDataDir === undefined) delete process.env.STUDIO_DATA_DIR;
  else process.env.STUDIO_DATA_DIR = origDataDir;
});

describe('file-io-default', () => {
  it('未 pin 时按 env 根缓存，变根创建新实例', () => {
    process.env.STUDIO_DATA_DIR = mkRoot();
    const first = getDefaultFileIo();
    expect(getDefaultFileIo()).toBe(first);

    process.env.STUDIO_DATA_DIR = mkRoot();
    expect(getDefaultFileIo()).not.toBe(first);
  });

  it('pin 后恒返回同一实例，env 变化不影响', () => {
    const pinned = createFileIo(mkRoot());
    setDefaultFileIo(pinned);
    process.env.STUDIO_DATA_DIR = mkRoot();

    expect(getDefaultFileIo()).toBe(pinned);
  });

  it('reset 清除 pin 与按根缓存，恢复惰性构造', () => {
    const pinned = createFileIo(mkRoot());
    setDefaultFileIo(pinned);
    resetDefaultFileIoForTesting();
    process.env.STUDIO_DATA_DIR = mkRoot();

    const lazy = getDefaultFileIo();
    expect(lazy).not.toBe(pinned);
    expect(lazy.getDataDir()).toBe(process.env.STUDIO_DATA_DIR);
  });
});
