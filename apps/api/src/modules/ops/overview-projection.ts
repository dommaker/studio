/**
 * PERF-05 overview 按日窗口投影。
 * WU events 与频道 messages 均为真源；这里只保存可重建的窗口数据和完整提交 offset。
 */
import type { FileStore } from '@dommaker/studio-shared';
import { studioPath } from '@dommaker/studio-shared/studio-dir';
import type { WorkUnitEvent, WorkUnitEventLogPosition, WorkUnitEventLogReader } from '../workunit/index.js';
import {
  channelMessageReadPort,
  type CoreChannelMessageData,
} from '../../core/channel-message-read-port.js';

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 90;

type LogHead = WorkUnitEventLogPosition;
interface HumanRow { createdAt: string; channelId: string }
/**
 * v5（greenfield 反方改造 M1，2026-12-15）：wu 侧活动改读已提交 activities.jsonl 历史，
 * 游标增 `activities` 水位（各 Run 已投递的最大 activity revision）；v4 及更早文件
 * （v11 计数/legacy 水位/无 activities 水位的 v12 游标）在首次 load 时一次性失效重建——只全量
 * 重放一次，之后回到正常增量游标。human 侧协议不变。
 */
interface OverviewProjectionFile {
  version: 5;
  lastPruneDay: string | null;
  wu: { head: LogHead | null; byDay: Record<string, WorkUnitEvent[]> };
  human: {
    initialized: boolean;
    channels: Record<string, LogHead>;
    idsByChannel: Record<string, string[]>;
    byDay: Record<string, Record<string, HumanRow>>;
  };
}

const emptyProjection = (): OverviewProjectionFile => ({
  version: 5,
  lastPruneDay: null,
  wu: { head: null, byDay: {} },
  human: { initialized: false, channels: {}, idsByChannel: {}, byDay: {} },
});

const dayOf = (timestamp: string): string => new Date(timestamp).toISOString().slice(0, 10);

export class OverviewProjection {
  private readonly projectionPath: string;

  constructor(private readonly fileStore: FileStore, private readonly wuEventLog: WorkUnitEventLogReader) {
    const key = wuEventLog.sourceId.slice(0, 24);
    this.projectionPath = studioPath('logs', 'projections', `overview-${key}.json`);
  }

  async load(now: number): Promise<{ wuEvents: WorkUnitEvent[]; humanMessages: Array<{ createdAt: string }> }> {
    return this.wuEventLog.withProjectionLock(async () => {
      let projection = await this.readProjection();
      projection = await this.syncWu(projection);
      projection = await this.syncHuman(projection);
      const pruneDay = new Date(now).toISOString().slice(0, 10);
      if (projection.lastPruneDay !== pruneDay) this.prune(projection, now);
      await this.fileStore.writeJson(this.projectionPath, projection);
      return {
        wuEvents: Object.values(projection.wu.byDay).flat(),
        humanMessages: Object.values(projection.human.byDay).flatMap(rows => Object.values(rows)),
      };
    });
  }

  private async readProjection(): Promise<OverviewProjectionFile> {
    try {
      const raw = await this.fileStore.readJsonUncached<OverviewProjectionFile>(this.projectionPath);
      // 只认当前版本（v5）：v4 及更早（v11 计数/legacy 水位/无 activities 水位游标）一次性失效，从 v12 真源重建
      if (raw?.version === 5 && raw.lastPruneDay !== undefined && raw.wu?.byDay && raw.human?.byDay && raw.human.channels && raw.human.idsByChannel) return raw;
    } catch { /* 损坏派生物从真源重建 */ }
    return emptyProjection();
  }

  private async syncWu(projection: OverviewProjectionFile): Promise<OverviewProjectionFile> {
    const delta = await this.wuEventLog.readCommitted(projection.wu.head);
    if (delta.reset) projection.wu = { head: null, byDay: {} };
    for (const row of delta.events) (projection.wu.byDay[dayOf(row.timestamp)] ??= []).push(row);
    projection.wu.head = delta.head;
    return projection;
  }

