# 运行态单文件提交与 WorkUnit 领域拆分实施计划

日期：2026-12-10
状态：M0、M1、M2、M3、M4、M5、M6 已完成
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

#### M2 落地记录（2026-12-11）

- 契约先行修订 `docs/architecture/data-directory-contract.md`（§2①、§4、§5）：登记 `data/workunits/runs/<runId>/state.json`、单文件原子提交协议（tmp + 文件 fsync + rename + 目录 fsync）、派生索引定位、v12 迁移顺序、旧 `events.jsonl`/`index.json`/`current/` 只读遗产与回滚纪律。
- 新增共享 `@dommaker/studio-shared/run-state`：`RunStateStore<TSnapshot>`（严格 schema 校验、`schemaVersion/runId/revision/updatedAt`、revision CAS、Attempt fencing、启动扫描、内存索引、损坏 fail-closed）与纯恢复 codec（v11 index 双格式 fold、events 归约、半行 fail-closed、legacy-pending 恢复）；`WorkUnitStore` 委托同一 codec，不复制恢复语义。
- `FileStoreBase` 新增 `writeJsonAtomic`（同目录临时文件 + 文件 fsync + rename + 父目录 fsync，新建 run 目录时连带 fsync `runs/`）与 `syncDirectory`；迁移 runner 的 manifest 写入同样升级为文件+目录 fsync，并支持 `MigrationHooks` 注入故障。
- `packages/studio-shared/src/migrations/` 接入 v12（`v12-workunit-run-state`，`CURRENT_SCHEMA_VERSION = 12`）：持 `workunits/lock` 先处理 legacy pending/index 再 fold events，逐 Run 原子写并对账 Run 数/ID 集/业务快照（含终态、Attempt、Effect/Receipt、Delivery metadata），通过后才抬 manifest；已有一致 state 跳过重写，删除墓碑不生成 Run，重复迁移字节一致；API 组合根 `core/store.ts` 暴露 `getRunStateStore()`，正常读写仍保留 v11 待 M3 切换。
- 验证：新增 27 个 RunStateStore 测试（含 4 个真实子进程 `SIGKILL` 中断恢复）、15 个 v12 迁移测试（含 4 个写入故障点、manifest 故障点、对账篡改拦截、真实子进程 `SIGKILL` 续跑）与 API 侧语料等价测试；M0/M1 边界、持久化回归、`pnpm typecheck`、`pnpm lint:cycles` 通过；存储层 `perf/bench.ts` 达标。`pnpm perf:gate` 在基线 `scripts/perf/scale.ts` 父进程未注册 `agentStates` 端口处失败（#770 既有问题，与 M2 无关）。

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

#### M3 落地记录（2026-12-11）

