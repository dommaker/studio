/**
 * agents 模块公共出口（P2-c 立界，scripts/p2c-public-surface.mjs 生成）
 *
 * 跨模块只允许 import 本文件（模块根）；深路径 import 由 eslint local/no-deep-module-import 拦截。
 * 公共面 = 生成时实际被模块外消费的符号；新增跨模块消费时在此补导出。
 */
import type { AgentProfileData, ChannelData, RuntimeStateData } from '@dommaker/studio-shared';

export interface AgentProfileReadPort {
  get(id: string): Promise<AgentProfileData | null>;
  list(filter?: { status?: string }): Promise<AgentProfileData[]>;
}

export interface AgentStateReadPort {
  get(id: string): Promise<RuntimeStateData | null>;
  list(): Promise<RuntimeStateData[]>;
}

export interface AgentChannelWritePort {
  updateChannel(id: string, patch: Partial<ChannelData>): Promise<void>;
}

export interface AgentDirectoryMaintenancePort {
  sweepEmptyAgentDirs(): Promise<{ removed: number }>;
}

export { AgentInstanceService, INSTANCE_ALIVE_TIMEOUT_MS, summarizeRoleStates } from './agent-instance.service.js';
export { ensureStudioProfile } from './agent-profile.service.js';
export { backfillProfileProviders } from './default-provider.js';
export { registerDefaultTriggers } from './default-triggers.js';
export { getSystemExecutor, StudioRoleNotConfiguredError } from './system-executor.js';
export { isSystemRole, STUDIO_ROLE_NAME } from '../../core/system-role.js';
export { aggregateTreeTokens, sumTokensForWorkUnits } from './token-usage.service.js';
