/**
 * 纯类型入口：只保留 Resolution/Knowledge/harness 通用类型。
 * 业务 persistence 类型归 API 各域，不在此提供兼容 re-export。
 */

export type { Resolution, CreateResolutionInput } from './types/resolution';

export type {
  KnowledgeEntry,
  SourceRef,
  ExecutionResult,
  ExecutionTrace,
  AgentState,
  RetiredConstraintEntry,
} from '@dommaker/harness';
