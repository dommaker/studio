# 公开协议债消费者盘点与兼容窗口

日期：2026-12-11
状态：重构 M0 已实施
上游计划：`docs/plans/2026-12-public-contract-and-module-dependency-refactor.md`

## 1. M0 决策

- FileStore、v12 RunState、单写者、outbox 和 AgentLoop 不在本重构中更换。
- 内部 `WorkUnitMetadata` 继续承担持久化和锁内原子更新；本轮收回的是公开 REST/SSE/Web 对内部形状的依赖。
- `channel.members` 是成员关系唯一正本；不从 `AgentProfile.channels` 反向回填。
- 新公开字段按实际 UI 消费者反推，不全量复制 `WorkUnitMetadata`。
- 内部字段写者归类复用 `docs/architecture/run-state-writer-inventory.md` §9，不维护第二份写者正本。

## 2. 公开入口与传递链

### 2.1 WorkUnit 原始 metadata

| 层面 | 当前入口 | M1/M2 去向 |
| --- | --- | --- |
| 公开契约 | `packages/studio-contract/src/workunit.ts` 的 `workUnitSchema.metadata` | 先 additive 增加 typed 读模型，兼容窗口后删除原始字段 |
| REST | `snapshotToData` / `toWorkUnitWire` 生成完整 WorkUnit 快照 | 在 WorkUnit 模块统一生成读模型投影 |
| SSE | `packages/studio-contract/src/sse-events.ts` 的 `workunitEventPayloadSchema` 内嵌完整 `workUnitSchema` | 与 REST 复用同一 typed 投影，不单独解释字段 |
| Web store | `workunitStore`、`requirementChainStore`、`useChannelLiveExecutions` 保存或透传 `metadata` | 改为保存 typed 读模型；不保留原始 JSON 第二份状态 |
| Web 展示 | `parseWuMeta`、`JSON.parse`、`deriveDisplayState`、`parseAttestations` 和确认表单 prefill helper | 按本文 §3 分组迁移 |
| Trigger 写入 | `apps/api/src/modules/triggers/trigger-action.ts` 调用 deprecated `WorkUnitService.updateMetadata` | 内置字段走命名命令；自定义扩展使用独立受校验命名空间 |

公开删除只影响 wire，不要求重写 `state.json`。内部 typed 分区和 legacy metadata 回退继续负责旧数据读取。

### 2.2 AgentProfile.channels

| 层面 | 当前消费者或写者 | 结论 |
| --- | --- | --- |
| 公开契约 | `packages/studio-contract/src/agent-profiles.ts` 的实体、创建、更新三个字段 | M3 停写，兼容窗口后删除 |
| Web client | `apps/web/src/api/channel.ts` 的创建/更新参数 | M3 删除参数 |
| Web 写入 | `ChannelMemberManager` 创建角色时传 `channels:[channelId]`，随后另调 `updateMembers` | 删除前一个冗余写入，保留频道成员命令 |
| API 服务 | `agent-profile.service.ts` 的输入类型、系统角色默认值、create/update 写入和 `changedFields` | M3 全部停写 |
| 持久化 | `AgentProfileData.channels` 与历史 `profile.json` | 旧数据只忽略，不回填、不要求全量重写 |
| 行为消费者 | 生产成员判断已读 `channel.members`；测试明确证明 `profile.channels` 不影响响应者和认领 | 不得恢复旧 fallback |

代码注释中“写侧已停”与当前 create/update 实际写入不一致，以本次代码盘点为准。

### 2.3 测试消费者

测试不参与生产基线，但公开字段删除时必须同步迁移。当前测试消费者分为四组：

- 契约与 wire：`packages/studio-contract/src/__tests__/workunit.test.ts`、`agent-profiles.test.ts`，以及 `apps/api/src/modules/events/__tests__/sse-payload-contract.test.ts`。
- WorkUnit 内部兼容：`run-domain-partitions.test.ts`、`workunit-api.test.ts`、`workunit-crud.test.ts`、`legacy-migration.test.ts` 和 persistence 测试，覆盖原始 metadata、typed 分区投影及 legacy 回退。
- Trigger 与成员关系：`apps/api/src/modules/triggers/__tests__/trigger-action.test.ts`、`agents/__tests__/agent-profile.service.test.ts`、`channels/__tests__/routing.test.ts`、`agent-loop/__tests__/agent-loop-members.test.ts`。
- Web 解析和展示：`apps/web/src/utils/__tests__/wuMeta.test.ts`、`wuPmo.test.ts`、`mapUtils.test.ts`，以及 WorkUnit 详情、列表、执行、证据、频道工作条和成员管理组件测试。