- 切换读写模型：`WorkUnitStore` 以 `RunStateStore<WorkUnitSnapshot>` 为物理提交引擎，`core/store.ts` 中 `getWorkUnitStore()` 与 `getRunStateStore()` 共享同一实例；正常写只原子提交 `data/workunits/runs/<runId>/state.json`，点查直读目标 state，列表/AgentLoop 观察协调器/恢复包/Effect 与 Delivery 启动恢复统一读内存索引或快照读口，不再以全局 events fold 为恢复前提。旧 v11 协议实现保留在 `persistence/legacy-v11-store.ts` 供迁移等价性测试参照，正常路径不再写 `events.jsonl`/`index.json`/`current/`/`manifest.json`。
- CAS 与 fencing 兼容：`RunStateStore` 支持锁内 `guard`、`preserveSnapshotUpdatedAt` 与可选 `expectedRevision`；`commitSnapshot` 继续兑现 `expectedUpdatedAt` / `expectedAssignmentId` 冲突语义（抛 `WorkUnitSnapshotConflictError`），多角色并发认领、审批与 Delivery 竞争重试、迟到 Attempt 回写拒绝均保持原行为。
- Outbox：状态迁移与评审证据写在同一 `state.json` 提交中追加稳定 ID outbox；提交后锁外经 `eventBus` 即时派发（REST/SSE 契约不变），成功后经命令队列 `ackOutbox` 标记 `processedAt`（不改业务 `snapshot.updatedAt`），按 7 天/每 Run 50 条压缩；启动 `reconcileWorkUnitIndex()` 扫描 state 重建索引并续投未处理通知，已完成 Effect 由 Receipt 幂等跳过。删除 Run 直接移除 state 并 best-effort 发 `workunit:removed`。
- 竞态修复：`RunStateStore.scan()` 只清理属主 pid 已死或超 60s 的孤儿 `.tmp-*`，修复并发读扫描误删活写者临时文件导致 `rename ENOENT` 的问题；跨进程列表经 `workunits/`+`runs/` 目录代际戳自动重扫。
- 终审修复（6 项持久化竞态与保留纪律）：① `withWriteLock` 在跨进程锁内取样代际，代际戳改为 `runs/` + 各 Run 目录 mtime/ctime，消除放锁后他进程写入被误标新鲜的间隙及 lock 建删自失效；② v12 迁移重入遇已存在损坏 `state.json` 直接拒启不洗白；③ 新增 `RunStateStore.upsert` 锁内原子 check-and-write，`commitSnapshot`/`upsertSnapshot` 消除锁外预读与 `remove` 夹入竞态，`commitRemoval` 去掉多余预读 revision；`upsert` 的 `expectedAssignmentId` fencing 对称校验（含显式 `null`），目标已被并发删除时迟到 Attempt 回写抛冲突，绝不重建 Run/reset revision；④ `scan()` 连续 3 次代际不稳抛带 `runsDir` 错误拒启，不返回空索引；⑤ `remove()` 走 `unlinkFileAtomic` fsync 父目录（含 `afterUnlink` 故障注入与 SIGKILL 恢复测试）；⑥ 30 天窗口内 `activity` 摘要不受 200 条 cap 截断（cap 只作用于无 activity 的普通已处理条目），高频 >200 活动删投影重建完整且重启水位零重复。
- 评审修复（Overview 指标与启动拒启）：`FileWorkUnitEventLogReader` 升级为 legacy `events.jsonl` + v12 outbox `activity` 摘要的复合已提交事件读口（`WorkUnitEventLogPosition.v12` 按 Run revision 去重，ack 时剥离大快照并保留 30 天/200 条活动摘要），纯 v12 与迁移根的 Overview 新建/认领/NEED_INPUT 统计、重启水位与投影重建均保持原口径；`reconcileWorkUnitIndex()` 移除 non-blocking 吞错，RunState 扫描/校验/恢复失败向上抛错由 `bootstrap()` `exit(1)` 拒启。
- 测试夹具适配：`skill-demotion.test.ts`、`token-usage.service.test.ts` 与 `scripts/perf/scale.ts` 原先绕过启动迁移直接手写 v11 `index.json` 种子；切换后改为写入等价的 v12 `runs/<id>/state.json`，全部业务断言不变。`scale.ts` 独立 harness 未注册 `ChannelMessageReadPort` / `agentStates` 等端口的既有问题保持原样，未在本票修复。
- 验证：新增 `run-state-protocol.test.ts`（独立 state 恢复全要素、删派生物重启一致、并发认领/审批/Delivery/迟到 Attempt、outbox 崩溃续投与子进程重启、损坏 fail-closed、真实 REST/SSE）与 `RunStateStore` outbox/并发扫描单测；workunit/agent-loop/events/bootstrap/core/ops/channels/triggers/requirements/pmo/shared run-state/migrations 定向回归 3437 项通过；`pnpm typecheck`、`pnpm lint:cycles`、`pnpm verify` 通过；`pnpm perf:gate` 的 scale 阶段仍停在独立 harness 端口未装配（见交付记录）。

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

#### M4 落地记录（2026-12-11）

