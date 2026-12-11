import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import type { RunStateStore } from '@dommaker/studio-shared/run-state';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../persistence-types.js';
import type { WorkUnitRunActivity } from '../persistence.js';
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

function isRunActivity(value: unknown): value is WorkUnitRunActivity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Partial<WorkUnitRunActivity>;
  return typeof row.revision === 'number' && Number.isSafeInteger(row.revision) && row.revision >= 1
    && typeof row.type === 'string' && typeof row.timestamp === 'string'
    && Number.isFinite(Date.parse(row.timestamp));
}

export class FileWorkUnitEventLogReader implements WorkUnitEventLogReader {
  readonly sourceId: string;
  private readonly eventsFile: string;

  constructor(
    private readonly core: FileStoreCore,
    private readonly opts: { runStates?: RunStateStore<WorkUnitSnapshot> } = {},
  ) {
    this.eventsFile = path.join(core.baseDir, 'workunits', 'events.jsonl');
    this.sourceId = createHash('sha256').update(this.eventsFile).digest('hex');
  }

  withProjectionLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.core.base.withLock(`${this.eventsFile}.overview.lock`, fn);
  }

  async readCommitted(previous: WorkUnitEventLogPosition | null): Promise<WorkUnitCommittedEventDelta> {
    const legacy = await this.readLegacyDelta(previous);
    if (!this.opts.runStates) {
      return legacy ?? { head: null, events: [], reset: previous !== null };
    }
    const states = await this.opts.runStates.list();
    const reset = legacy?.reset ?? false;
    const events: WorkUnitEvent[] = [...(legacy?.events ?? [])];
    const v12Cursor: Record<string, number> = {};
    const liveRunIds = new Set(states.map(state => state.runId));

    for (const state of states) {
      const lastRevision = reset ? 0 : previous?.v12?.[state.runId] ?? 0;
      for (const entry of state.outbox) {
        const activity = entry.payload.activity;
        if (!isRunActivity(activity) || activity.revision <= lastRevision) continue;
        events.push({
          type: activity.type,
          wuId: state.runId,
          timestamp: activity.timestamp,
          data: {
            ...(activity.assigneeId ? { assigneeId: activity.assigneeId } : {}),
            ...(activity.waitingForInput
              ? {
                  metadata: JSON.stringify({
                    waitingForInput: true,
                    ...(activity.waitingReason ? { waitingReason: activity.waitingReason } : {}),
                  }),
                }
              : {}),
          },
        });
      }
      v12Cursor[state.runId] = state.revision;
    }
    for (const [runId, revision] of Object.entries(previous?.v12 ?? {})) {
      if (!liveRunIds.has(runId)) continue;
      if (v12Cursor[runId] === undefined) v12Cursor[runId] = revision;
    }

    events.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.wuId.localeCompare(b.wuId));
    const legacyHead = legacy?.head;
    const hasAnySource = !!legacyHead || states.length > 0 || Object.keys(v12Cursor).length > 0;
    if (!hasAnySource && !previous) return { head: null, events: [], reset: false };

    const head: WorkUnitEventLogPosition = {
      dev: legacyHead?.dev ?? previous?.dev ?? 0,
      ino: legacyHead?.ino ?? previous?.ino ?? 0,
      offset: legacyHead?.offset ?? previous?.offset ?? 0,
      v12: v12Cursor,
    };
    if (!legacy && !reset && previous && events.length === 0
      && JSON.stringify(v12Cursor) === JSON.stringify(previous.v12 ?? {})) {
      return { head, events: [], reset: false };
    }
    return { head, events, reset };
  }

  private async readLegacyDelta(previous: WorkUnitEventLogPosition | null): Promise<WorkUnitCommittedEventDelta | null> {
    const handle = await fs.promises.open(this.eventsFile, 'r').catch((error: unknown) => {
      if (isErrnoError(error) && error.code === 'ENOENT') return null;
      throw error;
    });
    if (!handle) return null;

    try {
      const stat = await handle.stat();
      if (stat.size === 0) return null;
      const head = { dev: stat.dev, ino: stat.ino, offset: await committedOffset(handle, stat.size) };
      const hasLegacyCursor = !!previous && (previous.dev !== 0 || previous.ino !== 0 || previous.offset !== 0);
      const reset = !!previous && hasLegacyCursor
        && (previous.dev !== head.dev || previous.ino !== head.ino || previous.offset > head.offset);
      const from = reset || !previous || !hasLegacyCursor ? 0 : previous.offset;

      if (!reset && from > 0 && !await this.isLineBoundary(handle, from)) {
        throw new Error('WorkUnit event projection offset is not a line boundary');
      }
      if (!reset && from === head.offset) return { head, events: [], reset: false };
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
