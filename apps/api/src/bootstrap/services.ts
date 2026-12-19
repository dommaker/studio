// ── 核心服务启动（监控/审计/rollup/巡检/进化调度）──
// P2-a：自 apps/api/src/index.ts 拆出。调用顺序与原 index.ts 逐行一致：
// monitor → auditor → RequirementRollup → PmoProgressRollup → OpsService → WorkUnitLegacyMigration → WorkUnitMergeRecovery → ExternalReplyRecovery → EvolutionScheduler。
// #686：表驱动 + runSoftSteps 单循环，「失败只 log 不拒启」纪律固化在 soft-steps.ts
// （monitor/auditor 两个裸 start 一并纳入软启动纪律）；新增服务 = CORE_SERVICES 加一行。
import { startEvolutionScheduler } from '../modules/knowledge/index.js';
import { getMonitorService } from '../modules/ops/index.js';
import { getAuditorService } from '../modules/agent-auditor/index.js';
import { runSoftSteps, type SoftStep } from './soft-steps.js';
import { reportCapabilityStatus, type CapabilityName } from './readiness.js';

const STANDBY_CAPABILITIES: readonly CapabilityName[] = ['notifications', 'audit', 'delivery', 'evolution'];

// CORE_SERVICES 全部会写运行态、改共享文件或产生外部副作用（监控巡检/TTL/GC/告警、
// 日审自动应用、REQ/PMO 投影回写、进程看门狗重启、旧单迁移、merge/外部回复恢复、进化调度）；
// standby 单活动控制面写者纪律下一律不启动，能力记 standby。
const CORE_SERVICES: readonly SoftStep[] = [
  { name: 'Monitor', capability: 'notifications', run: () => getMonitorService().start() },
  { name: 'Auditor', capability: 'audit', run: () => getAuditorService().start() },
  {
    // REQ 需求编号体系（vision §5.3）：WorkUnit 终态 → Requirement done 状态汇总
    name: 'RequirementRollup',
    run: async () => (await import('../modules/requirements/index.js')).initRequirementRollup(),
  },
  {
    // B3a 工程归属链（决策 D2）：WorkUnit 状态 → PMO 项目进度回写
    name: 'PmoProgressRollup',
    run: async () => (await import('../modules/pmo/index.js')).initPmoProgressRollup(),
  },
  {
    name: 'OpsService',
    run: async () => (await import('../modules/ops/index.js')).createOpsService().start(),
  },
  {
    name: 'WorkUnitLegacyMigration',
    run: async () => {
      const { getStore } = await import('../core/store.js');
      const { migrateLegacyWorkUnits } = await import('../modules/workunit/index.js');
      await migrateLegacyWorkUnits(getStore());
    },
  },
  {
    name: 'WorkUnitMergeRecovery',
    capability: 'delivery',
    run: async () => {
      const { getStore } = await import('../core/store.js');
      const { WorkUnitService, recoverWorktreeMerges } = await import('../modules/workunit/index.js');
      const fileStore = getStore();
      await recoverWorktreeMerges(new WorkUnitService(fileStore), fileStore);
    },
  },
  {
    name: 'ExternalReplyRecovery',
    capability: 'delivery',
    run: async () => {
      const { getStore } = await import('../core/store.js');
      const { recoverExternalReplies } = await import('../modules/channels/index.js');
      await recoverExternalReplies(getStore());
    },
  },
  { name: 'EvolutionScheduler', capability: 'evolution', run: () => startEvolutionScheduler() },
];

export async function startCoreServices(options?: { standby?: boolean }): Promise<void> {
  if (options?.standby) {
    for (const capability of STANDBY_CAPABILITIES) {
      reportCapabilityStatus(capability, 'standby');
    }
    return;
  }
  await runSoftSteps(CORE_SERVICES);
}
