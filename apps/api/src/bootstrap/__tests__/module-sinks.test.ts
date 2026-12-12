/**
 * bootstrap/module-sinks（Phase 5 SCC 第一刀）— 装配期 sink 注入测试
 *
 * 覆盖：
 * - registerModuleSinks 把被调方实现注进各调用方注册口（依赖倒置：口子在调用方模块）
 * - 注入的闭包真实委托到被调方服务（audit-logs AuditService.log /
 *   channels ChannelMessageService.createAgentMessage）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  mockRegisterAuthAuditSink,
  mockRegisterAlertChannelPoster,
  mockRegisterChannelCardPoster,
  mockRegisterRequirementReadPort,
  mockRegisterTriggerDecisionSink,
  mockRegisterTriageKnowledgePort,
  mockRegisterKnowledgeCuratorStorePort,
  mockRegisterRoleMemoryTokenBudgetPort,
  mockRegisterSkillCardMetaSink,
  mockRegisterKnowledgeInsightPoster,
  mockRegisterEvolutionChannelPoster,
  mockRegisterAuditorProposalSourcePort,
  mockRegisterChannelPmoProjectReadPort,
  mockRegisterMcpPmoServicePort,
  mockRegisterMonitorAlertSink,
  mockRegisterWorkUnitPorts,
  mockAuditLog,
  mockRecordAgentDecision,
  mockKnowledgeRecordPattern,
  mockKnowledgeCreateResolution,
  mockMatchResolutions,
  mockVerifyResolution,
  mockSharedStoreList,
  mockSharedStoreGet,
  mockSharedStoreUpdate,
  mockCreateAgentMessage,
  mockCreateCardMessage,
  mockChannelUpdateMessageMeta,
  mockOpsDispatchMonitorAlerts,
  mockResolvePmoId,
  mockSelectProjectSnapshots,
  mockRunVerification,
  mockDispatchReview,
} = vi.hoisted(() => ({
  mockRegisterAuthAuditSink: vi.fn(),
  mockRegisterAlertChannelPoster: vi.fn(),
  mockRegisterChannelCardPoster: vi.fn(),
  mockRegisterRequirementReadPort: vi.fn(),
  mockRegisterTriggerDecisionSink: vi.fn(),
  mockRegisterTriageKnowledgePort: vi.fn(),
  mockRegisterKnowledgeCuratorStorePort: vi.fn(),
  mockRegisterRoleMemoryTokenBudgetPort: vi.fn(),
  mockRegisterSkillCardMetaSink: vi.fn(),
  mockRegisterKnowledgeInsightPoster: vi.fn(),
  mockRegisterEvolutionChannelPoster: vi.fn(),
  mockRegisterAuditorProposalSourcePort: vi.fn(),
  mockRegisterChannelPmoProjectReadPort: vi.fn(),
  mockRegisterMcpPmoServicePort: vi.fn(),
  mockRegisterMonitorAlertSink: vi.fn(),
  mockRegisterWorkUnitPorts: vi.fn(),
  mockAuditLog: vi.fn(),
  mockRecordAgentDecision: vi.fn(),
  mockKnowledgeRecordPattern: vi.fn(),
  mockKnowledgeCreateResolution: vi.fn(),
  mockMatchResolutions: vi.fn(),
  mockVerifyResolution: vi.fn(),
  mockSharedStoreList: vi.fn(),
  mockSharedStoreGet: vi.fn(),
  mockSharedStoreUpdate: vi.fn(),
  mockCreateAgentMessage: vi.fn(),
  mockCreateCardMessage: vi.fn(),
  mockChannelUpdateMessageMeta: vi.fn(),
  mockOpsDispatchMonitorAlerts: vi.fn(),
  mockResolvePmoId: vi.fn(),
  mockSelectProjectSnapshots: vi.fn(),
  mockRunVerification: vi.fn(),
  mockDispatchReview: vi.fn(),
}));

vi.mock('../../modules/auth/index.js', () => ({
  registerAuthAuditSink: mockRegisterAuthAuditSink,
}));

vi.mock('../../modules/notifications/index.js', () => ({
  registerAlertChannelPoster: mockRegisterAlertChannelPoster,
}));

vi.mock('../../modules/review-proposal/index.js', () => ({
  registerChannelCardPoster: mockRegisterChannelCardPoster,
}));

vi.mock('../../modules/workunit/index.js', () => ({
  registerWorkUnitPorts: mockRegisterWorkUnitPorts,
}));
const mockRegisterWorkUnitSinks = vi.hoisted(() => vi.fn());
vi.mock('../workunit-sinks.js', () => ({ registerWorkUnitSinks: mockRegisterWorkUnitSinks }));
const mockRegisterProjectReadSink = vi.hoisted(() => vi.fn());
vi.mock('../project-read-sinks.js', () => ({ registerProjectReadSink: mockRegisterProjectReadSink }));
const mockRegisterAgentPersistencePorts = vi.hoisted(() => vi.fn());
vi.mock('../agent-sinks.js', () => ({ registerAgentPersistencePorts: mockRegisterAgentPersistencePorts }));
const mockRegisterChannelPersistencePorts = vi.hoisted(() => vi.fn());
vi.mock('../channel-sinks.js', () => ({ registerChannelPersistencePorts: mockRegisterChannelPersistencePorts }));
const mockRegisterWorkUnitPersistencePorts = vi.hoisted(() => vi.fn());
vi.mock('../workunit-persistence-sinks.js', () => ({ registerWorkUnitPersistencePorts: mockRegisterWorkUnitPersistencePorts }));
const mockRequirementList = vi.hoisted(() => vi.fn());
vi.mock('../../core/store.js', () => ({
  getRequirementStore: () => ({ list: mockRequirementList }),
}));

vi.mock('../../modules/audit-logs/index.js', () => ({
  getAuditService: () => ({ log: mockAuditLog }),
  recordAgentDecision: mockRecordAgentDecision,
  registerAuditorProposalSourcePort: mockRegisterAuditorProposalSourcePort,
}));

vi.mock('../../modules/triggers/index.js', () => ({
  registerTriggerDecisionSink: mockRegisterTriggerDecisionSink,
}));

vi.mock('../../modules/triage/index.js', () => ({
  registerTriageKnowledgePort: mockRegisterTriageKnowledgePort,
}));

vi.mock('../../modules/agent-knowledge/index.js', () => ({
  registerKnowledgeCuratorStorePort: mockRegisterKnowledgeCuratorStorePort,
}));

vi.mock('../../modules/role-memory/index.js', () => ({
  registerRoleMemoryTokenBudgetPort: mockRegisterRoleMemoryTokenBudgetPort,
}));

vi.mock('../../modules/channels/index.js', () => ({
  ChannelMessageService: function ChannelMessageService() {
    return {
      createAgentMessage: mockCreateAgentMessage,
      createHumanMessage: vi.fn(),
      updateMessage: vi.fn(),
      listByWorkUnitId: vi.fn(),
      linkWorkUnit: vi.fn(),
    };
  },
  getChannelMessageService: () => ({ createAgentMessage: mockCreateAgentMessage, createCardMessage: mockCreateCardMessage, updateMessageMeta: mockChannelUpdateMessageMeta }),
  registerChannelPmoProjectReadPort: mockRegisterChannelPmoProjectReadPort,
  resolveOrNotice: vi.fn(),
}));

vi.mock('../../modules/skills/index.js', () => ({
  registerSkillCardMetaSink: mockRegisterSkillCardMetaSink,
}));

vi.mock('../../modules/evolution/index.js', () => ({
  registerEvolutionChannelPoster: mockRegisterEvolutionChannelPoster,
}));

vi.mock('../../modules/agent-auditor/index.js', () => ({
  getAuditorReviewAdapter: vi.fn(),
}));

vi.mock('../../modules/mcp/index.js', () => ({
  registerMcpPmoServicePort: mockRegisterMcpPmoServicePort,
}));

vi.mock('../../modules/ops/index.js', () => ({
  dispatchMonitorAlerts: mockOpsDispatchMonitorAlerts,
}));

vi.mock('../../modules/knowledge/index.js', () => ({
  registerKnowledgeInsightPoster: mockRegisterKnowledgeInsightPoster,
  knowledgePorts: {
    produce: { recordPattern: mockKnowledgeRecordPattern },
    resolve: { createResolution: mockKnowledgeCreateResolution },
  },
  resolutionService: {
    matchResolutions: mockMatchResolutions,
    verifyResolution: mockVerifyResolution,
  },
  sharedStore: { list: mockSharedStoreList, get: mockSharedStoreGet, update: mockSharedStoreUpdate },
}));

vi.mock('../../modules/requirements/index.js', () => ({
  RequirementService: vi.fn(),
  registerRequirementReadPort: mockRegisterRequirementReadPort,
  resolvePmoProjectIdForWU: mockResolvePmoId,
}));

vi.mock('../../modules/pmo/index.js', () => ({
  applyPlanDirection: vi.fn(), applyPlanRuling: vi.fn(),
  PlanDirectionError: class PlanDirectionError extends Error {},
  PlanRulingError: class PlanRulingError extends Error {},
  projectService: {
    create: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    findChoreProject: vi.fn(),
  },
  registerMonitorAlertSink: mockRegisterMonitorAlertSink,
  selectProjectSnapshots: mockSelectProjectSnapshots,
  validateDirectionPick: vi.fn(), validateRulingItems: vi.fn(),
}));

vi.mock('../../modules/agent-loop/index.js', () => ({
  getReviewDispatcher: () => ({ dispatchReviewNow: mockDispatchReview }),
  tokenBudgetGuardEnabled: vi.fn(() => false),
  resolveDailyTokenBudget: vi.fn(() => 0),
  getDailyTokenUsage: vi.fn(async () => ({ usedTokens: 0 })),
}));
vi.mock('../../modules/agents/index.js', () => ({
  aggregateTreeTokens: vi.fn(), getSystemExecutor: vi.fn(),
}));
vi.mock('../../core/wu-verification.js', () => ({
  CODE_WORKTREE_TYPES: new Set(['task']),
  resolveVerifyCommands: vi.fn(),
  runWuVerification: mockRunVerification,
}));

import { registerModuleSinks } from '../module-sinks.js';

beforeEach(() => {
  vi.clearAllMocks();
  registerModuleSinks();
});

describe('bootstrap/module-sinks 装配', () => {
  it('auth 审计 sink：注入闭包委托 AuditService.log', async () => {
    expect(mockRegisterAuthAuditSink).toHaveBeenCalledTimes(1);
    const sink = mockRegisterAuthAuditSink.mock.calls[0][0];
    mockAuditLog.mockResolvedValue({ id: 'log-1' });

    await expect(sink({ action: 'login', resource: 'session', status: 'success' })).resolves.toEqual({ id: 'log-1' });
    expect(mockAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'login' }));
  });

  it('notifications 告警频道 poster：注入闭包委托 createAgentMessage（atHuman 映射 meta.atHuman）', async () => {
    expect(mockRegisterAlertChannelPoster).toHaveBeenCalledTimes(1);
    const poster = mockRegisterAlertChannelPoster.mock.calls[0][0];
    mockCreateAgentMessage.mockResolvedValue({ id: 'msg-1' });

    await poster({ channelId: 'ch-1', content: 'body', atHuman: true });
    expect(mockCreateAgentMessage).toHaveBeenCalledWith('ch-1', 'Studio', 'body', { meta: { atHuman: true } });

    await poster({ channelId: 'ch-1', content: 'body', atHuman: false });
    expect(mockCreateAgentMessage).toHaveBeenLastCalledWith('ch-1', 'Studio', 'body', undefined);
  });

  it('review-proposal 卡 poster：注入闭包委托 createCardMessage（参数原样透传）', async () => {
    expect(mockRegisterChannelCardPoster).toHaveBeenCalledTimes(1);
    const poster = mockRegisterChannelCardPoster.mock.calls[0][0];
    mockCreateCardMessage.mockResolvedValue({ id: 'msg-2' });

    await poster({ channelId: 'ch-sys', author: 'KK', content: 'md', cardType: 'distill_proposal', cardData: { proposalId: 'p-1' } });
    expect(mockCreateCardMessage).toHaveBeenCalledWith('ch-sys', 'KK', 'md', 'distill_proposal', { proposalId: 'p-1' });
  });

  it('M4 T1 triggers 决策 sink：注入闭包委托 audit-logs recordAgentDecision（fire-and-forget）', () => {
    expect(mockRegisterTriggerDecisionSink).toHaveBeenCalledTimes(1);
    const sink = mockRegisterTriggerDecisionSink.mock.calls[0][0];

    sink({ action: 'create', resource: 'trigger', resourceId: 'trig-1', requestId: 'trace-1' });
    expect(mockRecordAgentDecision).toHaveBeenCalledWith(expect.objectContaining({
      action: 'create', resource: 'trigger', resourceId: 'trig-1', requestId: 'trace-1',
    }));
  });

  it('M4 T2 triage 知识 port：注入实现委托 knowledgePorts（produce/resolve）与 resolutionService', async () => {
    expect(mockRegisterTriageKnowledgePort).toHaveBeenCalledTimes(1);
    const port = mockRegisterTriageKnowledgePort.mock.calls[0][0];

    await port.recordPattern({ type: 'fix', title: 'T', content: 'C', tags: ['triage'] });
    expect(mockKnowledgeRecordPattern).toHaveBeenCalledWith({ type: 'fix', title: 'T', content: 'C', tags: ['triage'] });

    await port.createResolution({
      pattern: 'p', errorClass: 'triage_fix', layer: 'project', title: 'T', fix: 'F', tags: ['triage'],
    });
    expect(mockKnowledgeCreateResolution).toHaveBeenCalledWith({
      pattern: 'p', errorClass: 'triage_fix', layer: 'project', title: 'T', fix: 'F', tags: ['triage'],
    });

    mockMatchResolutions.mockResolvedValue({ matched: true, resolutions: [{ id: 'res-1' }] });
    await expect(port.matchResolutions({ errorMessage: 'boom' })).resolves.toEqual([{ id: 'res-1' }]);
    expect(mockMatchResolutions).toHaveBeenCalledWith({ errorMessage: 'boom' });

    await port.verifyResolution('res-1');
    expect(mockVerifyResolution).toHaveBeenCalledWith('res-1');
  });

  it('M4 T3 agent-knowledge 知识库 store port：注入闭包原样委托 knowledge sharedStore', () => {
    expect(mockRegisterKnowledgeCuratorStorePort).toHaveBeenCalledTimes(1);
    const injected = mockRegisterKnowledgeCuratorStorePort.mock.calls[0][0];

    // 三个方法各自独立 mock：错接（list 接到 get 等）会撞在 toBe 身份断言上
    expect(injected.list).toBe(mockSharedStoreList);
    expect(injected.get).toBe(mockSharedStoreGet);
    expect(injected.update).toBe(mockSharedStoreUpdate);
  });

  it('M4 T4 role-memory 预算 port：注入实现委托 agent-loop daily-token-budget 三函数', async () => {
    expect(mockRegisterRoleMemoryTokenBudgetPort).toHaveBeenCalledTimes(1);
    const port = mockRegisterRoleMemoryTokenBudgetPort.mock.calls[0][0];

    expect(port.guardEnabled()).toBe(false);
    expect(port.resolveDailyBudget()).toBe(0);
    await expect(port.getDailyUsage({ eventsFile: '/tmp/e.jsonl' })).resolves.toEqual({ usedTokens: 0 });
  });

  it('M4 T5 skills 卡片 meta sink：注入闭包委托 channels updateMessageMeta（参数原样透传）', async () => {
    expect(mockRegisterSkillCardMetaSink).toHaveBeenCalledTimes(1);
    const sink = mockRegisterSkillCardMetaSink.mock.calls[0][0];
    mockChannelUpdateMessageMeta.mockResolvedValue({ id: 'msg-1' });

    await sink({ messageId: 'msg-9', meta: { status: 'deprecated' }, channelId: 'ch-9' });
    expect(mockChannelUpdateMessageMeta).toHaveBeenCalledWith('msg-9', { status: 'deprecated' }, 'ch-9');
  });

  it('M4 T6 knowledge insight poster：注入闭包委托 channels createAgentMessage（meta 原样透传）', async () => {
    expect(mockRegisterKnowledgeInsightPoster).toHaveBeenCalledTimes(1);
    const poster = mockRegisterKnowledgeInsightPoster.mock.calls[0][0];
    mockCreateAgentMessage.mockResolvedValue({ id: 'msg-3' });

    await poster({ channelId: 'ch-sys', author: 'PatternMiner', content: 'c', meta: { cardType: 'pattern_insight' } });
    expect(mockCreateAgentMessage).toHaveBeenCalledWith('ch-sys', 'PatternMiner', 'c', { meta: { cardType: 'pattern_insight' } });
  });

  it('M4 T7 evolution 频道回帖 poster：注入闭包委托 channels createAgentMessage（三参透传）', async () => {
    expect(mockRegisterEvolutionChannelPoster).toHaveBeenCalledTimes(1);
    const poster = mockRegisterEvolutionChannelPoster.mock.calls[0][0];
    mockCreateAgentMessage.mockResolvedValue({ id: 'msg-4' });

    await poster({ channelId: 'ch-sys', author: 'Evolution', content: 'c' });
    expect(mockCreateAgentMessage).toHaveBeenCalledWith('ch-sys', 'Evolution', 'c');
  });

  it('M4 T8 audit-logs auditor 提案源 port：注入实现委托 agent-auditor getAuditorReviewAdapter', async () => {
    expect(mockRegisterAuditorProposalSourcePort).toHaveBeenCalledTimes(1);
    const port = mockRegisterAuditorProposalSourcePort.mock.calls[0][0];
    const { getAuditorReviewAdapter } = await import('../../modules/agent-auditor/index.js');

    port.ensureRegistered();
    expect(getAuditorReviewAdapter).toHaveBeenCalled();
  });

  it('M4 T9 channels PMO 项目读口：注入实现委托 pmo projectService.get/findChoreProject', async () => {
    expect(mockRegisterChannelPmoProjectReadPort).toHaveBeenCalledTimes(1);
    const port = mockRegisterChannelPmoProjectReadPort.mock.calls[0][0];
    const { projectService } = await import('../../modules/pmo/index.js');

    await port.get('PMO-1');
    expect(projectService.get).toHaveBeenCalledWith('PMO-1');
    await port.findChoreProject('ch-1');
    expect(projectService.findChoreProject).toHaveBeenCalledWith('ch-1');
  });

  it('M4 T10 mcp PMO service port：注入实现委托 pmo projectService create/list/get', async () => {
    expect(mockRegisterMcpPmoServicePort).toHaveBeenCalledTimes(1);
    const port = mockRegisterMcpPmoServicePort.mock.calls[0][0];
    const { projectService } = await import('../../modules/pmo/index.js');

    await port.create({ title: 'T' });
    expect(projectService.create).toHaveBeenCalledWith({ title: 'T' });
    await port.list({ status: undefined, limit: 50 });
    expect(projectService.list).toHaveBeenCalledWith({ status: undefined, limit: 50 });
    await port.get('PMO-1');
    expect(projectService.get).toHaveBeenCalledWith('PMO-1');
  });

  it('M4 T11 pmo 告警 sink：注入闭包委托 ops dispatchMonitorAlerts（载荷原样透传）', () => {
    expect(mockRegisterMonitorAlertSink).toHaveBeenCalledTimes(1);
    const sink = mockRegisterMonitorAlertSink.mock.calls[0][0];
    const alerts = [{ source: 'analysis_confirm', level: 'warning', relatedTaskIds: ['wu-1'], message: 'm' }];

    sink(alerts);
    expect(mockOpsDispatchMonitorAlerts).toHaveBeenCalledWith(alerts);
  });

  it('ARCH-02/04 与 RequirementReadPort 跨域读口完成装配', async () => {
    expect(mockRegisterProjectReadSink).toHaveBeenCalledTimes(1);
    expect(mockRegisterWorkUnitSinks).toHaveBeenCalledTimes(1);
    expect(mockRegisterWorkUnitPersistencePorts).toHaveBeenCalledTimes(1);
    expect(mockRegisterWorkUnitPersistencePorts.mock.invocationCallOrder[0])
      .toBeLessThan(mockRegisterWorkUnitSinks.mock.invocationCallOrder[0]);
    expect(mockRegisterRequirementReadPort).toHaveBeenCalledTimes(1);
    expect(mockRegisterAgentPersistencePorts).toHaveBeenCalledTimes(1);
    expect(mockRegisterChannelPersistencePorts).toHaveBeenCalledTimes(1);
    expect(mockRegisterChannelPersistencePorts.mock.invocationCallOrder[0])
      .toBeGreaterThan(mockRegisterAgentPersistencePorts.mock.invocationCallOrder[0]);
    const requirementRead = mockRegisterRequirementReadPort.mock.calls[0][0];
    mockRequirementList.mockResolvedValue([{ id: 'REQ-0001' }]);
    await expect(requirementRead.list()).resolves.toEqual([{ id: 'REQ-0001' }]);
    expect(mockRequirementList).toHaveBeenCalledOnce();
  });
});
