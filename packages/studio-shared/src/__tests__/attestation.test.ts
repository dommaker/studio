import { describe, it, expect } from 'vitest';
import { deriveDisplayState, parseAttestations, withAttestation, type WuAttestations } from '../attestation';

const l1Approved = { verdict: 'approved' as const, by: 'profile-dev', at: '2026-07-29T00:00:00Z', kind: 'verify' };
const l2Approved = { verdict: 'approved' as const, by: 'profile-reviewer', at: '2026-07-29T00:01:00Z', kind: 'agent-review', ref: 'wu-child-1' };
const l3Approved = { verdict: 'approved' as const, by: 'alice', at: '2026-07-29T00:02:00Z', kind: 'human-confirm' };

describe('parseAttestations', () => {
  it('parses metadata object and JSON string', () => {
    const att = { l1: l1Approved };
    expect(parseAttestations({ attestations: att })?.l1?.by).toBe('profile-dev');
    expect(parseAttestations(JSON.stringify({ attestations: att }))?.l1?.kind).toBe('verify');
  });

  it('returns undefined for missing/corrupt/empty data', () => {
    expect(parseAttestations(undefined)).toBeUndefined();
    expect(parseAttestations(null)).toBeUndefined();
    expect(parseAttestations('not json')).toBeUndefined();
    expect(parseAttestations({})).toBeUndefined();
    expect(parseAttestations({ attestations: {} })).toBeUndefined();
    expect(parseAttestations({ attestations: { l1: { verdict: 'weird' } } })).toBeUndefined();
  });

  it('keeps selfReview flag only when true', () => {
    const att = parseAttestations({
      attestations: { l2: { ...l2Approved, selfReview: true } },
    });
    expect(att?.l2?.selfReview).toBe(true);
  });
});

describe('withAttestation', () => {
  it('adds a level without mutating existing and overwrites latest per level', () => {
    const base: WuAttestations = { l1: l1Approved };
    const next = withAttestation(base, 'l2', l2Approved);
    expect(base.l2).toBeUndefined();
    expect(next.l1?.by).toBe('profile-dev');
    expect(next.l2?.by).toBe('profile-reviewer');
    const replaced = withAttestation(next, 'l1', { ...l1Approved, at: '2026-07-29T01:00:00Z' });
    expect(replaced.l1?.at).toBe('2026-07-29T01:00:00Z');
    expect(replaced.l2?.by).toBe('profile-reviewer');
  });
});

