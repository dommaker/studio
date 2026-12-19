import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrationsExplicitly } from '@dommaker/studio-shared/migrations';
import {
  getStore,
  getWorkUnitEventLogReader,
  getWorkUnitStore,
  initStore,
  resetStoreForTesting,
} from '../../../core/store.js';
import { registerWorkUnitPersistencePorts } from '../../../bootstrap/workunit-persistence-sinks.js';
import { WorkUnitService } from '../../workunit/workunit-review.js';
import { ExecutionJournal } from '../../workunit/execution-journal.js';
import { EffectService } from '../../workunit/effects.js';
import { OverviewProjection } from '../overview-projection.js';
import { MetricsService } from '../metrics.service.js';

let root: string;
let service: WorkUnitService;

function restart(): void {
  resetStoreForTesting();
  initStore(path.join(root, 'data'));
  registerWorkUnitPersistencePorts();
  service = new WorkUnitService();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'v12-overview-activity-'));
  process.env.STUDIO_HOME = root;
  process.env.STUDIO_DATA_DIR = path.join(root, 'data');
  initStore(path.join(root, 'data'));
  registerWorkUnitPersistencePorts();
  service = new WorkUnitService();
});

afterEach(() => {
  resetStoreForTesting();
  fs.rmSync(root, { recursive: true, force: true });
});

async function createClaimAndBlock(scope: string): Promise<string> {
  const wu = await service.create({ scope, type: 'task', status: 'unassigned' });
  const claimed = await service.claim(wu.id, 'inst-overview');
  await new ExecutionJournal().recordStepResult({
    wu: claimed,
    metadata: {},
    action: 'need_input',
    result: {
      action: 'need_input',
      summary: '等待确认',
      assignmentId: claimed.execution?.current?.id,
      metadataUpdates: { waitingForInput: true, waitingReason: 'clarify', waitingQuestion: '确认方案？' },
    },
    guardUpdates: {},
    freshnessUpdates: {},
    bookkeeping: { stepCount: 1, consecutiveStuck: 0, waitingUpdates: {}, blockReasonUpdates: {} },
  });
  await service.transitionStatus(wu.id, 'blocked');
  return wu.id;
}