- **Run 内部 typed 分区与兼容适配**：新增 `workunit/run-partitions.ts`，在同一 `WorkUnitSnapshot`/`state.json` 内定义 `RunTaskState`（列字段 + 静态任务定义视图）、`RunExecutionState`、`RunWaitState`、`RunApprovalState`、`RunDeliveryState`；Attempt 复用 `assignments/currentAssignmentId`，Effect/Receipt 复用 `effects/effectReceipts` 与通用 outbox envelope。不新增持久化文件、不改 `runId`/Assignment ID、不抬 `state.json` `schemaVersion`（additive 可选分区，旧 v12 state 无分区时只读回退 `metadata`）。`projectSnapshotMetadata`/`parseSnapshotMetadata` 作为唯一兼容适配器组合公开 `metadata` JSON（无分区时原串透传），REST/SSE 与内部读口形状和值保持一致。
- **metadata 普查与写口收编**：完整字段普查表落 `docs/architecture/run-state-writer-inventory.md` §9。`WaitingGate`、`ExecutionJournal`、`WorkUnitLifecycleService.persistSnapshot`、`WorkUnitCrudService.update`、`MandateService`、`legacy-migration.ts` 全部经 `mutatePartition`/`applyMetadataToSnapshot`/`replaceMetadataOnSnapshot` 写入 typed 分区并清除 legacy 同名键。Discord retry、ops trigger-pending 自动关闭留痕、role-memory `memoryExtractedAt`、巡检 opportunity 流转分别收编为 `ExecutionJournal.markRetry`、`DerivationLedger.markAutoClosed/markMemoryExtracted/resolveOpportunity`；`WorkUnitService.updateMetadata` 标 `@deprecated legacy`。AST 边界扫描新增 `domain-metadata-patch` 与分区 mutator 越域检测，开放 `repository.mutate` 白名单仅剩 `derivation-ledger.ts`、`trace-link.ts`。
- **plan ruling/direction 归 PMO**：`WorkUnitReviewPort` 移除 `validateRulingItems/applyPlanRuling/isPlanRulingError/validateDirectionPick/applyPlanDirection/isPlanDirectionError`；PMO 新增 `submitPlanRuling`/`submitPlanDirection` 用例（404/409/400 守卫与原文案不变）与 `pmo/plan-decision.routes.ts`，由 `route-registry.ts` 挂在 `/api/v1/workunits`（`authNotGuest`），公开 URL/契约/客户端行为不变。`WaitingGate` 删除 `clear-plan-ruling/clear-plan-direction`，`resume` 在同一锁内清等待事实并注入结论回复，WorkUnit 不依赖 PMO 裁决结构。
- **知识学习组装归知识域**：新增 `knowledge/execution-learning.ts`（`recordStepLearning`/`buildStepLearningSource`），承接原 `loop-record-result.ts` 的 outcome/evidence 派生、`recordOutcome`、`extractFromExecution` 与 `knowledge-extraction` Effect 入队；agent-loop 只传通用步结果，Run 仅持有通用可恢复 Effect envelope 与稳定幂等键。
- **结构钉线替换为行为契约**：删除 `workunit-service-split.test.ts`、`knowledge-service-structure.test.ts` 及 `knowledge-service.test.ts` 的 prototype 数量钉线，改造 `dependsOn-cleanup.test.ts`；新增 `workunit-service-contract.test.ts`（owner 独立注入 + 门面组合）、`run-domain-partitions.test.ts`（四分区并发/legacy 只读/独立恢复/REST+SSE wire）、`execution-learning.test.ts`、`knowledge-ports-contract.test.ts`、`pmo/__tests__/plan-{ruling,direction}.routes.test.ts`。
- **运行时防绕过加固（复审）**：`WorkUnitService.update`/`updateMetadata` 运行时统一调用 `assertNoDomainMetadataKeys` 拒绝四分区领域键（含变量/断言/别名/`undefined` 清除，抛 `DOMAIN_METADATA_WRITE_FORBIDDEN`）；分区 mutator 移出公共 barrel；`Trigger executeUpdateAction` 先完整校验再写入；超时释放（`ExecutionJournal.recordTimeoutRelease`）、B2 守卫（`markTestWorkUnitGuard`）、合并清理与冲突审计（`markMergeCleaned`/`recordMergeResolution`）全部收编为命名命令，并补变量形式 patch 运行时拒绝与 Trigger 零副作用测试。
- **边界与验证**：未改治理手写段，未实施 M5 沙箱/交付权限改造；`pnpm lint:cycles` 零新增豁免。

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

