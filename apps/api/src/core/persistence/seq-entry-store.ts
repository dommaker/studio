/**
 * API 私有序号条目存储 helper：目录 + flock 序号分配 + 每条目一个 JSON 文件。
 * 业务路径、过滤、formatter 与错误文案由所属域配置，不在此形成公共存储门面。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';

export interface SeqEntryStoreConfig<T, F> {
  dir: string;
  lockDir: string;
  indexPath: string;
  seqFilePattern: RegExp;
  listFileFilter: (fileName: string) => boolean;
  matchesFilter: (item: T, filter?: F) => boolean;
  notFound: (id: string) => string;
}

function isErrnoError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

export class SeqEntryStore<T extends { id: string; seq: number }, F> {
  constructor(
    private readonly core: FileStoreCore,
    private readonly config: SeqEntryStoreConfig<T, F>,
  ) {}

  private entryPath(id: string): string {
    return path.join(this.config.dir, `${id}.json`);
  }

  /** 读取目录中现存条目文件的 seq 集合（文件名不规范的跳过）。 */
  private async listExistingSeqs(): Promise<number[]> {
    try {
      const entries = await fs.promises.readdir(this.config.dir, { withFileTypes: true });
      const seqs: number[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = entry.name.match(this.config.seqFilePattern);
        if (match) seqs.push(parseInt(match[1], 10));
      }
      return seqs;
    } catch (err: unknown) {
      if (isErrnoError(err) && err.code === 'ENOENT') return [];
      throw err;
    }
  }

  /** index.json 缺失/损坏/落后时按现存文件恢复，保证 seq 唯一。 */
  async allocateSeq(): Promise<number> {
    return this.core.base.withLock(this.config.lockDir, async () => {
      const index = await this.core.base.readJson<{ nextSeq: number }>(this.config.indexPath);
      const fromIndex = index && Number.isInteger(index.nextSeq) && index.nextSeq > 0 ? index.nextSeq : 1;
      const existing = await this.listExistingSeqs();
      const seq = Math.max(fromIndex, existing.length > 0 ? Math.max(...existing) + 1 : 1);
      await this.core.io.writeJson(this.config.indexPath, { nextSeq: seq + 1 });
      return seq;
    });
  }

  async create(data: T): Promise<void> {
    await this.core.io.writeJson(this.entryPath(data.id), data);
  }

  /** 文件缺失/损坏/结构异常均按不存在处理。 */
  async get(id: string): Promise<T | null> {
    const item = await this.core.io.readJson<T>(this.entryPath(id));
    if (!item || typeof item.id !== 'string' || typeof item.seq !== 'number') return null;
    return item;
  }

  /** 损坏或结构异常文件跳过，结果按 seq 升序。 */
  async list(filter?: F): Promise<T[]> {
    let entries: fs.Dirent[];
    try {
      await this.core.base.ensureDir(this.config.dir);
      entries = await this.core.io.readdirCached(this.config.dir);
    } catch (err: unknown) {
      if (isErrnoError(err) && err.code === 'ENOENT') return [];
      throw err;
    }
    const results = await Promise.all(entries.map(async entry => {
      if (!entry.isFile() || !this.config.listFileFilter(entry.name)) return null;
      const item = await this.core.io.readJson<T>(path.join(this.config.dir, entry.name));
      if (!item || typeof item.id !== 'string' || typeof item.seq !== 'number') return null;
      if (!this.config.matchesFilter(item, filter)) return null;
      return item;
    }));
    const items: T[] = [];
    for (const result of results) {
      if (result !== null) items.push(result);
    }
    items.sort((a, b) => a.seq - b.seq);
    return items;
  }

  /** 更新时 id/seq 不可变；不存在时使用所属域的错误文案。 */
  async update(id: string, patch: Partial<T>): Promise<T> {
    const existing = await this.get(id);
    if (!existing) throw new Error(this.config.notFound(id));
    const updated: T = { ...existing, ...patch, id: existing.id, seq: existing.seq };
    await this.core.io.writeJson(this.entryPath(id), updated);
    return updated;
  }
}
