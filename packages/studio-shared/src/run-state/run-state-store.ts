import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AtomicWriteHooks, FileStoreCore } from '../file-io';
import { createFileStoreCore } from '../file-io';
import { foldVersionedEntries } from './bounded-snapshot';
import {
  RunSummaryIndex,
  type IndexedRunSummary,
  type PersistentIndexOptions,
} from './run-summary-index';
import {
  assertSafeRunId,
  emptyRunHistoryWatermarks,
  parseRunState,
  pruneRunOutbox,
  validateRunHistoryEntry,
  validateRunSnapshot,
} from './run-state-codec';
import {
  RUN_HISTORY_LOGS,
  RUN_STATE_SCHEMA_VERSION,
  RunStateConflictError,
  RunStateValidationError,
  type ReadRunHistoryOptions,
  type RunHistoryBatch,
  type RunHistoryEntry,
  type RunHistoryLog,
  type RunHistoryMap,
  type RunHistoryWatermark,
  type RunHistoryWatermarks,
  type RunOutboxEntry,
  type RunSnapshotBase,
  type RunState,
  type RunStateDraft,
  type RunStateSnapshotCodec,
} from './types';

export interface RunStateStoreOptions<
  TSnapshot extends RunSnapshotBase = RunSnapshotBase,
  THistory extends RunHistoryMap = RunHistoryMap,
> {
  dataDir?: string;
  core?: FileStoreCore;
  /** 跨进程锁目录；默认复用 `<dataDir>/workunits/lock`，传 false 关闭（测试/单进程） */
  lockDir?: string | false;
  now?: () => string;
  hooks?: AtomicWriteHooks;
  /** M3 可注入领域不变式校验（默认已做结构校验） */
  validateSnapshot?: (snapshot: unknown, runId: string) => asserts snapshot is TSnapshot;
  /** ack 标记 processedAt 时压缩条目负载（如剥离大快照、保留派生消费游标所需摘要） */
  compactProcessedOutbox?: (entry: RunOutboxEntry) => RunOutboxEntry;
  outboxProcessedRetentionMs?: number;
  outboxProcessedMaxEntries?: number;
  /** M2 可选：完整业务快照 ↔ 有界落盘快照 + JSONL 历史的集中拆分/重组 */
  snapshotCodec?: RunStateSnapshotCodec<TSnapshot, THistory>;
  /** M3 可选：可重建持久摘要索引（写后追加 changes.jsonl + 周期 checkpoint） */
  persistentIndex?: PersistentIndexOptions<TSnapshot, any>;
}

export interface CreateRunStateOptions<
  TSnapshot extends RunSnapshotBase = RunSnapshotBase,
  THistory extends RunHistoryMap = RunHistoryMap,
> {
  outbox?: readonly RunOutboxEntry[];
  /** 与初始 state 同一事务提交的历史记录 */
  history?: RunHistoryBatch<THistory>;
  /** 在写锁内基于最新内存索引执行守卫；抛错则零写盘。 */
  guard?: (states: readonly RunState<TSnapshot>[]) => void;
}

export interface UpdateRunStateOptions {
  /** 缺省使用锁内读到的最新 revision；传入则严格校验 revision CAS。 */
  expectedRevision?: number;
  expectedAssignmentId?: string | null;
  /** true 时保留 draft.snapshot.updatedAt（如 touchUpdatedAt:false 的簿记写），仅 envelope 前进。 */
  preserveSnapshotUpdatedAt?: boolean;
  validate?: (next: RunState, current: RunState) => void;
}

export interface UpdateWithHistoryOptions<
  TSnapshot extends RunSnapshotBase = RunSnapshotBase,
  THistory extends RunHistoryMap = RunHistoryMap,
> extends UpdateRunStateOptions {
  /** 同事务追加的历史批次；函数形式在写锁内基于最新已提交 state 计算 */
  history?: RunHistoryBatch<THistory> | ((current: Readonly<RunState<TSnapshot>>) => RunHistoryBatch<THistory> | null | undefined | Promise<RunHistoryBatch<THistory> | null | undefined>);
}

export interface RemoveRunStateOptions {
  expectedRevision?: number;
}

export interface UpsertRunStateOptions<TSnapshot extends RunSnapshotBase = RunSnapshotBase> {
  expectedUpdatedAt?: string;
  expectedAssignmentId?: string | null;
  preserveSnapshotUpdatedAt?: boolean;
  buildOutbox?: (current: RunState<TSnapshot> | null, nextRevision: number) => readonly RunOutboxEntry[];
  guard?: (states: readonly RunState<TSnapshot>[]) => void;
}

async function isOrphanTempFile(filePath: string, fileName: string): Promise<boolean> {
  const pidMatch = /^state\.json\.tmp-(\d+)-/.exec(fileName);
  if (pidMatch) {
    const pid = Number(pidMatch[1]);
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EPERM') return false;
        return true;
      }
    }
  }
  try {
    const stat = await fs.promises.stat(filePath);
    return Date.now() - stat.mtimeMs > 60_000;
  } catch {
    return false;
  }
}

