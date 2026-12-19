/**
 * Requirements provider-owned 窄读口；实现由 bootstrap 装配。
 * 非 owner 消费方不得直接获取 RequirementStore。
 */
import type { RequirementWithProject } from './requirement.service.js';

export interface RequirementReadPort {
  list(): Promise<RequirementWithProject[]>;
}

let port: RequirementReadPort | null = null;

export function registerRequirementReadPort(next: RequirementReadPort): void {
  port = next;
}

export function resetRequirementReadPort(): void {
  port = null;
}

export async function requirementReadPort(): Promise<RequirementReadPort> {
  if (!port) throw new Error('RequirementReadPort 未注册（bootstrap/module-sinks 应完成装配）');
  return port;
}
