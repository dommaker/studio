# apps/api/src/modules/agent-loop

> Updated: 2026-10-17（Phase 3 后端刀1/刀3：`agentStep` 四段与 `recordResult` 三阶段纯平移拆分，执行顺序与导出面不变）

### 职责

决策循环与 WU 执行链（P2-d 刀5 自 modules/agents/loop 提升为顶层模块）：AgentLoop 循环编排（observe → 过滤 → claim → agentStep → recordResult → 回帖）、prompt/上下文组装、WU 租约与心跳、步级守卫链与重试策略、完成收割与验证、评审派发、派工断链对账。

### 目录结构

- `agent-loop.ts` — 门面（导出面 = AgentLoop + AgentLoopOptions + StepContext + StepResult）：构造接线 + runLoop 主循环 + 公共用例薄委托。ARCH-05 删除 `loop/loop-host.ts` 可变 God Host；生产与测试走同一 interface。`AgentLoopOptions.instance` 是构造恢复输入，`currentInstance` 与 StepContext.instance 均为防御快照；`currentExecutionId/hasLease` 仅提供只读观测。
- `loop/loop-deps.ts` — 各段窄依赖端口：LifecycleDeps / ObserverDeps / ClaimDeps / StepDeps / ResultRecorderDeps，以及 WorkUnit/Discussion/Lease 小接口；不含可变共享状态。
- `loop/loop-lifecycle.ts` — 生命周期 owner：start/stop/waitForStop + 实例状态 SSE + #179 心跳连败自裁；instance/alive/订阅/心跳连败均由本类独占。start() 健康探针仍走 `core/exec-async.execAsync`。
- `loop/loop-observe.ts` — 观察段：observe 与事件唤醒；回复水位、pendingWake/wakeIdle 由本类独占，实例与 alive 仅经窄 getter 读取。
- `loop/loop-observation-coordinator.ts` — PERF-03 调度专用共享观察：#771 起按 provider-owned `WorkUnitObservationReader` 单例，同一 index version 的 WU/channel 读取、依赖 fold、全局排序只做一次，向 LoopObserver 分发角色过滤视图；claimable 事件失效与 15s 兜底共用 single-flight，不是通用系统状态快照，也不接触物理 WorkUnitStore；生产装配（bootstrap/workunit-persistence-sinks）的观察列表接 `listBoundedSnapshots()` 有界读，避免每轮刷新全量 join 历史 JSONL。
- `loop/loop-claim.ts` — 认领段：claimAndAnnounce + 决策 14 适任判断链，仅依赖 ClaimDeps。
- `loop/loop-step.ts` — 步执行编排：`agentStep(StepContext)` 串起 step-guards / 频道版本锚点与下述四段，返回 StepResult；实例身份由 AgentLoop 在调用边界快照，currentExecutionId 由 StepRunner 独占。#705 起 Executor 前经 ExecutionJournal 持久化 running Assignment，StepResult 携带 assignmentId 供结果 fencing。
- `loop/loop-step-worktree.ts` / `loop-step-session.ts` / `loop-step-prompt.ts` / `loop-step-execution.ts` — worktree、会话、prompt、Executor 四段，统一只收 StepDeps；执行段经窄 callback 更新 currentExecutionId。session 丢失/上下文溢出的换会话重试同时 supersede 旧 Assignment、创建 session-replacement 链接轮次并更换 executionId；token、transcript、execution_step 均带 assignmentId，且写入前复核 currentAssignmentId，换代后的迟到产物不落 WU 公开历史；`emitFailedStep` fire-and-forget 闭包内部以 try/catch 收口 `assignmentIsCurrent` 点查与事件发射异常（仅 warn，绝不 reject），避免失败步返回后数据目录清理或读取异常产生未处理拒绝。#712 起 transcript 步骤 await 落盘后才返回真实 transcriptRecorded；recordResult 通过 fencing 和原子簿记后、完成事件前按快照补 terminal，写失败留待消费端对账重试。
- `loop/loop-record-result.ts` — 结果记录编排：recordResult 串起 skipped/fencing、合并视图、completion-gates 与三阶段；#715/#716 起 COMPLETE 会话提取延迟到最终 action + StepRecord 持久化后，由知识域处理器 `knowledge/execution-learning.ts recordStepLearning` 统一组装 outcome/evidence、recordOutcome、extractFromExecution 与 knowledge-extraction Effect（Run 只携带通用可恢复 Effect envelope 与稳定幂等键），守卫驳回不产成功实践；执行异常仍在失败分支即时落非 final outcome；listUnfinishedChildren + postToDiscussionSpace 留本文件。
- `loop/loop-record-reply.ts` / `loop-record-persistence.ts` / `loop-record-events.ts` — DELEGATE/回帖、簿记原子写、写后事件与状态迁移；ARCH-03 的 WorkUnit `ExecutionJournal.recordStepResult` 语义命令不变，fencing 归 WuLeaseTracker。#709 起全部结果回帖仍经 `postWuSystemMessage`，由 Channels external-reply Effect 持久化、限次重试与恢复去重。
- `execution-cwd.ts` — 执行目录解析三规则，deps 注入纯函数。
- `agent-loop.types.ts` — 类型契约：StepResult / StepContext（Target + 调用边界 instance 快照）/ Observations / Target / RuntimeInstanceRow。M2-T1 起 `StepResult.action` 复用 WorkUnit `ExecutionAction`，rulings/directions 复用 `WorkUnitMetadata` 字段类型，`RuntimeInstanceRow` 是 Agents `RuntimeStateData` 的别名，不再重抄同形声明。
- `agent-loop-registry.ts` — profileId→running AgentLoop 注册表（profile 生命周期事件驱动挂载/卸载；#634 provider 变更重挂）
- `agent-loop-parsers.ts` / `agent-loop-events.ts` / `agent-loop-guards.ts` — 输出解析+prompt 模板纯函数 / tokens/tool:call 落盘 / 测试 WU 守卫+excludeAssignee(s)
- `step-guards.ts`（#541 入口守卫链：B2 测试 WU / #585 需求+AC / C3 日预算 / #162 WU 预算 / #471 plan 额度）、`step-retry-policy.ts`（#543 重试策略：#94 续用丢失降级 + #96 上下文溢出收敛为 runStepRetry 一份）
- `claim-fitness.ts`（认领前适任判断，决策 14；2026-09-25 起落 `agent:claim_fitness` 台账事件）
- `daily-token-budget.ts`（每日 token 预算熔断，C3）、`delegate-branch.ts`（A2A DELEGATE 分支委派）
- `prompt-composer.ts`（prompt/上下文组装编排：composeStepPrompt 段序与池共享 runSection、hint 读取/消费清除、base prompt 选择、knowledge/role-memory 共用 learning scope 且在预算前过滤、files 截断播报；#671 按组装段拆分后 318 行，拆分前公共面经 re-export 保持不变）、`prompt-quota.ts`（SECTION_QUOTAS 九段软定额 + BuiltSection + sliceToTokenBudget 截断共享件）、`prompt-sections/prompt-section-{persona,roster,skill,map,memory,files,contract,handoff}.ts`（八个注入段组装各居其文件；段模板正本 CONTRACT_TEMPLATES/INSPECTION_CONTRACT 居 contract 段文件）、`session-resume.ts`（#94）、`context-overflow.ts`（溢出识别+滚动摘要）
- `wu-lease.ts` / `lease-heartbeat.ts`（WU 租约/fencing 追踪器 #209 / 心跳 30s）
- `executor.ts`（Executor 接口，LocalExecutor 委托 agentRunner）、`execution-step-events.ts`（步级事件落盘+步内流式 SSE；#665 起 payload 类型与 studio-contract/sse-events.ts 同源——ExecutionStepEventPayload/ExecutionStreamChunk 是契约类型别名，改形状先改契约；#687 起 EXECUTION_STREAM_SSE_TYPE 常量正本亦收编契约（本文件 re-export 保持既有 import 路径），wire round-trip 行为校验见 events/__tests__/sse-payload-contract.test.ts）
- `wu-verification.ts`（兼容 re-export；ARCH-02 起独立实现下沉 `core/wu-verification.ts`，AgentLoop 与 WorkUnit 共用；SEC-01 固定模板 + WU worktree provenance 不变）、`completion-gates.ts`（收口守卫链；B3b-i 经 projectRead 端口读取项目 `verificationPolicy` 与 `core/wu-verification-policy.ts` 对账，缺脚本 not_run、坏配置/沙箱 unavailable、缺失检查与非零 failed 均把代码 WU 的 COMPLETE 降级 progress，并清除旧 verifyReport、将 L1 记为 rejected；步骤超限强制收口在 loop-record-persistence.ts 复用同一对账）、`completion-harvest.ts`（#542 per-WU-type COMPLETE 收割注册表）、`result-bookkeeping.ts`（#655 recordResult 簿记段）、`review-contract.ts`（verdict 语义单一来源）
- `review-dispatcher.ts`（F4 review 派发；#707 起执行 WU 同事务持久化的 review-dispatch Effect，启动扫描恢复、按 effectId 认养已建子单、三次后永久失败；EventBus 只作即时唤醒；#708 起恢复与重试定时器按 kind 隔离，不消费 merge Effect；#720 整体评审子单跳过普通父 WU 回写，由 PMO 候选 Effect 恢复审批/拒绝结果）、`dispatch-reconciliation.ts`（派工/评审断链 5min 对账，P2-d 刀5 自 agents 根随迁——依赖 review-dispatcher + monitor-alerts，留 agents 会拉成 agents↔agent-loop 环）
- `__tests__/` — 62 个测试文件（agents root __tests__ loop 系 48 + 原 loop/__tests__ 9 + #668 新增 2：execution-cwd 直测 / loop-segments 段接线钉线 + #671 新增 1：prompt-composer-snapshot 全九段产出快照钉线 + ARCH-05 新增 1：loop-deps 窄依赖契约 + PERF-03 新增 1：共享观察协调/规模读取回归；段行为由既有测试网兜底）

