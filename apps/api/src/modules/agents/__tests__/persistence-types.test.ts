import { describe, expect, it } from 'vitest';
import type { AgentProfileData, RuntimeStateData } from '../persistence-types.js';

describe('Agents persistence types', () => {
  it('保留 Profile/State canonical 落盘字段与 additive 可选字段', () => {
    const profile: AgentProfileData = {
      id: 'agent-1', name: 'Agent', description: null, channels: '[]', status: 'active',
      provider: 'claude', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      kind: 'user', acceptedTypes: ['implement'], skills: ['tdd'], tools: ['read'], constraints: { key: true },
    };
    const state: RuntimeStateData = {
      id: 'instance-1', roleId: profile.id, sessionId: null, status: 'idle', currentWorkUnitId: null,
      startedAt: '2026-01-01T00:00:00.000Z', terminatedAt: null, lastHeartbeat: null, metadata: null,
      pid: 123, lastError: null, lastErrorAt: null, updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(profile.kind).toBe('user');
    expect(state.roleId).toBe(profile.id);
  });
});
