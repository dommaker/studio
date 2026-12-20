# RunState M0：写者清单、行为接缝与迁移基线

日期：2026-12-10
基线代码：`d05a72ecacda4c7dd42451cc3f51239ef8c991a1`
对应计划：`docs/plans/2026-12-run-state-file-architecture.md` M0

本文记录 M0 基线行为，供 M1 收口命令边界、M2 用固定语料验收 v12 迁移。M3 起正常读写已切换为 `runs/<runId>/state.json` 单文件提交与内存索引（下表中的 `appendEvent`/`upsertSnapshot`/`commitSnapshot` 多文件写序与 `reconcileIndex` events 对账已成为 `LegacyV11WorkUnitStore` 的只读历史协议，正常路径不再写 `events.jsonl`/`index.json`/`current/`）；提交后可靠内部通知经 state outbox 与 `run-outbox-dispatcher.ts` 投递。

## 1. 当前写入拓扑

- 生产环境只由 `core/store.ts` 构造共享 `WorkUnitStore`；业务模块不直接实例化物理 Store。
- AgentLoop、Web/API、Delivery、Trigger、PMO 等当前都在 API 控制面进程内调用 WorkUnit 语义服务。CLI 的在线工作单元操作经 HTTP 控制面。
- `STUDIO_AGENT_LOOP_ENABLED=false` 只限制 AgentLoop，不等于其他进程不能写 WorkUnit。现有 flock 仍承担跨进程互斥，M1 不能把「loop 单活」误当「运行态单写者」。
- `semantic-write-boundary.test.ts` 已阻止普通生产流程直接调用物理 `updateMetadata`、`mutateSnapshot` 或通用 `repository.mutate`；少数域内语义命令是显式白名单。
- legacy `upsertSnapshot` / `removeSnapshot` 仍是无事件直写的兼容与恢复来源。迁移不能只读 `events.jsonl`，必须先处理 `current/legacy-pending.json` 与 `index.json`。

## 2. 物理原语 → 语义 owner → 提交后效果

| 物理原语 | 当前语义 owner | 主要调用方 | 提交后效果 |
|---|---|---|---|
| `commitSnapshot(created)` | `WorkUnitCrudService.create/createGuarded` | REST/MCP、Channels、Discord、Trigger、PMO、Auditor、AgentLoop 派生/评审 | `workunit.created`、频道待确认/路由提示、唤醒；guarded create 使用 `createSnapshotGuarded` |
| `commitSnapshot(updated)` | `WorkUnitCrudService.update/updateMetadata/unclaim` | REST、Trigger、Discord、业务兼容簿记 | 部分路径发 `workunit.status_changed`；metadata-only 通常不发 |
| `claimWorkUnit` | `WorkUnitCrudService.claim` | AgentLoop、REST 人工认领 | Assignment 创建、租约与 fencing、状态事件、认领发声 |
| `commitSnapshot(updated)` | `WorkUnitCrudService` 父状态聚合 | 子 WU 状态迁移后的父聚合 | 父 WU 状态与 `workunit.status_changed` |
| `commitSnapshot(claimed/updated/completed/closed/blocked)` | `WorkUnitLifecycleService.persistSnapshot` | 状态迁移、关闭、转人工、合并失败、超时、恢复 | `workunit.status_changed`、父聚合、reopen thaw、审计；可靠副作用写 Effect |
| `commitSnapshot` + CAS | `WorkUnitReviewService` | REST 人工评审/验证、ReviewDispatcher、PMO、Delivery | attestation、`mergeIntent`、`mergeReceipt`、done/blocked、评审/合并 Effect |
| `commitRemoval(closed + deleted)` | `WorkUnitCrudService.delete` | REST、Ops TTL | 删除墓碑、`workunit:removed`、SSE 删除行 |
| `mutateSnapshot` | `ExecutionJournal` | AgentLoop beginStep、recordStepResult、会话替换、恢复 | Assignment fencing、StepRecord、transcript/token 聚合；结果事件在簿记后发出 |
| `repository.mutate` | `WaitingGate` | Channels 回复、Web resume、派工断链恢复 | waiting 字段、pendingReplies、Assignment 链接轮次；回复唤醒 |
| `repository.mutate` | `DerivationLedger` | AgentLoop 派生任务、PMO 物化 | 派生认领、完成标记与来源血缘 |
| `repository.mutate` | `TraceLink` | Channels 回复与追踪 | `metadata.traceId`；不单独发状态事件 |
| `mutateSnapshot` | `MandateService` | REST authorize/revoke、派生、恢复 | Mandate revision；撤销同时取消 queued Effect，running 转对账 |
| `mutateSnapshot` | `EffectService` | Review、Merge、External Reply、Knowledge、PMO handler | running/retrying/failed/succeeded/cancelled Receipt；恢复只认持久意图 |
| `refreshWorkUnitLease` / `flushWorkUnitLeases` | `WorkUnitStore` + LeaseHeartbeat | AgentLoop 心跳、启动/关停 flush | 增量 timeoutAt 事件；易主、非 active、Assignment 不符时丢弃 |
| `mutateSnapshot` | `legacy-migration.ts` | 启动存量升级 | 补 Assignment/Mandate/mergeReceipt，或取消不可信轮次并建修复 WU |
| `reconcileIndex` | `WorkUnitStore` | `bootstrap/migrations.ts` 启动链 | 对账/重建 index/current；pending 优先恢复 |