#### M5 落地记录（2026-12-11）

- **沙箱最小权限收敛（复用 SEC-05 机制）**：`packages/studio-shared/src/utils/agent-sandbox.ts` 新增可选 `profile: 'conflict-resolution'`（缺省 profile 与普通 Agent、WU verification 权限完全不变）。该 profile 要求标准 linked worktree + 可信 `gitCommonDir`，仅将 `objects/` 与当前一次性 worktree 私有 `gitDir` 挂为可写，共享 `refs/`、`packed-refs`、`logs/` 继承 common-dir 只读挂载；宿主侧 `acquireSharedGitPermissions` 同步只放宽 `objects` 与私有 `gitDir`，不触碰共享 `refs/`、`logs/` 属组与权限。detached HEAD 下 LLM 可正常编辑、暂存、提交候选 merge commit，但 `update-ref`/`branch` 写共享引用被文件系统只读直接拒绝。`SystemExecutorOptions` 与 WorkUnit `execution` 端口透传 `sandboxProfile`。
- **冲突提案与最终交付两阶段分离**：`merge-on-review-pass.ts` 第一阶段在腿锁内尝试确定性 `git merge --no-ff`；冲突则立即 `merge --abort` 恢复真实目标 checkout，由 Delivery 在 `worktrees/conflict-resolution/<wuId>-<uuid>` 一次性 detached 工作区内先做一次确定性 rebase 重试（k3 复审恢复项）：rebase 成功则记录 `mergeIntent.rebasedSourceHead` 并直接由 Delivery 合入（全程零 LLM，Receipt 记录 `sourceCommit` 供恢复与分支清理核验）；rebase 仍冲突则安全中止并复现 merge 冲突现场，持久化 `mergeResolution`（绑定 `intentId`、预期 `sourceHead`/`targetHead` 与属主 `ownerPid`/`ownerStartedAt`）后释放腿锁。真实任务 worktree 与任务分支在最终合入前均不被改写。LLM 在锁外经 `conflict-resolution` profile 只写该一次性工作区；LLM 返回后重新获取腿锁、重读 WU/Mandate/mergeIntent 与真实分支 HEAD：目标已前进或来源已变化即 fail-closed 转人工，不冒认后续 HEAD。
- **确定性提案核验与最终 merge**：新增 `merge-conflict-proposal.ts`，在最终写目标前核验工作区无未提交杂质（仅忽略沙箱自身 `.daemon/` HOME）、无进行中 merge/rebase、候选 commit 双父提交精确绑定预期来源/目标 HEAD、相对 `git merge-tree --write-tree --name-only` 自动合并树的改动严格限于冲突文件集合；冲突标记按完整冲突块/未闭合 7 字符标记识别（含 diff3 `|||||||`），单独 `=======` 的 Markdown Setext 标题不误判。全部通过后才由 Delivery 在真实目标 checkout 执行最终 `git merge --no-ff <proposalCommit>`，复核合并树一致、HEAD 与 ancestry 后，经 M4 typed Delivery 命令 `settleMerge` 与持久 Effect/Receipt 落账；`settleMerge` 同步增加回执 `id` 与当前任务/`mergeIntent.id` 绑定（`merge-receipt-mismatch`），拒绝跨任务/跨轮次回执。合并上下文收敛为命名 `ProposalApplyContext`。
- **恢复、属主判活与清理**：最终 merge 的第二父提交为已核验提案或 rebase commit，`findMergeCommitFromHistory` 按预期第二父提交定位真实 merge commit，崩溃恢复不重复 merge、不冒认后续 HEAD。冲突工作区属主经 `ownerPid` + `/proc` 启动时间判活：属主仍存活时并发非恢复调用返回 `lock-busy`，不清理在用现场、不重复起会话；属主已死或属主缺失时，后续非 recovery 重试即可直接认养合规提案或清理陈旧现场重建，不再依赖 `options.recovery` 才能解开。Phase 2 应用前复核目标 checkout 干净且 HEAD 未偏离；验证/失败/恢复完成后清理一次性冲突工作区，rebase 路径在原分支 tip 未直接合入时经已核验 `sourceCommit` 安全删除任务分支。`core/exec-async.ts` 为 `execTrustedAgentGitAsync` 增加可选 `allowExitCodes`，供 `git merge-tree` 冲突退出码 1 时读取 stdout 树 OID。
- **测试**：新增 `agent-sandbox.test.ts` 冲突 profile 行为测试、`merge-conflict-delivery.test.ts`（14 项真实临时 Git 仓库测试，含真实沙箱内越权推进拒绝、确定性 rebase 零 LLM 合入/崩溃恢复/rebase 冲突不丢现场、冲突成功/失败、目标前进、目标未提交改动保护、并发在途提案保护、验证失败、两种中断恢复、伪造/跨轮次 Receipt 拒绝、PMO 集成分支冲突）、`merge-on-review-pass-process.test.ts`（锁外提案提交后崩溃恢复、非 recovery 重试认养死属主已提交提案、非 recovery 重试重建未提交死属主现场）及 `merge-on-review-pass.test.ts`（含普通冲突块、diff3 块、未闭合标记与合法 Markdown Setext 标题用例）。`pnpm typecheck`、`pnpm lint:cycles` 零新增豁免通过。

