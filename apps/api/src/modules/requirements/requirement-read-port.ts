/**
 * Requirements provider-owned 窄读口；实现由 bootstrap 装配。
 * 非 owner 消费方不得直接获取 RequirementStore。
 */
import type { RequirementWithProject } from './requirement.service.js';

export interface RequirementReadPort {
  list(): Promise<RequirementWithProject[]>;
}

let port: RequirementReadPort | null = null;
type RequirementReadPortLoader = () => Promise<void>;
let loader: RequirementReadPortLoader | null = null;

export function registerRequirementReadPort(next: RequirementReadPort): void {
  port = next;
}

/** 测试专用轻量组合加载；生产不注册 loader，组合根缺失必须 fail-fast。 */
export function registerRequirementReadPortLoader(next: RequirementReadPortLoader | null): void {
  loader = next;
}

export function resetRequirementReadPort(): void {
  port = null;
  loader = null;
}

export async function requirementReadPort(): Promise<RequirementReadPort> {
  if (!port && loader) await loader();
  if (!port) throw new Error('RequirementReadPort 未注册（bootstrap/module-sinks 应完成装配）');
  return port;
}
