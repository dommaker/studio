/**
 * mcp→pmo 出口缝（M4 T10，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 mcp→pmo 模块边。
 *
 * 依赖倒置：McpPmoServicePort 接口与注册口在调用方（mcp 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）注入 pmo 的 projectService 三方法；
 * mcp 不再 import pmo（pmo.tools 三个 handler 原函数内动态 import 随之退役）。
 *
 * 未注册语义：throw（fail-fast）——tool handler 是交互面，错误必须显式返回给调用方，
 * 与原来动态 import 失败即抛的口径一致，绝不静默成空结果。
 */
import { logger } from '@dommaker/studio-shared/node';

/** createProject / listProjects / getProjectStatus 三 tool 消费的 projectService 窄口 */
export interface McpPmoServicePort {
  create(input: { title: string; description?: string; requirement?: string }): Promise<{ id: string; pmoNumber?: string }>;
  list(filter: { status?: string; limit: number }): Promise<unknown[]>;
  get(projectId: string): Promise<unknown>;
}

let port: McpPmoServicePort | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerMcpPmoServicePort(next: McpPmoServicePort | null): void {
  port = next;
  warned = false;
}

/** pmo.tools handler 调用入口；未注册 → warn 一次 + throw（fail-fast） */
export function mcpPmoServicePort(): McpPmoServicePort {
  if (!port) {
    if (!warned) {
      warned = true;
      logger.warn('[mcp] McpPmoServicePort 未注册（bootstrap 装配期应注入 pmo projectService）');
    }
    throw new Error('McpPmoServicePort 未注册（bootstrap 装配期应注入 pmo projectService）');
  }
  return port;
}
