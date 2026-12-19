# apps/api/src/modules/requirements

### 职责

REQ 需求编号体系（vision §5.3）：一个需求（`REQ-<序号>`）= 一组 WorkUnit。负责 REQ 的创建、绑定解析与状态汇总，需求文档/SDD/产物以编号关联，UI 按编号串联全链路。

PMO-a 别名层（2026-07-28 分析文档，决策 4）：REQ 退化为 PMO 的只读别名——get/list 先查统一编号 PMO（reqAlias 命中 → 投影为 REQ 视图，projectId = PMO 自身 id），查不到才回落 legacy REQ 记录；update/maybeRollUpToDone 对别名视图只读跳过（PMO 状态由 pmo/progress-rollup 拥有）。新代码只见 PMO；下个大版本删别名层。

### 核心导出

- `index.ts` — 模块公共出口 barrel（P2-c 立界：跨模块唯一合法 import 面，实际消费反推生成；深路径 import 由 eslint `local/no-deep-module-import` 拦截）；导出 provider-owned `RequirementReadPort` 窄读口及注册/获取函数，不导出域 store 或 persistence 类型
- `persistence-types.ts` — #770 起 `RequirementStatus/Data/Filter` 与 `formatRequirementId` 的 canonical 来源；`RequirementData` 不含 `projectId`，业务扩展仍由 `RequirementWithProject` 承载
- `persistence.ts` — #770 起本域私有 `RequirementStore`：构造注入 `FileStoreCore`，提供 `allocateSeq/create/get/list/update`；保留 REQ 锁内序号唯一、missing/corrupt/stale index 恢复、padding、seq 排序、id/seq 不可变与「任意 `*.json` 但排除 `index.json`」枚举口径；不进 barrel
- `requirement-read-port.ts` — Requirements provider-owned 窄读口及装配 holder；实现由 bootstrap 用本域 store adapter 注册，生产未注册 fail-fast，Ops 等非 owner 消费方不得直接获取 `RequirementStore`
- `project-read-port.ts` — ARCH-04 Requirements 持有的 PMO 只读端口与最小结构模型：项目 get/list/别名/杂务查询 + 交付纯投影 + WU→腿归属；实现由 bootstrap `project-read-sinks.ts` 装配，生产未注册 fail-fast，禁止静态/type-only/动态 import PMO 回退。Requirements 因此退出 PMO SCC（17→16）；#715 起 `ProjectReadData` 增可选 `companyId` 并导出 `projectReadPort()`，供 agent-loop 构造 company/project 知识召回作用域
- `requirement.service.ts` — Requirement Service（REQ CRUD 与编号分配；B3a: projectId 挂接 PMO 项目；决策 4 别名层 get/list/update/getChain 别名感知；createFromDispatch：#636 A′ 裁决——无 token 派单先派生频道当前 PMO 第一级（最近挂接 REQ 所属非杂务 PMO），命中新 REQ 挂接其 projectId；派生落杂务/无结果/失败降级决策 2 杂务归集（只查不建）→ 孤儿新建）。#770 起 REQ 读写经本域 `RequirementStore`，#771 起 WU 快照经 `workUnitSnapshotReader().list`；ARCH-04 起所有缺省 PMO 读路径只经 `ProjectReadPort`，不再加载 PMO barrel/WU/频道链
- `requirement.routes.ts` — Requirement API 路由
- `req-binding.ts` — REQ 绑定解析（显式 reqId > #REQ-XXXX token > #PMO-n/#PM-n token（决策 4 别名层解析，无别名存量拒绝歧义降级）> 自动新建（含 #636 当前 PMO 挂接）），@mention / new-task / convert-to-task 共用
- `channel-req-pmo.ts` — 频道 REQ 挂接 PMO 查询原语（#636 自 channels/file-ref-vocabulary 下沉：channels 是 requirements 下游，派生核心查询须落在 requirements 可达位置）：`listChannelReqPmoProjects`（候选集与 current-pmo 共用，逐条容错）+ `deriveChannelReqPmo`（current-pmo 派生链第一级「最近挂接 REQ 所属 PMO」，seq 大→小取首个；只查不建、失败返回 null 绝不抛出；**B2（2026-09-27）起按 seq 降序惰性解析、首个命中即停**，不再 Promise.all 解析全部挂接项目，单条失败/缺失顺延口径不变）
- `ownership-resolver.ts` — B3a 工程归属解析（决策 D2 + #285 决策 #249 §4）：显式 explicitWorkspaceRoot（消息转任务 projectPath）> Requirement.projectId → PMO gitRepo > 文件引用（#285：fileRefs 全部引用尾斜杠归一后同仓 → source=file-refs、workspaceRoot=归一 repo；跨多仓不参与落下一 rung，空数组等同无引用）> 频道 defaultPath（默认工程）> none。#759 起频道 `defaultWorkspaceId` 已删除，默认工程只读 `defaultPath`。#525 P2-2：输入新增可选 `channel`——路由层已读快照传入时「频道 defaultPath」级不再重复读取；#770 起未传入时经 caller-owned `RequirementChannelReadPort` 只读 `{defaultPath}`，由 bootstrap 接 ChannelConfigStore，不形成 Requirements→Channels 边
- `pmo-branch-resolver.ts` — PMO-b（决策 3）：WU → PMO 分支解析（2026-08 归因统一后两级链：①创建期直读戳 metadata.pmoId ②reqId→REQ→PMO；branch = gitBranch || pmoNumber，透出 deliveryPolicy），agent-loop worktree base 与 merge-on-review-pass 的目标分支来源；#768 起解析结果增加 repo（唯一命中腿 gitRepo，合成单腿回退项目 gitRepo），供合并锁外/锁内复核当前 project+repo+branch，多腿歧义仍整体返回 null；#701 多腿：按 `matchWuToLeg` 收集全部命中且必须唯一，未命中/多命中返回 null，不回退项目级分支；显式单腿命中也使用腿 delivery branch，合成单腿保留顶层 `gitBranch || pmoNumber` 旧行为；SEC-03 起顶层/腿分支均过 contract `isValidGitBranch`，非法存量值 fail-closed 返回 null，不进入 worktree；`resolvePmoProjectIdForWU`（2026-07 PMO-flow UX §6）：同链只出项目 id（与 resolvePmoBranchForWU 共享内部 resolveAttribution，项目存在校验逐级容错），monitoring /agents 聚合（map 版 deps 批量内存匹配）与里程碑消息 meta.pmoId（agent-loop/ReviewDispatcher/timeout-release/merge-on-review-pass）共用。原 ③ metadata.pmoProjectId 级 2026-08 移除（agent-loop 落档的冗余缓存，生产存量为零；修复 analysis 派生链仅 pmoId、reqId=null 的 task WU 解析不到 PMO 分支的 bug）
- `wu-pmo-attribution.ts` — `parseWuPmoId` 兼容出口；ARCH-02 起纯解析正本下沉 `@dommaker/studio-shared/wu-attribution.ts`，Requirements/PMO/WorkUnit 共用而不形成 WorkUnit→Requirements 出边。语义不变：metadata.pmoId 容错同步解析（legacy ownershipProjectId 同位读已删除）。
- `rollup.ts` — REQ 状态汇总：订阅 `workunit.status_changed` 事件回写需求整体状态（别名视图跳过，PMO 侧 progress-rollup 拥有）。#457 起消费侧 per-req memo + 50ms 去抖（照 #410 progress-rollup 先例）：事件负载喂 memo 稳态零存储读，created 只记账不触发，冷启动首个评估经 `listWorkUnitSnapshots` 回源一次；`maybeRollUpToDone(reqId, knownSnapshots?)` 第二参直供快照时跳过全量索引读，Requirement 自身状态判定恒新鲜 get

