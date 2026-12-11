import { describe, it, expect, vi } from 'vitest';
import { createKnowledgePorts, type KnowledgeServiceFacade } from '../knowledge-ports.js';
import { INJECT_TOKEN_BUDGET, KNOWLEDGE_QUERY_GUIDANCE } from '../knowledge-consume.js';
import { ENTRY_TYPE_MAP } from '../knowledge-types.js';

function stubFacade(overrides: Partial<KnowledgeServiceFacade> = {}): KnowledgeServiceFacade {
  return {
    extractFromExecution: vi.fn().mockResolvedValue(undefined),
    extractFromConversation: vi.fn().mockResolvedValue(undefined),
    recordPattern: vi.fn().mockResolvedValue(undefined),
    recordIncident: vi.fn().mockResolvedValue(undefined),
    recordTrend: vi.fn().mockResolvedValue(undefined),
    recordAnalystAccuracy: vi.fn().mockResolvedValue(undefined),
    injectContext: vi.fn().mockResolvedValue({ text: '', sources: [], usage: { injectedTokens: 0, trimmedTokens: 0 } }),
    search: vi.fn().mockResolvedValue([]),
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockResolvedValue(undefined),
    update: vi.fn(),
    delete: vi.fn().mockResolvedValue(false),
    recordConsumption: vi.fn(),
    recordOutcome: vi.fn().mockResolvedValue(undefined),
    recordSkillExecution: vi.fn().mockResolvedValue(undefined),
    promote: vi.fn().mockResolvedValue(undefined),
    demote: vi.fn().mockResolvedValue(undefined),
    decay: vi.fn().mockResolvedValue(undefined),
    merge: vi.fn().mockResolvedValue(undefined),
    graduateConstraint: vi.fn().mockResolvedValue(undefined),
    createResolution: vi.fn().mockResolvedValue(undefined),
    getFlywheelMetrics: vi.fn().mockResolvedValue({}),
    getHealthReport: vi.fn().mockResolvedValue({}),
    getAuditReport: vi.fn().mockResolvedValue({}),
    getAnalystAccuracy: vi.fn().mockResolvedValue({}),
    getStats: vi.fn().mockReturnValue({}),
    ...overrides,
  } as unknown as KnowledgeServiceFacade;
}

describe('M4 Knowledge 六能力窄端口行为契约（替代行数/prototype 钉线）', () => {
  it('createKnowledgePorts 将六个能力口委托给同一实现，调用参数与返回值透传', async () => {
    const entry = { id: 'e1', type: 'guideline', title: 'T', content: 'C', maturity: 'draft' };
    const facade = stubFacade({
      get: vi.fn().mockResolvedValue(entry),
      search: vi.fn().mockResolvedValue([entry]),
      getStats: vi.fn().mockReturnValue({ total: 1 }),
    });
    const ports = createKnowledgePorts(facade);

    await ports.produce.recordPattern({ pattern: 'p', solution: 's', tags: [] });
    expect(facade.recordPattern).toHaveBeenCalledWith({ pattern: 'p', solution: 's', tags: [] });

    expect(await ports.consume.get('e1')).toBe(entry);
    expect(await ports.consume.search('T', { limit: 3 })).toEqual([entry]);
    expect(facade.search).toHaveBeenCalledWith('T', { limit: 3 });

    ports.track.recordConsumption(['e1'], 'wu-1');
    expect(facade.recordConsumption).toHaveBeenCalledWith(['e1'], 'wu-1');
    await ports.track.recordOutcome({ workUnitId: 'wu-1', success: true, final: true });
    expect(facade.recordOutcome).toHaveBeenCalledOnce();

    await ports.lifecycle.promote('e1');
    expect(facade.promote).toHaveBeenCalledWith('e1');

    await ports.resolve.createResolution({ title: 'err', fix: 'fix' } as never);
    expect(facade.createResolution).toHaveBeenCalledOnce();

    expect(ports.measure.getStats()).toEqual({ total: 1 });
  });

  it('注入预算与引导常量及类型映射保持稳定值契约', () => {
    expect(INJECT_TOKEN_BUDGET).toBe(927);
    expect(KNOWLEDGE_QUERY_GUIDANCE).toContain('Grep');
    expect(ENTRY_TYPE_MAP).toMatchObject({ pattern: 'guideline', failure: 'pitfall' });
  });
});