export class RunStateStore<
  TSnapshot extends RunSnapshotBase = RunSnapshotBase,
  THistory extends RunHistoryMap = RunHistoryMap,
> {
  private readonly ctx: FileStoreCore;
  private readonly workunitsDir: string;
  readonly runsDir: string;
  private readonly lockDir: string | false;
  private readonly now: () => string;
  private readonly hooks?: AtomicWriteHooks;
  private readonly validateSnapshot?: (snapshot: unknown, runId: string) => asserts snapshot is TSnapshot;
  private readonly compactProcessedOutbox?: (entry: RunOutboxEntry) => RunOutboxEntry;
  private readonly outboxProcessedRetentionMs?: number;
  private readonly outboxProcessedMaxEntries?: number;
  private readonly snapshotCodec?: RunStateSnapshotCodec<TSnapshot, THistory>;
  private readonly summaryIndex?: RunSummaryIndex<TSnapshot, unknown>;
  private cache = new Map<string, RunState<TSnapshot>>();
  private persistedCache = new Map<string, RunState<TSnapshot>>();
  private cacheReady = false;
  private cacheStamp: string | null = null;
  private version = 0;

  constructor(options: RunStateStoreOptions<TSnapshot, THistory> = {}) {
    this.ctx = options.core ?? createFileStoreCore(options.dataDir);
    this.workunitsDir = path.join(this.ctx.baseDir, 'workunits');
    this.runsDir = path.join(this.workunitsDir, 'runs');
    this.lockDir = options.lockDir === undefined
      ? path.join(this.workunitsDir, 'lock')
      : options.lockDir;
    this.now = options.now ?? (() => new Date().toISOString());
    this.hooks = options.hooks;
    this.validateSnapshot = options.validateSnapshot;
    this.compactProcessedOutbox = options.compactProcessedOutbox;
    this.outboxProcessedRetentionMs = options.outboxProcessedRetentionMs;
    this.outboxProcessedMaxEntries = options.outboxProcessedMaxEntries;
    this.snapshotCodec = options.snapshotCodec;
    this.summaryIndex = options.persistentIndex
      ? new RunSummaryIndex(this.ctx, { ...options.persistentIndex, runsDir: options.persistentIndex.runsDir ?? this.runsDir })
      : undefined;
  }

  private pruneOutbox(entries: readonly RunOutboxEntry[], nowMs: number): RunOutboxEntry[] {
    return pruneRunOutbox(entries, nowMs, this.outboxProcessedMaxEntries, this.outboxProcessedRetentionMs);
  }

  private stampOutboxWatermarks(
    entries: readonly RunOutboxEntry[],
    watermarks: RunHistoryWatermarks,
  ): RunOutboxEntry[] {
    return entries.map(entry =>
      entry.payload.activity && entry.payload.history === undefined
        ? { ...entry, payload: { ...entry.payload, history: structuredClone(watermarks) } }
        : entry
    );
  }

  private mergeHistoryBatches(
    codecBatch: RunHistoryBatch<THistory> | undefined,
    explicitBatch: RunHistoryBatch<THistory> | null | undefined,
  ): RunHistoryBatch<THistory> | undefined {
    if (!explicitBatch) return codecBatch;
    if (!codecBatch) return explicitBatch;
    const merged: RunHistoryBatch<THistory> = {};
    for (const log of RUN_HISTORY_LOGS) {
      const entries = [...(codecBatch[log] ?? []), ...(explicitBatch[log] ?? [])];
      if (entries.length > 0) merged[log] = entries;
    }
    return merged;
  }

  /** 核验 full-snapshot 中编号未递增而被假定已提交的历史条目：未知 ID 显式报错；内容有修正则并入版本行追加。 */
  private async resolveAssumedCommitted(
    runId: string,
    assumed: RunHistoryBatch<THistory> | undefined,
    baseWatermarks: RunHistoryWatermarks,
    history: RunHistoryBatch<THistory> | undefined,
  ): Promise<RunHistoryBatch<THistory> | undefined> {
    if (!assumed) return history;
    let merged = history;
    for (const log of RUN_HISTORY_LOGS) {
      const candidates = assumed[log];
      if (!candidates || candidates.length === 0) continue;
      const committed = foldVersionedEntries(
        await this.readCommittedEntries(this.historyPath(runId, log), baseWatermarks[log]),
      );
      const byId = new Map(committed.map(entry => [entry.id, entry]));
      for (const candidate of candidates) {
        const existing = byId.get(candidate.id);
        if (!existing) {
          throw new RunStateValidationError(
            this.historyPath(runId, log),
            `full-snapshot references unknown non-increasing ${log} entry: ${candidate.id}`,
          );
        }
        if (!isDeepStrictEqual(existing, candidate)) {
          if (!this.snapshotCodec?.versionedLogs?.includes(log)) {
            throw new RunStateConflictError(runId, 'history-id', { id: candidate.id }, { id: existing.id });
          }
          merged = { ...merged, [log]: [...(merged?.[log] ?? []), candidate] };
        }
      }
    }
    return merged;
  }

  statePath(runId: string): string {
    assertSafeRunId(runId);
    return path.join(this.runsDir, runId, 'state.json');
  }

  private historyPath(runId: string, log: RunHistoryLog): string {
    assertSafeRunId(runId);
    return path.join(this.runsDir, runId, `${log}.jsonl`);
  }

  /** 严格读取 [0, offset) 已提交前缀；缺文件、短于水位、未对齐行边界、坏行或条数不符均 fail-closed。 */
  private async readCommittedEntries(filePath: string, wm: RunHistoryWatermark): Promise<RunHistoryEntry[]> {
    if (wm.offset === 0) return [];
    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(filePath);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new RunStateValidationError(filePath, 'committed history file missing');
      }
      throw error;
    }
    if (buf.byteLength < wm.offset) {
      throw new RunStateValidationError(filePath, `history file shorter than committed watermark (${buf.byteLength} < ${wm.offset})`);
    }
    if (buf[wm.offset - 1] !== 0x0a) {
      throw new RunStateValidationError(filePath, 'history watermark not aligned to newline boundary');
    }
    const lines = buf.subarray(0, wm.offset).toString('utf8').split('\n');
    lines.pop();
    const entries: RunHistoryEntry[] = [];
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new RunStateValidationError(filePath, 'corrupt committed history line');
      }
      entries.push(validateRunHistoryEntry(parsed, filePath));
    }
    if (entries.length !== wm.count) {
      throw new RunStateValidationError(filePath, `committed history count mismatch (${entries.length} !== ${wm.count})`);
    }
    return entries;
  }

  /** O(1) 尾部窗口读取：只为常规追加去重/冲突判定服务，不随已提交历史总长增长。 */
  private async readCommittedTail(filePath: string, wm: RunHistoryWatermark): Promise<RunHistoryEntry[]> {
    if (wm.offset === 0) return [];
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const stat = await fh.stat();
      if (stat.size < wm.offset) {
        throw new RunStateValidationError(filePath, `history file shorter than committed watermark (${stat.size} < ${wm.offset})`);
      }
      const len = Math.min(wm.offset, 64 * 1024);
      const start = wm.offset - len;
      const buf = Buffer.alloc(len);
      if (len > 0) await fh.read(buf as Uint8Array, 0, len, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift();
      return lines.filter(line => line.trim().length > 0).map(line => {
        try {
          return validateRunHistoryEntry(JSON.parse(line), filePath);
        } catch (error) {
          if (error instanceof RunStateValidationError) throw error;
          throw new RunStateValidationError(filePath, 'corrupt committed history tail line');
        }
      });
    } finally {
      await fh.close();
    }
  }

  private async appendHistoryBatch(
    runId: string,
    batch: RunHistoryBatch<THistory> | null | undefined,
    baseWatermarks: RunHistoryWatermarks,
    dedupeAllCommitted = false,
  ): Promise<{ watermarks: RunHistoryWatermarks; appended: boolean }> {
    const watermarks = structuredClone(baseWatermarks);
    if (!batch) return { watermarks, appended: false };
    let appended = false;
    for (const log of RUN_HISTORY_LOGS) {
      const rawEntries = batch[log];
      if (!rawEntries || rawEntries.length === 0) continue;
      const filePath = this.historyPath(runId, log);
      const entries = rawEntries.map(entry => validateRunHistoryEntry<THistory[typeof log]>(entry, filePath));
      const committed = dedupeAllCommitted
        ? await this.readCommittedEntries(filePath, baseWatermarks[log])
        : await this.readCommittedTail(filePath, baseWatermarks[log]);
      const byId = new Map(committed.map(entry => [entry.id, entry]));
      const versioned = this.snapshotCodec?.versionedLogs?.includes(log) === true;
      const fresh: RunHistoryEntry[] = [];
      for (const entry of entries) {
        const existing = byId.get(entry.id);
        if (existing && isDeepStrictEqual(existing, entry)) continue;
        if (existing && !versioned) {
          throw new RunStateConflictError(runId, 'history-id', { id: entry.id }, { id: existing.id });
        }
        byId.set(entry.id, entry);
        fresh.push(entry);
      }
      if (fresh.length === 0) continue;
      const payload = fresh.map(entry => JSON.stringify(entry)).join('\n') + '\n';
      const { endOffset } = await this.ctx.base.appendJsonlDurable(filePath, payload, {
        committedOffset: baseWatermarks[log].offset,
        hooks: this.hooks,
      });
      watermarks[log] = { offset: endOffset, count: baseWatermarks[log].count + fresh.length };
      appended = true;
    }
    return { watermarks, appended };
  }

  private buildNextState(
    current: RunState<TSnapshot>,
    draft: RunStateDraft<TSnapshot>,
    preserveSnapshotUpdatedAt?: boolean,
  ): RunState<TSnapshot> {
    const timestamp = this.now();
    const filePath = this.statePath(current.runId);
    const snapshotUpdatedAt = preserveSnapshotUpdatedAt ? draft.snapshot.updatedAt : timestamp;
    return {
      schemaVersion: RUN_STATE_SCHEMA_VERSION,
      runId: current.runId,
      revision: current.revision + 1,
      updatedAt: timestamp,
      snapshot: validateRunSnapshot({ ...draft.snapshot, id: current.runId, updatedAt: snapshotUpdatedAt }, current.runId, filePath),
      outbox: this.pruneOutbox(structuredClone(draft.outbox ?? current.outbox), Date.parse(timestamp)),
      ...(current.history ? { history: structuredClone(current.history) } : {}),
    };
  }

  private filterHistory<TEntry extends RunHistoryEntry>(entries: TEntry[], options: ReadRunHistoryOptions): TEntry[] {
    const { ids, offset = 0, limit } = options;
    const idSet = ids ? new Set(ids) : undefined;
    let result = idSet ? entries.filter(entry => idSet.has(entry.id)) : entries;
    if (offset > 0) result = result.slice(offset);
    if (limit !== undefined) result = result.slice(0, Math.max(0, limit));
    return structuredClone(result);
  }

  getVersion(): number {
    return this.version;
  }

  get hasPersistentIndex(): boolean {
    return this.summaryIndex !== undefined;
  }

  /** 只采 runs/ 与各 Run 目录代际：原子 rename/unlink 必改 Run 目录 mtime，且不受 workunits/lock 建删噪声自失效。 */
  private async directoryStamp(): Promise<string> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.runsDir, { withFileTypes: true });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return 'runs-missing';
      throw error;
    }
    const names = entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort();
    const parts = await Promise.all(names.map(async name => {
      try {
        const stat = await fs.promises.stat(path.join(this.runsDir, name), { bigint: true });
        return `${name}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return `${name}:gone`;
        throw error;
      }
    }));
    let root = '0:0';
    try {
      const stat = await fs.promises.stat(this.runsDir, { bigint: true });
      root = `${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    return `${root}|${parts.join(',')}`;
  }

  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.lockDir === false) {
      const result = await fn();
      this.cacheStamp = await this.directoryStamp();
      return result;
    }
    return this.ctx.base.withLock(this.lockDir, async () => {
      if (this.summaryIndex?.requiresReconcile) {
        await this.summaryIndex.reconcile(await this.collectPersistedWithStamps());
      }
      const result = await fn();
      // 仍在跨进程锁内取样代际：放锁后他进程写入不会被误标为本缓存已见
      this.cacheStamp = await this.directoryStamp();
      return result;
    }, undefined, {
      onStaleReclaimed: () => this.summaryIndex?.markNeedsReconcile(),
    });
  }

  private async collectPersistedWithStamps(): Promise<Array<{ state: RunState<TSnapshot>; dirMtimeNs: string }>> {
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(this.runsDir, { withFileTypes: true });
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const result: Array<{ state: RunState<TSnapshot>; dirMtimeNs: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const state = await this.readPersisted(entry.name);
      if (!state) continue;
      const dirStat = await fs.promises.stat(path.join(this.runsDir, entry.name), { bigint: true });
      result.push({ state, dirMtimeNs: String(dirStat.mtimeNs) });
    }
    return result;
  }

  private parse<T = RunState<TSnapshot>>(value: unknown, expectedRunId?: string, sourcePath?: string): T {
    const parsed = parseRunState<TSnapshot>(value, expectedRunId, sourcePath);
    this.validateSnapshot?.(parsed.snapshot, parsed.runId);
    return parsed as unknown as T;
  }

  private async readPersisted(runId: string): Promise<RunState<TSnapshot> | null> {
    const filePath = this.statePath(runId);
    let raw: string;
    try {
      raw = await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new RunStateValidationError(filePath, 'corrupt JSON');
    }
    return this.parse(value, runId, filePath);
  }

  private async readCommittedHistory(
    runId: string,
    watermarks: RunHistoryWatermarks,
  ): Promise<{ [K in RunHistoryLog]: THistory[K][] }> {
    const result = {} as { [K in RunHistoryLog]: THistory[K][] };
    for (const log of RUN_HISTORY_LOGS) {
      result[log] = await this.readCommittedEntries(this.historyPath(runId, log), watermarks[log]) as THistory[typeof log][];
    }
    return result;
  }

  private async joinPersisted(persisted: RunState<TSnapshot>, validateOnly = false): Promise<RunState<TSnapshot>> {
    if (!this.snapshotCodec && !validateOnly) return persisted;
    const history = await this.readCommittedHistory(persisted.runId, persisted.history ?? emptyRunHistoryWatermarks());
    return this.snapshotCodec ? { ...persisted, snapshot: this.snapshotCodec.join(persisted, history) } : persisted;
  }

  private remember(joined: RunState<TSnapshot>, persisted: RunState<TSnapshot> = joined): void {
    this.cache.set(joined.runId, structuredClone(joined));
    this.persistedCache.set(persisted.runId, structuredClone(persisted));
    this.cacheReady = true;
    this.version += 1;
  }

  /** 裸读磁盘最新 state 并重组已提交历史；不存在返回 null，损坏 fail-closed 抛 RunStateValidationError。 */
  async read(runId: string): Promise<RunState<TSnapshot> | null> {
    const persisted = await this.readPersisted(runId);
    return persisted ? this.joinPersisted(persisted) : null;
  }

  /** 只裸读有界落盘 state（不读 JSONL），供 outbox 投递重组与内部诊断使用。 */
  async readPersistedSnapshot(runId: string): Promise<RunState<TSnapshot> | null> {
    return this.readPersisted(runId);
  }

  /** 显式迁移专用：锁内追加历史并原子重写有界 state，保持原 revision/updatedAt/outbox 不变。 */
  async migrateToBounded(
    runId: string,
    split: { snapshot: TSnapshot; history?: RunHistoryBatch<THistory> },
  ): Promise<RunState<TSnapshot>> {
    assertSafeRunId(runId);
    return this.withWriteLock(async () => {
      const persisted = await this.readPersisted(runId);
      if (!persisted) throw new RunStateValidationError(this.statePath(runId), 'run missing during migration');
      const baseWatermarks = persisted.history ?? emptyRunHistoryWatermarks();
      const next: RunState<TSnapshot> = {
        ...persisted,
        snapshot: validateRunSnapshot(split.snapshot, runId, this.statePath(runId)),
      };
      const { watermarks, appended } = await this.appendHistoryBatch(runId, split.history, baseWatermarks);
      if (appended) next.history = watermarks;
      const validated = this.parse(next, runId, this.statePath(runId));
      await this.ctx.base.writeJsonAtomic(this.statePath(runId), validated, { hooks: this.hooks });
      await this.summaryIndex?.recordCommitted(validated);
      this.remember(await this.joinPersisted(validated), validated);
      return structuredClone(validated);
    });
  }

  /** 启动扫描 runs 下各 state.json 并重建内存索引（含已提交历史重组）；任一损坏即 fail-closed。 */
  async scan(): Promise<RunState<TSnapshot>[]> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.directoryStamp();
      const next = new Map<string, RunState<TSnapshot>>();
      const nextPersisted = new Map<string, RunState<TSnapshot>>();
      const states: RunState<TSnapshot>[] = [];
      const persistedWithStamp: Array<{ state: RunState<TSnapshot>; dirMtimeNs: string }> = [];
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(this.runsDir, { withFileTypes: true });
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const dir = path.join(this.runsDir, entry.name);
        for (const file of await fs.promises.readdir(dir)) {
          if (file.startsWith('state.json.tmp-') && await isOrphanTempFile(path.join(dir, file), file)) {
            await fs.promises.unlink(path.join(dir, file)).catch(() => {});
          }
        }
        if (!fs.existsSync(path.join(dir, 'state.json'))) continue;
        const persisted = await this.readPersisted(entry.name);
        if (!persisted) continue;
        const state = this.summaryIndex ? persisted : await this.joinPersisted(persisted, true);
        if (this.summaryIndex) {
          const dirStat = await fs.promises.stat(dir, { bigint: true });
          persistedWithStamp.push({ state: persisted, dirMtimeNs: String(dirStat.mtimeNs) });
        }
        nextPersisted.set(persisted.runId, structuredClone(persisted));
        next.set(state.runId, structuredClone(state));
        states.push(state);
      }
      const after = await this.directoryStamp();
      if (before !== after) {
        if (attempt < 2) continue;
        throw new RunStateValidationError(this.runsDir, 'scan could not obtain a consistent snapshot after 3 attempts');
      }
      if (this.summaryIndex) {
        if (this.lockDir === false) {
          await this.summaryIndex.reconcile(persistedWithStamp);
        } else {
          await this.ctx.base.withLock(this.lockDir, () => this.summaryIndex!.reconcile(persistedWithStamp));
        }
      }
      this.cache = next;
      this.persistedCache = nextPersisted;
      this.cacheReady = true;
      this.cacheStamp = after;
      this.version += 1;
      return states.sort((a, b) => a.runId.localeCompare(b.runId));
    }
    throw new RunStateValidationError(this.runsDir, 'scan failed to complete');
  }

  /**
   * 全量历史重组列表：逐 Run 读取并 join 全部三类 JSONL，成本随历史总量增长。
   * 仅限迁移对账、冷启动诊断等低频冷调用；热路径列表/观测请用 listBounded() 或 listIndexedSummaries()。
   */
  async list(filter?: (state: RunState<TSnapshot>) => boolean): Promise<RunState<TSnapshot>[]> {
    const stamp = await this.directoryStamp();
    if (!this.cacheReady || stamp !== this.cacheStamp) await this.scan();
    const persisted = Array.from(this.persistedCache.values());
    const all = this.snapshotCodec ? await Promise.all(persisted.map(state => this.joinPersisted(state))) : persisted;
    const matched = filter ? all.filter(filter) : all;
    return structuredClone(matched);
  }

  /** 只读有界落盘快照的列表（不读 JSONL 历史）；跨进程代际变化同步刷新缓存，不污染后续 list() 新鲜度。 */
  async listBounded(filter?: (state: RunState<TSnapshot>) => boolean): Promise<RunState<TSnapshot>[]> {
    const stamp = await this.directoryStamp();
    if (!this.cacheReady || stamp !== this.cacheStamp) {
      const persisted = new Map<string, RunState<TSnapshot>>();
      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(this.runsDir, { withFileTypes: true });
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (!fs.existsSync(path.join(this.runsDir, entry.name, 'state.json'))) continue;
        const state = await this.readPersisted(entry.name);
        if (state) persisted.set(state.runId, structuredClone(state));
      }
      this.persistedCache = persisted;
      this.cache = new Map(persisted);
      this.cacheReady = true;
      this.cacheStamp = await this.directoryStamp();
    }
    const all = Array.from(this.persistedCache.values());
    return structuredClone(filter ? all.filter(filter) : all);
  }

  /** 读取持久摘要索引（单文件 stat + 增量尾同步，不逐 Run stat、不读 JSONL），返回内部只读引用供下推过滤/分页。 */
  async listIndexedSummaries<T = unknown>(
    filter?: (entry: IndexedRunSummary<T>) => boolean,
  ): Promise<ReadonlyArray<IndexedRunSummary<T>>> {
    if (!this.summaryIndex) throw new Error('persistentIndex is not configured');
    const readPersisted = (runId: string) => this.readPersisted(runId);
    const listRunIds = async () => {
      let entries: fs.Dirent[] = [];
      try {
        entries = await fs.promises.readdir(this.runsDir, { withFileTypes: true });
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
      }
      return entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
    };
    if (!this.summaryIndex.isLoaded || this.summaryIndex.requiresReconcile) {
      // 索引重建或死锁回收后的对账属于写操作，统一在跨进程写锁内执行，杜绝读侧竞争写
      const run = async () => {
        if (this.summaryIndex!.requiresReconcile) {
          await this.summaryIndex!.reconcile(await this.collectPersistedWithStamps());
        } else {
          await this.summaryIndex!.ensureFresh(readPersisted, listRunIds);
        }
      };
      if (this.lockDir === false) await run();
      else await this.ctx.base.withLock(this.lockDir, run);
    } else {
      await this.summaryIndex.ensureFresh(readPersisted, listRunIds);
    }
    const all = this.summaryIndex.values() as ReadonlyArray<IndexedRunSummary<T>>;
    return filter ? all.filter(filter) : all;
  }

  async create(snapshot: TSnapshot, options: CreateRunStateOptions<TSnapshot, THistory> = {}): Promise<RunState<TSnapshot>> {
    assertSafeRunId(snapshot.id);
    return this.withWriteLock(async () => {
      const filePath = this.statePath(snapshot.id);
      const existing = await this.readPersisted(snapshot.id);
      if (existing) throw new RunStateConflictError(snapshot.id, 'already-exists');
      if (options.guard) options.guard(await this.listBounded());
      const timestamp = this.now();
      const snapshotUpdatedAt = snapshot.updatedAt || timestamp;
      const baseWatermarks = emptyRunHistoryWatermarks();
      const split = this.snapshotCodec
        ? this.snapshotCodec.split(null, { ...snapshot, updatedAt: snapshotUpdatedAt }, { mode: 'full-snapshot', currentWatermarks: baseWatermarks })
        : { snapshot, history: undefined };
      const state: RunState<TSnapshot> = {
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId: snapshot.id,
        revision: 1,
        updatedAt: snapshotUpdatedAt,
        snapshot: validateRunSnapshot({ ...split.snapshot, updatedAt: snapshotUpdatedAt }, snapshot.id, filePath),
        outbox: structuredClone(Array.from(options.outbox ?? [])),
      };
      const { watermarks, appended } = await this.appendHistoryBatch(
        snapshot.id,
        this.mergeHistoryBatches(split.history, options.history),
        baseWatermarks,
        Boolean(options.history),
      );
      if (appended) state.history = watermarks;
      state.outbox = this.stampOutboxWatermarks(state.outbox, watermarks);
      const validated = this.parse(state, snapshot.id, filePath);
      await this.ctx.base.writeJsonAtomic(filePath, validated, { hooks: this.hooks });
      await this.summaryIndex?.recordCommitted(validated);
      const joined = await this.joinPersisted(validated);
      this.remember(joined, validated);
      return structuredClone(joined);
    });
  }

  async update(
    runId: string,
    mutator: (current: Readonly<RunState<TSnapshot>>) => RunStateDraft<TSnapshot> | null,
    options: UpdateRunStateOptions = {},
  ): Promise<RunState<TSnapshot> | null> {
    return this.updateWithHistory(runId, mutator, options);
  }

  /** 同事务历史提交：锁内裸读最新 state → CAS/fencing → 去重/截断追加 JSONL+fsync → 原子提交新水位 state。 */
  async updateWithHistory(
    runId: string,
    mutator: (current: Readonly<RunState<TSnapshot>>) => RunStateDraft<TSnapshot> | null | Promise<RunStateDraft<TSnapshot> | null>,
    options: UpdateWithHistoryOptions<TSnapshot, THistory> = {},
  ): Promise<RunState<TSnapshot> | null> {
    assertSafeRunId(runId);
    return this.withWriteLock(async () => {
      const persisted = await this.readPersisted(runId);
      if (!persisted) return null;
      if (options.expectedRevision !== undefined && persisted.revision !== options.expectedRevision) {
        throw new RunStateConflictError(runId, 'revision',
          { revision: options.expectedRevision }, { revision: persisted.revision });
      }
      if (options.expectedAssignmentId !== undefined
        && persisted.snapshot.currentAssignmentId !== options.expectedAssignmentId) {
        throw new RunStateConflictError(runId, 'fencing',
          { assignmentId: options.expectedAssignmentId }, { assignmentId: persisted.snapshot.currentAssignmentId });
      }
      // 有 codec 时 mutator 直接基于有界当前态计算（历史追加由 codec 依据水位与上一态推导），避免每次写全量读 JSONL
      const current = persisted;
      const draft = await mutator(structuredClone(current));
      if (!draft) return null;
      const baseWatermarks = persisted.history ?? emptyRunHistoryWatermarks();
      const split = this.snapshotCodec
        ? this.snapshotCodec.split(current.snapshot, draft.snapshot, { mode: 'bounded-update', currentWatermarks: baseWatermarks })
        : { snapshot: draft.snapshot, history: undefined };
      const next = this.buildNextState(persisted, { ...draft, snapshot: split.snapshot }, options.preserveSnapshotUpdatedAt);
      const explicitBatch = typeof options.history === 'function' ? await options.history(current) : options.history;
      const mergedBatch = this.mergeHistoryBatches(split.history, explicitBatch);
      const { watermarks, appended } = await this.appendHistoryBatch(runId, mergedBatch, baseWatermarks, Boolean(explicitBatch));
      if (appended) next.history = watermarks;
      next.outbox = this.stampOutboxWatermarks(next.outbox, watermarks);
      const filePath = this.statePath(runId);
      const validated = this.parse(next, runId, filePath);
      options.validate?.(validated, current);
      await this.ctx.base.writeJsonAtomic(filePath, validated, { hooks: this.hooks });
      await this.summaryIndex?.recordCommitted(validated);
      this.remember(validated, validated);
      return structuredClone(validated);
    });
  }

  /** 读取全部三类已提交历史（严格截断到 state.history 水位，未提交尾部不可见）。 */
  async readHistory(runId: string, options: ReadRunHistoryOptions = {}): Promise<{ [K in RunHistoryLog]: THistory[K][] }> {
    assertSafeRunId(runId);
    const state = await this.readPersisted(runId);
    const watermarks = state?.history ?? emptyRunHistoryWatermarks();
    const committed = await this.readCommittedHistory(runId, watermarks);
    const result = {} as { [K in RunHistoryLog]: THistory[K][] };
    for (const log of RUN_HISTORY_LOGS) {
      result[log] = this.filterHistory(committed[log], options);
    }
    return result;
  }

  /** 读取单个历史日志的已提交记录，支持 ids/offset/limit 过滤。 */
  async readHistoryLog<K extends RunHistoryLog>(
    runId: string,
    log: K,
    options: ReadRunHistoryOptions = {},
  ): Promise<THistory[K][]> {
    assertSafeRunId(runId);
    if (!RUN_HISTORY_LOGS.includes(log)) {
      throw new RunStateValidationError(this.runsDir, `unknown history log: ${String(log)}`);
    }
    const state = await this.readPersisted(runId);
    if (!state) return [];
    const entries = await this.readCommittedEntries(this.historyPath(runId, log), state.history?.[log] ?? { offset: 0, count: 0 });
    return this.filterHistory(entries as THistory[K][], options);
  }

  /** 按指定历史水位截断读取已提交历史（供 outbox 事件时刻重组）；缺省字段回退当前水位，超出部分按当前水位截断。 */
  async readHistoryAt(runId: string, watermarks?: RunHistoryWatermarks): Promise<{ [K in RunHistoryLog]: THistory[K][] }> {
    assertSafeRunId(runId);
    const state = await this.readPersisted(runId);
    const current = state?.history ?? emptyRunHistoryWatermarks();
    const capped = {} as RunHistoryWatermarks;
    for (const log of RUN_HISTORY_LOGS) {
      const upTo = watermarks?.[log] ?? current[log];
      const count = Math.min(upTo.count, current[log].count);
      capped[log] = count <= 0
        ? { offset: 0, count: 0 }
        : { offset: Math.min(upTo.offset, current[log].offset), count };
    }
    return this.readCommittedHistory(runId, capped);
  }

  async ackOutbox(runId: string, ids: readonly string[], options: { expectedRevision?: number } = {}): Promise<RunState<TSnapshot> | null> {
    assertSafeRunId(runId);
    const idSet = new Set(ids);
    return this.withWriteLock(async () => {
      const persisted = await this.readPersisted(runId);
      if (!persisted) return null;
      if (options.expectedRevision !== undefined && persisted.revision !== options.expectedRevision) {
        throw new RunStateConflictError(runId, 'revision',
          { revision: options.expectedRevision }, { revision: persisted.revision });
      }
      if (!persisted.outbox.some(entry => idSet.has(entry.id) && !entry.processedAt)) return this.joinPersisted(persisted);
      const timestamp = this.now();
      const outbox = this.pruneOutbox(persisted.outbox.map(entry =>
        idSet.has(entry.id) && !entry.processedAt
          ? this.compactProcessedOutbox?.({ ...entry, processedAt: timestamp }) ?? { ...entry, processedAt: timestamp }
          : entry
      ), Date.parse(timestamp));
      const filePath = this.statePath(runId);
      const next: RunState<TSnapshot> = {
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId,
        revision: persisted.revision + 1,
        updatedAt: timestamp,
        snapshot: persisted.snapshot,
        outbox,
        ...(persisted.history ? { history: structuredClone(persisted.history) } : {}),
      };
      const validated = this.parse(next, runId, filePath);
      await this.ctx.base.writeJsonAtomic(filePath, validated, { hooks: this.hooks });
      await this.summaryIndex?.recordCommitted(validated);
      const joined = await this.joinPersisted(validated);
      this.remember(joined, validated);
      return structuredClone(joined);
    });
  }

  /** 原子 check-and-upsert：读取、CAS/fencing 校验与写盘全在同一把写锁内完成。 */
  async upsert(snapshot: TSnapshot, options: UpsertRunStateOptions<TSnapshot> = {}): Promise<RunState<TSnapshot>> {
    assertSafeRunId(snapshot.id);
    return this.withWriteLock(async () => {
      const filePath = this.statePath(snapshot.id);
      const persisted = await this.readPersisted(snapshot.id);
      if (options.expectedUpdatedAt !== undefined && persisted?.snapshot.updatedAt !== options.expectedUpdatedAt) {
        throw new RunStateConflictError(snapshot.id, 'revision',
          { updatedAt: options.expectedUpdatedAt }, { updatedAt: persisted?.snapshot.updatedAt });
      }
      if (options.expectedAssignmentId !== undefined
        && persisted?.snapshot.currentAssignmentId !== options.expectedAssignmentId) {
        throw new RunStateConflictError(snapshot.id, 'fencing',
          { assignmentId: options.expectedAssignmentId }, { assignmentId: persisted?.snapshot.currentAssignmentId });
      }
      if (options.guard) options.guard(await this.listBounded());
      const current = persisted;
      const timestamp = this.now();
      const snapshotUpdatedAt = (options.preserveSnapshotUpdatedAt ? snapshot.updatedAt : timestamp) || timestamp;
      const nextRevision = persisted ? persisted.revision + 1 : 1;
      const baseWatermarks = persisted?.history ?? emptyRunHistoryWatermarks();
      const split = this.snapshotCodec
        ? this.snapshotCodec.split(current?.snapshot ?? null, { ...snapshot, updatedAt: snapshotUpdatedAt }, { mode: 'full-snapshot', currentWatermarks: baseWatermarks })
        : { snapshot, history: undefined };
      const next: RunState<TSnapshot> = {
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId: snapshot.id,
        revision: nextRevision,
        updatedAt: snapshotUpdatedAt,
        snapshot: validateRunSnapshot({ ...split.snapshot, updatedAt: snapshotUpdatedAt }, snapshot.id, filePath),
        outbox: this.pruneOutbox(
          structuredClone(Array.from(options.buildOutbox?.(current, nextRevision) ?? persisted?.outbox ?? [])),
          Date.parse(timestamp),
        ),
        ...(persisted?.history ? { history: structuredClone(persisted.history) } : {}),
      };
      const upsertHistory = await this.resolveAssumedCommitted(snapshot.id, split.assumedCommitted, baseWatermarks, split.history);
      const { watermarks, appended } = await this.appendHistoryBatch(snapshot.id, upsertHistory, baseWatermarks);
      if (appended) next.history = watermarks;
      next.outbox = this.stampOutboxWatermarks(next.outbox, watermarks);
      const validated = this.parse(next, snapshot.id, filePath);
      await this.ctx.base.writeJsonAtomic(filePath, validated, { hooks: this.hooks });
      await this.summaryIndex?.recordCommitted(validated);
      this.remember(validated, validated);
      return structuredClone(validated);
    });
  }

  async remove(runId: string, options: RemoveRunStateOptions = {}): Promise<boolean> {
    assertSafeRunId(runId);
    return this.withWriteLock(async () => {
      const persisted = await this.readPersisted(runId);
      if (!persisted) return false;
      if (options.expectedRevision !== undefined && persisted.revision !== options.expectedRevision) {
        throw new RunStateConflictError(runId, 'revision',
          { revision: options.expectedRevision }, { revision: persisted.revision });
      }
      const dir = path.dirname(this.statePath(runId));
      await this.ctx.base.unlinkFileAtomic(this.statePath(runId), this.hooks);
      for (const log of RUN_HISTORY_LOGS) {
        await fs.promises.unlink(this.historyPath(runId, log)).catch((error: unknown) => {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
        });
      }
      await this.ctx.base.syncDirectory(dir);
      await fs.promises.rmdir(dir).catch((error: unknown) => {
        if (!(error && typeof error === 'object' && 'code' in error && (error.code === 'ENOTEMPTY' || error.code === 'ENOENT'))) throw error;
      });
      await this.ctx.base.syncDirectory(this.runsDir);
      await this.summaryIndex?.recordDeleted(runId);
      this.cache.delete(runId);
      this.persistedCache.delete(runId);
      this.version += 1;
      return true;
    });
  }
}
