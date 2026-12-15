/**
 * WorkUnit 类型契约 + 状态机表/超时常量（工单 30 自 workunit.service.ts 头部抽出，纯搬运零逻辑变更）。
 * 内容：WorkUnitMetadata / VALID_TRANSITIONS（+ #108 按 type 覆盖表 DECISION_SPEC_TYPES/TYPE_VALID_TRANSITIONS）/ 租约常量（#178 WU_LEASE_TTL_MS）/ ANALYSIS_TASKS_MAX。
 * 输入输出 DTO（CreateWorkUnitInput / UpdateWorkUnitInput / WorkUnitData）唯一正本在 workunit-crud.ts（#537 删除本文件的漂移副本）。
 * 零服务依赖，供 service 与跨模块类型级消费方直接引用。
 */

import { parseAttestations, type WuAttestations } from '@dommaker/studio-shared';

export interface WorkUnitMergeIntent {
  id: string;
  state: 'queued' | 'running' | 'failed' | 'succeeded';
  requestedAt: string;
  startedAt?: string;
  sourceBranch: string;
  targetBranch: string;
  /** M5：首次 merge 冲突后由 Delivery 在腿锁内确定性 rebase 得到的新来源提交（仅 rebase 重试路径记录）。 */
  rebasedSourceHead?: string;
}

