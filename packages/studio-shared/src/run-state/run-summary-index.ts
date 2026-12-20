import fs from 'node:fs';
import path from 'node:path';
import type { AtomicWriteHooks, FileStoreCore } from '../file-io';
import type { RunSnapshotBase, RunState } from './types';

export interface IndexedRunSummary<TSummary> {
  runId: string;
  revision: number;
  updatedAt: string;
  /** state.json 原子 rename 后所在 Run 目录的 mtimeNs（启动对账检测「state 已提交、索引未追加」窗口） */
  stateDirMtimeNs: string;
  /** state.json 自身 mtimeNs（M2：增量启动判定 state 是否未变；缺省视为不确定，需读一次） */
  stateFileMtimeNs?: string;
  summary: TSummary;
}

export interface IndexedRunObservation {
  runId: string;
  dirMtimeNs: string;
  stateFileMtimeNs?: string;
}

export interface SummaryQueryOptions<T> {
  filter?: (entry: IndexedRunSummary<T>) => boolean;
  compare?: (a: IndexedRunSummary<T>, b: IndexedRunSummary<T>) => number;
  offset?: number;
  limit?: number;
}

export interface RunSummaryIndexCodec<TSnapshot extends RunSnapshotBase, TSummary> {
  summarize(state: RunState<TSnapshot>, stateDirMtimeNs: string): TSummary;
  parseSummary(value: unknown): TSummary;
}

export interface PersistentIndexOptions<TSnapshot extends RunSnapshotBase, TSummary = unknown> {
  dir: string;
  /** 权威 Run 目录路径（不硬编码相对层级） */
  runsDir: string;
  codec: RunSummaryIndexCodec<TSnapshot, TSummary>;
  checkpointEvery?: number;
  hooks?: AtomicWriteHooks;
}

interface ChangeRecord {
  seq: number;
  runId: string;
  revision: number;
  updatedAt: string;
  deleted?: boolean;
  summary?: unknown;
}

interface IndexedSummaryRecord {
  runId: string;
  revision: number;
  updatedAt: string;
  stateDirMtimeNs: string;
  stateFileMtimeNs?: string;
  summary: unknown;
}

interface CheckpointFile {
  version: 1;
  seq: number;
  createdAt: string;
  runs: Record<string, IndexedRunSummary<unknown>>;
}

const CHECKPOINT_RE = /^snapshot-(\d+)\.json$/;
const DEFAULT_CHECKPOINT_EVERY = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 可重建摘要索引：state.json 是唯一正本，本索引只是派生缓存。
 * 写锁内先提交 state，再追加 changes.jsonl + fsync，周期性写 snapshot-<seq>.json 并清空增量流。
 * 稳态读只 stat changes.jsonl + readdir(indexes)，按 (ino, offset) 增量应用；损坏/缺失自动从 state.json 重建。
 */
export class RunSummaryIndex<TSnapshot extends RunSnapshotBase, TSummary = unknown> {
  private readonly core: FileStoreCore;
  readonly dir: string;
  private readonly runsDir: string;
  private readonly changesPath: string;
  private readonly codec: RunSummaryIndexCodec<TSnapshot, TSummary>;
  private readonly checkpointEvery: number;
  private readonly hooks?: AtomicWriteHooks;
  private entries = new Map<string, IndexedRunSummary<TSummary>>();
  private lastSeq = 0;
  private cursor: { dev: string; ino: string; offset: number } | null = null;
  private tornTail = false;
  private loaded = false;
  private needsReconcile = false;
  private dirtySinceCheckpoint = 0;

