# 运行态单文件提交与 WorkUnit 领域拆分实施计划

日期：2026-12-10
状态：M0、M1 已完成，M2–M5 待实施
范围：Studio 运行态持久化、WorkUnit 内部领域边界、执行与交付边界

## 1. 背景与问题

Studio 继续以 npm 单包分发，用户安装后即可运行，不引入数据库服务。项目知识仍沉淀在项目仓库 `.studio`，公共知识仍沉淀在服务启动目录 `.studio`；知识文件保持人可读、可 diff、可随 Git 流转。

本轮改造不否定文件存储，也不重写 AgentLoop。需要解决的是运行态当前的三个问题：

1. `apps/api/src/modules/workunit/persistence.ts` 的一次业务提交需要协调 `events.jsonl`、`index.json`、current projection、per-WU head 和全局 manifest。文件锁提供互斥，但不提供跨文件原子提交，恢复协议因此持续膨胀。
2. `workunit.types.ts` 与 `persistence-types.ts` 把任务、执行轮次、等待、审批、交付、学习和开放 metadata 混在一个聚合里；公开契约仍暴露 legacy metadata。
3. `merge-on-review-pass.ts` 让 LLM 冲突处理靠近真实交付现场，`packages/studio-shared/src/utils/agent-sandbox.ts` 同时承担较多底层隔离细节。这里按架构风险处理，不预设已经发生安全漏洞。

采用渐进替换，不做一次性重写，不同时更换存储、公开 API 和 AgentLoop 调度模型。

## 2. 目标与非目标

### 2.1 目标

- 每个 Run 只有一个运行态原子提交文件：`data/workunits/runs/<runId>/state.json`。
- 每个数据根只有控制面可以写运行态；CLI、Web、Executor、Delivery 和业务模块只能提交语义命令。
- 查询索引、列表投影、SSE 通知和缓存都是可重建派生物，不再是运行态正本的一部分。
- Task、Run、Attempt、Wait、Approval、Delivery、Effect/Receipt 在内部逻辑分型，但不机械地拆成多份持久化文件。
- 保持现有 REST/SSE 外部行为；内部拆分完成前不强迫前端同步改造。
- 保持知识目录、知识正本格式和 AgentLoop 的角色生命周期不变。

### 2.2 首版概念映射

为控制迁移范围，首版不新增一套用户可见 ID：

- **Task**：现有 WorkUnit 的稳定业务身份与用户可见任务信息。
- **Run**：该 WorkUnit 从创建到终态的一次完整生命周期；首版与 WorkUnit 一一对应，`runId` 复用现有 WorkUnit ID。
- **Attempt**：现有 Assignment，保留现有 Assignment ID、链接轮次和 fencing 语义。
- **Approval**：现有 attestation、人工确认与评审结论的内部逻辑视图。
- **Delivery**：现有 mergeIntent、mergeReceipt、验证与清理状态。
- **Effect/Receipt**：继续承担跨聚合副作用的持久意图、幂等和恢复。

首版只是逻辑分型，不创建独立 Task 文件、Attempt 文件或 Approval 文件。未来若允许一个 Task 多次 Run，再新增映射，不重写本次状态格式。

### 2.3 非目标

- 不引入 SQLite、关系数据库或数据库服务。
- 不把 `.studio` 知识正本改为二进制索引。
- 不增加中央 Agent 调度器，不合并每角色逻辑 loop。
- 不删除租约、心跳、fencing、Assignment、Effect/Receipt 或真实 Git 对账。
- 不在本计划中改变知识作用域和知识文件布局。
- 不同时重写前端；公开契约确需不兼容变化时另开版本化工单。

## 3. 目标设计

### 3.1 单写者控制面

在 WorkUnit 语义写口内形成 `RunCommandHandler`，它是运行态唯一写入口：

- 进程内的 AgentLoop、Executor、Delivery、审批和恢复逻辑调用语义命令，不直接获得物理 Store 写句柄。
- 进程外 CLI 和其他入口走现有 HTTP 控制面；不为本次改造另造通用 IPC。
- 命令携带 `runId`、`expectedRevision`、操作类型和必要的 Attempt/fencing 信息。
- 同进程命令串行提交；迁移期继续沿用现有跨进程锁，目标运行态只允许一个活动写入服务。
- AgentLoop 仍负责观察、认领、执行和结果生成，但状态落盘统一经过控制面。这不改变其角色调度模型。

现有 `WorkUnitService` 可先作为兼容门面，内部逐步改为命令适配器，避免一次性修改全部调用方。

### 3.2 单文件提交协议

`state.json` 至少包含：

- `schemaVersion`、`runId`、`revision`、`updatedAt`；
- Task 业务字段与当前生命周期状态；
- 当前 Attempt、历史 Attempts 与 fencing 信息；
- Wait、Approval、Delivery 状态；
- Effect/Receipt 与稳定幂等键；
- 必须可靠投递的内部 outbox 记录。