生产代码中的物理 `upsertSnapshot/removeSnapshot` 兼容原语仍必须纳入迁移输入，但当前正常业务写入口已走上述语义服务。测试里的直接物理写用于构造崩溃现场，不属于生产写者。

## 3. 外部调用域清单

| 调用域 | 当前写入行为 | M1 命令归属 |
|---|---|---|
| WorkUnit REST / MCP | CRUD、认领、状态、评审、验证、Mandate | Task/Run/Approval 命令 |
| Channels | 建单、回复挂起/恢复、trace、频道删除重挂 | Task、Wait、Trace 命令 |
| AgentLoop / Executor | 认领、开始/结束 Attempt、StepRecord、委派、状态迁移 | Claim、Attempt、StepResult、Derivation 命令 |
| ReviewDispatcher | guarded 建评审子单、回写通过/拒绝 | Approval 命令与可靠 Effect |
| Delivery / merge-on-review-pass | merge intent/progress/receipt、验证、清理、失败转人工 | Delivery 命令与 Effect/Receipt |
| PMO | 发布、分析/规格物化、map opening、裁决/方向、整体候选评审 | Task/Wait/Approval 命令；具体业务留 PMO |
| Agents 实例生命周期 | terminate 后 unclaim、转人工 | Claim/Run 命令 |
| Discord | 建单、retry、abandon/stop | Task/Claim/Run 命令 |
| Trigger | CREATE、白名单 UPDATE、metadata patch | Task 命令 |
| Ops | 终态 TTL 删除、pending 超期关闭、gate 簿记 | Run/Task 命令 |
| RoleMemory / Auditor | 完成提取簿记、审核建单 | Task 命令；学习业务不应进入 Run 核心 |
| Bootstrap / Recovery | 数据迁移、index 对账、legacy 升级、Effect/merge 恢复 | 启动专用命令，仍过同一写者 |

## 4. 提交后通知与恢复责任

| 通知/记录 | 当前语义 | 新协议中的责任 |
|---|---|---|
| `workunit.created` | 提交后 EventBus，best-effort | 保持即时唤醒；需要可靠处理的消费者使用 outbox/Effect |
| `workunit.status_changed` | 状态与部分证据写后发布，驱动 SSE、REQ/PMO rollup、学习触发 | 保持公开事件；可靠内部消费按稳定 ID 去重 |
| `workunit:removed` | 删除墓碑提交后发布 | 保持 SSE；列表索引可由 state 重建 |
| 频道系统消息 / 外部回复 | 多数是提交后 best-effort；外部回复已有持久 Effect | 不把所有通知事务化；只迁移已有可靠语义 |
| 审计与 token/execution events | 独立日志/事件轨，不是 WorkUnit 当前态正本 | 保持独立轨；不得冒充 state 提交成功的判据 |
| Effect/Receipt | 与 WU 状态同一持久提交，启动扫描恢复 | 保留为跨聚合副作用唯一恢复依据 |
| SSE replay buffer | 当前进程通知/replay 能力，不是完整业务恢复协议 | M3 另验 outbox，不把内存 replay 当持久正本 |

## 5. 已确认的行为测试接缝

