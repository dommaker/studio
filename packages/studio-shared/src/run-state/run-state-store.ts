import fs from 'node:fs';
import path from 'node:path';
import type { AtomicWriteHooks, FileStoreCore } from '../file-io';
import { createFileStoreCore } from '../file-io';
import { assertSafeRunId, parseRunState, pruneRunOutbox, validateRunSnapshot } from './run-state-codec';
import {
  RUN_STATE_SCHEMA_VERSION,
  RunStateConflictError,
  RunStateValidationError,
  type RunOutboxEntry,
  type RunSnapshotBase,
  type RunState,
  type RunStateDraft,
} from './types';

export interface RunStateStoreOptions<TSnapshot extends RunSnapshotBase = RunSnapshotBase> {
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
}

export interface CreateRunStateOptions<TSnapshot extends RunSnapshotBase = RunSnapshotBase> {
  outbox?: readonly RunOutboxEntry[];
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

export class RunStateStore<TSnapshot extends RunSnapshotBase = RunSnapshotBase> {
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
  private cache = new Map<string, RunState<TSnapshot>>();
  private cacheReady = false;
  private cacheStamp: string | null = null;
  private version = 0;

  constructor(options: RunStateStoreOptions<TSnapshot> = {}) {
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
  }

  private pruneOutbox(entries: readonly RunOutboxEntry[], nowMs: number): RunOutboxEntry[] {
    return pruneRunOutbox(entries, nowMs, this.outboxProcessedMaxEntries, this.outboxProcessedRetentionMs);
  }

  statePath(runId: string): string {
    assertSafeRunId(runId);
    return path.join(this.runsDir, runId, 'state.json');
  }

