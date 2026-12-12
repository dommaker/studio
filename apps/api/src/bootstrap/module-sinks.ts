// ── 模块 sink 装配 ──
// 依赖倒置：注册口在调用方模块，bootstrap 在首次业务调用前注入被调方实现。
// ARCH-02：WorkUnit 的 message/audit/project-read/verification/review 等跨域效果同走此口。
import { registerAuthAuditSink } from '../modules/auth/index.js';
import { registerAlertChannelPoster } from '../modules/notifications/index.js';
import { registerChannelCardPoster } from '../modules/review-proposal/index.js';
import { getAuditService, recordAgentDecision, registerAuditorProposalSourcePort } from '../modules/audit-logs/index.js';
import { registerTriggerDecisionSink } from '../modules/triggers/index.js';
import { registerTriageKnowledgePort } from '../modules/triage/index.js';
import { registerKnowledgeCuratorStorePort } from '../modules/agent-knowledge/index.js';
import { registerRoleMemoryTokenBudgetPort } from '../modules/role-memory/index.js';
import { registerSkillCardMetaSink } from '../modules/skills/index.js';
import { registerEvolutionChannelPoster } from '../modules/evolution/index.js';
import { getAuditorReviewAdapter } from '../modules/agent-auditor/index.js';
import { registerMcpPmoServicePort } from '../modules/mcp/index.js';
import { projectService, registerMonitorAlertSink } from '../modules/pmo/index.js';
import { dispatchMonitorAlerts } from '../modules/ops/index.js';
import { tokenBudgetGuardEnabled, resolveDailyTokenBudget, getDailyTokenUsage } from '../modules/agent-loop/index.js';
import { knowledgePorts, resolutionService, sharedStore, registerKnowledgeInsightPoster } from '../modules/knowledge/index.js';
import { getChannelMessageService, registerChannelPmoProjectReadPort } from '../modules/channels/index.js';
import { registerRequirementReadPort } from '../modules/requirements/index.js';
import { getRequirementStore } from '../core/store.js';
import { createRequirementReadAdapter } from './persistence-adapters.js';
import { registerWorkUnitSinks } from './workunit-sinks.js';
import { registerProjectReadSink } from './project-read-sinks.js';
import { registerAgentPersistencePorts } from './agent-sinks.js';
import { registerChannelPersistencePorts } from './channel-sinks.js';
import { registerWorkUnitPersistencePorts } from './workunit-persistence-sinks.js';

export function registerModuleSinks(): void {
  registerAuthAuditSink((entry) => getAuditService().log(entry));
  registerAlertChannelPoster((post) =>
    getChannelMessageService()
      .createAgentMessage(
        post.channelId,
        'Studio',
        post.content,
        post.atHuman ? { meta: { atHuman: true } } : undefined,
      )
      .then(() => undefined),
  );
  registerChannelCardPoster((post) =>
    getChannelMessageService()
      .createCardMessage(post.channelId, post.author, post.content, post.cardType, post.cardData)
      .then(() => undefined),
  );
  // M4 T1：triggers→audit-logs 决策埋点改装配期 DI（口子在 triggers/trigger-decision-sink.ts）
  registerTriggerDecisionSink((entry) => { recordAgentDecision(entry); });
  // M4 T2：triage→knowledge 出口缝装配（口子在 triage/triage-knowledge-port.ts）
  registerTriageKnowledgePort({
    recordPattern: (input) => knowledgePorts.produce.recordPattern(input),
    createResolution: (input) => knowledgePorts.resolve.createResolution(input),
    matchResolutions: (input) => resolutionService.matchResolutions(input).then(r => r.resolutions),
    verifyResolution: (id) => resolutionService.verifyResolution(id),
  });
  // M4 T3：agent-knowledge→knowledge store 出口缝装配（口子在 agent-knowledge/knowledge-store-port.ts）
  registerKnowledgeCuratorStorePort(sharedStore);
  // M4 T4：role-memory→agent-loop 预算出口缝装配（口子在 role-memory/token-budget-port.ts）
  registerRoleMemoryTokenBudgetPort({
    guardEnabled: () => tokenBudgetGuardEnabled(),
    resolveDailyBudget: () => resolveDailyTokenBudget(),
    getDailyUsage: (opts) => getDailyTokenUsage(opts),
  });
  // M4 T5：skills→channels 卡片 meta 出口缝装配（口子在 skills/card-meta-sink.ts）
  registerSkillCardMetaSink((post) =>
    getChannelMessageService().updateMessageMeta(post.messageId, post.meta, post.channelId),
  );
  // M4 T6：knowledge→channels insight 上报出口缝装配（口子在 knowledge/knowledge-insight-poster.ts）
  registerKnowledgeInsightPoster((post) =>
    getChannelMessageService()
      .createAgentMessage(post.channelId, post.author, post.content, post.meta ? { meta: post.meta } : undefined)
      .then(() => undefined),
  );
  // M4 T7：evolution→channels 升级材料回帖出口缝装配（口子在 evolution/upgrade-note-poster.ts）
  registerEvolutionChannelPoster((post) =>
    getChannelMessageService()
      .createAgentMessage(post.channelId, post.author, post.content)
      .then(() => undefined),
  );
  // M4 T8：audit-logs→agent-auditor 提案源出口缝装配（口子在 audit-logs/auditor-source-port.ts）
  registerAuditorProposalSourcePort({ ensureRegistered: () => { getAuditorReviewAdapter(); } });
  // M4 T9：channels→pmo 项目读出口缝装配（口子在 channels/pmo-project-read-port.ts；
  // 三处「默认 projectService」动态兜底的生产路径，删兜底前显式装配）
  registerChannelPmoProjectReadPort({
    get: (projectId) => projectService.get(projectId),
    findChoreProject: (channelId) => projectService.findChoreProject(channelId),
  });
  // M4 T10：mcp→pmo service 出口缝装配（口子在 mcp/pmo-service-port.ts；未注册 fail-fast）
  registerMcpPmoServicePort({
    create: (input) => projectService.create(input),
    list: (filter) => projectService.list(filter),
    get: (projectId) => projectService.get(projectId),
  });
  // M4 T11：pmo→ops 告警出口缝装配（口子在 pmo/monitor-alert-sink.ts；跨模块 SCC 清零最后一刀）
  registerMonitorAlertSink((alerts) => { dispatchMonitorAlerts(alerts); });
  registerProjectReadSink();
  registerWorkUnitPersistencePorts();
  registerRequirementReadPort(createRequirementReadAdapter(getRequirementStore()));
  registerAgentPersistencePorts();
  registerChannelPersistencePorts();
  registerWorkUnitSinks();
}
