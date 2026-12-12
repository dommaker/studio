import { describe, expect, it } from 'vitest';
import {
  DOMAIN_METADATA_WRITE_FORBIDDEN,
  WorkUnitDomainMetadataWriteError,
  applyMetadataToSnapshot,
  assertNoDomainMetadataKeys,
  hasRunPartitions,
  parseSnapshotMetadata,
  projectSnapshotMetadata,
  readRunAnalysis,
  readRunExecution,
  readRunWait,
  replaceLegacyMetadataOnSnapshot,
  writeRunPartition,
} from '../run-partitions.js';
import type { WorkUnitSnapshot } from '../persistence-types.js';

function snapshot(metadata: Record<string, unknown> | null = null): WorkUnitSnapshot {
  const now = '2026-12-11T00:00:00.000Z';
  return {
    id: 'wu-1', parentId: null, type: 'task', scope: '分区单测', assigneeId: null, status: 'active',
    failureType: null, retryCount: 0, timeoutAt: null, channelId: null, projectPath: null,
    metadata: metadata ? JSON.stringify(metadata) : null,
    createdAt: now, updatedAt: now, claimedAt: null, completedAt: null,
  };
}

describe('run-partitions 纯函数：typed 分区、legacy 投影兼容与领域键写守卫', () => {
  it('writeRunPartition 将领域键迁入 typed 分区并从 legacy metadata 清除，保留静态业务字段', () => {
    const legacy = {
      ...snapshot({ priority: 'high', waitingForInput: true, waitingReason: 'ownership' }),
      execution: { stepCount: 1 },
    };
    const next = writeRunPartition(legacy, 'wait', { waitingForInput: false, pendingReplies: ['继续'] });

    expect(next.wait).toEqual({ waitingForInput: false, pendingReplies: ['继续'] });
    expect(JSON.parse(next.metadata!)).toEqual({ priority: 'high' });
    expect(hasRunPartitions(next)).toBe(true);
    expect(readRunWait(next)).toEqual({ waitingForInput: false, pendingReplies: ['继续'] });
    expect(readRunExecution(next).stepCount).toBe(1);
  });

  it('readRunExecution 兼容旧 metadata 投影，typed 分区存在时覆盖同名字段', () => {
    const legacyOnly = snapshot({ stepCount: 2, sessionId: 'sess-old' });
    expect(readRunExecution(legacyOnly)).toEqual({ stepCount: 2, sessionId: 'sess-old' });

    const merged = { ...legacyOnly, execution: { stepCount: 5, consecutiveStuck: 0 } };
    expect(readRunExecution(merged)).toEqual({ stepCount: 5, sessionId: 'sess-old', consecutiveStuck: 0 });
  });

  it('projectSnapshotMetadata/parseSnapshotMetadata 不会把公开 WorkUnitData.execution 摘要误当执行簿记分区', () => {
    const wu = snapshot({ priority: 'low' });
    const withSummary = {
      ...wu,
      execution: { current: null, assignments: [], totals: { tokenCount: 0, transcriptCount: 0, progressCount: 0, evidenceCount: 0 } },
      wait: { waitingForInput: true, waitingQuestion: '确认？' },
    };
    const projected = parseSnapshotMetadata(withSummary);
    expect(projected).toEqual({ priority: 'low', waitingForInput: true, waitingQuestion: '确认？' });
    expect(projectSnapshotMetadata(wu)).toBe(wu.metadata);
  });

  it('applyMetadataToSnapshot 按域路由并支持 undefined 清除，replaceLegacyMetadataOnSnapshot 保留既有 typed 分区', () => {
    const base = writeRunPartition(snapshot({ priority: 'high', custom: 1 }), 'wait', { waitingForInput: true, resumeCount: 2 });
    const updated = applyMetadataToSnapshot(base, { waitingForInput: undefined, stepCount: 3, priority: 'low' });
    expect(updated.wait).toEqual({ resumeCount: 2 });
    expect(updated.execution).toEqual({ stepCount: 3 });
    expect(JSON.parse(updated.metadata!)).toEqual({ priority: 'low', custom: 1 });

    const replaced = replaceLegacyMetadataOnSnapshot(updated, { priority: 'urgent', waitingForInput: true });
    expect(JSON.parse(replaced.metadata!)).toEqual({ priority: 'urgent' });
    expect(replaced.wait).toEqual({ resumeCount: 2 });
  });

  it('readRunAnalysis 从 legacy metadata 读取分析域字段，不混入其他键；坏 JSON/空 metadata 回退空对象', () => {
    const legacy = snapshot({
      opportunities: [{ id: 'opp-1', problem: '重复代码', suggestion: '抽取函数', status: 'pending' }],
      analysisTasks: ['实现存储层'],
      analysisTaskDetails: [{ title: '实现存储层', ac: ['单测通过'], blockedBy: [] }],
      analysisFog: ['存储选型？'],
      analysisDestination: '三仓联动',
      specTasks: [{ title: '物化任务', ac: [], blockedBy: [], leg: '/repo/api' }],
      decisionSuggestion: '选型用 SQLite',
      stepCount: 3,
      pmoId: 'PMO-1',
    });

    expect(readRunAnalysis(legacy)).toEqual({
      opportunities: [{ id: 'opp-1', problem: '重复代码', suggestion: '抽取函数', status: 'pending' }],
      analysisTasks: ['实现存储层'],
      analysisTaskDetails: [{ title: '实现存储层', ac: ['单测通过'], blockedBy: [] }],
      analysisFog: ['存储选型？'],
      analysisDestination: '三仓联动',
      specTasks: [{ title: '物化任务', ac: [], blockedBy: [], leg: '/repo/api' }],
      decisionSuggestion: '选型用 SQLite',
    });
    expect(readRunAnalysis(snapshot('{broken'))).toEqual({});
    expect(readRunAnalysis(snapshot(null))).toEqual({});
  });

  it('assertNoDomainMetadataKeys 对开放 metadata 写领域键 fail-closed，普通业务键放行', () => {
    expect(() => assertNoDomainMetadataKeys({ priority: 'high', pmoId: 'p-1' }, 'updateMetadata')).not.toThrow();
    try {
      assertNoDomainMetadataKeys({ waitingForInput: true, mergeIntent: { id: 'm' } }, 'update');
      throw new Error('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(WorkUnitDomainMetadataWriteError);
      expect((error as WorkUnitDomainMetadataWriteError).code).toBe(DOMAIN_METADATA_WRITE_FORBIDDEN);
      expect((error as WorkUnitDomainMetadataWriteError).keys).toEqual(['waitingForInput', 'mergeIntent']);
      expect((error as Error).message).toContain('update');
    }
  });
});