  getVersion(): number {
    return this.version;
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
      const result = await fn();
      // 仍在跨进程锁内取样代际：放锁后他进程写入不会被误标为本缓存已见
      this.cacheStamp = await this.directoryStamp();
      return result;
    });
  }

  private parse<T = RunState<TSnapshot>>(value: unknown, expectedRunId?: string, sourcePath?: string): T {
    const parsed = parseRunState<TSnapshot>(value, expectedRunId, sourcePath);
    this.validateSnapshot?.(parsed.snapshot, parsed.runId);
    return parsed as unknown as T;
  }

  private async readFile(runId: string): Promise<RunState<TSnapshot> | null> {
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

  private remember(state: RunState<TSnapshot>): void {
    this.cache.set(state.runId, structuredClone(state));
    this.cacheReady = true;
    this.version += 1;
  }

  /** 裸读磁盘最新 state；不存在返回 null，损坏 fail-closed 抛 RunStateValidationError。 */
  async read(runId: string): Promise<RunState<TSnapshot> | null> {
    return this.readFile(runId);
  }

  /** 启动扫描 runs 下各 state.json 并重建内存索引；任一损坏即 fail-closed。 */
  async scan(): Promise<RunState<TSnapshot>[]> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.directoryStamp();
      const next = new Map<string, RunState<TSnapshot>>();
      const states: RunState<TSnapshot>[] = [];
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
        const state = await this.readFile(entry.name);
        if (!state) continue;
        next.set(state.runId, structuredClone(state));
        states.push(state);
      }
      const after = await this.directoryStamp();
      if (before !== after) {
        if (attempt < 2) continue;
        throw new RunStateValidationError(this.runsDir, 'scan could not obtain a consistent snapshot after 3 attempts');
      }
      this.cache = next;
      this.cacheReady = true;
      this.cacheStamp = after;
      this.version += 1;
      return states.sort((a, b) => a.runId.localeCompare(b.runId));
    }
    throw new RunStateValidationError(this.runsDir, 'scan failed to complete');
  }

  /** 列表读内存索引（未初始化或跨进程写导致目录代际变化时先 scan）。 */
  async list(filter?: (state: RunState<TSnapshot>) => boolean): Promise<RunState<TSnapshot>[]> {
    const stamp = await this.directoryStamp();
    if (!this.cacheReady || stamp !== this.cacheStamp) await this.scan();
    const all = Array.from(this.cache.values());
    const matched = filter ? all.filter(filter) : all;
    return structuredClone(matched);
  }

  async create(snapshot: TSnapshot, options: CreateRunStateOptions<TSnapshot> = {}): Promise<RunState<TSnapshot>> {
    assertSafeRunId(snapshot.id);
    return this.withWriteLock(async () => {
      const filePath = this.statePath(snapshot.id);
      const existing = await this.readFile(snapshot.id);
      if (existing) throw new RunStateConflictError(snapshot.id, 'already-exists');
      if (options.guard) options.guard(await this.list());
      const timestamp = this.now();
      const snapshotUpdatedAt = snapshot.updatedAt || timestamp;
      const state: RunState<TSnapshot> = {
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId: snapshot.id,
        revision: 1,
        updatedAt: snapshotUpdatedAt,
        snapshot: validateRunSnapshot({ ...snapshot, updatedAt: snapshotUpdatedAt }, snapshot.id, filePath),
        outbox: structuredClone(Array.from(options.outbox ?? [])),
      };
      const validated = this.parse(state, snapshot.id, filePath);
      await this.ctx.base.writeJsonAtomic(filePath, validated, { hooks: this.hooks });
      this.remember(validated);
      return structuredClone(validated);
    });
  }

  async update(
    runId: string,
    mutator: (current: Readonly<RunState<TSnapshot>>) => RunStateDraft<TSnapshot> | null,
    options: UpdateRunStateOptions = {},
  ): Promise<RunState<TSnapshot> | null> {
    assertSafeRunId(runId);
    return this.withWriteLock(async () => {
      const current = await this.readFile(runId);
      if (!current) return null;
      if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
        throw new RunStateConflictError(runId, 'revision',
          { revision: options.expectedRevision }, { revision: current.revision });
      }
      if (options.expectedAssignmentId !== undefined
        && current.snapshot.currentAssignmentId !== options.expectedAssignmentId) {
        throw new RunStateConflictError(runId, 'fencing',
          { assignmentId: options.expectedAssignmentId }, { assignmentId: current.snapshot.currentAssignmentId });
      }
      const draft = mutator(structuredClone(current));
      if (!draft) return null;
      const timestamp = this.now();
      const filePath = this.statePath(runId);
      const snapshotUpdatedAt = options.preserveSnapshotUpdatedAt
        ? draft.snapshot.updatedAt
        : timestamp;
      const next: RunState<TSnapshot> = {
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId,
        revision: current.revision + 1,
        updatedAt: timestamp,
        snapshot: validateRunSnapshot({ ...draft.snapshot, id: runId, updatedAt: snapshotUpdatedAt }, runId, filePath),
        outbox: this.pruneOutbox(structuredClone(draft.outbox ?? current.outbox), Date.parse(timestamp)),
      };
      const validated = this.parse(next, runId, filePath);
      options.validate?.(validated, current);
      await this.ctx.base.writeJsonAtomic(filePath, validated, { hooks: this.hooks });
      this.remember(validated);
      return structuredClone(validated);
    });
  }

  async ackOutbox(runId: string, ids: readonly string[], options: { expectedRevision?: number } = {}): Promise<RunState<TSnapshot> | null> {
    assertSafeRunId(runId);
    const idSet = new Set(ids);
    return this.withWriteLock(async () => {
      const current = await this.readFile(runId);
      if (!current) return null;
      if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
        throw new RunStateConflictError(runId, 'revision',
          { revision: options.expectedRevision }, { revision: current.revision });
      }
      if (!current.outbox.some(entry => idSet.has(entry.id) && !entry.processedAt)) return current;
      const timestamp = this.now();
      const outbox = this.pruneOutbox(current.outbox.map(entry =>
        idSet.has(entry.id) && !entry.processedAt
          ? this.compactProcessedOutbox?.({ ...entry, processedAt: timestamp }) ?? { ...entry, processedAt: timestamp }
          : entry
      ), Date.parse(timestamp));
      const filePath = this.statePath(runId);
      const next: RunState<TSnapshot> = {
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId,
        revision: current.revision + 1,
        updatedAt: timestamp,
        snapshot: current.snapshot,
        outbox,
      };
      const validated = this.parse(next, runId, filePath);
      await this.ctx.base.writeJsonAtomic(filePath, validated, { hooks: this.hooks });
      this.remember(validated);
      return structuredClone(validated);
    });
  }

  /** 原子 check-and-upsert：读取、CAS/fencing 校验与写盘全在同一把写锁内完成。 */
  async upsert(snapshot: TSnapshot, options: UpsertRunStateOptions<TSnapshot> = {}): Promise<RunState<TSnapshot>> {
    assertSafeRunId(snapshot.id);
    return this.withWriteLock(async () => {
      const filePath = this.statePath(snapshot.id);
      const current = await this.readFile(snapshot.id);
      if (options.expectedUpdatedAt !== undefined && current?.snapshot.updatedAt !== options.expectedUpdatedAt) {
        throw new RunStateConflictError(snapshot.id, 'revision',
          { updatedAt: options.expectedUpdatedAt }, { updatedAt: current?.snapshot.updatedAt });
      }
      if (options.expectedAssignmentId !== undefined
        && current?.snapshot.currentAssignmentId !== options.expectedAssignmentId) {
        throw new RunStateConflictError(snapshot.id, 'fencing',
          { assignmentId: options.expectedAssignmentId }, { assignmentId: current?.snapshot.currentAssignmentId });
      }
      if (options.guard) options.guard(await this.list());
      const timestamp = this.now();
      const snapshotUpdatedAt = (options.preserveSnapshotUpdatedAt ? snapshot.updatedAt : timestamp) || timestamp;
      const nextRevision = current ? current.revision + 1 : 1;
      const next: RunState<TSnapshot> = {
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId: snapshot.id,
        revision: nextRevision,
        updatedAt: snapshotUpdatedAt,
        snapshot: validateRunSnapshot({ ...snapshot, updatedAt: snapshotUpdatedAt }, snapshot.id, filePath),
        outbox: this.pruneOutbox(
          structuredClone(Array.from(options.buildOutbox?.(current, nextRevision) ?? current?.outbox ?? [])),
          Date.parse(timestamp),
        ),
      };
      const validated = this.parse(next, snapshot.id, filePath);
      await this.ctx.base.writeJsonAtomic(filePath, validated, { hooks: this.hooks });
      this.remember(validated);
      return structuredClone(validated);
    });
  }

  async remove(runId: string, options: RemoveRunStateOptions = {}): Promise<boolean> {
    assertSafeRunId(runId);
    return this.withWriteLock(async () => {
      const current = await this.readFile(runId);
      if (!current) return false;
      if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
        throw new RunStateConflictError(runId, 'revision',
          { revision: options.expectedRevision }, { revision: current.revision });
      }
      await this.ctx.base.unlinkFileAtomic(this.statePath(runId), this.hooks);
      this.cache.delete(runId);
      this.version += 1;
      return true;
    });
  }
}
