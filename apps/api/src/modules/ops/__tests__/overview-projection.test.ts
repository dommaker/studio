import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FileStore } from '@dommaker/studio-shared';
import type { ChannelMessageData } from '../channels/persistence-types.js';
import { createFileStoreCore } from '@dommaker/studio-shared/file-io';
import type { WorkUnitEvent, WorkUnitSnapshot } from '../../workunit/index.js';
import { FileWorkUnitEventLogReader } from '../../workunit/persistence/event-log-reader.js';
import { WorkUnitStore } from '../../workunit/persistence.js';
import { OverviewProjection } from '../overview-projection.js';
import { getChannelMessageStore, initStore } from '../../../core/store.js';

const NOW = new Date('2026-11-01T12:00:00.000Z').getTime();
const ISO = '2026-11-01T11:00:00.000Z';
let root: string;
let store: FileStore;
let messageStore: ReturnType<typeof getChannelMessageStore>;
let wuStore: WorkUnitStore;
let wuFile: string;
let wuReader: FileWorkUnitEventLogReader;
let oldHome: string | undefined;
let oldData: string | undefined;

function message(id: string, content = id): ChannelMessageData {
  return {
    id, channelId: 'ch-1', authorType: 'human', agentName: null, content,
    replyToId: null, meta: '{}', workUnitId: null, createdAt: ISO,
  };
}

function event(id: string): WorkUnitEvent {
  return { type: 'created', wuId: id, timestamp: ISO };
}

/** M1：activity 只在 ack 时进入 activities.jsonl——提交后驱动一次真实 ack 搬移。 */
async function commitAndAck(id: string): Promise<void> {
  await wuStore.commitSnapshot(event(id), snapshot(id));
  const pending = (await wuStore.runStates.read(id))!.outbox.filter(entry => !entry.processedAt);
  await wuStore.runStates.ackOutbox(id, pending.map(entry => entry.id));
}

function snapshot(id: string): WorkUnitSnapshot {
  return {
    id, parentId: null, type: 'task', scope: id, assigneeId: null, status: 'active',
    failureType: null, retryCount: 0, timeoutAt: null, channelId: null, projectPath: null,
    metadata: null, createdAt: ISO, updatedAt: ISO, claimedAt: null, completedAt: null,
  };
}