| 接缝 | 当前行为契约 | M2/M3 必须复用 |
|---|---|---|
| WorkUnit 服务与 REST | `workunit-api.test.ts`、`workunit-crud.test.ts`、各 `*.routes.test.ts` | CRUD、状态机、公开 wire/envelope 不变 |
| SSE | `workunit-status-events.test.ts`、`events/__tests__/workunit-events-bridge.test.ts`、`sse-payload-contract.test.ts` | created/status/removed 名称与 payload 不变 |
| Assignment / fencing | `assignment-lifecycle.test.ts`、`agent-loop/__tests__/assignment-execution.test.ts`、`persistence.test.ts`、`wu-lease.test.ts` | 单当前轮、链接恢复、CAS 与迟到写拒绝 |
| Effect/Receipt | `effects.test.ts`、`channels/__tests__/external-reply.service.test.ts`、Knowledge/PMO Effect 测试 | 同事务意图、有限重试、幂等 Receipt、重启恢复 |
| Merge receipt / 真实 Git | `merge-on-review-pass.test.ts`、`merge-on-review-pass-process.test.ts`、`legacy-migration.test.ts` | 不重复 merge、不冒认 HEAD、真实回执、崩溃续跑 |
| 启动与损坏恢复 | `persistence-legacy-*.test.ts`、`recovery.test.ts` | events/index/current 损坏与 pending 行为有迁移前锚点 |
| 固定 v11 磁盘语料 | `legacy-v11-corpus.test.ts` + `fixtures/legacy-v11/` | 不依赖当前类型生成旧数据，直接比较独立 expected |

新增测试只通过 `WorkUnitStore.reconcileIndex/getIndex` 启动恢复接缝观察结果，不调用私有归约函数。现有源码行数、prototype 数量和方法清单钉线不是迁移行为契约。

## 6. 固定 v11 语料

路径：`apps/api/src/modules/workunit/__tests__/fixtures/legacy-v11/`。

### `event-sourced`

- v11 `data/manifest.json`。
- 8 条事件：active、waiting、in_review、done、closed、deleted create、deleted tombstone，以及 active 的普通 updated 增量。
- 故意陈旧的 `index.json`，要求启动对账以事件正本重建。
- typed 事实覆盖 Mandate、running/waiting/succeeded/cancelled Assignment、StepRecord、L1/L2/L3、mergeIntent/mergeReceipt、queued review Effect、succeeded merge Effect/Receipt。
- `expected.json` 独立列出五个应保留的完整快照与应消失的 deleted ID。

### `pending-index`

- 无 `events.jsonl`。
- append-only index 含一个无事件直写快照和一个删除墓碑。
- `current/legacy-pending.json` 表示 projection 前崩溃。
- 启动恢复必须保留直写快照、清除 pending，且不得制造 events。

测试将语料复制到临时目录后执行，仓库内正本不被测试修改。M2 的 v12 迁移器应直接复用同一输入和 expected，不另造一套仅迁移器认识的夹具。

## 7. 性能与 npm 首启基线

### 性能回归正本

- 当前门槛仍使用 `scripts/perf/baseline.json`：参考 commit `25255f53`、Node v22.22.0、2026-11-03 重锚。
- 冷启动参考三轮：3890 / 1639 / 2154 ms；WorkUnit 列表 p95 3.5 ms，create p95 与 update p95 以该 JSON 为准。
- 回归判定沿用 `scripts/perf/gate-thresholds.json`，M2/M3 后运行 `pnpm perf:gate`。本 M0 不重锚、不用一次高负载测试输出替换冻结基线。

### 真实 npm 包首启（2026-12-10）

测量代码：上述 M0 基线代码加测试/文档，生产代码未改。Node v22.22.0，Linux 本机回环。

方法：`pnpm build:npm` → `pnpm pack` → 临时目录 `npm install <tarball>` → 空 `STUDIO_HOME` 执行 `studio run web`。显式 `PORT=13119`、`STUDIO_AUTH=none`、`STUDIO_AGENT_LOOP_ENABLED=false`、`CLOUDFLARED_ENABLED=false`，进程与临时目录结束后清理。

| 指标 | 结果 |
|---|---|
| tarball | 1,095,536 bytes |
| 进程启动到 `/health` 首次 200 | 8,297 ms |
| 首页 `/` | 200 |
| 新数据区 schema | v11 |
| 默认数据根/现有服务 | 未使用 |

这个数字只用于迁移前后 npm 形态对照，不替代 `perf:gate` 的三轮冷启动中位数。

## 8. M0 结论与 M1 输入

- 物理写口已经有域内语义边界，但「逻辑单口」仍是多个服务/多个原语，不是明确的单写者命令流。
- M1 应先包装现有语义 owner，不直接改写 `WorkUnitStore` 恢复协议。
- M2 的迁移顺序必须是：停止写入 → 处理 legacy pending/index → fold events → 逐项对账 typed 事实 → 最后切 manifest。
- 公开 REST/SSE、Assignment fencing、Effect/Receipt 和真实 Git 恢复已有行为网；新增固定 v11 语料补上了旧数据真实性的缺口。

## 9. M4 开放 metadata 字段普查与 typed 分区写口（2026-12-11）