此外，大量 API/AgentLoop 测试用 `channels` 或 `metadata` 构造 FileStore fixture。这些不是新增生产消费者，但 M3/M5 删除公开字段时应保留必要的旧磁盘 fixture，并明确区分 wire 断言与持久化 fixture。

### 2.4 已发布客户端与外部消费者

2026-12-11 执行 `npm view @dommaker/studio version --json` 返回 registry E404：当前没有可枚举的同名 npm 已发布包及其客户端版本。该结果不能证明外部 REST/SSE 消费者为零，源码 checkout、内部分发和直接 HTTP 调用仍可能存在。

因此：

- 当前已知客户端是本仓 Web、REST/SSE contract 测试和仓库内调用方。
- 外部个体消费者不可从仓内完整枚举，M5 前必须由发布负责人核对发布渠道和已知调用方。
- E404 不作为跳过兼容窗口的证据；若后续发布渠道变化，以实际发布记录更新本节。

## 3. Web 字段 → 目标读模型

下表只列当前 Web 实际消费的字段。目标名称是 M1/M2 的设计方向，不代表 M0 已修改公开契约。

| 目标读模型 | 当前 metadata 键 | 当前消费者与用途 |
| --- | --- | --- |
| `task` | `title` | 详情页、频道抽屉、阻塞动作、依赖任务标题、REQ 链路、PMO 下一行动 |
| `task` | `ac` | `WorkUnitDetailPage` 的 AC 清单和计数、`pipelineUtils` 的项目 AC 数 |
| `task` | `blockedBy` | 列表阻塞提示、`BlockedByList`、详情依赖卡、PMO 依赖图 |
| `task` | `pmoId` | `wuPmo` 项目解析、列表未归属 SSE 增量过滤、PMO 下一行动归属 |
| `task` / `analysis` | `fogId` | PMO 下一行动定位探路条目 |
| `analysis` | `opportunities` | 详情页巡检机会确认清单 |
| `execution` | `stepCount` | 执行速览、频道抽屉、实时执行状态的持久化步号回退 |
| `execution` | `progressLog` | `ExecutionFlow` / `ExecutionSteps` 的最近进展 |
| `execution` | `staleGuardBlockedAt` | `StaleSleepBadge`；目标应投影“是否沉睡”，而不是公开内部时间戳比较协议 |
| `waiting` | `waitingForInput` / `waitingQuestion` / `waitingSince` | 生命周期等待事件、阻塞动作分流 |
| `waiting` | `waitingReason` / `planRulings` / `planDirections` | 裁决和方向选择弹窗 |
| `approval` / `delivery` | `attestations` / `selfReview` | `deriveDisplayState`、证据台账、自评徽标、人工确认闸 |
| `delivery` | `mergeIntent` / `mergeReceipt` | 合并中状态、交付徽标、合并 commit/目标分支/目标验证 |
| `delivery` | `worktreePath` | `WuGateActions` 只判断代码任务是否有 worktree；目标应公开布尔事实，不公开本地路径 |
| `analysis` | `analysisTasks` / `analysisTaskDetails` / `analysisFog` / `analysisDestination` | analysis/plan 确认表单预填 |
| `analysis` | `specTasks` / `decisionSuggestion` | spec/decision 确认表单预填 |

### 原始 JSON 消费面

M0 自动基线冻结 10 个 `parseWuMeta` 生产消费者文件；M1 已回收 `BlockedActions`、`WuGateActions`、`ExecutionFlow`、`ExecutionSteps` 四项，剩余 6 项，helper 的函数定义本身不计为消费者。除此之外，以下消费者也必须纳入 M2，不得因为未使用 `parseWuMeta` 而漏迁：

- 手工 `JSON.parse(wu.metadata)`：`workunitStore`、`mapUtils`、`BlockedByList`、`StaleSleepBadge`、`SelfReviewBadge`、`execution-rows`。
- shared 展示派生：`WorkUnitListPage`、`WorkUnitDetailPage`、`RequirementChainPanel`、`wuStatus`、`ProjectPipeline`、`pipelineUtils`、`WuDetail`、`ExecutionFlow`、`ExecutionSteps`、`ChannelWorkBar`、`WuGateActions`。
- 确认表单 prefill：`WuGateActions`、`DeliveryPanel`、`mapUtils`。
- store/SSE 透传：`requirementChainStore`、`useChannelLiveExecutions`、`execution-rows.parseLiveWuRef`。

M0 检查器只自动冻结计划指定的 `parseWuMeta` 写法，不宣称完整识别上述所有语义变体。M2 必须迁移这些已登记消费者，并在删除公开字段前扩展静态检查或由契约测试证明无残留。

## 4. 内部、扩展与 legacy 字段归类

### 4.1 仅供内部的执行和恢复事实

