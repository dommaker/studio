/**
 * triage→knowledge 出口缝（M4 T2，docs/plans/2026-12-public-contract-and-module-dependency-refactor.md）：
 * 消除 triage→knowledge 模块边。
 *
 * 依赖倒置：TriageKnowledgePort 接口与注册口在调用方（triage 本模块），bootstrap 装配期
 * （bootstrap/module-sinks.ts registerModuleSinks）注入 knowledge 的 knowledgePorts
 * （produce.recordPattern / resolve.createResolution）与 resolutionService
 * （matchResolutions / verifyResolution）实现；triage 不再 import knowledge
 * （原 act() 里动态 import 躲循环的临时招随之退役）。
 *
 * 语义：全部 best-effort，绝不阻断处置链路（对齐原调用点 try/catch + .catch 口径）——
 * recordPattern / createResolution / verifyResolution 失败只记日志；
 * matchResolutions 未注册或失败返回 []（原 catch 后 resolutionHint 为空的同款行为）。
 */
import { logger } from '@dommaker/studio-shared/node';

/** Resolution KB 匹配结果中 triage 实际消费的字段（knowledge Resolution 的结构子集） */
export interface TriageResolutionMatch {
  id: string;
  title: string;
  fix: string;
}

/** H4/B13-002：resolve 阶段回写 fix 模式（knowledge PatternEntry 的结构子集） */
export interface TriageRecordPatternInput {
  type: string;
  title: string;
  content: string;
  tags: string[];
}

/** B13-002：resolve 阶段回写 Resolution KB（knowledge CreateResolutionInput 的结构子集，layer 词表随其保持一致） */
export interface TriageCreateResolutionInput {
  pattern: string;
  errorClass: string;
  layer: 'personal' | 'team' | 'tech' | 'domain' | 'project' | 'system';
  title: string;
  fix: string;
  tags: string[];
}

export interface TriageKnowledgePort {
  recordPattern(input: TriageRecordPatternInput): Promise<unknown>;
  createResolution(input: TriageCreateResolutionInput): Promise<unknown>;
  matchResolutions(input: { errorMessage: string }): Promise<TriageResolutionMatch[]>;
  verifyResolution(id: string): Promise<unknown>;
}

let port: TriageKnowledgePort | null = null;
let warned = false;

/** 装配期注入实现；测试可传 null 复位到未注册态 */
export function registerTriageKnowledgePort(next: TriageKnowledgePort | null): void {
  port = next;
  warned = false;
}

function warnUnregistered(): void {
  if (warned) return;
  warned = true;
  logger.warn('[triage] TriageKnowledgePort 未注册（bootstrap 装配期应注入 knowledge 实现），知识回写/Resolution 查询跳过');
}

/** H4 知识回写（fire-and-forget）：失败只记日志 */
export function triageRecordPattern(input: TriageRecordPatternInput): void {
  if (!port) {
    warnUnregistered();
    return;
  }
  port.recordPattern(input).catch(err =>
    logger.warn({ err, title: input.title }, '[triage] recordPattern failed (non-blocking)'));
}

/** B13-002 Resolution 回写：best-effort，失败只记日志 */
export async function triageCreateResolution(input: TriageCreateResolutionInput): Promise<void> {
  if (!port) {
    warnUnregistered();
    return;
  }
  try {
    await port.createResolution(input);
  } catch (err) {
    logger.warn({ err, title: input.title }, '[triage] createResolution failed (non-blocking)');
  }
}

/** B11-007 Resolution 匹配：未注册或失败返回 []（调用方按无提示继续处置） */
export async function triageMatchResolutions(input: { errorMessage: string }): Promise<TriageResolutionMatch[]> {
  if (!port) {
    warnUnregistered();
    return [];
  }
  try {
    return await port.matchResolutions(input);
  } catch (err) {
    logger.warn({ err }, '[triage] matchResolutions failed (non-blocking)');
    return [];
  }
}

/** B13-001 命中回执（pending→verified→canonical）：best-effort，失败只记日志 */
export async function triageVerifyResolution(id: string): Promise<void> {
  if (!port) {
    warnUnregistered();
    return;
  }
  try {
    await port.verifyResolution(id);
  } catch (err) {
    logger.warn({ err, id }, '[triage] verifyResolution failed (non-blocking)');
  }
}