  constructor(core: FileStoreCore, options: PersistentIndexOptions<TSnapshot, TSummary>) {
    this.core = core;
    this.dir = options.dir;
    this.runsDir = options.runsDir;
    this.changesPath = path.join(this.dir, 'changes.jsonl');
    this.codec = options.codec;
    this.checkpointEvery = options.checkpointEvery ?? DEFAULT_CHECKPOINT_EVERY;
    this.hooks = options.hooks;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  get requiresReconcile(): boolean {
    return this.needsReconcile;
  }

  markNeedsReconcile(): void {
    this.needsReconcile = true;
  }

  private async statChanges(): Promise<{ dev: string; ino: string; size: number } | null> {
    try {
      const stat = await fs.promises.stat(this.changesPath, { bigint: true });
      return { dev: String(stat.dev), ino: String(stat.ino), size: Number(stat.size) };
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  private async listCheckpoints(): Promise<number[]> {
    try {
      const files = await fs.promises.readdir(this.dir);
      return files.map(f => CHECKPOINT_RE.exec(f)).filter((m): m is RegExpExecArray => m !== null)
        .map(m => Number(m[1])).sort((a, b) => b - a);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  private applyRecord(record: ChangeRecord): void {
    if (record.seq <= this.lastSeq) return;
    this.lastSeq = record.seq;
    if (record.deleted) {
      this.entries.delete(record.runId);
      return;
    }
    if (!record.summary) throw new Error(`index change missing summary: ${record.runId}`);
    const stored = record.summary as IndexedSummaryRecord;
    this.entries.set(record.runId, {
      runId: record.runId,
      revision: record.revision,
      updatedAt: record.updatedAt,
      stateDirMtimeNs: stored.stateDirMtimeNs,
      ...(typeof stored.stateFileMtimeNs === 'string' ? { stateFileMtimeNs: stored.stateFileMtimeNs } : {}),
      summary: this.codec.parseSummary(stored.summary),
    });
  }

  /** 尝试从最近 checkpoint + changes.jsonl 恢复；任一档损坏则回退更早 checkpoint 或全量重建。 */
  private async loadFromDisk(): Promise<boolean> {
    const checkpoints = await this.listCheckpoints();
    for (const seq of checkpoints) {
      try {
        const raw: unknown = JSON.parse(await fs.promises.readFile(path.join(this.dir, `snapshot-${seq}.json`), 'utf8'));
        if (!isRecord(raw) || raw.version !== 1 || raw.seq !== seq || !isRecord(raw.runs)) continue;
        const next = new Map<string, IndexedRunSummary<TSummary>>();
        for (const [runId, entry] of Object.entries(raw.runs)) {
          if (!isRecord(entry) || typeof entry.revision !== 'number' || typeof entry.stateDirMtimeNs !== 'string'
            || (entry.stateFileMtimeNs !== undefined && typeof entry.stateFileMtimeNs !== 'string')) {
            throw new Error('invalid checkpoint entry');
          }
          next.set(runId, {
            runId,
            revision: entry.revision,
            updatedAt: String(entry.updatedAt),
            stateDirMtimeNs: entry.stateDirMtimeNs,
            ...(typeof entry.stateFileMtimeNs === 'string' ? { stateFileMtimeNs: entry.stateFileMtimeNs } : {}),
            summary: this.codec.parseSummary(entry.summary),
          });
        }
        this.entries = next;
        this.lastSeq = seq;
        await this.readChangesTail();
        this.loaded = true;
        return true;
      } catch {
        // 派生检查点损坏：尝试更早一代；全部失败则由调用方从权威 state.json 重建
      }
    }

    // 无 checkpoint 时，若存在完整合法的 changes.jsonl（如 checkpoint 尚未到阈值）也可直接恢复
    try {
      const stat = await this.statChanges();
      if (stat) {
        this.entries = new Map();
        this.lastSeq = 0;
        if (stat.size > 0) await this.readChangesTail();
        else this.cursor = { dev: stat.dev, ino: stat.ino, offset: 0 };
        this.loaded = true;
        return true;
      }
    } catch {
      // 增量流损坏 → 全量重建
    }
    this.loaded = false;
    return false;
  }

  private async readChangesTail(resetBase = false): Promise<void> {
    const stat = await this.statChanges();
    if (!stat) {
      this.cursor = null;
      this.tornTail = false;
      return;
    }
    if (!resetBase && this.cursor && this.cursor.dev === stat.dev && this.cursor.ino === stat.ino && stat.size === this.cursor.offset) {
      return;
    }
    const sameFile = !resetBase && this.cursor && this.cursor.dev === stat.dev && this.cursor.ino === stat.ino;
    const fromOffset = sameFile && stat.size >= this.cursor!.offset ? this.cursor!.offset : 0;
    if (sameFile && stat.size < this.cursor!.offset) {
      // 文件被截断或轮换：从 0 重读当前文件
    }
    const fh = await fs.promises.open(this.changesPath, 'r');
    try {
      const len = stat.size - fromOffset;
      const buf = Buffer.alloc(len);
      if (len > 0) await fh.read(buf as Uint8Array, 0, len, fromOffset);
      this.consumeBuffer(buf, fromOffset);
    } finally {
      await fh.close();
    }
  }

  private consumeBuffer(buf: Buffer, baseOffset = 0): void {
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    const trailing = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed) || typeof parsed.seq !== 'number' || typeof parsed.runId !== 'string'
        || typeof parsed.revision !== 'number' || typeof parsed.updatedAt !== 'string') {
        throw new Error('invalid index change record');
      }
      this.applyRecord(parsed as unknown as ChangeRecord);
    }
    this.tornTail = trailing.trim().length > 0;
    const validBytes = baseOffset + buf.byteLength - Buffer.byteLength(trailing, 'utf8');
    const stat = fs.statSync(this.changesPath, { bigint: true });
    this.cursor = { dev: String(stat.dev), ino: String(stat.ino), offset: validBytes };
  }

  /** 启动 scan() 对账：补齐 state 已提交但索引未追加的 Run，移除已删除 Run；索引缺失/损坏则全量重建。 */
  async reconcile(
    persistedStates: ReadonlyArray<{ state: RunState<TSnapshot>; dirMtimeNs: string }>,
  ): Promise<void> {
    this.needsReconcile = false;
    if (!this.loaded) {
      const ok = await this.loadFromDisk().catch(() => false);
      if (!ok) {
        await this.rebuild(persistedStates);
        return;
      }
    } else {
      await this.readChangesTail().catch(async () => { await this.loadFromDisk(); });
    }
    const live = new Set<string>();
    for (const { state, dirMtimeNs } of persistedStates) {
      live.add(state.runId);
      const existing = this.entries.get(state.runId);
      if (!existing || existing.revision !== state.revision || BigInt(dirMtimeNs) > BigInt(existing.stateDirMtimeNs)
        || JSON.stringify(existing.summary) !== JSON.stringify(this.codec.summarize(state, dirMtimeNs))) {
        await this.recordCommitted(state, dirMtimeNs);
      }
    }
    for (const runId of [...this.entries.keys()]) {
      if (!live.has(runId)) await this.recordDeleted(runId);
    }
  }

  /**
   * M2 增量启动对账：只读取「新增 / state.json mtime 变化 / 目录 mtime 前进 / 基线缺失」的 Run 的 state。
   * 零变化二次启动不读任何 state.json；崩溃窗口（state 已提交、索引未追加）由 mtime 差异补记。
   * 索引缺失/损坏时读取全部 observations 的 state 并重建。返回本次实际读取的 state（按 runId 排序）。
   */
  async reconcileIncremental(
    observations: ReadonlyArray<IndexedRunObservation>,
    readPersisted: (runId: string) => Promise<RunState<TSnapshot> | null>,
  ): Promise<RunState<TSnapshot>[]> {
    this.needsReconcile = false;
    const observedById = new Map(observations.map(obs => [obs.runId, obs]));
    const readStates: RunState<TSnapshot>[] = [];
    if (!this.loaded) {
      const ok = await this.loadFromDisk().catch(() => false);
      if (!ok) {
        const all: Array<{ state: RunState<TSnapshot>; dirMtimeNs: string; stateFileMtimeNs?: string }> = [];
        for (const obs of observations) {
          const state = await readPersisted(obs.runId);
          if (!state) continue;
          readStates.push(state);
          all.push({ state, dirMtimeNs: obs.dirMtimeNs, stateFileMtimeNs: obs.stateFileMtimeNs });
        }
        await this.rebuild(all);
        readStates.sort((a, b) => a.runId.localeCompare(b.runId));
        return readStates;
      }
    } else {
      await this.readChangesTail().catch(async () => { await this.loadFromDisk(); });
    }
    const live = new Set<string>();
    for (const obs of observations) {
      const existing = this.entries.get(obs.runId);
      const dirMoved = existing !== undefined && BigInt(obs.dirMtimeNs) > BigInt(existing.stateDirMtimeNs);
      const stateMtimeUncertain = existing?.stateFileMtimeNs === undefined || obs.stateFileMtimeNs === undefined;
      const stateMtimeChanged = !stateMtimeUncertain && existing!.stateFileMtimeNs !== obs.stateFileMtimeNs;
      if (existing && !stateMtimeUncertain && !stateMtimeChanged && !dirMoved) {
        live.add(obs.runId);
        continue;
      }
      const state = await readPersisted(obs.runId);
      if (!state) continue;
      live.add(obs.runId);
      readStates.push(state);
      const summary = this.codec.summarize(state, obs.dirMtimeNs);
      const changed = !existing
        || existing.revision !== state.revision
        || existing.updatedAt !== state.updatedAt
        || dirMoved
        || stateMtimeUncertain
        || stateMtimeChanged
        || JSON.stringify(existing.summary) !== JSON.stringify(summary);
      if (changed) await this.recordCommitted(state, obs.dirMtimeNs, obs.stateFileMtimeNs);
    }
    for (const runId of [...this.entries.keys()]) {
      if (!live.has(runId)) await this.recordDeleted(runId);
    }
    readStates.sort((a, b) => a.runId.localeCompare(b.runId));
    return readStates;
  }

  /** 稳态增量同步：只 stat changes.jsonl + readdir(indexes)；发现检查点轮换或文件重建时重新加载。 */
  async ensureFresh(
    readPersisted: (runId: string) => Promise<RunState<TSnapshot> | null>,
    listRunIds: () => Promise<string[]>,
  ): Promise<void> {
    if (!this.loaded) {
      const ok = await this.loadFromDisk().catch(() => false);
      if (ok) return;
      await this.rebuildFromDisk(readPersisted, listRunIds);
      return;
    }
    const stat = await this.statChanges();
    if (!stat) {
      if (this.cursor && this.cursor.offset > 0) {
        const ok = await this.loadFromDisk().catch(() => false);
        if (!ok) await this.rebuildFromDisk(readPersisted, listRunIds);
      }
      return;
    }
    if (!this.cursor || this.cursor.ino !== stat.ino || stat.size < this.cursor.offset) {
      const ok = await this.loadFromDisk().catch(() => false);
      if (!ok) await this.rebuildFromDisk(readPersisted, listRunIds);
      return;
    }
    if (stat.size > this.cursor.offset || this.tornTail) {
      await this.readChangesTail();
    }
  }

  async rebuildFromDisk(
    readPersisted: (runId: string) => Promise<RunState<TSnapshot> | null>,
    listRunIds: () => Promise<string[]>,
  ): Promise<void> {
    const states: Array<{ state: RunState<TSnapshot>; dirMtimeNs: string; stateFileMtimeNs?: string }> = [];
    for (const runId of await listRunIds()) {
      const state = await readPersisted(runId);
      if (!state) continue;
      const dirStat = await fs.promises.stat(path.join(this.runsDir, runId), { bigint: true }).catch(() => null);
      const fileStat = await fs.promises.stat(path.join(this.runsDir, runId, 'state.json'), { bigint: true }).catch(() => null);
      states.push({
        state,
        dirMtimeNs: dirStat ? String(dirStat.mtimeNs) : '0',
        ...(fileStat ? { stateFileMtimeNs: String(fileStat.mtimeNs) } : {}),
      });
    }
    await this.rebuild(states);
  }

  private async rebuild(
    states: ReadonlyArray<{ state: RunState<TSnapshot>; dirMtimeNs: string; stateFileMtimeNs?: string }>,
  ): Promise<void> {
    // 代际单调递增：先取磁盘现存最大 checkpoint seq，避免旧高 seq 检查点残留导致新检查点被跳过或误删
    const existingSeqs = await this.listCheckpoints();
    const baseSeq = Math.max(this.lastSeq, 0, ...existingSeqs);
    this.entries = new Map();
    this.lastSeq = baseSeq;
    this.dirtySinceCheckpoint = 0;
    for (const { state, dirMtimeNs, stateFileMtimeNs } of states) {
      this.lastSeq += 1;
      this.entries.set(state.runId, {
        runId: state.runId,
        revision: state.revision,
        updatedAt: state.updatedAt,
        stateDirMtimeNs: dirMtimeNs,
        ...(stateFileMtimeNs !== undefined ? { stateFileMtimeNs } : {}),
        summary: this.codec.summarize(state, dirMtimeNs),
      });
    }
    this.loaded = true;
    this.needsReconcile = false;
    await this.writeCheckpoint({ pruneAllOlder: true });
  }

  private async writeCheckpoint(opts: { pruneAllOlder?: boolean } = {}): Promise<void> {
    await this.core.base.ensureDir(this.dir);
    const checkpoint: CheckpointFile = {
      version: 1,
      seq: this.lastSeq,
      createdAt: new Date().toISOString(),
      runs: Object.fromEntries(this.entries),
    };
    const currentFile = `snapshot-${this.lastSeq}.json`;
    await this.core.base.writeJsonAtomic(path.join(this.dir, currentFile), checkpoint, { hooks: this.hooks });
    // 检查点落盘后清空增量流并 fsync；旧游标凭 ino/size 变化自动重载 checkpoint
    const fh = await fs.promises.open(this.changesPath, 'w', 0o600);
    try {
      await fh.chmod(0o600);
      await fh.sync();
      const stat = await fh.stat({ bigint: true });
      this.cursor = { dev: String(stat.dev), ino: String(stat.ino), offset: 0 };
    } finally {
      await fh.close();
    }
    this.tornTail = false;
    this.dirtySinceCheckpoint = 0;
    await this.core.base.syncDirectory(this.dir);
    // 常规 checkpoint 保留最近 2 代（当前代 + 紧邻上一代）；全量重建（rebuild）提升 seq 后只保留新基线代，且绝不残留更高旧 seq
    const checkpoints = (await this.listCheckpoints()).sort((a, b) => b - a);
    const keep = new Set(checkpoints.filter(seq => seq <= this.lastSeq).slice(0, opts.pruneAllOlder ? 1 : 2));
    for (const old of checkpoints) {
      if (keep.has(old)) continue;
      await fs.promises.unlink(path.join(this.dir, `snapshot-${old}.json`)).catch(() => {});
    }
  }

  /** 写锁内调用：state.json 已提交（或已删除）后追加变化（派生索引，崩溃丢失由启动对账补记）。 */
  async recordCommitted(
    state: RunState<TSnapshot> | null,
    deletedRunId?: string,
    knownStateFileMtimeNs?: string,
  ): Promise<void> {
    const runId = state?.runId ?? deletedRunId!;
    if (!this.loaded) {
      const ok = await this.loadFromDisk().catch(() => false);
      if (!ok) {
        this.entries = new Map();
        this.lastSeq = 0;
        this.loaded = true;
      }
    } else {
      // 其他进程可能在检查点后轮换了 changes.jsonl，追加前对齐真实文件尾
      await this.ensureAppendPosition();
    }
    const seq = this.lastSeq + 1;
    let dirMtimeNs = '0';
    let stateFileMtimeNs: string | undefined;
    let summary: TSummary | undefined;
    if (state) {
      const dirStat = await fs.promises.stat(path.join(this.runsDir, runId), { bigint: true });
      dirMtimeNs = String(dirStat.mtimeNs);
      stateFileMtimeNs = knownStateFileMtimeNs
        ?? await fs.promises.stat(path.join(this.runsDir, runId, 'state.json'), { bigint: true })
          .then(stat => String(stat.mtimeNs))
          .catch(() => undefined);
      summary = this.codec.summarize(state, dirMtimeNs);
    }
    const record: ChangeRecord & { summary?: IndexedSummaryRecord } = {
      seq,
      runId,
      revision: state?.revision ?? 0,
      updatedAt: state?.updatedAt ?? '',
      ...(state ? {} : { deleted: true }),
      ...(state && summary !== undefined
        ? {
          summary: {
            runId,
            revision: state.revision,
            updatedAt: state.updatedAt,
            stateDirMtimeNs: dirMtimeNs,
            ...(stateFileMtimeNs !== undefined ? { stateFileMtimeNs } : {}),
            summary,
          },
        }
        : {}),
    };
    await this.core.base.ensureDir(this.dir);
    const existed = (await this.statChanges()) !== null;
    const line = JSON.stringify(record) + '\n';
    const fh = await fs.promises.open(this.changesPath, this.tornTail ? 'r+' : 'a+', 0o600);
    try {
      await fh.chmod(0o600);
      if (this.tornTail && this.cursor) await fh.truncate(this.cursor.offset);
      await fh.write(line, this.tornTail && this.cursor ? this.cursor.offset : null, 'utf8');
      const stat = await fh.stat({ bigint: true });
      this.cursor = { dev: String(stat.dev), ino: String(stat.ino), offset: Number(stat.size) };
    } finally {
      await fh.close();
    }
    if (!existed) await this.core.base.syncDirectory(this.dir);
    this.tornTail = false;
    this.applyRecord(record as ChangeRecord);
    this.dirtySinceCheckpoint += 1;
    if (this.dirtySinceCheckpoint >= this.checkpointEvery) {
      await this.writeCheckpoint();
    }
  }

  private async ensureAppendPosition(): Promise<void> {
    const stat = await this.statChanges();
    if (!stat) {
      this.cursor = null;
      this.tornTail = false;
      return;
    }
    if (!this.cursor || this.cursor.ino !== stat.ino || stat.size < this.cursor.offset) {
      await this.loadFromDisk();
    } else if (stat.size > this.cursor.offset || this.tornTail) {
      await this.readChangesTail();
    }
  }

  async recordDeleted(runId: string): Promise<void> {
    await this.recordCommitted(null, runId);
  }

  get size(): number {
    return this.entries.size;
  }

  /** 不物化数组的迭代器：调用方可流式过滤/聚合，避免全量 Map → Array 拷贝。 */
  iterate(): IterableIterator<IndexedRunSummary<TSummary>> {
    return this.entries.values();
  }

  /**
   * 排序感知查询：total 单遍谓词计数；带 limit 时额外内存只与 page window（offset+limit）相关，
   * 不随 Run 总数增长（有 compare 用大小为 window 的最大堆保留最优前 window 条，无 compare 流式跳过 offset）。
   */
  query<T = TSummary>(options: SummaryQueryOptions<T> = {}): { items: IndexedRunSummary<T>[]; total: number } {
    // 索引 Codec 的 TSummary 与调用方查询类型一致（如 WorkUnitRunSummary）；泛型仅是让调用方免二次断言
    const entries = this.entries.values() as unknown as IterableIterator<IndexedRunSummary<T>>;
    const filter = options.filter;
    const compare = options.compare;
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = options.limit === undefined ? undefined : Math.max(0, Math.floor(options.limit));
    if (limit === 0) {
      let total = 0;
      if (!filter) {
        total = this.entries.size;
      } else {
        for (const entry of entries) if (filter(entry)) total++;
      }
      return { items: [], total };
    }
    if (compare && limit !== undefined) {
      const window = offset + limit;
      const heap: IndexedRunSummary<T>[] = [];
      const worse = (a: IndexedRunSummary<T>, b: IndexedRunSummary<T>) => compare(a, b) > 0;
      const siftUp = (index: number) => {
        let i = index;
        while (i > 0) {
          const parent = (i - 1) >> 1;
          if (!worse(heap[i], heap[parent])) break;
          [heap[i], heap[parent]] = [heap[parent], heap[i]];
          i = parent;
        }
      };
      const siftDown = (index: number) => {
        let i = index;
        for (;;) {
          const left = i * 2 + 1;
          const right = left + 1;
          let worst = i;
          if (left < heap.length && worse(heap[left], heap[worst])) worst = left;
          if (right < heap.length && worse(heap[right], heap[worst])) worst = right;
          if (worst === i) break;
          [heap[i], heap[worst]] = [heap[worst], heap[i]];
          i = worst;
        }
      };
      let total = 0;
      for (const entry of entries) {
        if (filter && !filter(entry)) continue;
        total++;
        if (window === 0) continue;
        if (heap.length < window) {
          heap.push(entry);
          siftUp(heap.length - 1);
        } else if (worse(heap[0], entry)) {
          heap[0] = entry;
          siftDown(0);
        }
      }
      heap.sort(compare);
      return { items: heap.slice(offset, offset + limit), total };
    }
    if (limit !== undefined) {
      const items: IndexedRunSummary<T>[] = [];
      let total = 0;
      for (const entry of entries) {
        if (filter && !filter(entry)) continue;
        if (total >= offset && total < offset + limit) items.push(entry);
        total++;
      }
      return { items, total };
    }
    const items: IndexedRunSummary<T>[] = [];
    if (filter) {
      for (const entry of entries) if (filter(entry)) items.push(entry);
    } else {
      for (const entry of entries) items.push(entry);
    }
    if (compare) items.sort(compare);
    const total = items.length;
    const sliced = offset > 0 ? items.slice(offset) : items;
    return { items: sliced, total };
  }
}