M4 在同一 `WorkUnitSnapshot`/`state.json` 内落地 typed 分区，不新增持久化文件、不改 `runId`/Assignment ID、不抬 `schemaVersion`。新领域写只经 `WorkUnitMetadataRepository.mutatePartition` / `mutateSnapshot` 落 typed 字段；开放 `snapshot.metadata` 对领域状态降级为 legacy 只读回退，剩余静态任务属性与业务域标记仍存于其中。`projectSnapshotMetadata`/`parseSnapshotMetadata` 统一组合公开视图，REST/SSE 与内部读口形状和值不变。

| 分区 / 业务域 | 落盘位置（`snapshot.*`） | 归入字段（开放 metadata 键 → typed 字段） | 唯一语义写命令 |
|---|---|---|---|
| **Task**（稳定业务身份与静态任务定义） | 一等列 + legacy `metadata`（静态属性） | `id/parentId/type/scope/status/assigneeId/assigneeRoleId/channelId/projectPath/reqId`（列）；`title/priority/createdBy/description/constraints/context/planVersion/planReasoning/files/blockedBy/ac/workspaceRoot/ownershipSource/pmoId/triggerSource/directionPick/prototype/inspection/inspectionScope/fileRefs/collab/excludeAssignee(s)/unfitRoles/creationMode/sourceMessageId/anchorMessageId/docUpdateRequest` | `WorkUnitCrudService.create/createGuarded/update/createFromMessage`、`WaitingGate.apply(bind-ownership)`（写 `workspaceRoot/ownershipSource`）、`MandateService.authorize`（写 `workspaceRoot`） |
| **Execution**（执行/会话/worktree/验证计数簿记） | `snapshot.execution`（`RunExecutionState`） | `stepCount/consecutiveStuck/startedAt/sessionId/cliSessionId/sessionCount/sessionResumes/lastSessionResumed/progressLog/sessionSummary/worktreePath/worktreeBranch/worktreeBaseBranch/worktreeBaseRepo/pmoBranch/verifyFailCount/verifyFailHint/diffEmptyCount/diffEmptyHint/contractArtifactCount/contractArtifactHint/commitGuardHint/childGuardHint/processCheckHint/_cumulativeTokens/tokenBudget/planStepAllowance/matchedSkills/lastCommitHash/noCommitSteps/errorType/errorDetail/errorAt/timeoutReleasedAt/timeoutReleaseCount/manualRelease/manualReleaseReason/staleGuardBlockedAt/testWorkUnitGuard/resumeAfterRetry/extraRounds/freshPrompt` | `ExecutionJournal.recordStepResult/markRetry/markTestWorkUnitGuard/recordTimeoutRelease`、`WaitingGate.apply(resume/clear-wait)/renew`、`MandateService.authorize`（`tokenBudget/planStepAllowance/pmoBranch`）、`WorkUnitMetadataRepository.markStaleClaim` |
| **Attempt**（执行轮次） | `snapshot.assignments` / `currentAssignmentId` | 既有 typed `AssignmentRecord`（`presentedContext` 仅内部游标） | `claimWorkUnit`、`ExecutionJournal.beginStep/replaceForSession/resumeWaiting/cancelUnresolved/recordTokenUsage/recordStepResult` |
| **Wait**（等待人输入与阻塞事实） | `snapshot.wait`（`RunWaitState`） | `waitingForInput/waitingQuestion/waitingSince/waitingReminded/waitingReason/pendingReplies/resumeCount/blockReason/blockedAt/ownershipAttempts/requirementOverride/gateReminderTier1At/gateReminderTier2At/planRulings/planDirections` | `WaitingGate.apply/renew`、`ExecutionJournal.recordStepResult`、`WorkUnitLifecycleService.transitionStatus/persistSnapshot`（`blockedAt/blockReason`） |
| **Approval**（评审与分层证据） | `snapshot.approval`（`RunApprovalState`） | `attestations/verifyReport/_consecutiveReviewRejections/_lastRejectionReason/reviewReport/defaultTaskAssigneeId/autoConfirmedBy/autoConfirmedAt/selfReview/reviewInput/reviewRedispatchAttempts` | `WorkUnitReviewService.reviewPassed/reviewRejected/writeHumanConfirmation/writeAgentReviewAttestation/recordL1Verification/settleMerge`、`DerivationLedger.markAutoConfirmed/recordReconciliationAttempt` |
| **Delivery**（合并意图/回执/冲突解决/清理） | `snapshot.delivery`（`RunDeliveryState`） | `mergeIntent/mergeReceipt/mergeReceiptHistory/legacyEvidence/legacyRepairOf/legacyRepairReason/mergedAt/mergeCommit/mergeCleanedAt/mergeConflict/conflictFiles/mergeResolution` | `WorkUnitReviewService.recordMergeProgress/settleMerge/blockForMergeFailure/reviewPassed/markMergeCleaned/recordMergeResolution`、`merge-on-review-pass.ts`（经上述命名命令）、`legacy-migration.ts` |
| **Effect/Receipt + Outbox** | `snapshot.effects/effectReceipts` + `RunState.outbox` | 通用可恢复 envelope（`kind` + 稳定 `idempotencyKey` + 不透明 `payload`）；知识提取具体结构仅在知识域处理器组装 | `EffectService.enqueue/cancel/execute/recover`、`withReviewDispatchIntent/withPmoReviewResultIntent`、`ackOutbox` |
| **学习 / PMO 派生业务域** | legacy `metadata`（业务域自有标记） | 角色记忆：`memoryExtractedAt`；PMO 派生/确认预填：`analysisTasks/analysisTaskDetails/analysisTaskIndex/analysisTasksSpawnedAt/analysisTasksSpawned/analysisRespawnAttempts/analysisFog/analysisDestination/mapOpenedAt/specTasks/specTasksSpawnedAt/decisionSuggestion/opportunities/docIssues/pmoCandidateReview/pmoCandidateRepair`；legacy 只读：`verifyCommands/timeoutAt/knowledgeExtractedAt/pmoProjectId/workspaceId` | `DerivationLedger.claim/mark/recordReconciliationAttempt/markMemoryExtracted/markMapOpened/markSpecTasksSpawned/resolveOpportunity`、`ExecutionJournal.markUnfitRoles`、`WorkUnitReviewService.reviewPassed`（确认表单字段）、`agent-loop/completion-harvest.ts`（经 `recordStepResult`） |
| **链路关联标识** | legacy `metadata.traceId` | `traceId`（请求关联标识，非领域状态机字段） | `TraceLink.attach`、`WaitingGate.apply`（traceId 折叠写） |

