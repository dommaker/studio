// AgentLoop 类型契约（2026-08 工单 28 从 agent-loop.ts 原样抽出，行为不变）：
// StepResult/Observations/Target/RuntimeInstanceRow。
// 纯类型模块，零运行时依赖；agent-loop.ts re-export 保持对外导出语义不变。
// KnowledgeSearchAnalysis 零生产调用方，工单 43 随 knowledge-search-analysis 一并删除。
import type { PresentedContextCursor, StepRecordDetails, WorkUnitMetadata, WorkUnitData } from '../workunit/index.js';
import type { CoreChannelMessageData as ChannelMessageData } from '../../core/channel-message-read-port.js';
import type { PromptContextMetrics } from './prompt-composer.js';
import type { ExecutionResult } from '@dommaker/studio-agent';

/** Agent output action after parsing */
export interface StepResult {
  // 'failed': CLI 执行失败（runner 返回 success:false）的显式分支——记 consecutiveStuck、
  // 不发频道消息，达到 3 次走既有 blocked 路径（W-3 接线，见 agentStep）
  // 'skipped': B2 测试特征 WU 守卫 —— agentStep 已自行关闭 WU，recordResult 直接跳过
  action: 'progress' | 'complete' | 'need_input' | 'delegate' | 'failed' | 'skipped';
  summary: string;
  /** A2A §4.1: DELEGATE 协议解析结果（action='delegate' 时存在） */
  delegate?: { targetName: string; scope: string };
  /** #279（决策 #250 D3）：NEED_INPUT 下一行 OPTIONS: 解析出的结构化选项，
   *  随频道提问消息 meta 发出供前端渲染选项卡；解析失败/缺失时为 undefined */
  options?: { label: string; description?: string; value?: string }[];
  /** #467：裁决轮——NEED_INPUT 紧随的 RULING: JSON 行解析结果（plan 契约，见
   *  prompt-composer CONTRACT_TEMPLATES.plan）：问题清单 + 每题建议结论 + 默认值；
   *  落 metadata.planRulings 作裁决卡预填数据源；解析失败/缺失时为 undefined */
  rulings?: { question: string; suggestion: string; default?: string }[];
  /** #567：方向锁定——NEED_INPUT 紧随的 DIRECTION: JSON 行解析结果（plan 契约，
   *  裁决轮前置可选环节）：方向抉择点 + 候选方向清单（2..4 条，recommended 恰好一个）；
   *  落 metadata.planDirections 作方向接力卡预填数据源；解析失败/缺失时为 undefined */
  directions?: {
    question: string;
    options: { name: string; summary: string; tradeoffs: string; impact: string; recommended: boolean }[];
  };
  /** §4.2 发言层新鲜度检查：step 开始时捕获的频道版本（agentStep 写入，recordResult 比对）。
   *  #319：行号口径退役（压实会压缩行数），以最后一行消息 id 为锚 */
  channelVersion?: { lastMessageId: string | null };
  /** #705：本结果所属的 Assignment；迟到结果按此 fencing。 */
  assignmentId?: string;
  /** 本步真实 billed tokens 与 transcript 落档事实，供 Assignment/WU 聚合。 */
  tokenCount?: number;
  transcriptRecorded?: boolean;
  /** #711：Agent 报告与工具事件派生的结构化步骤详情。 */
  stepRecord?: StepRecordDetails;
  /** #715：学习在最终守卫与 StepRecord 落库后消费原始执行结果和实际知识曝光。 */
  learningConversation?: { role: string; content: string }[];
  executionResult?: ExecutionResult;
  consumedKnowledge?: string[];
  /** #714：成功步已呈现的段游标与 full/delta 度量，供 Assignment 落账和事件对照。 */
  contextCursor?: PresentedContextCursor;
  context?: PromptContextMetrics;
  /** Metadata fields to merge into WorkUnit.metadata (set by agentStep, written atomically by recordResult) */
  metadataUpdates?: Partial<WorkUnitMetadata>;
}

/** Observation collected from DB */
export interface Observations {
  myActive: WorkUnitData[];
  unassigned: WorkUnitData[];
  newReplies: ChannelMessageData[];
}

/** Resolved target for agentStep */
export interface Target {
  workUnit: WorkUnitData;
  newReplies?: ChannelMessageData[];
}

/** 单步不可变输入：实例身份由 AgentLoop 在调用边界快照，而非由执行段回读 Host。 */
export interface StepContext extends Target {
  readonly instance: RuntimeInstanceRow | null;
}

export interface RuntimeInstanceRow {
  id: string;
  roleId: string;
  sessionId: string | null;
  status: string;
  currentWorkUnitId: string | null;
  startedAt: string;
  terminatedAt: string | null;
  metadata: string | null;
  lastHeartbeat: string | null;
  /** F2：启动失败原因（与 studio-shared RuntimeStateData 同形，#312 起随 status_changed 负载外发） */
  lastError?: string | null;
  lastErrorAt?: string | null;
}