### M6：最低支持版本闸门、显式迁移与读口径收口

**改动**

- 契约宣布最低支持 schema 版本（= 当前 v12）与升级窗口：含 v11 代 WorkUnit 数据的数据区必须经显式迁移进入 v12，正常启动不再自动迁移旧数据。
- 增加可执行的最低版本闸门：正常启动路径对含 v11 数据且低于支持版本的数据区 fail-closed 拒启，错误指向显式迁移命令 `studio migrate`；全新数据区自动建链不受影响。
- 正常 event-log/Overview 请求路径移除 v11 `events.jsonl` 合并：`FileWorkUnitEventLogReader` 收口为 v12 outbox 活动读口；v11 读取只保留在显式迁移实现（shared legacy codec）与 `legacy-v11-store.ts` 等价性参照。
- 明确 v12 内旧 metadata 回退（M4 additive 分区缺省回退，正常读行为，旧 v12 数据展示不受影响）与 v11 格式迁移是两回事。
- 保留并补强固定脱敏语料：在途 Run、缺失字段、畸形 JSON、重复迁移、SIGKILL/写盘中断恢复；重复迁移不得产生重复状态或副作用。

**验收**

- 低于支持版本的正常运行 fail-closed，错误信息指向 `studio migrate`；显式迁移完整兑现备份/恢复/幂等/可重入/对账。
- Overview/event-log 正常路径对 v11 `events.jsonl` 零读取；迁移根统计窗口自迁移后 v12 活动起算，投影 key 原位复用。
- 旧 v12 数据（无 M4 分区）展示与 metadata 回退行为不变。
- 迁移、run-state、event-log/Overview、启动装配相关测试与 typecheck 全绿。

#### M6 落地记录（2026-12-12）