export interface WorkUnitMergeReceipt {
  id: string;
  merged: boolean;
  /** #710：由历史 WU 的真实 Git 对账与目标验证补证，不是正常 merge Effect 的当场回执。 */
  legacy?: boolean;
  mergedAt?: string;
  mergeCommit?: string;
  /** M5：实际合入的来源提交；缺省为任务分支 HEAD，确定性 rebase 重试时为 rebasedSourceHead。 */
  sourceCommit?: string;
  targetBranch: string;
  verification: {
    status: 'not-run' | 'passed' | 'failed' | 'unavailable';
    ran: string[];
    /** additive 对账明细：缺脚本未执行项 / 环境或配置不可用项 / 不可用原因。旧回执可缺省。 */
    missing?: string[];
    unavailable?: string[];
    reason?: string;
    failure?: { command: string; tail: string };
  };
  failure?: {
    kind: 'conflict' | 'uncommitted-changes' | 'merge-error' | 'verification';
    detail?: string;
    conflictFiles?: string[];
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseMetadataRecord(metadata: unknown): Record<string, unknown> | null {
  if (typeof metadata === 'string') {
    try { return asRecord(JSON.parse(metadata)); } catch { return null; }
  }
  return asRecord(metadata);
}

function mergeReceiptParts(metadata: unknown): {
  meta: Record<string, unknown>;
  receipt: Record<string, unknown>;
  verification: Record<string, unknown> | null;
} | null {
  const meta = parseMetadataRecord(metadata);
  const receipt = asRecord(meta?.mergeReceipt);
  if (!meta || !receipt) return null;
  return { meta, receipt, verification: asRecord(receipt.verification) };
}

/** 回执结构完整且目标验证有结论（passed/unavailable）；是否接受另由 isAcceptedMergeReceipt 判定。 */
export function hasCompleteMergeReceipt(metadata: unknown): boolean {
  const parts = mergeReceiptParts(metadata);
  return parts?.receipt.merged === true
    && typeof parts.receipt.mergeCommit === 'string' && parts.receipt.mergeCommit.length > 0
    && typeof parts.receipt.targetBranch === 'string' && parts.receipt.targetBranch.length > 0
    && (parts.verification?.status === 'passed' || parts.verification?.status === 'unavailable');
}

/** 代码 WU 完成唯一接受口径：完整回执 + passed（覆盖最低检查集），或 unavailable + 人工 L3（不豁免缺失/失败项）。 */
export function isAcceptedMergeReceipt(metadata: unknown, requiredChecks?: readonly string[]): boolean {
  const parts = mergeReceiptParts(metadata);
  if (!parts || !hasCompleteMergeReceipt(metadata)) return false;
  const verification = parts.verification!;
  const ran = Array.isArray(verification.ran) ? verification.ran : [];
  if (verification.status === 'passed') {
    return !requiredChecks || requiredChecks.every(check => ran.includes(check));
  }
  if (parseAttestations(parts.meta)?.l3?.verdict !== 'approved') return false;
  if (Array.isArray(verification.missing) && verification.missing.length > 0) return false;
  if (!requiredChecks) return true;
  const unavailable = Array.isArray(verification.unavailable) ? verification.unavailable : undefined;
  // 旧无明细 unavailable 回执兼容：未 ran 项均视为 unavailable；新回执必须逐项明确 ran 或 unavailable。
  if (!unavailable && verification.missing === undefined) return true;
  return requiredChecks.every(check => ran.includes(check) || unavailable?.includes(check));
}

/** 恢复与最终交付共用：merge intent 未结束，或已合并但验证/最终 settle 尚未完成。 */
export function hasUnsettledMergeEffect(metadata: unknown): boolean {
  const meta = parseMetadataRecord(metadata);
  const intent = asRecord(meta?.mergeIntent)?.state;
  if (intent === 'queued' || intent === 'running') return true;
  const receipt = asRecord(meta?.mergeReceipt);
  const verification = asRecord(receipt?.verification)?.status;
  return receipt?.merged === true && (verification === 'not-run' || verification === 'passed');
}

export interface DocUpdateDocument {
  path: string;
  currentClaim: string;
  codeActual: string;
  evidence: string[];
}

export interface DocUpdateIssue {
  repository: string;
  directory: string;
  problem: string;
  mode?: 'update' | 'review';
  documents: DocUpdateDocument[];
  exclusions: string[];
}

/** #767：频道申请与执行授权共用同一份持久化范围。 */
export interface DocUpdateRequestMetadata extends DocUpdateIssue {
  key: string;
  fingerprint: string;
  mode: 'update' | 'review';
  sourceWorkUnitId?: string;
}

/** Metadata JSON schema — fields that don't warrant first-class columns */
export interface WorkUnitMetadata {
  docUpdateRequest?: DocUpdateRequestMetadata;
  docIssues?: DocUpdateIssue[];
  files?: string[];              // 文件路径列表（文件冲突检查用）
  priority?: 'low' | 'normal' | 'high' | 'critical';
  createdBy?: string;
  description?: string;       // 从 WorkUnit.description 降级
  constraints?: string;       // 从 WorkUnit.constraints 降级
  context?: string;           // 从 WorkUnit.context 降级
  planVersion?: number;       // 从 WorkUnit.planVersion 降级
  planReasoning?: string;     // 从 WorkUnit.planReasoning 降级
  error?: string;             // 从 WorkUnit.error 降级
  input?: string;             // 从 WorkUnit.input 降级
  output?: string;            // 从 WorkUnit.output 降级
  goalId?: string;            // 从 WorkUnit.goalId 降级（Phase 3 迁移）
  title?: string;             // 从 WorkUnit.title 降级（Phase 3 迁移）
  _consecutiveReviewRejections?: number;  // 连续 review reject 计数（3x → auto-block）
  sourceMessageId?: string;   // createFromMessage 涌现路径来源
  creationMode?: string;      // 创建模式：from-message / manual / mention / channel-new-task（#632；历史 channel-default 只读兼容）
  // #494（方案 c，票内预授权）：频道派发消息 id——mention/显式建单（new-task）派单建单时落档；
  // wu-messenger 系统消息（认领播报等）优先锚它，消除「created 事件先于派发消息落库」的
  // findAnchorMessage 时序竞态；缺失时回退既有「首条根消息」语义
  anchorMessageId?: string;
  _cumulativeTokens?: number; // 内部 token 累计追踪
  // #162（T8-E1，#130 决策 3）：WU 级 token 预算上限（显式数值，任何类型可带，首个消费 = 巡检单）。
  // 对照 _cumulativeTokens（billed 口径簿记）超线 → need_input 挂起待人三选
  // （追加预算 / 现有产出收尾 / 放弃，见 waiting-input.ts）；缺省/<=0 = 无上限
  tokenBudget?: number;
  // Agent Loop session 追踪（AS-025 Agent Loop 重写）
  sessionId?: string;         // 档案会话号（Studio 自建 UUID；仅对 claude 同时是 CLI 真实会话号）
  // #639（#637 方向 D）：CLI 真实会话号——provider 侧真实 session_id（claude result 行 /
  // kimi 流内 session.resume_hint meta 行 / codex thread.started thread_id / opencode 事件
  // sessionID），成功步由 agent-loop 经 extractCliSessionId 从 rawOutput 解析落档。
  // kimi/codex/opencode 的续用只信本字段（有号才点名续用；无号 = 新建，不再 cwd 维度接最新）；
  // claude 续用仍走 sessionId（本字段仅观测落档）。读不到不编造。
  cliSessionId?: string;
  stepCount?: number;         // 已执行步骤数
  startedAt?: string;         // 首次执行时间
  consecutiveStuck?: number;  // 连续无进展步数
  sessionResumes?: number;    // session 恢复次数
  sessionCount?: number;      // B5（2026-08-03 token-burn issue）：本 WU 已建立的独立会话数（≥2 转人工，防全文重放烧钱）
  lastSessionResumed?: boolean; // #94: 本步会话续用(true)/新建(false) 标记（内部状态，不上频道）
  blockReason?: string;       // B4（同上 P0-2）：最近一次转 blocked 的原因（恢复执行时清除，防事后无法诊断）
  blockedAt?: string;         // #176（决策 #57 D4）：最近一次转 blocked 的时刻 ISO 8601（死信 24h 计时基准；各 blocked 迁移点统一落档）
  resumeCount?: number;       // #176（决策 #57 D5）：人工复活累计次数（不限次，纯观测钩子，供 #62 趋势探测）
  staleGuardBlockedAt?: string; // #221（#214 决议）：认领陈旧守卫首次拦截时记下的 updatedAt（防重复告警；与现 updatedAt 不一致 = 已复活，再沉睡超阈值重新告警）
  testWorkUnitGuard?: boolean; // B2（同上 P0-1c）：测试特征 WU 被 daemon 守卫关闭的留痕
  // #95: 最近成功步环形簿记（前序进展段内容源；只记成功步，保留最近 5 条，summary 截 200 字符）
  progressLog?: Array<{
    step: number;             // 步号（与 recordResult 的 stepCount 同口径）
    action: string;           // progress / complete（delegate 经 handleDelegateBranch 归化后）
    summary: string;          // 截断 200 字符
    at: string;               // 记录时间 ISO 8601
  }>;
  // #96: 会话滚动摘要（上下文溢出时落盘，来源 = scope + progressLog，不递归摘要）；
  // 溢出重试失败转 NEED_INPUT 后保留供人工参考
  sessionSummary?: string;
  // F5 双向沟通：NEED_INPUT 挂起/恢复状态
  waitingForInput?: boolean;  // NEED_INPUT 挂起中（status=blocked，等待人类回复）
  waitingQuestion?: string;   // agent 提出的问题
  waitingSince?: string;      // 挂起时间 ISO 8601（超时提醒据此计算）
  waitingReminded?: boolean;  // 本次挂起已提醒过（每次挂起只提醒一次，恢复时重置）
  // #523（#516 决议③④）人闸催办/认领滞留一次性 tier 标记（ISO 时刻，每层只发一次、
  // 两层互相独立；gate-escalation.ts 锁内合并写，不推进 updatedAt 计时锚）
  gateReminderTier1At?: string; // tier1 已发（Web 铃铛 + SSE + 浏览器原生通知）
  gateReminderTier2At?: string; // tier2 已发（notifyAlert 告警通路：企微/告警频道/行动中心）
  waitingReason?: string;     // 挂起原因：'ownership' = B3a 等待工程归属；'wu-token-budget' = #162 WU 级 token 预算到线（三选分流见 waiting-input.ts）；'plan-step-limit' = #471 plan 步数额度到线（回复即续期）；'requirement-guard' = #585 需求/AC 守卫拦停（放行口令「确认执行」接线见 waiting-input.ts）；'plan-ruling' = #467 裁决轮待裁（结构化提交见 pmo/plan-ruling.ts）；'plan-direction' = #567 方向锁定待人选定（结构化提交见 pmo/plan-direction.ts）（缺省 = agent 提问）
  // #467：裁决轮——plan 会话 NEED_INPUT 携 RULING: 行时落档的问题清单 + 每题建议结论 + 默认值
  // （裁决接力卡/裁决弹窗预填数据源；人提交裁决后由 pmo/plan-ruling.ts 清除）
  planRulings?: { question: string; suggestion: string; default?: string }[];
  // #567：方向锁定——plan 会话 NEED_INPUT 携 DIRECTION: 行时落档的方向抉择点 + 候选方向清单
  // （方向接力卡/方向弹窗预填数据源；人提交选定后由 pmo/plan-direction.ts 清除）
  planDirections?: {
    question: string;
    options: { name: string; summary: string; tradeoffs: string; impact: string; recommended: boolean }[];
  };
  // #567：方向锁定开关——派单时显式 directionPick:false 关闭 plan 契约的方向锁定段
  // （agent-loop prompt-section-contract buildContractSection 替换为「本单已关闭方向锁定」提示）
  directionPick?: boolean;
  // #471（Triage 定稿 1）：plan 步数续期授权额度——缺省 = PLAN_STEP_LIMIT；到线挂起后人回复
  // 续期 += PLAN_STEP_LIMIT（waiting-input.ts）。非会话簿记（不随 clearSessionBookkeeping 清除），
  // 语义同 tokenBudget = 人工授权额度
  planStepAllowance?: number;
  pendingReplies?: string[];  // 恢复后待注入下一轮 prompt 的人类回复（多条拼接，消费后清除）
  // B3a 工程归属链（决策 D2）：归属解析结果落档
  workspaceRoot?: string;     // 直接可用的工程根路径（Requirement→PMO gitRepo / 文件引用 / 频道默认工程 / 人工回复绑定；#481 起为 agent-loop 执行根目录的唯一来源）
  ownershipSource?: string;   // 归属来源：requirement / file-refs（#285）/ channel-default-path / none / human-reply（#481：explicit / channel-default 机器指针来源已退役，仅历史数据可见）
  // #285（决策 #249 §4 / #257）：@文件引用落档（#281 路由层校验后的 kept refs，仅在有有效引用时写入；
  // prompt-composer files 段消费；全部引用同仓时兼任归属 rung 输入）
  fileRefs?: { repo: string; path: string }[];
  ownershipAttempts?: number; // #265（决策 #258）：归属问答未解轮次计数（仿 resumeCount 先例；≥3 停止追问转人工，绑定成功清除）
  // 2026-08 归因统一：pmoId 是 canonical 创建期 PMO 归因戳（message-routing / project.service /
  // analysis-handoff 创建时落档；pmo-branch-resolver 与证据归属过滤的唯一直读 key）
  pmoId?: string;
  // #110（T4，#106 子票）：decision 单与探路地图 fog 条目的关联戳（T6 开图机制建单时落档；
  // pmo/decision-resolution 订阅器按 metadata.pmoId 找 PMO、按 fogId 定位 map.fog[] 条目）
  fogId?: string;
  // #109（T3，#106 子票）：接单规则机制化——依赖与验收标准
  blockedBy?: string[];       // 阻塞本 WU 的 WU id 列表（可跨 PMO）；任一未了结（非 done/closed）→ unassigned 对所有 loop 不可见（wu-dependencies.ts 判定；agent-loop observe 过滤 + 列表 claimable 标记消费）
  ac?: string[];              // 验收标准（验收闸对照用；机制只存不解释）
  // trigger 建单戳（trigger-action CREATE 动作落档，固定 'trigger-registry'）：#585 需求/AC 守卫
  // 据此豁免——trigger 建单已过 #162/#130 人闸，人确认即来源批准
  triggerSource?: string;
  // #585（ADR 2026-09-17-hooks-layer-shrink 衍生）：需求/AC 守卫人工放行标记——频道回复约定口令
  // 「确认执行」由 waiting-input 落档；step-guards 认此标记放行（事后人闸，标记可审计）
  requirementOverride?: boolean;
  // B3b-i 每 WU worktree 隔离（决策 D1）：代码类 WU 首个 step 创建并落档，后续 step 复用
  // #157（T6，#128 决议）：analysis 原型单标记——建单显式 prototype: true 才挂专属 worktree
  // （仅 analysis 类型消费本字段；不增类型、不隐式判定）
  prototype?: boolean;
  // #163（T8-E2，#130 决策 1）：巡检单标记——analysis 类型 + 显式 inspection: true
  // （不增类型，仿 prototype 先例）。消费方：inspection-scan 冷却闸 / prompt 契约分叉 /
  // COMPLETE 解析 OPPORTUNITY: 行 / analysis-handoff 频道摘要 / web 确认 UI。
  inspection?: boolean;
  // #163（T8-E2，#130 决策 7）：巡检对象面裁剪（代码/文档/配置/测试气味子集）；
  // 缺省 = 全仓四面全扫。不含 Monitor 运行时健康与 doc-semantic-review 文档一致性专项。
  inspectionScope?: string[];
  // #163（T8-E2，#130 决策 2）：巡检机会清单——机制消费（冷却判定、采纳开单）。
  // 写入方：巡检 WU COMPLETE 时 agent-loop 解析 OPPORTUNITY: 协议行落档（初始全 pending）；
  // 状态流转走 workunit/inspection-opportunities.ts 的 adopt/ignore（web 确认 UI 消费）。
  // 人读细节报告按 analysis 契约落 .studio/research/ 回挂来源单，本字段只存结构化条目。
  opportunities?: InspectionOpportunity[];
  worktreePath?: string;      // 专属 worktree 路径（<worktreesDir>/wu-<wuId>；执行 cwd + 提交守卫 + 自动验证的消费点）
  worktreeBranch?: string;    // 专属分支名（task/<wuId>；#157 原型单为 prototype/<wuId>，永不合并）
  worktreeBaseBranch?: string; // 创建时的 base 分支（origin/HEAD→main→master 探测；PMO-b：归属 PMO 时为 PMO 分支）
  worktreeBaseRepo?: string;  // 共享 git 仓库根（worktree 的母仓库）
  // PMO-b（决策 3）：WU 归属 PMO 的集成分支（agent-loop 首 step 落档；
  // 非空时 merge-on-review-pass 合到 PMO 分支的集成交合 worktree，而非 baseRepo 当前分支）
  pmoBranch?: string;
  // B3b-i COMPLETE 前自动验证（SEC-01 起只执行服务端固定模板）
  /** @deprecated 遗留数据字段；不再作为执行定义，REST 也禁止写入。 */
  verifyCommands?: string[];
  verifyReport?: {            // 最近一次全绿的验证摘要（COMPLETE 接受前写入）
    commands: string[];
    source: 'override' | 'convention'; // override 仅兼容历史报告；新报告恒为 convention
    passedAt: string;
  };
  verifyFailCount?: number;   // 自动验证连续失败计数（≥3 → blocked）
  verifyFailHint?: string;    // 验证失败提示（失败命令+输出尾部，注入下一轮 prompt 后清除）
  // B3b-ii 评审通过后自动合并（决策 D1/D3 后半，merge-on-review-pass.ts）
  mergeIntent?: WorkUnitMergeIntent;   // 评审接受后的持久合并意图；queued/running 待执行，succeeded/failed 为本轮终态
  mergeReceipt?: WorkUnitMergeReceipt; // 当前轮真实 Git 合并与目标验证回执；代码 WU 的完成/交付证据
  mergeReceiptHistory?: WorkUnitMergeReceipt[]; // 已失败轮次的只追加历史，新轮不得改写
  /** #710：历史 done 的补证状态；unverified 永不等于严格交付证据。 */
  legacyEvidence?: {
    status: 'legacy-unverified' | 'reconciled';
    checkedAt: string;
    reason?: string;
    repairWorkUnitId?: string;
  };
  legacyRepairOf?: string;     // 修复 WU 指向未完成交付的历史 WU；不继承其会话或执行证据
  legacyRepairReason?: string;
  mergedAt?: string;          // task 分支合并回 base 分支完成时间；#704 起仅作 Git 事实，不再代表 verify/cleanup 已完成
  mergeCommit?: string;       // 本任务真实 merge commit 全哈希
  mergeCleanedAt?: string;    // worktree/task 分支幂等清理完成时间；done 后崩溃恢复哨兵
  mergeConflict?: boolean;    // 自动合并冲突且提案未通过确定性核验，已转人工（WU 置 blocked）
  conflictFiles?: string[];   // 合并冲突文件清单（diff-filter=U）
  mergeResolution?: {         // 合并冲突 LLM 提案审计（一次性冲突工作区交 LLM 解时落档，仿 distill runs 审计思路）
    attemptedAt: string;      // 尝试开始时间 ISO 8601
    ok: boolean;              // 是否解完且经 Delivery 核验（冲突标记清零、tree/父提交/任务身份匹配）
    state: 'merge' | 'rebase';// 冲突现场类型（M5 起恒为一次性 detached worktree 内的 merge）
    cwd: string;              // 一次性冲突工作区目录（LLM 会话 cwd；验证/清理完成后移除）
    conflictFiles: string[];  // 交给 LLM 时的冲突文件清单（同时作为允许修改的路径边界）
    durationMs: number;       // LLM 会话耗时
    summary?: string;         // LLM 输出摘要（截断，成功时落）
    error?: string;           // 失败原因（spawn 失败/超时/仍有残留冲突/目标前进/tree 或父提交不符）
    intentId?: string;        // 绑定的本轮 mergeIntent.id（拒绝跨任务/跨轮次提案）
    expectedTargetHead?: string; // LLM 启动前的目标分支 HEAD（返回后必须未前进）
    expectedSourceHead?: string; // LLM 启动前的来源分支 HEAD（返回后必须未变化）
    proposalCommit?: string;  // LLM 在一次性工作区产出的 merge commit（父提交为 expectedSourceHead + expectedTargetHead）
    ownerPid?: number;        // 启动锁外 LLM 的进程 pid；用于区分真实在途会话与进程死亡后的陈旧现场
    ownerStartedAt?: string;  // 属主进程启动时间（ISO 8601，结合 /proc starttime 防 pid 复用）
  };
  memoryExtractedAt?: string;    // #99: WU 收尾角色记忆批量提取成功时间戳（区别于 legacy knowledgeExtractedAt）
  matchedSkills?: string[];   // 决策 7: step 时域匹配命中并实际注入的 skill 名（agent-loop 落盘，度量用）
  lastCommitHash?: string;    // §10.5: PROGRESS 无提交监视 — 上次观察到的 worktree HEAD
  noCommitSteps?: number;     // §10.5: 连续无新提交步数（满 3 步频道提醒一次并归零）
  commitGuardHint?: string;   // §10.5: COMPLETE 被提交守卫打回时的提示（注入下一轮 prompt 后清除）
  // 收口闸（产出实）闸 1：代码类 COMPLETE 但 base..HEAD 无任何提交 → 打回（hint 注入下轮 prompt 后清除），
  // diffEmptyCount ≥3 → blocked 转人工（模式同 verifyFailCount/verifyFailHint）
  diffEmptyCount?: number;    // 空 diff 连续打回计数
  diffEmptyHint?: string;     // 空 diff 打回提示
  // 收口闸（产出实）闸 2：非代码类契约产物锚点缺失（reviewReport/analysisTasks/specTasks/decisionSuggestion/调研报告落盘）
  // → 打回（hint 注入下轮 prompt 后清除），contractArtifactCount ≥3 → blocked 转人工
  contractArtifactCount?: number; // 契约产物缺失连续打回计数
  contractArtifactHint?: string;  // 契约产物缺失打回提示
  // A2A 协作（2026-07-agent-to-agent-collab-design §5）
  collab?: {                  // 协作树追踪（DELEGATE 派生的 WU 携带；根 WU 首次委派后补记）
    rootId: string;           // 协作树根 WU id
    depth: number;            // 根=0，每跳 +1；上限见 §4.2（P1: 1）
    chain: string[];          // profile id 谱系（含自己），环检测输入 —— 必须用 profile id（§1.2-b）
    delegatedBy?: { profileId: string; workUnitId: string };  // 派出方（根 WU 无）
    delegationCount: number;  // 本 WU 已派出的子任务数（宽度上限输入）
  };
  childGuardHint?: string;    // §6-2 父 complete 守卫：存在未完结子 WU 被打回时的提示（注入下一轮 prompt 后清除）
  // T7-E2（#161）软观测守卫：COMPLETE 时过程检查（tdd-chain/phase-format）
  // 违规合并提示——软观测不阻断完成，COMPLETE 放行时本 hint 沉睡，返工时才被消费（注入后即清除）
  processCheckHint?: string;
  freshnessInterrupts?: number; // §4.2 发言层新鲜度检查：结果回帖被「房间已变」连续拦截次数（≥2 后照发并归零）
  // P0 修复（W-3 接线）：CLI 执行失败记录（agentStep success===false 显式分支写入，成功执行后清除）
  errorType?: string;         // 最近一次执行失败类型（如 execution_failed）
  errorDetail?: string;       // 最近一次执行失败详情（截断 500 字符）
  errorAt?: string;           // 最近一次执行失败时间 ISO 8601
  // #178（#63 决议 1）：租约化后 metadata.timeoutAt 不再被 claim 消费（列值固定 5min 租约，
  // 心跳推前）；字段保留仅为存量数据兼容，不再写入
  timeoutAt?: string;         // deprecated：显式超时刻 ISO 8601（#178 起不生效）
  timeoutReleasedAt?: string; // 最近一次超时释放时间 ISO 8601
  timeoutReleaseCount?: number; // 超时释放次数（≥3 → blocked，不再自动回池）
  // 2026-07 PMO-flow UX（§4 terminate 语义修正）：AgentInstanceService.terminate 强制释放留痕
  manualRelease?: boolean;    // 强制停止实例后 WU 被置 blocked 转人工（blockForManualRelease 写入）
  manualReleaseReason?: string; // 强制释放原因（如 terminate instance <id>）
  /** AC-4.5: reviewer 角色 complete 时写入，ReviewDispatcher 据此调 reviewPassed/reviewRejected */
  reviewReport?: {
    approved: boolean;
    reason?: string;
    issues?: Array<{ severity: string; message: string; leg?: string }>;
  };
  // PMO 分析接力（analysis-handoff）：analysis WU COMPLETE 时 agent-loop 解析 TASK: 行落档；
  // 人工确认（reviewPassed → done）后由 analysis-handoff 据此建未指派 task 子 WU 派工
  analysisTasks?: string[];       // TASK: 拆分行解析结果（≤8 条，每条 ≤300 字符）
  // #700/#701：plan 逐 TASK LEG/AC/依赖（按位置与 analysisTasks 对应，确认与派生均严格校验）
  analysisTaskDetails?: Array<{ title: string; ac: string[]; blockedBy: string[]; leg?: string }>;
  analysisTaskIndex?: number;      // plan 子 WU 对应 TASK 位置；同名任务的 AC 关联与对账去重键
  analysisTasksSpawnedAt?: string; // 子 WU 已建时间戳（幂等哨兵：存在即不再重复派生）
  // #183（#159 决议 2）：哨兵清单化——已建子 WU id 清单，5min 对账扫描据此补差集
  // （analysisTasks − 清单）；人工关闭的子 WU 仍在清单中 → 对账不复活（决议 3）。
  // 旧数据只有上面的时间戳哨兵：无清单即跳过对账（兼容读取，无需迁移）。
  analysisTasksSpawned?: string[];
  analysisRespawnAttempts?: number; // #183：对账补建连续失败次数，≥3 停跑并升 critical
  // #186（#167 决议 1）：trigger 巡检单（无频道 + 无 TASK）免确认直转 done 的留痕
  autoConfirmedBy?: string;       // 固定 'trigger-inspection-no-gate'
  autoConfirmedAt?: string;       // 自动确认时间 ISO 8601
  // #610（2026-09-24 决策单裁定）：trigger 建单 pending 超期未确认自动关闭的留痕
  autoClosedBy?: string;          // 固定 'trigger-pending-expiry'
  autoClosedAt?: string;          // 自动关闭时间 ISO 8601
  // #177（#69 决议）：analysis 人工确认处可选「默认执行角色」（profile id）——
  // analysis-handoff spawnTasks 据此给全部派生 task 子 WU 落 assigneeId；缺省 = 涌现
  defaultTaskAssigneeId?: string;
  // #106 M7 对齐：analysis WU COMPLETE 时 agent-loop 用 map-opening 同一解析器解析
  // FOG:/DESTINATION: 行落档——人工确认弹窗据此预填待决问题清单（审清单，人改后随
  // l3.summary 回传，map-opening 消费契约不变）；无 FOG 行 = 非探路型，两字段缺省
  analysisFog?: string[];         // FOG: 待决问题行解析结果（≤12 条，MAP_OPENING_FOG_MAX）
  analysisDestination?: string;   // DESTINATION: 行（缺省 = 开图时回退项目 title）
  // #112 开图机制（pmo/map-opening）：analysis 人工确认（l3.summary 含 FOG:/DESTINATION: 清单）
  // → 初始化 PMO map + 逐条建 decision 单；mapOpenedAt 为幂等哨兵（先落档再建单）
  mapOpenedAt?: string;
  // #115 交稿物化（pmo/spec-materialization）：spec 人工确认（l3.summary 含 TASK 物化清单）
  // → 批量建 task 单（ac/blockedBy/腿归属齐全）；specTasksSpawnedAt 为幂等哨兵（先落档再建单）。
  // #463 起哨兵改「无 TASK 行不落档」——确认时清单为空 = 人审有意不物化，补确认可再触发；
  // progress-rollup「物化未落定」判定同步按 l3.summary 有无 TASK 行区分。
  specTasksSpawnedAt?: string;
  // #463：确认表单结构化预填数据源（照 analysisTasks/analysisFog 先例，确认前已落档）——
  // spec COMPLETE 时 agent-loop 用 spec-materialization 同一解析器解析 TASK: 物化行落档；
  // 确认弹窗卡片墙据此预填，人审改后由后端序列化进 l3.summary（存储契约不变）。
  // 形状与 pmo/spec-materialization SpecTaskSpec 结构一致（此处自持定义防模块环依赖）。
  specTasks?: Array<{ title: string; ac: string[]; blockedBy: string[]; leg?: string }>;
  // #463：decision COMPLETE 时 agent-loop 解析 `## 结论摘要` 段落档——确认弹窗据此预填
  // agent 建议结论（人审采纳/改后采纳，后端原样序列化进 l3.summary → map.decisions[]）
  decisionSuggestion?: string;
  traceId?: string;           // P0 修复 6: 链路追踪 id（频道消息 req → WU → agent-loop 日志；与 audit requestId 同值）
  // F4 reviewer 解锚（2026-07-28 分析文档，决策 5）：评审 WU 未指派走 claim 涌现时的约束/标记
  excludeAssignee?: string;   // 禁止认领的 profile id（评审排除实现者；agent-loop observe 未指派过滤据此剔除）
  excludeAssignees?: string[]; // #720：整体评审禁止全部实现者认领；结果 Effect 再复核，不允许自评批准
  // 决策 14 认领前适任判断：被判不适任的角色名单（约束挂 WU 不挂角色身份，合规 ADR D2/决策 10）——
  // 写入方：agent-loop claim 前一次性 LLM 判断（agents/loop/claim-fitness.ts）；消费方：
  // observe 第 7 道过滤（含本 role.id 即不可见）+ 全员不适任转 blocked 判定
  unfitRoles?: UnfitRoleEntry[];
  selfReview?: boolean;       // 本评审 WU 未排除实现者（频道内无其他 active 成员）→ 可能是自评，台账/提醒据此标记
  reviewInput?: { mode: string; skill: string };  // R3: 评审输入契约落档（diff-only + code-review），审计用
  reviewRedispatchAttempts?: number; // #183（#66 决议①）：review 对账重跑连续失败次数，≥3 停跑并升 critical
  // F6 信任证据模型（决策 1）：分层证据台账，l1 自动验证 / l2 agent 评审 / l3 人工确认。
  // 写入方：l1=agent-loop 验证守卫；l2/l3=reviewPassed/reviewRejected（attestation 入参）。
  // 消费铁律：展示/指标只准过 studio-shared 的 deriveDisplayState()，禁止各自解释。
  attestations?: WuAttestations;
  [key: string]: unknown;     // 允许扩展字段
}

/**
 * #163（T8-E2，#130 决策 2）：巡检机会清单条目。
 * 三态：pending（待处理）→ adopted（已开单，记 wuId）/ ignored（已忽略，可附理由——
 * 供下轮巡检不重复上报）。人读面说人话：problem/suggestion/estimate 不出现机制黑话。
 */
export interface InspectionOpportunity {
  id: string;                          // 条目 id（opp-1… 解析落档时生成，单内唯一）
  problem: string;                     // 问题（人读）
  suggestion: string;                  // 建议（人读）
  estimate?: string;                   // 预估（工作量/影响，人读，可省）
  status: 'pending' | 'adopted' | 'ignored';
  wuId?: string;                       // adopted：采纳开出的 feature 单 id
  ignoreReason?: string;               // ignored：忽略理由（可附）
}

/** F6: reviewPassed/reviewRejected 的证据来源——agent-review 写 l2，human-confirm 写 l3 */
export interface ReviewAttestationSource {
  by: string;                 // l2: 评审者 profile id；l3: 人类用户名
  kind: 'agent-review' | 'human-confirm';
  selfReview?: boolean;       // l2 自评兜底标记（决策 5）
  ref?: string;               // l2: 评审子 WU id
  summary?: string;
}

/**
 * 决策 14 认领前适任判断的不适任名单条目。
 * roleId = profile id（与 observe 过滤的 this.role.id 同口径）；reason = 判断器一行理由；
 * at = 落档时间 ISO 8601。
 */
export interface UnfitRoleEntry {
  roleId: string;
  reason: string;
  at: string;
}

/** #550（自 wu-closure.ts 归置）：结构化关闭事件类型（REST 回放：GET /api/v1/events?type=workunit:closed） */
export const WORKUNIT_CLOSED_EVENT_TYPE = 'workunit:closed';

/** #550（自 wu-closure.ts 归置）：关闭来源——24h 死信 / 2.5h 总时长强杀 / 人类「关闭」指令 / trigger pending 超期自动关闭（#610） */
export type WorkUnitClosedBy = 'auto-abandon-stale-blocked' | 'total-time-kill' | 'human-command' | 'trigger-pending-expiry';

/** #550：WorkUnitService.close 入参（事件 payload 与缺省频道文案共用 reason；message 覆盖频道说明全文） */
export interface CloseWorkUnitOptions {
  reason: string;
  closedBy: WorkUnitClosedBy;
  /** 频道说明全文（缺省 = reason；死信场景传 buildDeadLetterNotice 产物） */
  message?: string;
}

/** Valid status transitions map */
export const VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ['unassigned', 'closed'],
  unassigned: ['active', 'closed'],
  active: ['in_review', 'closed', 'blocked'],
  in_review: ['done', 'active', 'closed'],
  done: ['closed'],
  blocked: ['active', 'closed', 'unassigned'],
  closed: ['unassigned'],
};

/**
 * #108（T2，#106 子票）：决策单/成文单类型集——人工验收类工单。
 * 无 worktree、无证据台账齐缺要求、无合并（不落 worktree 落档 → merge-on-review-pass 自然旁路）；
 * ReviewDispatcher 不自动派评审子 WU（同 analysis 先例，验收闸 = 人工 in_review）。
 */
export const DECISION_SPEC_TYPES = new Set(['decision', 'spec']);

/**
 * #471：人工 L3 验收类工单类型集（单一事实源）——ReviewDispatcher 不派自动评审
 * （验收闸 = 人工 in_review）、evidence-summary 豁免 l2、频道建议不推「派发评审」。
 * 成员：analysis（存量/巡检单）、decision/spec（#108，存量在飞链）、plan（#471 一脉会话规划单）。
 * 注意不含 review（review 不再被评审是另一条独立规则，各处自判）。
 */
export const MANUAL_GATE_TYPES = new Set(['analysis', ...DECISION_SPEC_TYPES, 'plan']);

/**
 * #126（T4，#105 子票）：扩范围类型集——创建后落「待确认」（pending），人工确认
 * （pending → unassigned）才进 frontier 可认领；未列出的类型（bug/implement/review/
 * analysis/decision 等圈内单）创建即可认领。词表映射（根 CONTEXT.md「工单类型」）：
 * 需求=feature、任务单=task、spec单=spec；增删类型 = 治理变更。
 * 已过人工闸的机制建单（spec-materialization/analysis-handoff l3 确认后派生 task、
 * 管线展开 implement 子单）显式传 status='unassigned'，不吃默认落 pending——单层人闸。
 */
export const PENDING_CONFIRM_TYPES = new Set(['feature', 'task', 'spec']);

/** 创建时初始状态决策：显式 status 优先，否则按类型属性（扩范围 → pending，其余 → unassigned） */
export function resolveInitialStatus(wuType: string, explicit?: string): string {
  if (explicit) return explicit;
  return PENDING_CONFIRM_TYPES.has(wuType) ? 'pending' : 'unassigned';
}

/**
 * #108：decision/spec 的裁剪状态机 —— `unassigned → active ⇄ waitingForInput → in_review → done`。
 * 现有实现里 waitingForInput 挂起 = status blocked + metadata.waitingForInput（F5 双向沟通），
 * 故表内体现为 active ⇄ blocked；无 closed（决策单可能等关键人多天，不进死信/超时关闭路径；
 * #176 已对齐本豁免：autoAbandonStaleBlocked 跳过 decision/spec，「关闭」指令对其拒绝并说明）。
 */
const DECISION_SPEC_TRANSITIONS: Record<string, string[]> = {
  pending: ['unassigned'],
  unassigned: ['active'],
  active: ['in_review', 'blocked'],
  blocked: ['active'],
  in_review: ['done', 'active'],
  done: [],
};

/** 按 WU type 的状态机覆盖表（未列出的 type 用全局 VALID_TRANSITIONS） */
export const TYPE_VALID_TRANSITIONS: Record<string, Record<string, string[]>> = {
  decision: DECISION_SPEC_TRANSITIONS,
  spec: DECISION_SPEC_TRANSITIONS,
};

/** transitionStatus 查表入口：type 覆盖优先，缺省回落全局表 */
export function resolveValidTransitions(wuType: string, status: string): string[] | undefined {
  return (TYPE_VALID_TRANSITIONS[wuType] ?? VALID_TRANSITIONS)[status];
}

/**
 * #178（2026-08-16，#63 决议 1）：WU 租约（lease）TTL 单一固定值 5min。
 * claim 时写 timeoutAt = now + TTL；持有方 loop 每 30s 心跳推前（agents/loop/lease-heartbeat），
 * timeout-release 扫描逻辑不变。废除按 type 的 30/60min 预算默认值与 metadata.timeoutAt
 * 显式值优先（任务预算归 maxTurns + token 记账，#54）。
 */
export const WU_LEASE_TTL_MS = 5 * 60_000;

/**
 * #471（Triage 定稿 1）：plan WU 单独步数额度——高于 implement（agent-loop STEP_LIMIT=15）
 * 与 review（30）。一脉会话承载「澄清→调研→裁决→成文→拆单」全链，到线不静默截断：
 * agentStep 前置守卫转 need_input 挂 blocked 转人（waitingReason='plan-step-limit'），
 * 人回复即续期（waiting-input 给 metadata.planStepAllowance 本加一份本常量）。
 * 常量住这里（WU 类型属性，WU_LEASE_TTL_MS 同例）：agent-loop 与 waiting-input 双消费。
 */
export const PLAN_STEP_LIMIT = 60;

/** analysis 任务拆分上限（agent-loop 解析 TASK: 行 / analysis-handoff 派生子 WU 共用） */
export const ANALYSIS_TASKS_MAX = 8;

/** #163（T8-E2）：巡检机会清单条数上限（agent-loop 解析 OPPORTUNITY: 行封顶，防刷行） */
export const INSPECTION_OPPORTUNITIES_MAX = 10;