describe('deriveDisplayState（双轨期规则）', () => {
  it('ownership 状态原样透传', () => {
    for (const status of ['unassigned', 'active', 'blocked', 'closed']) {
      expect(deriveDisplayState({ status }).column).toBe(status);
    }
  });

  it('pending 透传到 pending 列且不计 needsHuman（#280：拆待确认/待人工）', () => {
    const d = deriveDisplayState({ status: 'pending' });
    expect(d.column).toBe('pending');
    expect(d.needsHuman).toBe(false);
    expect(d.hasAttestations).toBe(false);
  });

  it('手写 in_review 保持权威（门模型仍在跑）', () => {
    const d = deriveDisplayState({ status: 'in_review' });
    expect(d.column).toBe('in_review');
    expect(d.needsHuman).toBe(true);
    expect(d.hasAttestations).toBe(false);
  });

  it('done 无证据 = legacy 存量，原样 done 且不算人类待办', () => {
    const d = deriveDisplayState({ status: 'done' });
    expect(d.column).toBe('done');
    expect(d.needsHuman).toBe(false);
    expect(d.hasAttestations).toBe(false);
  });

  it('workFinished 是所有权口径：done/closed 为 true，与信任列无关', () => {
    expect(deriveDisplayState({ status: 'done' }).workFinished).toBe(true);
    expect(deriveDisplayState({ status: 'closed' }).workFinished).toBe(true);
    expect(deriveDisplayState({ status: 'in_review' }).workFinished).toBe(false);
    // done + 缺 l3 → 信任列回 in_review，但活已干完（进度统计不受影响）
    const d = deriveDisplayState({
      status: 'done',
      metadata: { attestations: { l1: l1Approved } },
    });
    expect(d.column).toBe('in_review');
    expect(d.workFinished).toBe(true);
  });

  it('done + l1/l2 缺 l3 → 回 in_review 列（等人工确认）', () => {
    const d = deriveDisplayState({
      status: 'done',
      metadata: { attestations: { l1: l1Approved, l2: l2Approved } },
    });
    expect(d.column).toBe('in_review');
    expect(d.needsHuman).toBe(true);
    expect(d.evidence).toEqual({ l1: true, l2: true, l3: false, selfReview: false });
  });

  it('done + l3 approved → done 列（l3 是最终闸门，无 l2 不阻断人工验收）', () => {
    const withAll = deriveDisplayState({
      status: 'done',
      metadata: { attestations: { l1: l1Approved, l2: l2Approved, l3: l3Approved } },
    });
    expect(withAll.column).toBe('done');
    expect(withAll.needsHuman).toBe(false);

    const humanOnly = deriveDisplayState({
      status: 'done',
      metadata: { attestations: { l3: l3Approved } },
    });
    expect(humanOnly.column).toBe('done');
    expect(humanOnly.needsHuman).toBe(false);
    expect(humanOnly.evidence.l2).toBe(false);
  });

  it('l2 rejected 不算达成；selfReview 标记透出', () => {
    const d = deriveDisplayState({
      status: 'done',
      metadata: {
        attestations: { l2: { ...l2Approved, verdict: 'rejected' as const, selfReview: true } },
      },
    });
    expect(d.evidence.l2).toBe(false);
    expect(d.evidence.selfReview).toBe(true);
    expect(d.column).toBe('in_review');
  });

  it('metadata 为 JSON 字符串时同样可派生', () => {
    const d = deriveDisplayState({
      status: 'done',
      metadata: JSON.stringify({ attestations: { l3: l3Approved } }),
    });
    expect(d.column).toBe('done');
  });

  it('merge queued/running 保持待验收并展示交付进度，不误报待人工', () => {
    for (const state of ['queued', 'running']) {
      const d = deriveDisplayState({
        status: 'in_review',
        metadata: { mergeIntent: { id: `merge-${state}`, state } },
      });
      expect(d.column).toBe('in_review');
      expect(d.delivery).toBe(`merge-${state}`);
      expect(d.needsHuman).toBe(false);
      expect(d.workFinished).toBe(false);
    }
  });

  it('blocked 的未合并失败不再显示 merge running', () => {
    const d = deriveDisplayState({
      status: 'blocked',
      metadata: { mergeIntent: { id: 'merge-1', state: 'running' } },
    });
    expect(d.delivery).toBeNull();
  });

  it('已合并但目标验证失败保留 merged-with-failed-verification', () => {
    const d = deriveDisplayState({
      status: 'blocked',
      metadata: {
        mergeReceipt: {
          id: 'merge-1',
          merged: true,
          mergeCommit: 'abc123',
          verification: { status: 'failed' },
        },
      },
    });
    expect(d.column).toBe('blocked');
    expect(d.delivery).toBe('merged-with-failed-verification');
  });

  it('目标验证 unavailable 等待人工 L3，确认后不再待人工', () => {
    const receipt = {
      id: 'merge-1',
      merged: true,
      mergeCommit: 'abc123',
      verification: { status: 'unavailable' },
    };
    const waiting = deriveDisplayState({ status: 'in_review', metadata: { mergeReceipt: receipt } });
    expect(waiting.delivery).toBe('verification-unavailable');
    expect(waiting.needsHuman).toBe(true);

    const confirmed = deriveDisplayState({
      status: 'done',
      metadata: { mergeReceipt: receipt, attestations: { l3: l3Approved } },
    });
    expect(confirmed.delivery).toBeNull();
    expect(confirmed.needsHuman).toBe(false);
    expect(confirmed.column).toBe('done');
  });

  it('未知状态兜底 active，不放大异常数据', () => {
    expect(deriveDisplayState({ status: 'whatever' }).column).toBe('active');
  });
});