function projectionFile(): string {
  const key = createHash('sha256').update(wuFile).digest('hex').slice(0, 24);
  expect(wuReader.sourceId.slice(0, 24)).toBe(key);
  return path.join(root, 'logs', 'projections', `overview-${key}.json`);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'overview-projection-'));
  oldHome = process.env.STUDIO_HOME;
  oldData = process.env.STUDIO_DATA_DIR;
  process.env.STUDIO_HOME = root;
  process.env.STUDIO_DATA_DIR = path.join(root, 'data');
  store = initStore(path.join(root, 'data'));
  messageStore = getChannelMessageStore();
  wuStore = new WorkUnitStore(createFileStoreCore(path.join(root, 'data')));
  wuFile = path.join(root, 'data', 'workunits', 'events.jsonl');
  wuReader = new FileWorkUnitEventLogReader(createFileStoreCore(path.join(root, 'data')), { runStates: wuStore.runStates });
  fs.mkdirSync(path.dirname(wuFile), { recursive: true });
  fs.writeFileSync(wuFile, '');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (oldHome === undefined) delete process.env.STUDIO_HOME; else process.env.STUDIO_HOME = oldHome;
  if (oldData === undefined) delete process.env.STUDIO_DATA_DIR; else process.env.STUDIO_DATA_DIR = oldData;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('OverviewProjection 生产增量端口', () => {
  it('沿用原 events 路径哈希的 projection 文件，升级后复用 committed offset', async () => {
    const projection = new OverviewProjection(store, wuReader);
    await projection.load(NOW);

    expect(fs.existsSync(projectionFile())).toBe(true);
  });

  it('编辑触发重建时保留同频道幸存 human 消息', async () => {
    await messageStore.appendMessage('ch-1', message('m1'));
    await messageStore.appendMessage('ch-1', message('m2'));
    const projection = new OverviewProjection(store, wuReader);
    await projection.load(NOW);

    await messageStore.appendMessage('ch-1', message('m1', 'edited'));
    const result = await projection.load(NOW);
    expect(result.humanMessages).toHaveLength(2);
  });

  it('墓碑触发重建时保留幸存 human 消息', async () => {
    await messageStore.appendMessage('ch-1', message('m1'));
    await messageStore.appendMessage('ch-1', message('m2'));
    const projection = new OverviewProjection(store, wuReader);
    await projection.load(NOW);

    await messageStore.softDeleteMessage('ch-1', 'm1');
    const result = await projection.load(NOW);
    expect(result.humanMessages).toHaveLength(1);
  });

  it('invalid delta（压实缩短）重建保留幸存消息，后续稳态只读频道增量', async () => {
    await messageStore.appendMessage('ch-1', message('m1'));
    await messageStore.appendMessage('ch-1', message('m2'));
    const projection = new OverviewProjection(store, wuReader);
    await projection.load(NOW);
    const messagesFile = path.join(root, 'data', 'channels', 'ch-1', 'messages.jsonl');
    fs.writeFileSync(messagesFile, JSON.stringify(message('m2')) + '\n');

    expect((await projection.load(NOW)).humanMessages).toHaveLength(1);
    const delta = vi.spyOn(messageStore, 'readChannelMessagesDelta');
    await projection.load(NOW);
    expect(delta).toHaveBeenCalledWith('ch-1', expect.any(Number), { boundarySinceMs: Number.POSITIVE_INFINITY });
    await expect(delta.mock.results[0].value).resolves.toMatchObject({ messages: [] });
  });

  it('损坏 projection 与跨实例恢复都从 v12 真源重建且不重复计数', async () => {
    await messageStore.appendMessage('ch-1', message('m1'));
    await commitAndAck('wu-1');
    const first = new OverviewProjection(store, wuReader);
    await first.load(NOW);
    fs.writeFileSync(projectionFile(), 'not-json');

    const second = new OverviewProjection(store, wuReader);
    const recovered = await second.load(NOW);
    expect(recovered.wuEvents.map(row => row.wuId)).toEqual(['wu-1']);
    expect(recovered.humanMessages).toHaveLength(1);
    expect((await second.load(NOW)).wuEvents).toHaveLength(1);
  });

  it('M6：v11 events.jsonl 残留不参与正常投影，只有 v12 outbox 活动进入窗口', async () => {
    fs.writeFileSync(wuFile, JSON.stringify(event('wu-legacy')) + '\n{"type":"created"');
    const projection = new OverviewProjection(store, wuReader);
    expect((await projection.load(NOW)).wuEvents).toEqual([]);

    await commitAndAck('wu-v12');
    const recovered = await new OverviewProjection(store, wuReader).load(NOW);
    expect(recovered.wuEvents.map(row => row.wuId)).toEqual(['wu-v12']);
  });

  it('M6：v3 旧投影（带 v11 计数）一次性失效重建为 v4，v11 计数清空且之后不再全量重放', async () => {
    await commitAndAck('wu-v12');
    const projection = new OverviewProjection(store, wuReader);
    await projection.load(NOW);

    // 伪造 v11 时代旧投影文件：version 3，byDay 里带 v11 历史计数与 legacy 水位
    const file = projectionFile();
    const stale = JSON.parse(fs.readFileSync(file, 'utf8'));
    stale.version = 3;
    stale.wu.head = { dev: 7, ino: 8, offset: 999, v12: { 'wu-legacy': { revision: 3, updatedAt: ISO } } };
    stale.wu.byDay['2026-10-01'] = [event('wu-legacy-v11'), event('wu-legacy-v11'), event('wu-legacy-v11')];
    fs.writeFileSync(file, JSON.stringify(stale));

    const rebuilt = await new OverviewProjection(store, wuReader).load(NOW);
    // v11 计数不保留：整窗只从 v12 真源重建（一次），文件升级为 v5
    expect(rebuilt.wuEvents.map(row => row.wuId)).toEqual(['wu-v12']);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(after.version).toBe(5);
    expect(after.wu.head.dev).toBe(0);

    // 之后回到正常增量：重复 load 不丢、不重放全量（计数稳定）
    expect((await new OverviewProjection(store, wuReader).load(NOW)).wuEvents).toHaveLength(1);
  });

  it('压实换代并增长到旧 offset 以上：不错误复用水位、不复活幽灵 human', async () => {
    await messageStore.appendMessage('ch-1', message('m1'));
    await messageStore.appendMessage('ch-1', message('m2'));
    const projection = new OverviewProjection(store, wuReader);
    await projection.load(NOW);
    const messagesFile = path.join(root, 'data', 'channels', 'ch-1', 'messages.jsonl');
    const oldOffset = fs.statSync(messagesFile).size;

    const survivor = JSON.stringify(message('m2')) + '\n';
    const padding = { ...message('pad'), authorType: 'agent', content: '' };
    const paddingLength = oldOffset - survivor.length - (JSON.stringify(padding).length + 1);
    expect(paddingLength).toBeGreaterThanOrEqual(0);
    padding.content = 'x'.repeat(paddingLength);
    let rewritten = survivor + JSON.stringify(padding) + '\n';
    expect(rewritten.length).toBe(oldOffset); // 旧水位恰好落在行边界，旧协议会误判 valid
    rewritten += JSON.stringify({ ...message('later'), authorType: 'agent' }) + '\n';
    const tmp = `${messagesFile}.tmp`;
    fs.writeFileSync(tmp, rewritten);
    fs.renameSync(tmp, messagesFile);

    expect((await projection.load(NOW)).humanMessages).toHaveLength(1);
  });

  it('human 末尾半行保留完整行，后续 append 新消息可恢复', async () => {
    await messageStore.appendMessage('ch-1', message('m1'));
    const messagesFile = path.join(root, 'data', 'channels', 'ch-1', 'messages.jsonl');
    fs.appendFileSync(messagesFile, '{"id":"broken"');
    const projection = new OverviewProjection(store, wuReader);
    expect((await projection.load(NOW)).humanMessages).toHaveLength(1);

    await messageStore.appendMessage('ch-1', message('m2'));
    expect((await projection.load(NOW)).humanMessages).toHaveLength(2);
  });

  it('prune 仅跨日执行，稳态同轮不额外扫描全窗口', async () => {
    const projection = new OverviewProjection(store, wuReader);
    const prune = vi.spyOn(projection as any, 'prune');
    await projection.load(NOW);
    await projection.load(NOW);
    expect(prune).toHaveBeenCalledTimes(1);
    await projection.load(NOW + 86_400_000);
    expect(prune).toHaveBeenCalledTimes(2);
  });

  it('listCurrentSnapshots 直读 PERF-02 当前态而不是历史事件', async () => {
    const current = snapshot('wu-current');
    await wuStore.commitSnapshot(event('wu-current'), current);
    await wuStore.commitSnapshot({ ...event('wu-current'), type: 'updated', data: { status: 'done' } }, { ...current, status: 'done' });

    await expect(wuStore.listCurrentSnapshots()).resolves.toEqual([{
      ...current,
      status: 'done',
      attemptSummary: { count: 0, maxAttempt: 0, lastAssignmentId: null, totals: { tokenCount: 0, transcriptCount: 0, progressCount: 0, evidenceCount: 0 } },
      effectSummary: { total: 0, byStatus: {} },
      receiptSummary: { byOutcome: {}, recoveryChecks: 0, duplicatesPrevented: 0 },
    }]);
  });
});
