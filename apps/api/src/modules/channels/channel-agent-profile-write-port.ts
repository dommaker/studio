/** Channels 创建初始角色所需的 caller-owned 写口；字段构造与查重仍归 ChannelService。 */
import type { AgentProfileData } from '../agents/index.js';

export interface ChannelAgentProfileWritePort {
  createProfile(data: AgentProfileData): Promise<void>;
}

let port: ChannelAgentProfileWritePort | null = null;
let loader: (() => Promise<void>) | null = null;

export function registerChannelAgentProfileWritePort(next: ChannelAgentProfileWritePort): void {
  port = next;
}

export function resetChannelAgentProfileWritePort(): void {
  port = null;
  loader = null;
}

export function registerChannelAgentProfileWritePortLoader(next: (() => Promise<void>) | null): void {
  loader = next;
}

export async function channelAgentProfileWritePort(): Promise<ChannelAgentProfileWritePort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('ChannelAgentProfileWritePort 未注册（bootstrap/agent-sinks 应完成装配）');
  return port;
}