// M2：typed 公开读模型输入（contract WorkUnit.approval/delivery 同形）——Web 消费方路径；
// typed 分区按分区独立优先：给定 approval 只遮蔽台账来源、给定 delivery 只遮蔽合并键来源，
// 未给定的分区回退 metadata 解析（两个分区都给定时 metadata 完全不参与）。
describe('deriveDisplayState（M2 typed 读模型）', () => {
  it('typed approval：done 缺 l3 → 回 in_review；l3 齐 → done（不经 metadata）', () => {
    const missing = deriveDisplayState({
      status: 'done',
      approval: { attestations: { l1: l1Approved, l2: l2Approved } },
    });
    expect(missing.column).toBe('in_review');
    expect(missing.needsHuman).toBe(true);
    expect(missing.hasAttestations).toBe(true);

    const full = deriveDisplayState({
      status: 'done',
      approval: { attestations: { l3: l3Approved } },
    });
    expect(full.column).toBe('done');
    expect(full.evidence.l3).toBe(true);
  });

  it('typed approval 无 attestations = 存量 legacy（done 原样透传）', () => {
    const d = deriveDisplayState({ status: 'done', approval: { selfReview: true } });
    expect(d.column).toBe('done');
    expect(d.hasAttestations).toBe(false);
    expect(d.needsHuman).toBe(false);
  });

  it('typed delivery：mergeIntent/mergeReceipt 驱动交付子状态（不经 metadata）', () => {
    const queued = deriveDisplayState({
      status: 'in_review',
      delivery: { mergeIntent: { state: 'queued' } },
    });
    expect(queued.delivery).toBe('merge-queued');
    expect(queued.needsHuman).toBe(false);

    const failed = deriveDisplayState({
      status: 'blocked',
      delivery: {
        mergeReceipt: { merged: true, verification: { status: 'failed' } },
      },
    });
    expect(failed.delivery).toBe('merged-with-failed-verification');
  });

  it('typed 分区优先于 metadata：approval 给定时 metadata 的台账被忽略', () => {
    const d = deriveDisplayState({
      status: 'done',
      approval: { attestations: { l3: l3Approved } },
      // 旧字段同帧在途：typed 分区权威，metadata 不参与派生
      metadata: { attestations: { l1: l1Approved } },
    });
    expect(d.column).toBe('done');
    expect(d.evidence).toEqual({ l1: false, l2: false, l3: true, selfReview: false });
  });

  it('未给 typed 分区时回退 metadata 解析（服务端内部快照旧调用方语义不变）', () => {
    const d = deriveDisplayState({
      status: 'done',
      metadata: { attestations: { l3: l3Approved } },
    });
    expect(d.column).toBe('done');
    const merge = deriveDisplayState({
      status: 'in_review',
      metadata: { mergeIntent: { id: 'm-1', state: 'running' } },
    });
    expect(merge.delivery).toBe('merge-running');
  });

  it('typed 分区按分区独立：只给 approval 时 delivery 仍回退 metadata 安全解析', () => {
    // 部分投影调用方只带 approval 分区：合并意图/回执不得随台账一起停解析
    const fromObject = deriveDisplayState({
      status: 'in_review',
      approval: { attestations: { l2: l2Approved } },
      metadata: { mergeIntent: { id: 'm-1', state: 'queued' } },
    });
    expect(fromObject.hasAttestations).toBe(true);
    expect(fromObject.delivery).toBe('merge-queued');
    expect(fromObject.needsHuman).toBe(false);

    // metadata 为 JSON 字符串（SSE 快照旧调用方形态）同样回退
    const fromString = deriveDisplayState({
      status: 'in_review',
      approval: { selfReview: true },
      metadata: JSON.stringify({ mergeReceipt: { id: 'r-1', merged: true, verification: { status: 'failed' } } }),
    });
    expect(fromString.delivery).toBe('merged-with-failed-verification');

    // approval 给定的部分仍权威：metadata 里的台账不回流
    const typedWins = deriveDisplayState({
      status: 'done',
      approval: { attestations: { l3: l3Approved } },
      metadata: { attestations: { l1: l1Approved }, mergeIntent: { id: 'm-2', state: 'running' } },
    });
    expect(typedWins.column).toBe('done');
    expect(typedWins.evidence).toEqual({ l1: false, l2: false, l3: true, selfReview: false });
  });

  it('typed 分区按分区独立：只给 delivery 时 approval 仍回退 metadata 安全解析', () => {
    const d = deriveDisplayState({
      status: 'done',
      delivery: { mergeIntent: { state: 'queued' } },
      metadata: { attestations: { l1: l1Approved } },
    });
    // delivery 来自 typed 分区；台账来自 metadata 回退 → done 缺 l3 回 in_review 列
    expect(d.delivery).toBeNull(); // in_review 才出 merge-queued
    expect(d.hasAttestations).toBe(true);
    expect(d.column).toBe('in_review');
    expect(d.needsHuman).toBe(true);

    const inReview = deriveDisplayState({
      status: 'in_review',
      delivery: { mergeIntent: { state: 'queued' } },
      metadata: JSON.stringify({ attestations: { l3: l3Approved } }),
    });
    expect(inReview.delivery).toBe('merge-queued');
    expect(inReview.evidence.l3).toBe(true);
  });

  it('typed 分区优先只遮蔽本分区：delivery typed 给定时 metadata 的合并键不再回退', () => {
    const d = deriveDisplayState({
      status: 'in_review',
      delivery: { mergeReceipt: { merged: true, verification: { status: 'unavailable' } } },
      metadata: { mergeIntent: { id: 'm-legacy', state: 'queued' } },
    });
    expect(d.delivery).toBe('verification-unavailable');
    expect(d.needsHuman).toBe(true);
  });
});