每次更新只有一个提交点：

1. 在写者串行队列中读取最新状态并校验 revision、Attempt fencing 和领域不变式。
2. 计算完整的新状态，不做跨文件拼接提交。
3. 写同目录临时文件，完成 flush/fsync。
4. 原子 `rename` 替换 `state.json`，必要时 fsync 父目录。
5. 提交后更新内存索引并通知派生消费者；派生数据落后或损坏均可重建。

读侧只能看到旧版本或新版本，不能看到半份 JSON。revision 防止丢失更新，Attempt fencing 防止迟到执行结果覆盖新轮次。

### 3.3 事件与副作用

- `state.json` 是 Run 当前态和恢复的唯一正本；全局 `events.jsonl` 不再参与每次提交。
- 必须可靠处理的内部通知放入同一状态文件的 outbox，随状态一起原子提交，再由消费者按稳定 ID 幂等处理。
- EventBus/SSE 仍是提交后的即时通知，不承担恢复正本职责。
- 跨聚合副作用仍按至少一次执行处理，以真实外部状态和 Receipt 对账；不宣称文件系统能提供跨目录事务。
- 历史 events 保留用于迁移和审计回查，不再作为新写入协议的一部分。

### 3.4 查询索引

- 启动时从各 `state.json` 重建内存索引和列表投影。
- 写后在 state 提交成功的同一控制面流程中更新派生索引；派生索引允许稍后落盘。
- 点查直接读取目标 Run；列表查询只读索引，不折叠历史事件。
- 索引带 Run ID + revision，启动对账可发现缺失、陈旧和多余项。
- 使用现有性能基线决定是否需要持久化列表缓存；缓存不是正确性的前提。

## 4. 分阶段实施

每个阶段独立建实现票、独立提交和评审。前一阶段验收未通过，不开始下一阶段。

### M0：冻结行为契约与写者清单

**改动**

- 盘点所有 WorkUnit/Run 写入口、调用进程和恢复入口，形成「调用方 → 语义命令 → 物理写入 → 提交后事件」矩阵。
- 为现有公开 REST/SSE、Assignment fencing、Effect/Receipt、merge receipt 和恢复行为补齐缺口测试。
- 固化 legacy 数据夹具：active、waiting、in_review、done、closed/deleted，以及包含 Assignment、Effect、merge 状态的样本。
- 记录当前性能基线和 npm 首启行为。

**边界**

- 不改磁盘布局，不改运行行为。
- 不迁移 `workunit-service-split.test.ts` 这类源码字符串/方法数量钉线所描述的内部结构；新测试只钉外部行为和不变式。

**验收**

- 写者清单覆盖生产代码与启动恢复路径。
- 现有关键行为均有可重复执行的行为测试。
- 后续迁移可以用同一组夹具比较迁移前后语义。

#### M0 落地记录（2026-12-10）

- 写者矩阵、提交后事件、行为测试映射与基线：`docs/architecture/run-state-writer-inventory.md`。
- 固定 v11 磁盘语料：`apps/api/src/modules/workunit/__tests__/fixtures/legacy-v11/`；包含事件正本+陈旧索引+删除墓碑，以及无事件直写+legacy pending 两组场景。
- 行为测试：`legacy-v11-corpus.test.ts` 通过启动对账公开入口比较独立 expected，不使用当前类型现场生成旧数据。
- 真实 npm tarball 首启基线：健康检查 8,297 ms、首页 200、新数据区 v11；详见写者清单文档 §7。
- 未改生产代码、公开契约或磁盘布局。

### M1：先收口单写者，保留旧磁盘协议

**改动**

- 新增 `RunCommandHandler` 和最小命令集合，先承载 create、claim、transition、recordStepResult、waiting/resume、approval、delivery settle、effect/receipt。
- 将 `updateMetadata`、通用 snapshot mutator 和剩余直接物理写路径收编为语义命令。
- AgentLoop、Executor、Delivery 和 Web 只经过门面提交命令。
- 此阶段底层仍调用现有 `commitSnapshot`，因此风险面集中在调用边界，不同时改变恢复格式。

**验收**

- 静态边界测试证明业务模块不能绕过命令处理器直接写物理 Store。
- 并发认领、迟到 Attempt 回写、审批与交付竞争行为与改造前一致。
- 公开 API、SSE 和现有真实 Git 恢复测试保持绿色。

#### M1 落地记录（2026-12-11）

