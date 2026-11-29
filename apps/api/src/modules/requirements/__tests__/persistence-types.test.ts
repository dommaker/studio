import { describe, expect, it } from 'vitest';
import { formatRequirementId, type RequirementData } from '../persistence-types.js';

describe('requirements persistence types', () => {
  it('canonical formatter pads REQ ids to at least four digits', () => {
    expect(formatRequirementId(7)).toBe('REQ-0007');
    expect(formatRequirementId(12345)).toBe('REQ-12345');
  });

  it('RequirementData 保持持久化字段，不吸收业务扩展 projectId', () => {
    const requirement: RequirementData = {
      id: 'REQ-0001',
      seq: 1,
      title: '需求',
      status: 'open',
      createdAt: '2026-11-29T00:00:00.000Z',
      createdBy: 'test',
    };
    expect(requirement).not.toHaveProperty('projectId');
  });
});
