import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FileStoreCore } from '@dommaker/studio-shared/file-io';
import type { RunStateStore } from '@dommaker/studio-shared/run-state';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../persistence-types.js';
import type { WorkUnitRunActivity } from '../persistence.js';
import { isWorkUnitRunActivity } from './run-summary.js';
import type {
  WorkUnitCommittedEventDelta,
  WorkUnitEventLogPosition,
  WorkUnitEventLogReader,
} from '../workunit-read-ports.js';

/**
 * M6 起 v12-only 已提交活动读口（greenfield M1 改读 activities 历史）：
 * 只读各 Run 已提交 `activities.jsonl`（按 state.history.activities 水位截断，未提交尾部不可见），
 * 按 Run 代际游标增量返回；不再合并只读遗产 `events.jsonl`（v11 事件读取只保留在显式迁移实现 /
 * shared legacy codec），也不再从 state outbox 读取活动摘要（M1 起已处理 activity 已搬移出 state）。
 * 读口只读 state 与 activities 日志，不触发写或新 revision。
 *
 * 游标语义（WorkUnitEventLogPosition.v12 = runId → {revision, updatedAt, activities?, createdAt?}）：
 *   - revision/updatedAt 参与代际回绕判定（同 M6）；
 *   - activities = 该 Run 已投递的最大 activity revision（M1 新增水位）。activity 只在 ack 时
 *     追加进日志且 ack 同时推进 state revision，因此「state revision 未前进」的 Run 零 JSONL
 *     读取；revision 前进才重读日志并按 activities 水位过滤，已投递的不重复；
 *   - createdAt = 业务快照创建时刻（M1 新增代际锚）：整批删除后同 id 重建的新代际 revision
 *     序列可能与旧游标交错（ack 会推进 revision），单靠 revision 判不出回绕，createdAt 变化即回绕。
 *
 * reset 语义（代际纪律）：
 *   - Run 整批删除（state.json 移除）**不需要 reset**——该 Run 的游标随 Run 消失自动丢弃，
 *     已投影活动按投影保留窗口自然过期；
 *   - 代际回绕（Run state 被别代版本替换：备份还原 / 整单重建，revision 更低、同 revision
 *     但 updatedAt 不同、或 createdAt 不同）**必须 reset**——否则增量游标会把新活动静默跳过。
 *     触发时 reset=true 且本 delta 全量重放所有 Run 一次（投影整窗重建），之后恢复正常
 *     增量游标，不在每次读取时全量重放；
 *   - 旧格式游标（缺 activities/createdAt 水位，M1 前投影文件）由投影格式 v5 一次性失效兜底重建。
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
    const states: Array<{ runId: string; revision: number; updatedAt: string; createdAt: string }> = [];
    if (this.opts.runStates.hasPersistentIndex) {
      for await (const entry of this.opts.runStates.iterateIndexedSummaries<{ snapshot: { createdAt: string } }>()) {
        states.push({
          runId: entry.runId,
          revision: entry.revision,
          updatedAt: entry.updatedAt,
          createdAt: entry.summary.snapshot.createdAt,
        });
      }
    } else {
      for (const state of await this.opts.runStates.listBounded()) {
        states.push({
          runId: state.runId,
          revision: state.revision,
          updatedAt: state.updatedAt,
          createdAt: state.snapshot.createdAt,
        });
      }
    }
    // 代际回绕检测（见文件头 reset 语义）：回绕时全量重放一次，正常路径零影响。
    // createdAt 是 M1 新增代际锚：ack 会推进 revision，同 id 重建的新代际 revision 可能与旧游标
    // 交错，单靠 revision/updatedAt 判不出回绕。
    const generationRewound = !!previous?.v12 && states.some(state => {
      const cursor = previous.v12![state.runId];
      return cursor !== undefined
        && (cursor.revision > state.revision
          || (cursor.revision === state.revision && cursor.updatedAt !== state.updatedAt)
          || (cursor.createdAt !== undefined && cursor.createdAt !== state.createdAt));
    });
    const events: WorkUnitEvent[] = [];
    const v12Cursor: Record<string, { revision: number; updatedAt: string; activities: number; createdAt: string }> = {};
    const liveRunIds = new Set(states.map(state => state.runId));

    for (const state of states) {
      const cursor = generationRewound ? undefined : previous?.v12?.[state.runId];
      // activity 只在 ack（推进 revision）时追加：revision 未前进且无待补游标 → 零日志读取。
      const needsLogRead = generationRewound
        || !cursor
        || cursor.activities === undefined
        || state.revision > cursor.revision;
      let maxDelivered = cursor?.activities ?? 0;
      if (needsLogRead) {
        const committed = await this.opts.runStates.readHistoryLog(state.runId, 'activities');
        const base = generationRewound ? 0 : (cursor?.activities ?? 0);
        for (const record of committed) {
          if (!isWorkUnitRunActivity(record)) continue;
          maxDelivered = Math.max(maxDelivered, record.revision);
          if (record.revision <= base) continue;
          events.push({
            type: record.type,
            wuId: state.runId,
            timestamp: record.timestamp,
            data: {
              ...(record.assigneeId ? { assigneeId: record.assigneeId } : {}),
              ...(record.assigneeRoleId ? { assigneeRoleId: record.assigneeRoleId } : {}),
              ...(record.assigneeInstanceId ? { assigneeInstanceId: record.assigneeInstanceId } : {}),
              ...(record.waitingForInput
                ? {
                    metadata: JSON.stringify({
                      waitingForInput: true,
                      ...(record.waitingReason ? { waitingReason: record.waitingReason } : {}),
                    }),
                  }
                : {}),
            },
          });
        }
      }
      v12Cursor[state.runId] = {
        revision: state.revision,
        updatedAt: state.updatedAt,
        activities: maxDelivered,
        createdAt: state.createdAt,
      };
    }
    for (const [runId, cursor] of Object.entries(previous?.v12 ?? {})) {
      if (!liveRunIds.has(runId)) continue;
      if (v12Cursor[runId] === undefined) {
        v12Cursor[runId] = {
          revision: cursor.revision,
          updatedAt: cursor.updatedAt,
          activities: cursor.activities ?? 0,
          createdAt: cursor.createdAt ?? '',
        };
      }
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
