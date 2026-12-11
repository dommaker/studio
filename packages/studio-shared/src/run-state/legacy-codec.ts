import type { RunSnapshotBase } from './types';

export interface LegacyWorkUnitEvent {
  type: 'created' | 'claimed' | 'updated' | 'completed' | 'closed' | 'blocked';
  wuId: string;
  timestamp: string;
  data?: Record<string, unknown>;
}

export interface LegacyWorkUnitFilter {
  id?: string;
  status?: string;
  statuses?: readonly string[];
  type?: string;
  assigneeId?: string;
  channelId?: string;
}

export interface LegacyIndexTombstone {
  id: string;
  deleted: true;
}

export function isLegacyIndexTombstone(row: unknown): row is LegacyIndexTombstone {
  return !!row && typeof row === 'object' && !Array.isArray(row)
    && (row as { deleted?: unknown }).deleted === true;
}

/**
 * v11 index.json 双格式 fold（JSON 数组或 append-only JSONL；撕裂尾行跳过，
 * 缺字符串 id 的行视为损坏抛错）。v11 WorkUnitStore 与 v12 迁移共用同一实现。
 */
export function parseWorkUnitIndexContent<T extends RunSnapshotBase = RunSnapshotBase>(
  content: string,
  sourcePath = 'index.json',
): T[] {
  const trimmed = content.trimStart();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw new Error(
        `WorkUnit index corrupted (JSON parse failed): ${sourcePath}` +
        `${err instanceof Error ? ` — ${err.message}` : ''}`
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`WorkUnit index corrupted (not an array): ${sourcePath}`);
    }
    return parsed as T[];
  }
  const byId = new Map<string, T>();
  for (const line of content.split('\n')) {
    const l = line.trim();
    if (!l) continue;
    let row: unknown;
    try {
      row = JSON.parse(l);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object' || typeof (row as { id?: unknown }).id !== 'string') {
      throw new Error(`WorkUnit index corrupted (JSONL row missing id): ${sourcePath}`);
    }
    const r = row as T | LegacyIndexTombstone;
    if (isLegacyIndexTombstone(r)) {
      byId.delete(r.id);
    } else {
      byId.set(r.id, r as T);
    }
  }
  return Array.from(byId.values());
}

/** v11 events.jsonl 尾部非换行 = 未提交半行，恢复与迁移均 fail-closed。 */
export function assertCommittedEventsTail(content: string, sourcePath = 'events.jsonl'): void {
  if (content.length > 0 && !content.endsWith('\n')) {
    throw new Error(`WorkUnit event log incomplete trailing line (truncate the uncommitted tail before retry): ${sourcePath}`);
  }
}

/** 与 v11 FileStoreBase.readJsonl 同口径：跳过空行与损坏行。 */
export function parseJsonlRows<T>(content: string): T[] {
  const rows: T[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch {
      // skip corrupt lines
    }
  }
  return rows;
}

/** v11 事件归约：字段级 merge 累进快照；closed + data.deleted===true 为删除墓碑。 */
export function reduceWorkUnitEventsToSnapshots<T extends RunSnapshotBase = RunSnapshotBase>(
  events: readonly LegacyWorkUnitEvent[],
): Map<string, T> {
  const snapshotMap = new Map<string, T>();
  const merge = (event: LegacyWorkUnitEvent): void => {
    const existing = snapshotMap.get(event.wuId);
    if (existing && event.data) {
      snapshotMap.set(event.wuId, { ...existing, ...event.data } as unknown as T);
    }
  };

  for (const event of events) {
    switch (event.type) {
      case 'created':
        snapshotMap.set(event.wuId, event.data as unknown as T);
        break;
      case 'closed':
        if (event.data && event.data.deleted === true) snapshotMap.delete(event.wuId);
        else merge(event);
        break;
      case 'claimed':
      case 'updated':
      case 'completed':
      case 'blocked':
        merge(event);
        break;
    }
  }
  return snapshotMap;
}

/**
 * 按现行 v11 协议恢复存量快照：
 * 1. legacy-pending.json 存在 → 以当前 index.json fold 为准（保留无事件直写，应用 index 墓碑）；
 * 2. 否则先校验 events.jsonl 尾部无未提交半行，再 fold events（墓碑不复活）；
 * 3. 无 events 时回退 index.json bootstrap（与 v11 rebuildCurrentLocked 同口径）；
 * 4. 缺失/损坏 projection 属可重建派生物，不影响真源判定。
 */
export function recoverLegacyV11Snapshots<T extends RunSnapshotBase = RunSnapshotBase>(input: {
  eventsContent: string | null;
  indexContent: string | null;
  hasLegacyPending: boolean;
  eventsPath?: string;
  indexPath?: string;
}): { snapshots: T[]; source: 'legacy-pending' | 'events' | 'index-bootstrap' | 'empty' } {
  if (input.hasLegacyPending) {
    return {
      snapshots: parseWorkUnitIndexContent<T>(input.indexContent ?? '', input.indexPath),
      source: 'legacy-pending',
    };
  }
  if (input.eventsContent !== null) {
    assertCommittedEventsTail(input.eventsContent, input.eventsPath);
  }
  const events = parseJsonlRows<LegacyWorkUnitEvent>(input.eventsContent ?? '');
  if (events.length > 0) {
    return { snapshots: Array.from(reduceWorkUnitEventsToSnapshots<T>(events).values()), source: 'events' };
  }
  const index = parseWorkUnitIndexContent<T>(input.indexContent ?? '', input.indexPath);
  return { snapshots: index, source: index.length > 0 ? 'index-bootstrap' : 'empty' };
}

export function applyWorkUnitFilter<T extends RunSnapshotBase>(
  snapshots: T[],
  filter?: LegacyWorkUnitFilter,
): T[] {
  if (!filter) return snapshots;
  return snapshots.filter(s => {
    const row = s as Record<string, unknown>;
    if (filter.id && s.id !== filter.id) return false;
    if (filter.status && s.status !== filter.status) return false;
    if (filter.statuses && !filter.statuses.includes(s.status)) return false;
    if (filter.type && row.type !== filter.type) return false;
    if (filter.assigneeId && row.assigneeId !== filter.assigneeId) return false;
    if (filter.channelId && row.channelId !== filter.channelId) return false;
    return true;
  });
}
