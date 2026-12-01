import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import type { WorkUnitEvent } from '../persistence-types.js';
import type {
  WorkUnitCommittedEventDelta,
  WorkUnitEventLogPosition,
  WorkUnitEventLogReader,
} from '../workunit-read-ports.js';

const TAIL_CHUNK = 64 * 1024;

function isErrnoError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/** 只返回末尾换行后的已提交 offset；未提交半行留待下次 append 后恢复。 */
async function committedOffset(handle: fs.promises.FileHandle, size: number): Promise<number> {
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - TAIL_CHUNK);
    const buffer = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    if (bytesRead !== buffer.length) throw new Error('Log truncated while locating committed offset');
    const newline = buffer.lastIndexOf(0x0a);
    if (newline >= 0) return start + newline + 1;
    end = start;
  }
  return 0;
}

export class FileWorkUnitEventLogReader implements WorkUnitEventLogReader {
  readonly sourceId: string;
  private readonly eventsFile: string;

  constructor(private readonly core: FileStoreCore) {
    this.eventsFile = path.join(core.baseDir, 'workunits', 'events.jsonl');
    this.sourceId = createHash('sha256').update(this.eventsFile).digest('hex');
  }

  withProjectionLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.core.base.withLock(`${this.eventsFile}.overview.lock`, fn);
  }

  async readCommitted(previous: WorkUnitEventLogPosition | null): Promise<WorkUnitCommittedEventDelta> {
    const handle = await fs.promises.open(this.eventsFile, 'r').catch((error: unknown) => {
      if (isErrnoError(error) && error.code === 'ENOENT') return null;
      throw error;
    });
    if (!handle) return { head: null, events: [], reset: previous !== null };

    try {
      const stat = await handle.stat();
      if (stat.size === 0) return { head: null, events: [], reset: previous !== null };
      const head = { dev: stat.dev, ino: stat.ino, offset: await committedOffset(handle, stat.size) };
      const reset = !!previous && (previous.dev !== head.dev || previous.ino !== head.ino || previous.offset > head.offset);
      const from = reset || !previous ? 0 : previous.offset;

      if (!reset && previous && from > 0 && !await this.isLineBoundary(handle, from)) {
        throw new Error('WorkUnit event projection offset is not a line boundary');
      }
      if (!reset && previous?.offset === head.offset) return { head, events: [], reset: false };
      return { head, events: await this.readDelta(handle, from, head.offset), reset };
    } finally {
      await handle.close();
    }
  }

  private async isLineBoundary(handle: fs.promises.FileHandle, offset: number): Promise<boolean> {
    const probe = Buffer.alloc(1);
    const { bytesRead } = await handle.read(probe, 0, 1, offset - 1);
    return bytesRead === 1 && probe[0] === 0x0a;
  }

  private async readDelta(
    handle: fs.promises.FileHandle,
    from: number,
    to: number,
  ): Promise<WorkUnitEvent[]> {
    const length = to - from;
    if (length === 0) return [];
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, from + filled);
      if (bytesRead === 0) throw new Error('WorkUnit event log truncated while reading committed delta');
      filled += bytesRead;
    }
    const events: WorkUnitEvent[] = [];
    for (const line of buffer.toString('utf8').split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line) as WorkUnitEvent;
        if (typeof row.timestamp === 'string' && Number.isFinite(new Date(row.timestamp).getTime())) events.push(row);
      } catch { /* 与原 readJsonl 一致：跳过损坏行 */ }
    }
    return events;
  }
}
