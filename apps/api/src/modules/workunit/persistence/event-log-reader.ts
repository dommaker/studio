import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import type { RunStateStore } from '@dommaker/studio-shared/run-state';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../persistence-types.js';
import type { WorkUnitRunActivity, WorkUnitRunSummary } from '../persistence.js';
import type {
  WorkUnitCommittedEventDelta,
  WorkUnitEventLogPosition,
  WorkUnitEventLogReader,
} from '../workunit-read-ports.js';

function isRunActivity(value: unknown): value is WorkUnitRunActivity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Partial<WorkUnitRunActivity>;
  return typeof row.revision === 'number' && Number.isSafeInteger(row.revision) && row.revision >= 1
    && typeof row.type === 'string' && typeof row.timestamp === 'string'
    && Number.isFinite(Date.parse(row.timestamp));
}

/**
 * M6 起 v12-only 已提交活动读口：只读 `runs/<runId>/state.json` outbox 的紧凑 activity 摘要，
 * 按 Run revision 游标增量返回；不再合并只读遗产 `events.jsonl`（v11 事件读取只保留在
 * 显式迁移实现 / shared legacy codec）。读口只读 state，不触发写或新 revision。
 *
 * reset 语义（代际纪律）：
 *   - Run 整批删除（state.json 移除）**不需要 reset**——该 Run 的游标随 Run 消失自动丢弃，
 *     已投影活动按投影保留窗口自然过期；
 *   - 代际回绕（Run state 被别代版本替换：备份还原 / 整单重建，revision 更低或同 revision
 *     但 updatedAt 不同）**必须 reset**——否则按 revision 的增量游标会把新活动静默跳过。
 *     触发时 reset=true 且本 delta 全量重放所有 Run 一次（投影整窗重建），之后回到正常
 *     增量游标，不在每次读取时全量重放。
 */
export class FileWorkUnitEventLogReader implements WorkUnitEventLogReader {
  readonly sourceId: string;
  private readonly eventsFile: string;

  constructor(
    private readonly core: FileStoreCore,
    private readonly opts: { runStates: RunStateStore<WorkUnitSnapshot> },
  ) {
    this.eventsFile = path.join(core.baseDir, 'workunits', 'events.jsonl');
    // 沿用原 events.jsonl 路径哈希作为 projection key，保证 M6 前后投影文件原位复用。
    this.sourceId = createHash('sha256').update(this.eventsFile).digest('hex');
  }

  withProjectionLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.core.base.withLock(`${this.eventsFile}.overview.lock`, fn);
  }

  async readCommitted(previous: WorkUnitEventLogPosition | null): Promise<WorkUnitCommittedEventDelta> {
    const states: ReadonlyArray<{ runId: string; revision: number; updatedAt: string; activities: WorkUnitRunActivity[] }> =
      this.opts.runStates.hasPersistentIndex
        ? (await this.opts.runStates.listIndexedSummaries<WorkUnitRunSummary>())
          .map(entry => ({ runId: entry.runId, revision: entry.revision, updatedAt: entry.updatedAt, activities: entry.summary.activities }))
        : (await this.opts.runStates.listBounded()).map(state => ({
            runId: state.runId, revision: state.revision, updatedAt: state.updatedAt,
            activities: state.outbox.flatMap(entry => isRunActivity(entry.payload.activity) ? [entry.payload.activity] : []),
          }));
    // 代际回绕检测（见文件头 reset 语义）：回绕时全量重放一次，正常路径零影响。
    const generationRewound = !!previous?.v12 && states.some(state => {
      const cursor = previous.v12![state.runId];
      return cursor !== undefined
        && (cursor.revision > state.revision
          || (cursor.revision === state.revision && cursor.updatedAt !== state.updatedAt));
    });
    const events: WorkUnitEvent[] = [];
    const v12Cursor: Record<string, { revision: number; updatedAt: string }> = {};
    const liveRunIds = new Set(states.map(state => state.runId));

    for (const state of states) {
      const lastRevision = generationRewound ? 0 : previous?.v12?.[state.runId]?.revision ?? 0;
      for (const activity of state.activities) {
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
      v12Cursor[state.runId] = { revision: state.revision, updatedAt: state.updatedAt };
    }
    for (const [runId, cursor] of Object.entries(previous?.v12 ?? {})) {
      if (!liveRunIds.has(runId)) continue;
      if (v12Cursor[runId] === undefined) v12Cursor[runId] = cursor;
    }

    events.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.wuId.localeCompare(b.wuId));
    if (states.length === 0 && !previous) return { head: null, events: [], reset: false };

    const head: WorkUnitEventLogPosition = {
      // M6 起 legacy events.jsonl 读口退役：代际三元组恒为 0，水位只看 v12 Run revision 游标。
      dev: 0,
      ino: 0,
      offset: 0,
      v12: v12Cursor,
    };
    if (!generationRewound && previous && events.length === 0
      && JSON.stringify(v12Cursor) === JSON.stringify(previous.v12 ?? {})) {
      return { head, events: [], reset: false };
    }
    return { head, events, reset: generationRewound };
  }
}