### 依赖关系

- 上游：`@dommaker/studio-shared`（eventBus/通用 IO）、`@dommaker/studio-shared/file-io`（FileStoreCore）、`core/store`（组合根）、`core/persistence/seq-entry-store`（私有通用算法）、workunit 模块事件与 `workUnitSnapshotReader`、自有 `ProjectReadPort`（项目存在性 / gitRepo / 别名 / 杂务只读）；ARCH-04 起无 PMO 模块出边，PMO 实现仅由 bootstrap 注入
- 下游：channels（@mention 派发、convert-to-task）、pmo（progress-rollup 进度回写）、agents（agent-loop 经 pmo-branch-resolver 决定 worktree base）、apps/api 路由挂载、apps/web 需求页；这些入边不再与 PMO 形成 SCC

### 注意事项

- **#700 别名感知归属**：`resolveWorkspaceForWU` 经 `RequirementService.get()` 的 canonical REQ 投影读取 projectId，统一编号 PMO 的 `reqAlias` 与 legacy REQ 共用同一工程归属链；显式 `projectPath`（消息转任务）以 `explicitWorkspaceRoot` 输入并优先于 REQ/文件引用/频道默认工程。
- **契约驱动（2026-09 批次 1/7）**：全部端点走 `core/http.ts defineRoute`（schema 在 `@dommaker/studio-contract` requirements.ts），响应统一 `{ data }` 壳（原 `{success,data}` 退役）；status 词表校验收进 zod enum（非法值 400 BAD_REQUEST）；错误映射表顺序敏感——'Project not found' → 400 必须先于 'not found' → 404
- 首次 @mention 派发时自动分配 REQ 编号（#636：频道最近挂接 REQ 属于非杂务 PMO 时新 REQ 直接挂接该项目——A′ 裁决，自增强粘性为接受行为，切项目走显式 token；否则频道已登记杂务 PMO 时归集到杂务别名，不再每条消息新建 REQ）
- **#636 无 token 派单默认挂频道当前 PMO（#632 Q7 域缝隙，A′ 裁决）**：`createFromDispatch` 自动新建路径内先跑当前 PMO 第一级派生（`deriveChannelReqPmo`，最近挂接 REQ 所属 PMO），命中且非杂务 → 新 REQ 挂接其 projectId；派生为杂务 PMO/无结果 → 维持杂务归集或孤儿新建，行为不变；派生查询抛错 → 记日志降级，绝不阻断派单。显式 reqId / #REQ-n / #PMO-n token 优先级不动（不触发派生）。`RequirementServiceDeps.deriveChannelProject` 可注入中性桩（默认实现绑本 service 的 requirementStore + ProjectReadPort.get，只查不建、零副作用）——单测务必注入（同 findChoreProject 等桩模式）
- 状态汇总走事件驱动（`workunit.status_changed`），不做轮询；#703 起终态集不再含 in_review，merge queued/running 或待人工确认的 WU 不会把 REQ 提前汇总为 done，真实终态 = done/completed/failed/closed
- **requirement.created/updated 已接 SSE（2026-08-24 SSE 负载加深）**：publish 负载 = `{ requirement }`（RequirementData 含 id/title/status/channelId，无需补齐），经 events 模块 workunit-events-bridge 转发到 'events' 频道，topic = requirements（sse.routes 前缀映射）
- **鉴权（2026-07-24 收紧；P2-e 声明式统一）**：createRequirementRoutes 工厂改返回 `{ openRoutes, writeRoutes }`——GET 走 openRoutes（开放），POST/PATCH 走 writeRoutes（route-registry 挂 authNotGuest），路由内不再挂鉴权。
- **批量徽章统计(#387)**：GET /chain-stats?reqIds= 每需求 {finished,total}，finished = deriveDisplayState().workFinished（F6 唯一口径服务端同源）；getChainStats 一次索引扫描 + 别名一次 listAliasProjects 全量扫描解析，查无此需求不出 key（同原 404 口径）。PMO 卡片「任务 x/y」专用，消逐项目 getChain 的 N+1；单次 id 上限 MAX_BATCH_IDS=100。GET 只读，大门层鉴权不变。
- **getChain typed 读模型分区（M2，2026-12-12）**：chain 条目 additive 带 `task.{ac,blockedBy}`/`approval`/`delivery`（与 workunit 域 snapshotToData 同一投影——复用 `toTaskSummary/toApprovalSummary/toDeliverySummary`，经 workunit/index 出口）；Web 链路徽章/泳道/依赖图/AC 聚合消费 typed 分区不再解析 metadata（metadata 字段保留 = M5 前的外部兼容面）。SSE status_changed 就地 patch 时 typed 分区随快照直替（requirementChainStore）。
- **B3a（决策 D2）**：Requirement 增 projectId 字段挂 PMO 项目（工程归属锚点）；#770 起 canonical `RequirementData` 位于本域 persistence-types，仍不加该字段，由本地 `RequirementWithProject` 扩展类型承载，RequirementStore 透传 JSON 运行时无差异。#402：update 解绑（projectId: null）不拦截，但已挂项目且存在无 pmoId 戳关联 WU 时记对账 warn（affectedWorkUnits）——有戳 WU 经戳兜底仍归属原项目（逐 WU 归属口径见 pmo/evidence-summary.ts）。
- **决策 4（别名层）**：别名视图 createdBy='pmo-alias' 只读；`RequirementServiceDeps` 可注入 getProjectByAlias/findChoreProject/listAliasProjects/getProjectByPmoNumber/deriveChannelProject——单测务必注入中性桩（默认实现读真实 ~/.studio/projects，并行测试会被 routes 测试的真实项目串扰）。
- **GET / 无过滤即全量列表**（legacy REQ + PMO 别名视图合并，分页参数无——全量返回）：批次 D-2 项5 PMOPage「需求」索引 tab 消费（配合 chain-stats 批量计数），新增全量消费方注意单页规模。
