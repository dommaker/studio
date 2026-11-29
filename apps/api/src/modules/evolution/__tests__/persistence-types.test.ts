import { describe, expect, it } from 'vitest';
import {
  formatEvolutionId,
  type EvolutionMetricSnapshot,
  type EvolutionObservation,
  type EvolutionProposalData,
  type EvolutionProposalStatus,
  type EvolutionTargetType,
} from '../persistence-types.js';

describe('evolution persistence types', () => {
  it('canonical formatter pads EP ids to at least four digits', () => {
    expect(formatEvolutionId(7)).toBe('EP-0007');
    expect(formatEvolutionId(12345)).toBe('EP-12345');
  });

  it('保留 Evolution 持久化状态、目标与观察记录形状', () => {
    const targetType: EvolutionTargetType = 'role-preset';
    const status: EvolutionProposalStatus = 'applied';
    const beforeMetrics: EvolutionMetricSnapshot = { sampleCount: 4, failureCount: 1, failureRate: 0.25 };
    const observation: EvolutionObservation = {
      targetPath: '/repo/.agents/roles/developer.yaml',
      backupPath: null,
      targetRevision: 'rev-1',
      beforeContentHash: null,
      afterContentHash: 'after-hash',
      startedAt: '2026-11-29T00:00:00.000Z',
      endsAt: '2026-11-30T00:00:00.000Z',
      windowHours: 24,
      beforeMetrics,
    };
    const proposal: EvolutionProposalData = {
      id: 'EP-0001',
      seq: 1,
      targetType,
      targetId: 'developer',
      action: 'amend',
      currentText: '旧 persona',
      proposedText: '新 persona',
      rationale: '测试',
      evidence: { windowHours: 24, eventCounts: { failures: 1 } },
      status,
      source: 'test',
      createdAt: '2026-11-29T00:00:00.000Z',
      observation,
    };

    expect(proposal.observation?.beforeMetrics).toEqual(beforeMetrics);
    expect(proposal.status).toBe('applied');
  });
});
