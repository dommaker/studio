/**
 * FileStoreBase — FileStore 的底层原语层（从 file-store.ts 抽出）
 *
 * baseDir 解析、目录创建、JSON/JSONL 原子读写（tmp+rename）、mkdir 文件锁 withLock。
 * #681 P1-1 起为组合结构的共享基座：各域 store（MessagesStore/EntityStore/…）
 * 经 FileStoreCore.base 持有本类实例调用裸原语（锁内/跨进程实时路径），
 * 默认读写路径走 FileStoreCore.io（CachedFileIo 读穿缓存）。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { studioPath } from '../config/studio-dir';
import { eventBus } from '../event-bus';
import { logger } from '../utils/logger';

/** 锁超时错误 */
export class LockTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Lock acquisition timed out after ${timeoutMs}ms`);
    this.name = 'LockTimeoutError';
  }
}

export interface FileStoreLockOptions {
  heartbeatIntervalMs?: number;
  mutexTimeoutMs?: number;
  /** 回收死进程/超龄 stale 锁时回调：供派生索引感知前 holder 可能遗留「state 已提交、索引未追加」窗口 */
  onStaleReclaimed?: (info: { lockDir: string; ownerPid?: number; criterion: 'pid_dead' | 'age' }) => void;
}

/** 原子写各阶段钩子：测试注入真实故障点或子进程 SIGKILL 中断。 */
export interface AtomicWriteHooks {
  /** 临时文件写入并 chmod 后、文件 fsync 前 */
  afterTempWrite?(tmpPath: string, targetPath: string): void | Promise<void>;
  /** 文件 fsync 后、原子 rename 前 */
  afterFileSync?(tmpPath: string, targetPath: string): void | Promise<void>;
  /** 原子 rename 后、目录 fsync 前 */
  afterRename?(targetPath: string): void | Promise<void>;
  /** 父目录（及新建目录的祖父目录）fsync 后 */
  afterDirSync?(dir: string): void | Promise<void>;
  /** unlink 完成后、父目录 fsync 前（删除提交点故障注入） */
  afterUnlink?(targetPath: string): void | Promise<void>;
  /** JSONL 追加并 fsync（含父目录同步）后、后续 state.json 原子提交前 */
  afterAppend?(filePath: string): void | Promise<void>;
}

export interface AtomicWriteOptions {
  /** rename 后是否 fsync 父目录；提交点默认 true，可重建派生文件可传 false */
  fsyncDir?: boolean;
  hooks?: AtomicWriteHooks;
}

// ─── 常量 ───

const LOCK_RETRY_INTERVAL_MS = 10;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
/** stale 兜底判据阈值（#64 决议 2）：acquiredAt / 锁目录 mtime 距今超此值即回收 */
const STALE_LOCK_AGE_MS = 30_000;
/**
 * 无属主裸锁的回收阈值：持锁方在 mkdir 获锁后、owner.json 落盘前被杀
 * （测试进程被池杀 / 宕机）会留下无 owner.json 的裸锁。mkdir→owner.json
 * 窗口仅一次小文件原子写，裸锁超此阈值即认定持锁方已死，无需等 30s
 * 超龄兜底——此前裸锁按 30s 兜底等待，期间每个并发同步耗满 5s 锁超时
 * （agent-loop-a2a 测试间歇红 / CI flaky，2026-08-26 实证）。
 */
const OWNERLESS_LOCK_AGE_MS = 2_000;

/** 锁内属主文件 owner.json（#64 决议 1：mkdir 获锁后写入锁目录） */
interface LockOwner {
  pid: number;
  hostname: string;
  acquiredAt: number;
}

/** stale 命中判据：pid_dead = 主判据（同机 pid 已死）；age = 兜底判据（超龄） */
type StaleCriterion = 'pid_dead' | 'age';

// ─── 进程内 per-lockDir async mutex（#64 决议 5）───
// 同进程并发在 mutex 层排队，不打到 mkdir；跨进程互斥仍由 mkdir 保证。
const inProcessLocks = new Map<string, Promise<void>>();

async function acquireInProcessLock(lockDir: string, timeoutMs?: number): Promise<() => void> {
  const prev = inProcessLocks.get(lockDir) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = prev.then(() => current);
  inProcessLocks.set(lockDir, tail);
  // 尾结点 settle 后清理 map，避免无限增长；有新等待者接上时不动
  void tail.then(() => {
    if (inProcessLocks.get(lockDir) === tail) inProcessLocks.delete(lockDir);
  });
  if (timeoutMs === undefined) {
    await prev;
  } else {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        prev,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new LockTimeoutError(timeoutMs)), timeoutMs);
        }),
      ]);
    } catch (err) {
      // 超时等待者不能留下永不 settle 的尾结点，否则后续所有调用都会被毒化。
      release();
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return release;
}

/** pid 是否存活：kill(pid, 0) 报 ESRCH = 已死；EPERM = 存活但无权限（视为存活） */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return isErrnoError(err) && err.code !== 'ESRCH';
  }
}

// ─── FileStoreBase 类 ───

export class FileStoreBase {
  protected baseDir: string;

  constructor(baseDir?: string) {
    // CWD 陷阱修复：baseDir 解耦 HOME。
    // buildSessionEnv 把 claude CLI 子进程 HOME 设成 agentHome（GAP-2 隔离），
    // 子进程里 new FileStore() 无参构造时 os.homedir() 返回 agentHome，baseDir 漂移到
    // ~/.studio/data/agents/<profile-id>/.studio/data 产生嵌套。STUDIO_DATA_DIR env
    // 由 API server bootstrap 显式设置并经 buildSessionEnv 透传，提供绝对路径锚点。
    this.baseDir = baseDir ?? process.env.STUDIO_DATA_DIR ?? studioPath('data');
  }

  /** 数据根目录只读访问（台账类模块拼子路径用，#602 D5 incident-ledger 起） */
  public getDataDir(): string {
    return this.baseDir;
  }

  // ─── 内部工具方法 ───

  /** 确保目录存在（#681：转 public 供组合结构各域 store 经 FileStoreCore.base 调用） */
  public async ensureDir(dir: string): Promise<void> {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(dir, 0o700);
  }

  /** 修复历史宽松权限；公共缓存读与锁内裸读共用，缓存命中也执行。 */
  public async repairFilePermissions(filePath: string): Promise<void> {
    try {
      await fs.promises.chmod(path.dirname(filePath), 0o700);
      await fs.promises.chmod(filePath, 0o600);
    } catch (err) {
      if (!isErrnoError(err) || err.code !== 'ENOENT') throw err;
    }
  }

  /** 读取 JSON 文件，不存在或损坏返回 null；同时修复历史宽松权限。 */
  public async readJson<T>(filePath: string): Promise<T | null> {
    try {
      await this.repairFilePermissions(filePath);
      const content = await fs.promises.readFile(filePath, 'utf-8');
      try {
        return JSON.parse(content) as T;
      } catch {
        return null; // corrupt JSON → treat as missing
      }
    } catch (err: unknown) {
      if (isErrnoError(err) && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  /**
   * 写入 JSON 文件（原子写）。
   * 同目录 tmp 文件 + rename（同分区 rename 原子），进程崩溃或并发读不会看到撕裂内容；
   * tmp 名含 pid + 随机串防并发冲突；sync=true 时 rename 前 fsync 落盘；失败时清理 tmp。
   * sync=false 仅用于可由真源重建的派生文件，提交点文件仍必须 fsync。
   */
  public async writeJson(filePath: string, data: unknown, sync = true): Promise<void> {
    await this.ensureDir(path.dirname(filePath));
    const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const fh = await fs.promises.open(tmpPath, 'w', 0o600);
      try {
        await fh.writeFile(JSON.stringify(data, null, 2), 'utf-8');
        await fh.chmod(0o600);
        if (sync) await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  /** fsync 目录项本身：rename 的持久化依赖父目录落盘。 */
  public async syncDirectory(dir: string): Promise<void> {
    const fh = await fs.promises.open(dir, 'r');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  /**
   * 提交点级原子 JSON 写：同目录 tmp → 文件 fsync → rename → 父目录 fsync（新建子目录时连带祖父目录）。
   * 崩溃或并发读只能看到完整旧文件或完整新文件；失败清理临时文件。
   */
  public async writeJsonAtomic(filePath: string, data: unknown, options: AtomicWriteOptions = {}): Promise<void> {
    const dir = path.dirname(filePath);
    let dirCreated = false;
    try {
      await fs.promises.mkdir(dir);
      dirCreated = true;
      await fs.promises.chmod(dir, 0o700);
    } catch (err) {
      if (isErrnoError(err) && err.code === 'ENOENT') {
        await this.ensureDir(dir);
      } else if (isErrnoError(err) && err.code === 'EEXIST') {
        await fs.promises.chmod(dir, 0o700);
      } else {
        throw err;
      }
    }

    const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const fh = await fs.promises.open(tmpPath, 'w', 0o600);
      try {
        await fh.writeFile(JSON.stringify(data, null, 2), 'utf-8');
        await fh.chmod(0o600);
        await options.hooks?.afterTempWrite?.(tmpPath, filePath);
        await fh.sync();
        await options.hooks?.afterFileSync?.(tmpPath, filePath);
      } finally {
        await fh.close();
      }
      await fs.promises.rename(tmpPath, filePath);
      await options.hooks?.afterRename?.(filePath);
      if (options.fsyncDir !== false) {
        await this.syncDirectory(dir);
        if (dirCreated) await this.syncDirectory(path.dirname(dir));
        await options.hooks?.afterDirSync?.(dir);
      }
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  /** 删除提交点：unlink 后 fsync 父目录，确保崩溃后删除不复活。 */
  public async unlinkFileAtomic(filePath: string, hooks?: AtomicWriteHooks): Promise<void> {
    await fs.promises.unlink(filePath);
    await hooks?.afterUnlink?.(filePath);
    const dir = path.dirname(filePath);
    await this.syncDirectory(dir);
    await hooks?.afterDirSync?.(dir);
  }

  /** 追加一行 JSONL；历史崩溃半行先补换行隔离，禁止粘连下一条完整记录。 */
  public async appendJsonl(filePath: string, data: unknown): Promise<void> {
    await this.appendJsonlContent(filePath, JSON.stringify(data) + '\n');
  }

  /** 单次句柄追加一批 JSONL 行；空调用不创建文件。 */
  public async appendJsonlBatch(filePath: string, rows: unknown[]): Promise<void> {
    if (rows.length === 0) return;
    await this.appendJsonlContent(filePath, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }

  private async appendJsonlContent(filePath: string, content: string): Promise<void> {
    await this.ensureDir(path.dirname(filePath));
    const fh = await fs.promises.open(filePath, 'a+', 0o600);
    try {
      const { size } = await fh.stat();
      let prefix = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        const { bytesRead } = await fh.read(last as Uint8Array, 0, 1, size - 1);
        if (bytesRead === 1 && last[0] !== 0x0a) prefix = '\n';
      }
      await fh.writeFile(prefix + content, 'utf-8');
      await fh.chmod(0o600);
    } finally {
      await fh.close();
    }
  }

  /**
   * 带提交水位的耐久 JSONL 追加：先截断超出 committedOffset 的未提交尾部，再写入并 fsync 文件与父目录。
   * 供「先追加历史、后原子提交 state」的同事务协议使用；调用方须持有跨进程写锁。
   */
  public async appendJsonlDurable(
    filePath: string,
    content: string | Uint8Array,
    options: { committedOffset: number; hooks?: AtomicWriteHooks },
  ): Promise<{ startOffset: number; endOffset: number }> {
    if (!options || !Number.isSafeInteger(options.committedOffset) || options.committedOffset < 0) {
      throw new Error(`appendJsonlDurable requires a non-negative integer committedOffset: ${filePath}`);
    }
    const committedOffset = options.committedOffset;
    const dir = path.dirname(filePath);
    await this.ensureDir(dir);
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const fh = await fs.promises.open(filePath, committedOffset === 0 ? 'w' : 'r+', 0o600);
    try {
      await fh.chmod(0o600);
      if (committedOffset > 0) {
        const stat = await fh.stat();
        if (stat.size < committedOffset) {
          const err = new Error(`JSONL file shorter than committed offset (${stat.size} < ${committedOffset}): ${filePath}`);
          (err as NodeJS.ErrnoException).code = 'EINVAL';
          throw err;
        }
        const last = Buffer.alloc(1);
        const { bytesRead } = await fh.read(last as Uint8Array, 0, 1, committedOffset - 1);
        if (bytesRead !== 1 || last[0] !== 0x0a) {
          const err = new Error(`JSONL committed offset not aligned to newline: ${filePath}`);
          (err as NodeJS.ErrnoException).code = 'EINVAL';
          throw err;
        }
        await fh.truncate(committedOffset);
      }
      if (buf.byteLength > 0) {
        await fh.write(buf as Uint8Array, 0, buf.byteLength, committedOffset);
      }
      await fh.sync();
    } finally {
      await fh.close();
    }
    await this.syncDirectory(dir);
    await options.hooks?.afterAppend?.(filePath);
    return { startOffset: committedOffset, endOffset: committedOffset + buf.byteLength };
  }

  /** 写入全部 JSONL 行（覆盖，原子写：同目录 tmp + rename，崩溃/并发读不见撕裂内容） */
  public async writeJsonl(filePath: string, data: unknown[]): Promise<void> {
    await this.ensureDir(path.dirname(filePath));
    const content = data.map(item => JSON.stringify(item)).join('\n') + (data.length > 0 ? '\n' : '');
    const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const fh = await fs.promises.open(tmpPath, 'w', 0o600);
      try {
        await fh.writeFile(content, 'utf-8');
        await fh.chmod(0o600);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  /** 读取全部 JSONL 行（跳过解析失败的行） */
  public async readJsonl<T>(filePath: string): Promise<T[]> {
    try {
      await this.repairFilePermissions(filePath);
      const content = await fs.promises.readFile(filePath, 'utf-8');
      const lines = content.split('\n').filter(l => l.trim().length > 0);
      const results: T[] = [];
      for (const line of lines) {
        try {
          results.push(JSON.parse(line) as T);
        } catch {
          // skip corrupt lines
        }
      }
      return results;
    } catch (err: unknown) {
      if (isErrnoError(err) && err.code === 'ENOENT') return [];
      throw err;
    }
  }

  // ─── 文件锁 ───

  /**
   * 基于 mkdir 原子性的跨进程文件锁。
   * 获取锁后执行 fn，释放锁后返回结果。
   * timeoutMs 为获取锁的超时时间。
   *
   * #64 决议 / #169：
   * - 获锁后写 owner.json（pid/hostname/acquiredAt），供 stale 判定；
   * - EEXIST 时先走 stale 双判据回收（pid_dead / age），回收发 lock.stale_reclaimed；
   * - 超时抛 LockTimeoutError 前发 lock.acquire_timeout；
   * - 同进程并发经进程内 per-lockDir mutex 排队，不打到 mkdir。
   */
  async withLock<T>(
    lockDir: string,
    fn: () => Promise<T>,
    timeoutMs: number = DEFAULT_LOCK_TIMEOUT_MS,
    options?: FileStoreLockOptions,
  ): Promise<T> {
    const releaseMutex = await acquireInProcessLock(lockDir, options?.mutexTimeoutMs);
    try {
      // 确保父目录存在，防止 mkdir 因 ENOENT 失败
      await fs.promises.mkdir(path.dirname(lockDir), { recursive: true });
      const start = Date.now();
      // #210：owner 写入抛 ENOENT = 锁目录在获锁窗口内被并发回收方删除（从未真正持锁），
      // 跳回获取循环重试；受同一 timeoutMs 预算约束。labeled loop 见下。
      acquire: while (true) {
        while (true) {
          try {
            // 原子性创建锁目录（没有 recursive，存在即失败）
            await fs.promises.mkdir(lockDir);
            break;
          } catch (err: unknown) {
            // EEXIST 是预期中的锁冲突，其他错误直接抛
            if (!isErrnoError(err) || err.code !== 'EEXIST') throw err;
            // stale 双判据回收（#64 决议 2），回收成功立即回到 mkdir 竞争
            const reclaimed = await this.tryReclaimStaleLock(lockDir);
            if (reclaimed) {
              options?.onStaleReclaimed?.({ lockDir, ownerPid: reclaimed.ownerPid, criterion: reclaimed.criterion });
              continue;
            }
            if (Date.now() - start > timeoutMs) {
              // #64 决议 3：首个 LockTimeoutError 即告警，不等回收
              this.emitLockEvent('lock.acquire_timeout', {
                lockDir,
                waitedMs: Date.now() - start,
                owner: await this.readLockOwner(lockDir),
              });
              throw new LockTimeoutError(timeoutMs);
            }
            await sleep(LOCK_RETRY_INTERVAL_MS);
          }
        }
        // 获锁后写属主文件；写失败必须放锁，避免留下无属主裸锁（只能靠超龄判据兜底）
        try {
          // owner.json 是存活/回收线索非提交点数据：崩溃后缺失按无属主锁回收，
          // 不需要为每次抢锁付出 fsync；tmp+rename 仍保证读者不见撕裂内容。
          await this.writeJson(this.lockOwnerPath(lockDir), {
            pid: process.pid,
            hostname: os.hostname(),
            acquiredAt: Date.now(),
          }, false);
          break acquire;
        } catch (err) {
          if (isErrnoError(err) && err.code === 'ENOENT') {
            // #210：锁目录已被回收，未持锁不算失败，回到 mkdir 竞争
            if (Date.now() - start > timeoutMs) throw new LockTimeoutError(timeoutMs);
            continue acquire;
          }
          await fs.promises.rm(lockDir, { recursive: true, force: true }).catch(() => {});
          throw err;
        }
      }

      // 长临界区可选保活：acquiredAt 兼作最近心跳锚；写入前复核属主代际，
      // 防止进程停顿期间锁被回收后，旧 holder 又重建/删除新 holder 的锁。
      let ownerAcquiredAt = options?.heartbeatIntervalMs
        ? (await this.readLockOwner(lockDir))?.acquiredAt ?? 0
        : 0;
      let heartbeatBusy = false;
      const heartbeat = options?.heartbeatIntervalMs
        ? setInterval(() => {
            if (heartbeatBusy) return;
            heartbeatBusy = true;
            void (async () => {
              const current = await this.readLockOwner(lockDir);
              if (current?.pid !== process.pid || current.acquiredAt !== ownerAcquiredAt) return;
              const nextAcquiredAt = Date.now();
              await this.writeJson(this.lockOwnerPath(lockDir), {
                pid: process.pid,
                hostname: os.hostname(),
                acquiredAt: nextAcquiredAt,
              }, false);
              ownerAcquiredAt = nextAcquiredAt;
            })().catch(() => {}).finally(() => { heartbeatBusy = false; });
          }, options.heartbeatIntervalMs)
        : undefined;
      heartbeat?.unref();
      try {
        return await fn();
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        let ownsLock = true;
        if (options?.heartbeatIntervalMs) {
          const current = await this.readLockOwner(lockDir).catch(() => null);
          ownsLock = current?.pid === process.pid && current.acquiredAt === ownerAcquiredAt;
        }
        if (ownsLock) {
          // 锁目录内含 owner.json，需 recursive 删除
          await fs.promises.rm(lockDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    } finally {
      releaseMutex();
    }
  }

  /** 锁内属主文件路径 */
  private lockOwnerPath(lockDir: string): string {
    return path.join(lockDir, 'owner.json');
  }

  /** 读取锁属主（不存在/损坏返回 null）。不走 this.readJson：FileStore 覆写了带读穿缓存的版本，锁属主判定要求跨进程实时性（同 readIndexFile 无缓存先例） */
  private async readLockOwner(lockDir: string): Promise<LockOwner | null> {
    try {
      const content = await fs.promises.readFile(this.lockOwnerPath(lockDir), 'utf-8');
      try {
        return JSON.parse(content) as LockOwner;
      } catch {
        return null; // corrupt JSON → treat as missing
      }
    } catch (err: unknown) {
      if (isErrnoError(err) && err.code === 'ENOENT') return null;
      throw err;
    }
  }

  /**
   * stale 双判据（#64 决议 2），满足其一即回收（删整个锁目录）并告警：
   * - pid_dead：owner.hostname 与本机相同且 pid 已死（ESRCH）；hostname 不同不走此判据；
   * - age：owner.acquiredAt 距今超 STALE_LOCK_AGE_MS；
   *   读不到 owner.json（获锁后写 owner 前被杀的裸锁 / 旧版残留）按锁目录
   *   mtime 走 OWNERLESS_LOCK_AGE_MS 短阈值——写 owner 窗口仅一次小文件原子写，
   *   超龄裸锁认定持锁方已死，即时回收不毒化并发同步（2026-08-26）。
   * 返回是否发生了回收。
   */
  private async tryReclaimStaleLock(lockDir: string): Promise<{ ownerPid?: number; criterion: 'pid_dead' | 'age' } | null> {
    const owner = await this.readLockOwner(lockDir);
    let criterion: StaleCriterion | null = null;
    if (owner) {
      if (owner.hostname === os.hostname() && !isPidAlive(owner.pid)) {
        criterion = 'pid_dead';
      } else if (Date.now() - owner.acquiredAt > STALE_LOCK_AGE_MS) {
        criterion = 'age';
      }
    } else {
      try {
        const stat = await fs.promises.stat(lockDir);
        if (Date.now() - stat.mtimeMs > OWNERLESS_LOCK_AGE_MS) criterion = 'age';
      } catch {
        return null; // 锁目录已被对方释放，不算回收，回到正常 mkdir 竞争
      }
    }
    if (!criterion) return null;
    await fs.promises.rm(lockDir, { recursive: true, force: true });
    this.emitLockEvent('lock.stale_reclaimed', {
      lockDir,
      ownerPid: owner?.pid ?? null,
      ownerAcquiredAt: owner?.acquiredAt ?? null,
      criterion,
      reclaimerPid: process.pid,
    });
    return { ...(owner ? { ownerPid: owner.pid } : {}), criterion };
  }

  /**
   * lock.* 结构化事件（均为 warning 级，不设 critical）：
   * 先落 logger，再发进程内 eventBus（订阅方 apps/api lock-events-bridge 走 dispatchMonitorAlerts 全管线）。
   * 发射失败不阻塞锁流程。
   */
  private emitLockEvent(type: 'lock.stale_reclaimed' | 'lock.acquire_timeout', payload: Record<string, unknown>): void {
    logger.warn(`[FileStore] ${type}`, payload);
    try {
      eventBus.publish(type, payload);
    } catch { /* non-blocking */ }
  }
}

export function isErrnoError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