  private async syncHuman(projection: OverviewProjectionFile): Promise<OverviewProjectionFile> {
    const reader = await channelMessageReadPort();
    // 轻量测试 stub 没有频道增量端口时，只在首次建立投影；生产 provider 走下方增量协议。
    if (typeof reader.listMessageChannelIds !== 'function' || typeof reader.readChannelMessagesDelta !== 'function') {
      if (projection.human.initialized) return projection;
      const rows = await reader.queryAllMessages({ authorType: 'human' }).catch(() => [] as CoreChannelMessageData[]);
      for (const row of rows) this.applyHuman(projection, row, row.channelId);
      projection.human.initialized = true;
      return projection;
    }

    const channelIds = await reader.listMessageChannelIds();
    const channelSet = new Set(channelIds);
    for (const channelId of Object.keys(projection.human.idsByChannel)) {
      if (!channelSet.has(channelId)) this.removeChannel(projection, channelId);
    }
    for (const channelId of channelIds) {
      const stat = await reader.readSourceHead(channelId);
      const previous = projection.human.channels[channelId];
      const sameGeneration = !!stat && !!previous && previous.dev === stat.dev && previous.ino === stat.ino && previous.offset <= stat.size;
      if (!sameGeneration) this.removeChannel(projection, channelId);
      let from = sameGeneration ? previous.offset : 0;
      let delta = await reader.readChannelMessagesDelta(channelId, from, { boundarySinceMs: Number.POSITIVE_INFINITY });
      const knownHumanIds = new Set(projection.human.idsByChannel[channelId] ?? []);
      const changedExisting = (delta.touchedIds ?? delta.messages.map(row => row.id)).some(id => knownHumanIds.has(id));
      if (!delta.valid || changedExisting || (delta.endOffset > from && delta.messages.length === 0)) {
        this.removeChannel(projection, channelId);
        knownHumanIds.clear();
        from = 0;
        delta = await reader.readChannelMessagesDelta(channelId, 0, { boundarySinceMs: Number.POSITIVE_INFINITY });
        if (!delta.valid) throw new Error(`Unable to rebuild human-message projection for channel ${channelId}`);
      }
      for (const row of delta.messages) {
        if (row.authorType === 'human' && !knownHumanIds.has(row.id)) this.applyHuman(projection, row, channelId);
      }
      projection.human.channels[channelId] = { dev: stat?.dev ?? 0, ino: stat?.ino ?? 0, offset: delta.endOffset };
    }
    projection.human.initialized = true;
    return projection;
  }

  private applyHuman(projection: OverviewProjectionFile, row: { id: string; createdAt: string; authorType?: string }, channelId: string): void {
    if (row.authorType !== undefined && row.authorType !== 'human') return;
    const day = dayOf(row.createdAt);
    (projection.human.byDay[day] ??= {})[row.id] = { createdAt: row.createdAt, channelId };
    const ids = projection.human.idsByChannel[channelId] ??= [];
    if (!ids.includes(row.id)) ids.push(row.id);
  }

  private removeChannel(projection: OverviewProjectionFile, channelId: string): void {
    for (const rows of Object.values(projection.human.byDay)) {
      for (const [id, row] of Object.entries(rows)) if (row.channelId === channelId) delete rows[id];
    }
    projection.human.idsByChannel[channelId] = [];
  }

  private prune(projection: OverviewProjectionFile, now: number): void {
    const cutoff = now - RETENTION_DAYS * DAY_MS;
    for (const [day, rows] of Object.entries(projection.wu.byDay)) {
      projection.wu.byDay[day] = rows.filter(row => new Date(row.timestamp).getTime() >= cutoff);
      if (projection.wu.byDay[day].length === 0) delete projection.wu.byDay[day];
    }
    for (const [day, rows] of Object.entries(projection.human.byDay)) {
      for (const [id, row] of Object.entries(rows)) {
        if (new Date(row.createdAt).getTime() < cutoff) delete rows[id];
      }
      if (Object.keys(rows).length === 0) delete projection.human.byDay[day];
    }
    for (const channelId of Object.keys(projection.human.idsByChannel)) {
      projection.human.idsByChannel[channelId] = Object.values(projection.human.byDay)
        .flatMap(rows => Object.entries(rows))
        .filter(([, row]) => row.channelId === channelId)
        .map(([id]) => id);
    }
    projection.lastPruneDay = new Date(now).toISOString().slice(0, 10);
  }

}