### 核心导出

- `index.ts` / `agent-state-write-port.ts` — 模块公共出口 barrel + caller-owned `AgentStateWritePort` 注册/调用口；#770 起由 bootstrap 接 AgentStore。loop-lifecycle 的 State list/create/update、loop-claim/registry/review-dispatcher 与 prompt roster 的 Profile/State 读取均走 Agents 窄 read ports；WU snapshot/observation/lease 均经 #771 WorkUnit provider-owned 窄口；Channel config 经 core 已注册窄口，#772 起 Messages version/since/delta 经 core `ChannelMessageReadPort`，失败吞没与 fallback 不变。canonical `AgentProfileData`/`RuntimeStateData` 仅从 Agents barrel type-only 消费，不导出 AgentStore value

### 依赖关系

- 上游：`modules/agents`（barrel：getSystemExecutor / MonitorAlertSource）、`modules/ops`（barrel：dispatchMonitorAlerts / loadCurrentWuContexts，#683 起 monitoring/agent-monitor 并入 ops）、`modules/workunit`、`modules/pmo`、`modules/channels`、`modules/skills`、`modules/knowledge`（prompt-composer 经 `knowledgeService.injectContext`，loop-step 经 `knowledgeService.recordOutcome`）、`modules/requirements`、`modules/role-memory`、`modules/transcripts`、`modules/triggers`、`core/`（store/system-role/exec-async/host-execution-policy）、`utils/`、`@dommaker/studio-agent`、`@dommaker/studio-shared`
- 下游：`bootstrap/`（agent-loop/bridges/handlers/lifecycle 装配）、`modules/events`（sse.routes）、`modules/distill`、`modules/role-memory`（动态）。ARCH-02 起 WorkUnit 经 verification/review 端口调用，不再构成模块出边。

