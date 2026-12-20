/**
 * API 私有目录实体存储 helper：每实体一个子目录、目录内一个 JSON 主文件。
 * 路径、过滤、错误文案和整目录/单文件删除策略由所属域配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  invalidateFileKey,
  invalidateRemovedPath,
  statMtimeMs,
  type FileStoreCore,
} from '@dommaker/studio-shared/file-io';

export interface DirEntityStoreConfig<T, F> {
  entityPath: (id: string) => string;
  listDir: () => string;
  matchesFilter: (item: T, filter?: F) => boolean;
  notFound: (id: string) => string;
  alreadyExists: (id: string) => string;
  /** true = 整删实体子目录；false = 只删主文件，父目录为空才回收。 */
  deleteWholeDir: boolean;
}

function isErrnoError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

export class DirEntityStore<T, F> {
  constructor(
    private readonly core: FileStoreCore,
    private readonly config: DirEntityStoreConfig<T, F>,
  ) {}

  /** 文件缺失或损坏均按不存在处理。 */
  async get(id: string): Promise<T | null> {
    return this.core.io.readJson<T>(this.config.entityPath(id));
  }

  /** 只扫描直接子目录；缺失、损坏或被过滤的主文件跳过，保持目录顺序。 */
  async list(filter?: F): Promise<T[]> {
    const dir = this.config.listDir();
    try {
      await this.core.base.ensureDir(dir);
      const entries = await this.core.io.readdirCached(dir);
      const results = await Promise.all(entries.map(async entry => {
        if (!entry.isDirectory()) return null;
        const item = await this.core.io.readJson<T>(this.config.entityPath(entry.name));
        if (!item || !this.config.matchesFilter(item, filter)) return null;
        return item;
      }));
      const items: T[] = [];
      for (const result of results) {
        if (result !== null) items.push(result);
      }
      return items;
    } catch (err: unknown) {
      if (isErrnoError(err) && err.code === 'ENOENT') return [];
      throw err;
    }
  }

  /** key 是显式目录键；调用方不得从实体 data.id 猜测。 */
  async create(key: string, data: T): Promise<void> {
    const filePath = this.config.entityPath(key);
    await this.core.base.ensureDir(path.dirname(filePath));
    if ((await statMtimeMs(filePath)) !== null) throw new Error(this.config.alreadyExists(key));
    await this.core.io.writeJson(filePath, data);
  }

  /** 浅合并补丁，并始终由存储层覆盖 updatedAt。 */
  async update(id: string, patch: Partial<T>): Promise<void> {
    const filePath = this.config.entityPath(id);
    const existing = await this.core.io.readJson<T>(filePath);
    if (!existing) throw new Error(this.config.notFound(id));
    await this.core.io.writeJson(filePath, { ...existing, ...patch, updatedAt: new Date().toISOString() });
  }

  async delete(id: string): Promise<void> {
    const filePath = this.config.entityPath(id);
    const entityDir = path.dirname(filePath);
    try {
      if (this.config.deleteWholeDir) {
        await fs.promises.rm(entityDir, { recursive: true, force: true });
      } else {
        await fs.promises.unlink(filePath);
      }
    } catch (err: unknown) {
      if (isErrnoError(err) && err.code === 'ENOENT') throw new Error(this.config.notFound(id));
      throw err;
    }
    if (this.config.deleteWholeDir) {
      invalidateRemovedPath(entityDir);
    } else {
      invalidateFileKey(filePath);
      await this.removeDirIfEmpty(entityDir);
    }
  }

  /** 空才回收；已被删除或判空后又有写入均按未回收处理。 */
  private async removeDirIfEmpty(dir: string): Promise<boolean> {
    try {
      const entries = await fs.promises.readdir(dir);
      if (entries.length > 0) return false;
      await fs.promises.rmdir(dir);
    } catch (err: unknown) {
      if (isErrnoError(err) && (err.code === 'ENOENT' || err.code === 'ENOTEMPTY')) return false;
      throw err;
    }
    invalidateRemovedPath(dir);
    return true;
  }
}