describe('纯 v12 与迁移数据根的 Overview 活动指标（经 RunStateStore outbox 读口）', () => {
  it('新建/认领/NEED_INPUT 在纯 v12 根正常计数；outbox ack 压缩快照后重启不重复、不丢 24h 增量', async () => {
    const firstId = await createClaimAndBlock('第一个任务');
    const store = getWorkUnitStore();
    const stateBefore = JSON.parse(fs.readFileSync(store.runStates.statePath(firstId), 'utf8'));
    // M1 ack 搬移：已处理 activity 追加进 activities.jsonl（第四类历史水位）并从 state outbox 移除
    expect(stateBefore.outbox).toEqual([]);
    expect(stateBefore.history.activities.count).toBeGreaterThanOrEqual(3);
    const activityLines = fs.readFileSync(path.join(path.dirname(store.runStates.statePath(firstId)), 'activities.jsonl'), 'utf8')
      .trim().split('\n');
    expect(activityLines).toHaveLength(stateBefore.history.activities.count);
    expect(JSON.parse(activityLines[0])).toMatchObject({ id: `activity:${firstId}:1`, type: 'created' });
    expect(fs.existsSync(path.join(root, 'data', 'workunits', 'events.jsonl'))).toBe(false);

    const reader = getWorkUnitEventLogReader();
    const firstDelta = await reader.readCommitted(null);
    expect(firstDelta.events.map(e => e.type).sort()).toEqual(['blocked', 'claimed', 'created']);
    const needInputEvent = firstDelta.events.find(e => e.type === 'blocked')!;
    expect(JSON.parse(String(needInputEvent.data?.metadata))).toMatchObject({ waitingForInput: true, waitingReason: 'clarify' });

    const metrics1 = await new MetricsService().getOverviewMetrics({ windowDays: 7, now: Date.now() });
    expect(metrics1.intake.workUnitsCreated).toBe(1);
    expect(metrics1.humanIntervention.needInputCount).toBe(1);

    // 重启后同一 OverviewProjection 水位续读，不重复累计
    restart();
    const metrics2 = await new MetricsService().getOverviewMetrics({ windowDays: 7, now: Date.now() });
    expect(metrics2.intake.workUnitsCreated).toBe(1);
    expect(metrics2.humanIntervention.needInputCount).toBe(1);

    // 删除派生投影文件后从零重建：压缩后的 outbox 活动摘要仍还原相同 24h 计数
    for (const file of fs.readdirSync(path.join(root, 'logs', 'projections'))) {
      if (file.startsWith('overview-')) fs.unlinkSync(path.join(root, 'logs', 'projections', file));
    }
    const rebuilt = await new OverviewProjection(getStore(), getWorkUnitEventLogReader()).load(Date.now());
    expect(rebuilt.wuEvents).toHaveLength(3);
    const metrics3 = await new MetricsService().getOverviewMetrics({ windowDays: 7, now: Date.now() });
    expect(metrics3.intake.workUnitsCreated).toBe(1);
    expect(metrics3.humanIntervention.needInputCount).toBe(1);

    const secondId = await service.create({ scope: '第二个任务', type: 'task', status: 'unassigned' }).then(w => w.id);
    await service.claim(secondId, 'inst-overview');
    const metrics4 = await new MetricsService().getOverviewMetrics({ windowDays: 7, now: Date.now() });
    expect(metrics4.intake.workUnitsCreated).toBe(2);
    expect(metrics4.humanIntervention.needInputCount).toBe(1);
  });

  it('M6：v11 迁移根不再把 legacy events.jsonl 并入 Overview；历史窗口自迁移后 v12 活动起算，新写经 v12 游标增量追加且不重复', async () => {
    const now = Date.now();
    const legacySnap = {
      id: 'legacy-1', parentId: null, type: 'task', scope: '存量任务', assigneeId: 'inst-legacy',
      status: 'active', failureType: null, retryCount: 0, timeoutAt: null, channelId: null,
      projectPath: null, metadata: null,
      createdAt: new Date(now - 3600_000).toISOString(),
      updatedAt: new Date(now - 3500_000).toISOString(),
      claimedAt: new Date(now - 3500_000).toISOString(), completedAt: null,
    };
    const legacyEvents = [
      { type: 'created', wuId: 'legacy-1', timestamp: legacySnap.createdAt, data: legacySnap },
      { type: 'claimed', wuId: 'legacy-1', timestamp: legacySnap.updatedAt, data: legacySnap },
    ];
    const wuDir = path.join(root, 'data', 'workunits');
    fs.mkdirSync(wuDir, { recursive: true });
    fs.writeFileSync(path.join(wuDir, 'events.jsonl'), legacyEvents.map(e => JSON.stringify(e)).join('\n') + '\n');
    // v15 归属迁移按 agents 登记表解析旧 assigneeId：登记 legacy 实例 → role
    const legacyAgentDir = path.join(root, 'data', 'agents', 'inst-legacy');
    fs.mkdirSync(legacyAgentDir, { recursive: true });
    fs.writeFileSync(path.join(legacyAgentDir, 'state.json'), JSON.stringify({
      id: 'inst-legacy', roleId: 'role-legacy', sessionId: null, status: 'terminated',
      currentWorkUnitId: null, startedAt: legacySnap.createdAt, terminatedAt: legacySnap.updatedAt,
      lastHeartbeat: null, metadata: null,
    }));
    await runMigrationsExplicitly(root);

    // M6 政策：迁移后 Overview 不合并 v11 events.jsonl（v11 读只保留在显式迁移 codec），
    // 迁移产生的 state.outbox 为空 → 历史 created/claimed 不计入活动指标
    const before = await new MetricsService().getOverviewMetrics({ windowDays: 7, now });
    expect(before.intake.workUnitsCreated).toBe(0);

    await service.create({ scope: '迁移后新建', type: 'task', status: 'unassigned' });
    const after1 = await new MetricsService().getOverviewMetrics({ windowDays: 7, now });
    const after2 = await new MetricsService().getOverviewMetrics({ windowDays: 7, now });
    expect(after1.intake.workUnitsCreated).toBe(1);
    expect(after2.intake.workUnitsCreated).toBe(1);

    const head = await getWorkUnitEventLogReader().readCommitted(null);
    const delta = await getWorkUnitEventLogReader().readCommitted(head.head);
    expect(delta.events).toEqual([]);
    expect(delta.reset).toBe(false);
  });

  it('v13 有界持久化 → listCurrent 有界快照 → Overview effects 指标完整统计 Receipt 结果/恢复核查/去重', async () => {
    const wu = await service.create({ scope: '副作用指标', type: 'task', status: 'active' });
    const store = getWorkUnitStore();
    const effects = new EffectService(store, { retryDelayMs: 0 });

    const recoveredEffect = await effects.enqueue(wu.id, { kind: 'external-reply', idempotencyKey: 'eff-recovered', trigger: 'automatic' });
    const runningSnap = (await store.getIndex({ id: wu.id }))[0];
    await store.commitSnapshot({ type: 'updated', wuId: wu.id, timestamp: new Date().toISOString() }, {
      ...runningSnap,
      effects: (runningSnap.effects ?? []).map(item => item.id === recoveredEffect.id
        ? { ...item, status: 'running' as const, attempts: 1, startedAt: new Date().toISOString() }
        : item),
    });
    await effects.recover(async () => ({ delivered: true }));

    const dupEffect = await effects.enqueue(wu.id, { kind: 'external-reply', idempotencyKey: 'eff-dup', trigger: 'automatic' });
    await effects.execute(wu.id, dupEffect.id, async () => ({ duplicatePrevented: true }));

    const failEffect = await effects.enqueue(wu.id, { kind: 'external-reply', idempotencyKey: 'eff-fail', trigger: 'automatic' });
    await effects.execute(wu.id, failEffect.id, async () => { throw new Error('temporary'); });

    const bounded = (await store.listCurrentSnapshots()).find(s => s.id === wu.id);
    expect(bounded?.effectReceipts ?? []).toEqual([]);

    const metrics = await new MetricsService().getOverviewMetrics({ windowDays: 7, now: Date.now() });
    expect(metrics.effects.byStatus).toMatchObject({ succeeded: 2, queued: 1 });
    expect(metrics.effects.receiptsByOutcome).toEqual({ succeeded: 2, retrying: 1 });
    expect(metrics.effects.recoveryChecks).toBe(1);
    expect(metrics.effects.duplicatesPrevented).toBe(1);
  });

  it('高频 Run 30 天内 >200 条活动：ack 压缩后删除投影重建不丢事件，重启水位续读零重复', async () => {
    const wu = await service.create({ scope: '高频任务', type: 'task', status: 'unassigned' });
    const store = getWorkUnitStore();
    const totalEvents = 230;
    for (let i = 0; i < totalEvents - 1; i++) {
      await store.commitSnapshot(
        { type: 'updated', wuId: wu.id, timestamp: new Date(Date.now() + i).toISOString() },
        (await store.getIndex({ id: wu.id }))[0],
        { notify: 'status_changed' },
      );
    }
    const { dispatchAllPendingOutbox } = await import('../../workunit/run-outbox-dispatcher.js');
    const ackSpy = vi.spyOn(store, 'ackOutbox');
    await dispatchAllPendingOutbox(store);
    expect(ackSpy.mock.calls.length).toBeLessThanOrEqual(3);
    const raw = JSON.parse(fs.readFileSync(store.runStates.statePath(wu.id), 'utf8'));
    // M1：230 条已处理 activity 全部搬进 activities.jsonl，state outbox 与 history 水位严格有界
    expect(raw.outbox).toEqual([]);
    expect(raw.history.activities.count).toBe(totalEvents);
    const movedActivities = fs.readFileSync(path.join(path.dirname(store.runStates.statePath(wu.id)), 'activities.jsonl'), 'utf8')
      .trim().split('\n');
    expect(movedActivities).toHaveLength(totalEvents);

    const projection = new OverviewProjection(getStore(), getWorkUnitEventLogReader());
    const first = await projection.load(Date.now());
    expect(first.wuEvents.filter(e => e.wuId === wu.id)).toHaveLength(totalEvents);
    const second = await projection.load(Date.now());
    expect(second.wuEvents.filter(e => e.wuId === wu.id)).toHaveLength(totalEvents);

    restart();
    const afterRestart = await new OverviewProjection(getStore(), getWorkUnitEventLogReader()).load(Date.now());
    expect(afterRestart.wuEvents.filter(e => e.wuId === wu.id)).toHaveLength(totalEvents);
  }, 20_000);
});