### 注意事项

- **worktrees 目录口径（P2-e，契约 §8 双口径收编）**：`resolveWorktreesDir` fallback 为 `WORKTREES_DIR > studioPath('worktrees')`（原 `~/worktrees`），与 bootstrap/config.ts 注入值同源；merge-on-review-pass / monitor-system-probes / system-health / discord / studio-agent agent-runner 同口径。
> 详细运行口径（派单链/唤醒加固/三层超时/租约心跳/#585 需求守卫/prompt 注入/会话术语等）随 agents/CONTEXT.md 注意事项区维护；以下为本模块强相关条目摘要。

- **多实例单活**：`STUDIO_AGENT_LOOP_ENABLED=false` 实例 standby；`AgentLoop.start()` 内置同角色单活守卫
- **#635 stop 语义收窄**：`AgentLoop.stop()` 只置退出意图（alive=false），不停租约心跳、不清租约轨道——在飞 step 全程租约保护；停心跳收尾统一在 runLoop 主循环退出点
- **#703 merge 交付防重**：ReviewDispatcher 对已有 mergeIntent/mergeReceipt 的 in_review 进度不派评审；对账 redispatch 与人工 dispatchReviewNow 同样拒绝 merge 交付中的 WU，避免 queued/running 或 unavailable 补 L3 时重复建评审子单。
- **#700/#701 plan 收割、分腿与 review 血缘**：plan COMPLETE 使用 spec TASK codec 收割逐任务 LEG/AC/BLOCKEDBY 到 `analysisTaskDetails`；prompt 输出约定要求非空 TASK 显式携带三项，归属不明先 NEED_INPUT。ReviewDispatcher 的子 WU reqId 优先继承父 WU 一等列，metadata.reqId 仅作 legacy 回退。代码 WU 已声明 `pmoBranch` 时腿解析失败、或任何 PMO 建支失败，均返回 `worktree_creation_failed`，不退默认 base。
- **step-guards 需求/AC 前置守卫（#585）**：仅实现类系统派生 WU 受检；豁免 = from-message/manual、metadata.triggerSource、requirementOverride=true；判定 = reqId + metadata.ac[] 缺一即 need_input 挂起；总开关 `STUDIO_REQUIREMENT_GUARD=false`（测试环境默认关）
- **#706 Mandate 预算与恢复重验**：WU token 与 plan 步数预算优先读 `wu.mandate.budget`，metadata 仅兼容旧单；claim、beginStep、会话替换与 NEED_INPUT 回复恢复前经 WorkUnit `assertExecutionMandate` 检查策略版本、撤销和当前仓库/腿，失败不得创建新 Assignment 或启动 Executor。
- **认领门槛**：纯显式三门槛（assigneeId 排他+excludeAssignee+blockedBy）+ 决策 14 适任判断；#720 `excludeAssignees` 在共享观察视图排除整体候选的全部实现者，结果 Effect 再按 reviewer profile 复核，绕过观察也不能自评通过；#579 总开关 `STUDIO_CLAIM_FITNESS=false`
- **completion-gates 零同步子进程（#374 + SEC-04）**：Agent 仓库 Git 全部走 `core/exec-async.ts` 的 `execTrustedAgentGitAsync`，叠加可信 hooks/fsmonitor/helper 配置与环境白名单。dirty/HEAD 在 recordResult 同一 `withDirectoryCapability` 回调内完成；rev-list/git log/analysis report 同样走通用 capability（服务端 WORKTREES_DIR 下 worktree 不受 PMO 允许根限制）。capability 创建失败向外抛出、危险替换 fail-closed；capability 内普通 Git 故障保持原 fail-open 口径。
- **执行根目录（#481 + SEC-04/05）**：`resolveExecutionWorkspaceRoot` 唯一来源 = `metadata.workspaceRoot`；WU legacy `workspaceId` 已随 #760 删除，loop observation 不再透传。worktree 创建/PMO 建支经统一 `withExecutionRepo` 持 repo fd；LocalExecutor 在 runner/CLI 全周期经 `withDirectoryCapability` 持最终工作目录 fd，返回的 worktree/logFile/outputFiles 恢复原路径，capability 不落 metadata。自动验证在 `assertTrustedWuWorktree` 后持 capability 完成 package.json 读取和模板选择，再经 `runHostCheck` 进入无凭证、无网络的独立低权限沙箱；目录 capability 只负责路径 provenance，不替代代码执行隔离。provider CLI 继续使用带受控 egress 的 Agent sandbox。#723 起 AgentTask 优先携带本步 `metadataUpdates.worktreeBaseRepo`，供 trusted commonDir 校验，首个 worktree 执行步不落后一拍。`runWuVerification` 逐条经 harness `runAndRecord` 在 worktree/合并目标落结构化证据：通过为 `.harness/evidence/test-*.json`，失败诊断单独进入 `failed/`，无命令不落成功证据。
- **会话术语（#637/#639）**：档案会话号（metadata.sessionId）vs CLI 会话号（metadata.cliSessionId）；续用一律按 CLI 会话号 id 形态点名（无则新建；失效走 #94 降级 + #95 前序进展段交接）
- **子 WU 不继承会话簿记**：clearSessionBookkeeping 清除 22 字段（含 #699 补入的 cliSessionId、#713 补入的父 pendingReplies/waitingForInput/waitingQuestion）；四种 provider 的 review 建单回归均断言真实 CLI 会话号不继承，新增簿记字段必须同步清单与测试
- **#467 裁决轮 / #567 方向锁定协议**：RULING/DIRECTION 行 → StepResult.rulings/directions → `wait.planRulings`/`wait.planDirections`（公开 metadata 投影同名）；提交用例与路由落地在 pmo/plan-ruling.ts、pmo/plan-direction.ts、pmo/plan-decision.routes.ts
- **观察/唤醒口径（#330/#493/#523 + B5）**：唤醒只放行不裁决，归属裁决归 observe；B5 回复检测改 `readChannelMessagesDelta` 字节水位增量读
- **#711 StepRecord 恢复**：每步 ACTION 前的可选 `STEP_RECORD:` JSON 提供 AC 进展、已确认决策、产物和下一步；执行段从真实工具事件补记 Bash 命令与 Write/Edit 文件，并附 per-WU transcript 步号引用。新会话 handoff 有 StepRecord 时改注 `## 恢复包`，由 WorkUnit 当前快照 + 实时 Git 构建，旧无记录单保留 progressLog 回退；段配额与截断度量不变，不整份回注 transcript。
- **#713 用途上下文**：`composeStepPrompt` 按 implementation/review/recovery/delegation 裁剪。实现/恢复保留 Mandate、AC、仓库规则和相关知识；评审只取需求、AC、base/head diff 与验证证据，委派只取子范围、必要引用和期望产出。评审/委派不注入父 PMO 地图、角色记忆、通用知识、旧 progressLog/sessionSummary 或实现者 hint；自身 typed StepRecord 恢复仍可用。用途正文与恢复共用既有 handoff 预算，产出契约不变。
- **#714 增量上下文**：`STUDIO_INCREMENTAL_CONTEXT=true` 才启用 delta。九段以最终截断正文的 SHA-256 为 revision；同真实 CLI session 才继承 Assignment `presentedContext`，新会话与溢出/断链替换永远 full。base 人类输入、一次性 hint 和 contract 不参与省略；池共享仍按完整快照用量计算，成功结果才推进游标。执行步事件携带 full/delta、呈现/重复 token、人类输入与溢出标记，供 `/efficiency` 对照质量门。
- **PERF-01 token 写侧契约**：`writeWorkunitTokenEvent` 必须把 appendJsonl 的同一 event 对象传给 `noteTokenLedgerWritten`；账本只在旧 offset 到文件尾精确等于该 event 完整字节时 direct-apply，否则按 byte offset 补扫。direct 保留已有首尾内容锚点，读侧 `syncTokenLedger` 以 size + `dev:ino` + O(1) 首尾 SHA-256 锚点复核；copytruncate/轮转/截断后从事件流重建，调用方不得另传重序列化副本或用最终文件 size 冒充已处理 watermark。
- **F4 review 派发 / P7 总开关**：`STUDIO_AUTO_REVIEW=false` 闸事件、对账和启动恢复的自动路径；#707 起失败按持久 Effect 每 30s 重试、最多 3 次，永久失败升 critical；恢复建单/认养在频道留「断链已恢复」，Receipt 记录 `duplicatePrevented`
- **PERF-02 step 簿记读取复杂度**：`loop-record-persistence → ExecutionJournal → 域内私有 WorkUnitMetadataRepository → RunCommandHandler → WorkUnitStore.updateMetadata` 调用链与 fencing 语义不变；WorkUnitStore 锁内改读 per-WU current projection + 精确匹配的 per-WU head，不再随 index 历史行全量 fold。租约 flush 同样逐 WU 点查 projection，zombie/非 active 丢弃纪律不变；events 半行时写路径 fail-closed，不粘连新事件。
- **PERF-03 共享观察（2026-10-29）**：`getLoopObservationCoordinator(workUnitObservationReader)` 是调度器内唯一 WU/channel 观察源；本进程 index 写版本经 `WorkUnitObservationReader.getVersion()` O(1) 检查，claimable 唤醒主动失效，跨进程写与 channel 配置变更最迟由 15s 共享兜底刷新发现。全局 createdAt 双序、blockedBy fold 与 active 回复边界按观察各算一次；加载中 invalidate/indexVersion 推进会让新调用立即改挂新 single-flight，旧加载完成不得覆盖新 cache；assignee/channel.members/excludeAssignee/unfitRoles 仍在角色视图过滤，唤醒只放行语义不变。回复消息 delta 与水位不进共享缓存，仍属各 LoopObserver。10/50/200 角色 × 1千/1万 WU 回归断言同版空闲读取为 1、事件推进后总读取为 2，并记录 CPU/event-loop/唤醒峰值诊断；统一性能硬门留 PERF-07。