**跨域与结构钉线调整**：
- plan ruling/direction 的守卫、校验、落账与路由迁至 PMO：`submitPlanRuling`/`submitPlanDirection`（`pmo/plan-ruling.ts`、`pmo/plan-direction.ts`）+ `pmo/plan-decision.routes.ts`；`WorkUnitReviewPort` 删除 6 个裁决方法，`WaitingGate` 删除 `clear-plan-ruling/clear-plan-direction`，由 `resume` 同事务清等待事实。
- 知识 outcome/提取组装迁至 `knowledge/execution-learning.ts` `recordStepLearning`；`loop-record-result.ts` 只传最终 action、assignmentId 与原始执行结果。
- `workunit-service-split.test.ts`、`knowledge-service-structure.test.ts`、`knowledge-service.test.ts` prototype 数量钉线、`dependsOn-cleanup.test.ts` 源码字符串钉线替换为行为契约（`workunit-service-contract.test.ts`、`run-domain-partitions.test.ts`、`execution-learning.test.ts`、`knowledge-ports-contract.test.ts`）。
- `semantic-write-boundary.test.ts` 新增 AST 规则：禁止生产代码用 `updateMetadata(id, { <领域键> })` 或 `update(id, { metadata: { <领域键> } })` 绕过 typed 分区（`domain-metadata-patch`），禁止越域调用分区 mutator；开放 `repository.mutate` 白名单仅剩 `derivation-ledger.ts`、`trace-link.ts`。
- **运行时硬边界（复审加固）**：`WorkUnitCrudService.update` / `updateMetadata` 入口统一调用 `assertNoDomainMetadataKeys`，对对象字面量、变量、类型断言、别名及 `undefined` 清除一律抛 `WorkUnitDomainMetadataWriteError`（`DOMAIN_METADATA_WRITE_FORBIDDEN`），静态字段替换经 `replaceLegacyMetadataOnSnapshot` 保留既有 typed 分区；`applyMetadataToSnapshot`/`replaceMetadataOnSnapshot`/`writeRunPartition` 从公共 barrel 移除。`Trigger executeUpdateAction` 在循环写入前先完整校验 `update`（status、领域键、日期合法性），保证零副作用 fail-closed。原经 `update`/`updateMetadata` 写领域键的生产路径（Discord retry、ops trigger-pending 留痕、role-memory 哨兵、巡检 opportunity、超时释放、B2 测试守卫、mergeCleanedAt/mergeResolution）全部改用命名命令。
