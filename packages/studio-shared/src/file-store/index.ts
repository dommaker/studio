/**
 * FileStore — 通用 JSON/JSONL/readdir/lock 与 Docs 文件存储门面。
 *
 * 业务 persistence 归 API 各域；本门面不持有业务实体、消息或 WorkUnit store。
 * 数据区布局唯一正本：docs/architecture/data-directory-contract.md。
 */

import type fs from 'node:fs';
import { createFileStoreCore, type FileStoreCore } from './file-store-core';
import type { FileStoreLockOptions } from './file-store-base';
import { DocsStore } from './file-store-docs';

export { LockTimeoutError } from './file-store-base';
export { parseFrontmatter, serializeFrontmatter } from '../frontmatter';

export class FileStore {
  private readonly ctx: FileStoreCore;
  private readonly docsStore: DocsStore;

  constructor(baseDir?: string, core?: FileStoreCore) {
    this.ctx = core ?? createFileStoreCore(baseDir);
    this.docsStore = new DocsStore(this.ctx);
  }

  /** 数据根目录只读访问。 */
  getDataDir(): string {
    return this.ctx.baseDir;
  }

  /** 跨进程 mkdir 文件锁（语义见 file-store-base.ts）。 */
  withLock<T>(
    lockDir: string,
    fn: () => Promise<T>,
    timeoutMs?: number,
    options?: FileStoreLockOptions,
  ): Promise<T> {
    return this.ctx.base.withLock(lockDir, fn, timeoutMs, options);
  }

  /** 读取 JSON 文件（读穿缓存），不存在或损坏返回 null。 */
  readJson<T>(filePath: string): Promise<T | null> {
    return this.ctx.io.readJson<T>(filePath);
  }

  /** 锁内/跨进程实时路径专用：绕过读穿缓存，直接读取磁盘真值。 */
  readJsonUncached<T>(filePath: string): Promise<T | null> {
    return this.ctx.base.readJson<T>(filePath);
  }

  /** 写入 JSON 文件（原子写），写后失效缓存。 */
  writeJson(filePath: string, data: unknown): Promise<void> {
    return this.ctx.io.writeJson(filePath, data);
  }

  /** 追加一行 JSONL，写后失效缓存。 */
  appendJsonl(filePath: string, data: unknown): Promise<void> {
    return this.ctx.io.appendJsonl(filePath, data);
  }

  /** 单次追加一批 JSONL 行，写后失效缓存。 */
  appendJsonlBatch(filePath: string, rows: unknown[]): Promise<void> {
    return this.ctx.io.appendJsonlBatch(filePath, rows);
  }

  /** 写入全部 JSONL 行（覆盖，原子写），写后失效缓存。 */
  writeJsonl(filePath: string, data: unknown[]): Promise<void> {
    return this.ctx.io.writeJsonl(filePath, data);
  }

  /** 读取全部 JSONL 行（读穿缓存；跳过解析失败的行）。 */
  readJsonl<T>(filePath: string): Promise<T[]> {
    return this.ctx.io.readJsonl<T>(filePath);
  }

  /** readdir 读穿缓存公开入口；目录不存在抛 ENOENT。 */
  readdir(dir: string): Promise<fs.Dirent[]> {
    return this.ctx.io.readdir(dir);
  }

  listJsonInDir<T>(dir: string): Promise<T[]> {
    return this.docsStore.listJsonInDir<T>(dir);
  }

  readDoc(dir: string, key: string): Promise<{ meta: Record<string, unknown>; body: string } | null> {
    return this.docsStore.readDoc(dir, key);
  }

  readDocWithMtime(dir: string, key: string): Promise<{ meta: Record<string, unknown>; body: string; mtimeMs: number } | null> {
    return this.docsStore.readDocWithMtime(dir, key);
  }

  writeDoc(dir: string, key: string, meta: Record<string, unknown>, body: string): Promise<void> {
    return this.docsStore.writeDoc(dir, key, meta, body);
  }

  deleteDoc(dir: string, key: string): Promise<void> {
    return this.docsStore.deleteDoc(dir, key);
  }

  buildIndex(dir: string, fields: string[]): Promise<void> {
    return this.docsStore.buildIndex(dir, fields);
  }

  listDocs(dir: string): Promise<string[]> {
    return this.docsStore.listDocs(dir);
  }

  appendChangelog(dir: string, key: string, entry: string): Promise<void> {
    return this.docsStore.appendChangelog(dir, key, entry);
  }
}