- 新增 `run-command-handler.ts`：同一物理 Store 共享串行队列，命名命令覆盖 Task/Run、Attempt、Wait、Approval、Delivery、Effect/Receipt、metadata、派生、trace、Mandate、维护和恢复；单命令失败不阻断后续提交。
- CRUD/claim/transition 直接提交、通用 metadata/snapshot mutator、启动对账和 lease refresh 全部经过命令处理器；现有 `WorkUnitService`、`ExecutionJournal`、`WaitingGate`、`EffectService` 等保持兼容门面。
- 队列只包物理提交，不包 Git、验证、网络或其他外部副作用；底层仍走 v11 `commitSnapshot`/CAS/fencing，公开 API、SSE、磁盘布局和恢复格式未改。
- 静态边界覆盖直接物理写、方法别名和普通 `execute` 伪装；行为验证复用 M0 的并发认领、迟到 Attempt、审批/交付竞争、Effect/Receipt 与真实 Git 测试接缝。
- 验证：`pnpm verify`（test + typecheck）、`pnpm lint:cycles` 及改动文件定向 eslint 全部通过。

### M2：实现 RunStateStore 与 v12 迁移

**改动**

- 先修订 `docs/architecture/data-directory-contract.md`，登记 `runs/<runId>/state.json`、新提交点、派生索引和 v12 迁移；契约修订与迁移实现同提交。
- 实现 `RunStateStore`：schema 校验、revision CAS、Attempt fencing、原子写入、启动扫描和损坏处理。
- 在 `packages/studio-shared/src/migrations/` 增加 v12 纯迁移链与启动接入。
- 迁移前停止新写入并备份受影响数据；先按现行协议处理 legacy pending/index，再折叠 events，不能假设所有历史状态都只存在 events 中。
- 每个 Run 独立写临时文件并原子替换；全部校验通过后才更新 `data/manifest.json` 为新版本。
- 迁移后保留旧 events/index/current 为只读遗产，不在本票删除。

**迁移完整性**

- 幂等：重复执行不改变结果。
- 可重入：中途被杀后下次启动继续。
- 失败拒启：任何校验失败都不启用新写者，并报告备份位置。
- 对账：比较 Run 数、ID 集、终态、当前 Attempt、Effect/Receipt、Delivery 和关键业务字段。
- 回滚：恢复备份和旧 manifest；新版本已接受新写入后不支持静默降级。

**验收**

- 对写文件、flush、rename、manifest 更新各故障点做中断测试，重启后只能得到完整旧态或完整新态。
- v11 夹具迁移前后语义等价，重复迁移结果一致。
- 半行 events、legacy pending、缺失或损坏 projection 按现行恢复语义处理后迁移。
- 不经过全局 events/index/current/manifest 多文件提交即可完成一次新 Run 更新。

### M3：切换读模型、outbox 与恢复

**改动**

- 点查、列表、观察协调器和恢复包改读 RunStateStore/内存索引。
- 将可靠内部通知纳入 state outbox；SSE 仅做即时唤醒。
- 启动恢复只扫描 Run 当前态及未完成 Attempt/Effect/Delivery，不再重放全局事件才能恢复当前态。
- current/index/manifest 退出正常写路径；需要保留的查询产物统一标记为可重建派生物。
- 删除已经失效的旧恢复分支前，先以新协议行为测试覆盖相同故障场景。

**验收**

- 任意 Run 的 state 文件可独立恢复其任务、Attempt、等待、审批、交付和副作用状态。
- 删除全部派生索引后重启，列表和点查结果一致。
- 多角色并发执行、Web 审批和 Delivery 回写不存在丢失更新。
- 提交后通知在进程重启后可按稳定 ID 恢复，不重复触发已完成副作用。

### M4：拆 WorkUnit 内部领域模型并收敛 metadata

**改动**

- 在 Run 状态内部拆出 Task、Execution、Attempt、Wait、Approval、Delivery、Effect/Receipt 类型和语义命令。
- `WorkUnitData` 暂由兼容适配器组合输出，保持公开 REST 契约稳定。
- 对开放 metadata 做字段普查：执行字段归 Execution，等待字段归 Wait，评审字段归 Approval，交付字段归 Delivery，学习字段归对应业务域。
- 新写入只接受 typed 字段；开放 metadata 先降级为 legacy 只读兼容，再按公开契约版本退役 `[key: string]: unknown` 和通用写入口。
- 将 plan ruling/direction 从通用 review 端口移回 PMO 用例；WorkUnit 只保存等待和结论事实。
- 将知识 outcome/提取的具体组装从 `loop-record-result.ts` 移到知识域处理器；Run 只携带通用、可恢复的 outbox/Effect envelope。
- 用行为契约替代文件行数、prototype 数量、源码字符串等结构钉线。

**验收**

- WorkUnit 不再依赖 PMO 裁决或知识提取的具体业务结构。
- 新代码不能通过开放 metadata 绕过 typed 状态机。
- 既有客户端仍读到相同公开数据；不兼容字段退役单独走契约版本。
- `pnpm lint:cycles` 不新增豁免。

