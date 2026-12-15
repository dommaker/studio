/**
 * Node-only 通用文件 IO 公共面：JSON/JSONL/readdir、Docs 与锁。
 * 不引用旧 FileStore 或任何业务 store；各域可共享同一 FileStoreCore。
 */
import type fs from 'node:fs';
import { createFileStoreCore, type FileStoreCore } from './file-store/file-store-core';
import type { FileStoreLockOptions } from './file-store/file-store-base';
import { DocsStore } from './file-store/file-store-docs';

export interface FileIo {
  getDataDir(): string;
  withLock<T>(lockDir: string, fn: () => Promise<T>, timeoutMs?: number, options?: FileStoreLockOptions): Promise<T>;
  readJson<T>(filePath: string): Promise<T | null>;
  readJsonUncached<T>(filePath: string): Promise<T | null>;
  writeJson(filePath: string, data: unknown): Promise<void>;
  appendJsonl(filePath: string, data: unknown): Promise<void>;
  appendJsonlBatch(filePath: string, rows: unknown[]): Promise<void>;
  writeJsonl(filePath: string, data: unknown[]): Promise<void>;
  readJsonl<T>(filePath: string): Promise<T[]>;
  readdir(dir: string): Promise<fs.Dirent[]>;
  listJsonInDir<T>(dir: string): Promise<T[]>;
  readDoc(dir: string, key: string): Promise<{ meta: Record<string, unknown>; body: string } | null>;
  readDocWithMtime(dir: string, key: string): Promise<{ meta: Record<string, unknown>; body: string; mtimeMs: number } | null>;
  writeDoc(dir: string, key: string, meta: Record<string, unknown>, body: string): Promise<void>;
  deleteDoc(dir: string, key: string): Promise<void>;
  buildIndex(dir: string, fields: string[]): Promise<void>;
  listDocs(dir: string): Promise<string[]>;
  appendChangelog(dir: string, key: string, entry: string): Promise<void>;
}

class GeneralFileIo implements FileIo {
  private readonly docs: DocsStore;

  constructor(private readonly core: FileStoreCore) {
    this.docs = new DocsStore(core);
  }

  getDataDir(): string {
    return this.core.baseDir;
  }

  withLock<T>(lockDir: string, fn: () => Promise<T>, timeoutMs?: number, options?: FileStoreLockOptions): Promise<T> {
    return this.core.base.withLock(lockDir, fn, timeoutMs, options);
  }

  readJson<T>(filePath: string): Promise<T | null> {
    return this.core.io.readJson<T>(filePath);
  }

  readJsonUncached<T>(filePath: string): Promise<T | null> {
    return this.core.base.readJson<T>(filePath);
  }

  writeJson(filePath: string, data: unknown): Promise<void> {
    return this.core.io.writeJson(filePath, data);
  }

  appendJsonl(filePath: string, data: unknown): Promise<void> {
    return this.core.io.appendJsonl(filePath, data);
  }

  appendJsonlBatch(filePath: string, rows: unknown[]): Promise<void> {
    return this.core.io.appendJsonlBatch(filePath, rows);
  }

  writeJsonl(filePath: string, data: unknown[]): Promise<void> {
    return this.core.io.writeJsonl(filePath, data);
  }

  readJsonl<T>(filePath: string): Promise<T[]> {
    return this.core.io.readJsonl<T>(filePath);
  }

  readdir(dir: string): Promise<fs.Dirent[]> {
    return this.core.io.readdir(dir);
  }

  listJsonInDir<T>(dir: string): Promise<T[]> {
    return this.docs.listJsonInDir<T>(dir);
  }

  readDoc(dir: string, key: string): Promise<{ meta: Record<string, unknown>; body: string } | null> {
    return this.docs.readDoc(dir, key);
  }

  readDocWithMtime(dir: string, key: string): Promise<{ meta: Record<string, unknown>; body: string; mtimeMs: number } | null> {
    return this.docs.readDocWithMtime(dir, key);
  }

  writeDoc(dir: string, key: string, meta: Record<string, unknown>, body: string): Promise<void> {
    return this.docs.writeDoc(dir, key, meta, body);
  }

  deleteDoc(dir: string, key: string): Promise<void> {
    return this.docs.deleteDoc(dir, key);
  }

  buildIndex(dir: string, fields: string[]): Promise<void> {
    return this.docs.buildIndex(dir, fields);
  }

  listDocs(dir: string): Promise<string[]> {
    return this.docs.listDocs(dir);
  }

  appendChangelog(dir: string, key: string, entry: string): Promise<void> {
    return this.docs.appendChangelog(dir, key, entry);
  }
}

export function createFileIo(baseDir?: string): FileIo {
  return createFileIoFromCore(createFileStoreCore(baseDir));
}

export function createFileIoFromCore(core: FileStoreCore): FileIo {
  return new GeneralFileIo(core);
}

export { createFileStoreCore, type FileStoreCore };
export { cacheSet, cloneCached, invalidateFileKey, invalidateRemovedPath, jsonCache, sameCacheStamp, statCacheStamp, statMtimeMs } from './file-store/cache-primitives';
export { LockTimeoutError } from './file-store/file-store-base';
export type { AtomicWriteHooks, AtomicWriteOptions, FileStoreLockOptions } from './file-store/file-store-base';
export { parseFrontmatter, serializeFrontmatter } from './frontmatter';
export { getDefaultFileIo, setDefaultFileIo, resetDefaultFileIoForTesting } from './file-io-default';