- **契约先行**：`docs/architecture/data-directory-contract.md` §2①、§4、§5 修订——登记最低支持版本与升级窗口、metadata 回退 ≠ v11 格式迁移的澄清、Overview v12-only 读口、显式迁移纪律；README 补「数据区升级」用户可见说明。
- **最低版本闸门（可执行）**：`packages/studio-shared/src/migrations/index.ts` 新增 `MIN_SUPPORTED_SCHEMA_VERSION`（= CURRENT）与 `hasLegacyV11WorkUnitData` 探针（events.jsonl 非空 / index.json / current 投影 / legacy-pending）；`runMigrations` 正常路径对「版本低于最低支持且含 v11 数据」fail-closed 抛 `MigrationError`（指向 `studio migrate`，不备份、不动 manifest、不建 runs/）；新增 `runMigrationsExplicitly`（= `allowLegacyUpgrade` 显式模式）与 CLI `studio migrate`（`apps/api/src/cli/migrate.ts`，打印备份位置与结果）。全新数据区（无 v11 文件）正常启动自动建链，npm 首启路径不变；v12 已迁移根保留的只读遗产不触发闸门。
- **闸门收紧（2026-12-12 Spec review 修复）**：兼容断面明确为「v11 只能显式迁移」——`schemaVersion < 12` 且**已有旧 manifest 的数据区无论是否有 WU 数据一律拒启**（此前只看 v11 数据探针，纯非 WU 旧区会被静默自动升级）；全新无 manifest 区仍放行，无 manifest 但有 v11 文件的旧区仍按探针拒启，v12 已迁移根不误伤。补测试「旧 manifest 无 WU 数据拒启 + 显式入口放行」，契约 §5 与 README 措辞同步。
- **读口径收口**：`FileWorkUnitEventLogReader` 删除 legacy 合并（`readLegacyDelta`/`committedOffset`/代际 reset），构造必填 `runStates`，只按 v12 outbox activity + Run revision 游标增量返回；`WorkUnitEventLogPosition.dev/ino/offset` 退役恒 0（旧投影存量值被忽略），`sourceId` 与投影锁路径原位保留。v11 事件读取只保留在 shared legacy codec（迁移实现）与 `legacy-v11-store.ts`（等价性参照），未删除。
- **评审修复（2026-12-12 Spec review）**：① reset 语义补齐——Run 整批删除不 reset（游标随 Run 消失自动丢弃）；代际回绕（state 被别代版本替换：revision 更低或同 revision 但 `updatedAt` 不同，如备份还原/整单重建）读口 `reset=true` 并**一次性**全量重放（投影整窗重建），正常增量游标语义不变、不每次全量重放；`WorkUnitEventLogPosition.v12` 游标值升级为 `{revision, updatedAt}` 代际对（同 revision 替换据此识别）。② 旧 Overview 投影（v3 及更早，含 v11 时代 byDay 计数）经投影文件版本 v4 一次性失效重建——首次 load 整窗重建、v11 计数不保留，之后回到增量。行为测试：event-log-reader 新增「整批删除不 reset」「代际回绕 reset 一次全量重放+恢复增量」，overview-projection 新增「v3 旧投影一次性重建为 v4 且不再全量重放」。
- **固定语料补强**：v12 迁移测试全部改走显式入口并新增 M6 闸门 describe（v11 fail-closed 指向 `studio migrate`、v0 无 manifest 有数据同样拦截、v12 已迁移根不误伤、全新根放行、显式入口完整迁移）；「重复迁移幂等」补强为零副作用断言（不重写 state、不新增备份、manifest 字节不变、Run 数/revision/outbox 不 duplicated）；在途 Run、缺失字段、畸形 JSON（半行/坏行/缺 id/撕裂尾行）、SIGKILL 与 4+1 个写盘故障点既有覆盖全部保留。
- **Overview 口径**：`v12-overview-activity.test.ts` 迁移根用例改钉 M6 政策（迁移后 workUnitsCreated=0，新写=1，`readCommitted` 增量不重复）；`overview-projection.test.ts` 改经 v12 提交构造事件并新增「v11 events.jsonl 残留不参与正常投影」用例；event-log-reader 测试重写为 v12-only + M6 政策钉线（含坏行/半行零感知）。
- **未改动**：公开 metadata/channels 字段（M5 公开契约项仍按延期处理）、`legacy-v11-store.ts` 及 M0 固定语料文件、迁移四性质实现。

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