### M5：隔离 Agent 执行与最终交付权限

**改动**

- 将「LLM 提出冲突解决结果」与「确定性交付器写目标分支」分开。
- LLM 只在一次性冲突解决工作区操作，不持有最终 merge、目标分支推进或 Receipt 签发权限。
- Delivery 重新读取真实 Git 状态，校验来源/目标、冲突解决结果和验证证据后，执行最终合并并写 Receipt。
- 保留现有 delivery leg lock、Mandate、Effect/Receipt、恢复和重复合并防护。
- 先为 `agent-sandbox.ts` 当前权限语义补行为测试，再把交付器缩到所需最小权限；不在没有等价验证的情况下自写另一套沙箱。

**验收**

- 使用真实临时 Git 仓库覆盖冲突、冲突解决失败、重复恢复、目标分支已前进和验证失败。
- LLM 工作区不能直接推进最终目标分支；只有 Delivery 能生成被系统接受的 merge Receipt。
- 崩溃恢复不会重复合并、冒认后续 HEAD 或清理仍有用途的现场。

## 5. 验证策略

### 5.1 每阶段最小验证

- 运行改动文件及其直接依赖的行为测试。
- 按仓库治理执行 `pnpm verify`，使用新鲜结果作为交付证据。
- 执行 `pnpm typecheck` 和 `pnpm lint:cycles`；性能相关阶段执行 `pnpm perf:gate`，保持现有回归门槛。
- 同步实际改动涉及的 `CONTEXT.md` 与数据目录契约，不把旧协议描述留在现行文档中。

### 5.2 持久化专项

- 故障注入覆盖临时文件写入、flush/fsync、rename、目录同步和索引更新。
- 真实 `kill -9` 后重启，验证旧态/新态二选一、幂等恢复和有限重试。
- 并发测试覆盖多角色 loop、Web 审批、Delivery 回写和迟到 Attempt。
- 迁移测试覆盖所有生命周期状态、legacy pending、删除墓碑和副作用记录。
- 不通过 mock 文件系统替代全部真实崩溃测试。

### 5.3 npm 用户场景

在 M2/M3 切换后执行真实发布形态验证：

1. `pnpm build:npm` 并生成实际 tarball。
2. 在临时目录安装该 tarball，以空 `STUDIO_HOME` 启动服务。
3. 创建并执行真实 WorkUnit，完成等待恢复、评审、Effect 重试和重启恢复。
4. 验证项目仓库 `.studio` 与服务启动目录 `.studio` 的知识读写路径及内容未受运行态迁移影响。
5. 验证列表、详情、SSE 和已有 CLI 控制面行为。

## 6. 总体验收标准

- 一次 Run 更新只有一个正本提交文件，不再依赖多文件写入顺序保证正确性。
- 任意崩溃后，状态要么完整旧版、要么完整新版；派生索引可删除并重建。
- legacy 数据迁移幂等、可重入、失败拒启，关键状态逐项对账通过。
- stale Attempt 无法覆盖新 Attempt；外部副作用仍凭稳定 ID 和真实状态去重。
- WorkUnit 内部不再以开放 metadata 承载新领域行为，跨域端口不包含 PMO/知识实现细节。
- LLM 冲突解决与最终目标分支写权限分离。
- REST/SSE、npm 安装首启、知识目录和 AgentLoop 角色模型保持兼容。
- 所有相关测试、类型检查、依赖边界检查和性能门通过。

## 7. 风险与处置

- **启动扫描大量 state 文件变慢**：先用现有规模基线测量；需要时增加可重建列表缓存，不恢复多文件提交协议。
- **收口写者后出现队列等待或重入死锁**：命令处理不持锁等待外部 LLM/Git/网络；外部完成后再提交新命令。
- **outbox 随历史增长**：只保留未决项及必要去重卡，已完成记录按明确保留规则压缩，正本状态不受影响。
- **迁移大历史耗时或失败**：启动前备份、逐 Run 原子迁移、完整校验后才切版本；失败不开放新写入。
- **内部拆分被结构测试绑死**：先补行为契约，再删除结构钉线，不用修改断言来掩盖行为变化。
- **一次性改造范围过大**：严格按 M0–M5 分票；任何阶段可停在兼容门面，不以后续阶段未完成为由留下半套提交协议。

## 8. 推荐执行顺序

按 `M0 → M1 → M2 → M3 → M4 → M5` 串行实施。M2/M3 是同一持久化切换的连续两张票，必须在同一交付窗口完成并验证，不能长期停在双协议并存状态；其余阶段可独立交付。

第一批只启动 M0：行为契约、写者清单和迁移夹具。M0 评审后再授权 M1，不在本计划票中直接改实现。
