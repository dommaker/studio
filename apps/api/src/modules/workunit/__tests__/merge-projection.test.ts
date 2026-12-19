import { describe, expect, it } from 'vitest';
import type { EffectRecord, WorkUnitSnapshot } from '../persistence-types.js';
import {
  mergeStage,
  publicDelivery,
  hasUnsettledMergeEffect,
  needsMergeRecovery,
  isMergeAccepted,
  isMergeSettled,
  isMergeInFlight,
} from '../merge-projection.js';

const NOW = '2026-12-16T00:00:00.000Z';
const INTENT = {
  id: 'merge:wu-1',
  requestedAt: NOW,
  sourceBranch: 'feat/x',
  targetBranch: 'main',
};

function effect(status: EffectRecord['status'], key = 'merge:wu-1'): EffectRecord {
  return {
    id: `effect-${key}`,
    workUnitId: 'wu-1',
    kind: 'merge',
    idempotencyKey: key,
    trigger: 'automatic',
    status,
    attempts: 1,
    maxAttempts: 3,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function snapshot(overrides: Record<string, unknown> = {}): WorkUnitSnapshot {
  return {
    id: 'wu-1',
    parentId: null,
    type: 'code',
    scope: 'task',
    assigneeId: null,
    status: 'in_review',
    failureType: null,
    retryCount: 0,
    timeoutAt: null,
    channelId: null,
    projectPath: null,
    metadata: JSON.stringify({ mergeIntent: INTENT }),
    createdAt: NOW,
    updatedAt: NOW,
    claimedAt: null,
    completedAt: null,
    ...overrides,
  } as WorkUnitSnapshot;
}

describe('merge-projection（M5-4 唯一派生口）', () => {
  it('queued → running → succeeded 全由 merge effect 状态派生', () => {
    expect(mergeStage(snapshot({ effects: [effect('queued')] }))).toBe('queued');
    expect(mergeStage(snapshot({ effects: [effect('running')] }))).toBe('running');
    expect(mergeStage(snapshot({ effects: [effect('succeeded')] }))).toBe('succeeded');
    expect(mergeStage(snapshot({ effects: [effect('failed')] }))).toBe('failed');
    expect(mergeStage(snapshot({ effects: [effect('cancelled')] }))).toBe('failed');
  });

  it('receipt 终态优先于 effect 状态：merged:true → succeeded；failure conflict → conflict；其余失败 → failed', () => {
    const running = [effect('running')];
    expect(mergeStage(snapshot({
      effects: running,
      delivery: {
        mergeIntent: INTENT,
        mergeReceipt: {
          id: 'merge:wu-1', merged: true, mergedAt: NOW, targetBranch: 'main',
          verification: { status: 'not-run', ran: [] },
        },
      },
    }))).toBe('succeeded');

    expect(mergeStage(snapshot({
      effects: running,
      delivery: {
        mergeIntent: INTENT,
        mergeReceipt: {
          id: 'merge:wu-1', merged: false, targetBranch: 'main',
          verification: { status: 'not-run', ran: [] },
          failure: { kind: 'conflict', conflictFiles: ['a.ts'] },
        },
      },
    }))).toBe('conflict');

    expect(mergeStage(snapshot({
      effects: running,
      delivery: {
        mergeIntent: INTENT,
        mergeReceipt: {
          id: 'merge:wu-1', merged: false, targetBranch: 'main',
          verification: { status: 'not-run', ran: [] },
          failure: { kind: 'merge-error', detail: 'boom' },
        },
      },
    }))).toBe('failed');
  });

  it('effect 只在 idempotencyKey 对应当前 intent.id 时生效；错键忽略', () => {
    expect(mergeStage(snapshot({
      effects: [effect('running', 'merge:wu-1:attempt:1')],
    }))).toBe('queued');
    expect(mergeStage(snapshot({
      effects: [effect('running', 'merge:wu-1')],
      delivery: { mergeIntent: INTENT },
    }))).toBe('running');
  });

  it('无 intent/effect 为 none；有 intent 但 effect 缺失时旧 state 只读回退，无 state 视为 queued', () => {
    expect(mergeStage(snapshot({ metadata: JSON.stringify({}) }))).toBe('none');
    expect(mergeStage(snapshot({
      metadata: JSON.stringify({ mergeIntent: { ...INTENT, state: 'running' } }),
    }))).toBe('running');
    expect(mergeStage(snapshot({
      metadata: JSON.stringify({ mergeIntent: { ...INTENT, state: 'succeeded' } }),
    }))).toBe('succeeded');
    expect(mergeStage(snapshot({ metadata: JSON.stringify({ mergeIntent: INTENT }) }))).toBe('queued');
  });

  it('needsMergeRecovery：有 intent、无 receipt、无对应 effect；有 effect 或无 intent 即 false', () => {
    expect(needsMergeRecovery(snapshot())).toBe(true);
    expect(needsMergeRecovery(snapshot({ effects: [effect('queued')] }))).toBe(false);
    expect(needsMergeRecovery(snapshot({
      delivery: {
        mergeIntent: INTENT,
        mergeReceipt: {
          id: 'merge:wu-1', merged: false, targetBranch: 'main',
          verification: { status: 'not-run', ran: [] },
          failure: { kind: 'merge-error' },
        },
      },
    }))).toBe(false);
    expect(needsMergeRecovery(snapshot({ metadata: JSON.stringify({}) }))).toBe(false);
  });

  it('isMergeSettled/isMergeInFlight/isMergeAccepted 区分阶段与可接受口径', () => {
    expect(isMergeInFlight(snapshot())).toBe(true);
    expect(isMergeInFlight(snapshot({ effects: [effect('running')] }))).toBe(true);
    expect(isMergeSettled(snapshot())).toBe(false);
    expect(isMergeSettled(snapshot({ metadata: JSON.stringify({}) }))).toBe(true);
    expect(isMergeSettled(snapshot({
      delivery: {
        mergeIntent: INTENT,
        mergeReceipt: {
          id: 'merge:wu-1', merged: false, targetBranch: 'main',
          verification: { status: 'not-run', ran: [] },
          failure: { kind: 'conflict' },
        },
      },
    }))).toBe(true);
    expect(isMergeAccepted(snapshot({
      delivery: {
        mergeIntent: INTENT,
        mergeReceipt: {
          id: 'merge:wu-1', merged: true, mergedAt: NOW, mergeCommit: 'abc', targetBranch: 'main',
          verification: { status: 'passed', ran: ['unit'] },
        },
      },
    }))).toBe(true);
    expect(isMergeAccepted(snapshot({
      delivery: {
        mergeIntent: INTENT,
        mergeReceipt: {
          id: 'merge:wu-1', merged: false, targetBranch: 'main',
          verification: { status: 'not-run', ran: [] },
          failure: { kind: 'merge-error' },
        },
      },
    }))).toBe(false);
  });

  it('hasUnsettledMergeEffect 查 effects/receipt；旧 metadata intent.state 经投影只读回退', () => {
    expect(hasUnsettledMergeEffect(snapshot())).toBe(true);
    expect(hasUnsettledMergeEffect(snapshot({ effects: [effect('succeeded')] }))).toBe(false);
    expect(hasUnsettledMergeEffect(snapshot({
      metadata: JSON.stringify({ mergeIntent: INTENT, mergeReceipt: { id: 'merge:wu-1', merged: true, targetBranch: 'main', verification: { status: 'not-run', ran: [] } } }),
    }))).toBe(true);
    expect(hasUnsettledMergeEffect(snapshot({
      metadata: JSON.stringify({ mergeIntent: { ...INTENT, state: 'queued' } }),
    }))).toBe(true);
    expect(hasUnsettledMergeEffect(snapshot({
      metadata: JSON.stringify({ mergeIntent: { ...INTENT, state: 'failed' } }),
    }))).toBe(false);
    expect(hasUnsettledMergeEffect(snapshot({
      metadata: JSON.stringify({ mergeIntent: INTENT }),
      effects: [effect('running')],
    }))).toBe(true);
    expect(hasUnsettledMergeEffect(snapshot({ metadata: JSON.stringify({}) }))).toBe(false);
    // 纯 metadata 输入（旧调用/夹具）走同一投影
    expect(hasUnsettledMergeEffect({ mergeIntent: { id: 'm', state: 'running' } } as never)).toBe(true);
  });

  it('publicDelivery：additive mergeStage + 投影 deprecated mergeIntent.state；mergeReceipt 原样', () => {
    const receipt = {
      id: 'merge:wu-1', merged: true, mergedAt: NOW, mergeCommit: 'abc', targetBranch: 'main',
      verification: { status: 'passed' as const, ran: ['unit'] },
    };
    const delivery = publicDelivery(snapshot({
      delivery: { mergeIntent: INTENT, mergeReceipt: receipt },
    }));
    expect(delivery).toEqual({
      mergeStage: 'succeeded',
      mergeIntent: { ...INTENT, state: 'succeeded' },
      mergeReceipt: receipt,
    });
    expect(delivery?.mergeReceipt).toEqual(receipt);
    expect(publicDelivery(snapshot({ metadata: JSON.stringify({}) }))).toBeUndefined();
    expect(publicDelivery(snapshot({ effects: [effect('running')] }))).toEqual({
      mergeStage: 'running',
      mergeIntent: { ...INTENT, state: 'running' },
    });
    expect(publicDelivery(snapshot({
      metadata: JSON.stringify({
        mergeIntent: INTENT,
        mergeReceipt: {
          id: 'merge:wu-1', merged: false, targetBranch: 'main',
          verification: { status: 'not-run', ran: [] },
          failure: { kind: 'conflict' },
        },
      }),
    }))?.mergeIntent?.state).toBe('failed');
  });
});