以下字段不进入公开读模型：

- Attempt fencing、内部 presentedContext 游标。
- `sessionId` / `cliSessionId`、会话恢复次数和内部会话簿记。
- worktree 本地路径、分支、base repo、Git 冲突现场、进程 PID 和属主信息。
- 守卫计数、提示注入文本、一次性提醒 tier、对账重试次数和幂等哨兵。
- outbox、Effect 执行锁和内部恢复状态。

完整归类和唯一写命令以 `run-state-writer-inventory.md` §9 的 Execution、Attempt、Wait、Approval、Delivery、Effect/Receipt 表为准。

### 4.2 Trigger 与业务扩展

- Trigger 当前允许修改静态/业务域 metadata，Execution/Wait/Approval/Delivery 键已在写入前 fail-closed 拒绝。
- 剩余开放索引签名意味着仅凭 TypeScript 类型无法证明所有动态键均已枚举。
- 未识别动态键一律视为“未确认扩展”，不能在 M0 标成死字段或删除。
- M2 应通过 Trigger 配置样例和固定磁盘语料确认合法扩展键，再定义独立扩展命名空间。

### 4.3 Legacy 只读或退役候选

`run-state-writer-inventory.md` 已列出的 `verifyCommands`、`timeoutAt`、`knowledgeExtractedAt`、`pmoProjectId`、`workspaceId` 不属于新公开读模型。它们可能仍存在于旧磁盘 JSON，只能在各自兼容策略满足后清理，不能在 M0 直接删除。

## 5. 兼容窗口

采用发布版本窗口，不写死日历日期：

1. typed 读模型所在版本记为 **N**。N 必须 additive，同时保留旧字段，并在发布说明中标记旧字段 deprecated。
2. N 作为完整已发布 minor 提供双读；外部客户端可以在此期间迁移。
3. 到下一个 minor **N+1** 才允许删除旧字段，且删除前必须完成仓内消费者迁移、发布说明和已知外部消费者核对。
4. WorkUnit `metadata` 与 AgentProfile `channels` 分别计算自己的 N，不因同一计划而共享删除时间。
5. patch 发布不缩短窗口。若 typed 字段尚未正式发布，删除窗口尚未开始。

当前 `package.json` 版本只用于识别发布基线，不预设未来版本号。无外部遥测时不能用“没有调用日志”证明兼容窗口可跳过。

## 6. 新增限制与基线回收

命令：

```bash
pnpm lint:contract-debt
node scripts/check-public-contract-debt.mjs --json
```

三条规则：

| 规则 | 冻结内容 |
| --- | --- |
| `web-workunit-metadata` | Web 生产文件中的 `parseWuMeta` import、属性/下标调用，helper 函数定义本身不计 |
| `agent-profile-channels` | `profile/agent/role/input.channels` 及对应下标访问和解构、角色创建/更新参数、AgentProfile 服务与公开契约中的 channels 表面；普通 `formInput.channels` 不计 |
| `workunit-open-metadata-write` | WorkUnit 域外生产代码的 `.updateMetadata(...)`、下标和别名调用；域内实现和测试不计入 |

规则 3 与 `apps/api/src/modules/workunit/CONTEXT.md` 的“业务模块不得直调 WorkUnitStore 写原语或用开放 metadata 绕过状态机”一致：Repository 原子 patch 原语只保留为 WorkUnit 域内实现，不允许域外业务模块新调用。

基线位于 `scripts/public-contract-debt-baseline.json`，按“规则 + 文件 + 出现次数”冻结：

- 新文件出现旧协议消费，或同文件出现次数增加 → `new-consumer`，检查失败。
- 文件消费减少或删除 → `stale-baseline`，检查失败；必须同票回收基线。
- 行号移动不影响结果；同一已有消费者文件内等量替换不视为扩张。
- `pnpm lint` 已接入该检查。

## 7. M0 完成证据与后续入口

- 当前真实仓 `pnpm lint:contract-debt` 通过，基线与代码一致。
- 检查器测试覆盖存量放行、新增拦截、helper 定义排除、普通频道表单不误报、下标/别名调用、域内实现和测试不误报、基线回收及真实 CLI 失败退出。
- 每个当前 Web 展示字段均已在 §3 指定目标读模型。
- M1 已完成 `waiting` + `execution` 纵切片，并为 `BlockedActions` 增加必要的 `task.title`；旧 metadata、坏 JSON、typed 分区优先和 REST/SSE round-trip 均有回归测试。
- M2 完成前不得以 M0 检查通过替代完整消费者验收；下一入口是剩余 Web 消费者和 Trigger 开放写口。
- M5 只能按 §5 的版本窗口执行，且保持磁盘格式不变。
