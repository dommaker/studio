# 公开读模型收敛与模块依赖拆解实施计划

日期：2026-12-11
状态：M0、M1 已完成，M2 待实施
范围：WorkUnit 公开读模型、AgentProfile 频道成员关系、模块循环依赖、legacy 升级边界与性能验证

## 1. 背景

v12 运行态改造已经完成。FileStore、RunState 单文件原子提交、单写者、outbox、每角色 AgentLoop 均有明确的产品约束和架构依据，本轮不重新讨论这些决策。

决策依据：

- `docs/plans/2026-12-run-state-file-architecture.md`：npm 单包、无数据库服务、知识文件可读可 diff；首版 Task/Run 一对一，typed 分区共用一个 `state.json`。
- `.studio/legacy-sdd/storage-migration/requirement.md`：Agent Network 运行态从 SQLite/Prisma 迁移到 FileStore。
- `.studio/legacy-sdd/spec-4-auth-workspace-prisma-removal/requirement.md`：迁移完成后删除 Prisma 包。

当前需要处理的是迁移后仍残留的三类问题：

1. WorkUnit 内部 `metadata` 仍经公开契约、REST/SSE 和 Web 泄漏，`apps/web` 需要理解内部持久化形状。
2. `AgentProfile.channels` 与 `channel.members` 的文档语义和实际写入行为漂移，成员关系虽然已以 `channel.members` 为正本，旧字段仍在写入和传递。
3. `scripts/module-cycle-exemptions.mjs` 仍冻结一个 16 模块 SCC，领域模块通过对方 barrel 互调，局部修改难以独立理解和验证。

以下事项目前只是待验证风险，不作为预设重构方向：

- `RunStateStore.directoryStamp()` 的目录扫描成本。
- 整份 `state.json` 快照重写和长 StepRecord 历史的写入放大。
- 全局串行队列在规模下的排队延迟。

旧性能数据属于 v11，不能直接用来否定 v12。先补真实历史数据，再决定是否优化。

## 2. 目标与非目标

### 2.1 目标

- 公开契约只暴露稳定、typed、按用途组织的只读事实，不暴露 WorkUnit 原始 `metadata`。
- REST 和 SSE 复用同一个服务端读模型投影，Web 不再自行解析内部 JSON。
- 内部保留锁内原子 metadata patch 原语，但跨模块业务写入使用命名语义命令。
- `channel.members` 成为代码、契约和持久化共同承认的唯一成员关系正本。
- 每票实际缩小模块 SCC 或减少簇内边，最终清除跨模块循环依赖。
- legacy 数据通过明确的升级路径进入当前格式，正常运行路径不长期背负多版本解释。
- 性能优化由 v12 真实数据驱动，同时保持崩溃恢复、顺序和 outbox 语义。

### 2.2 非目标

- 不引入 SQLite、关系数据库或数据库服务。
- 不重写 AgentLoop，不引入中央 Agent 调度器。
- 不改变首版 Task/Run 一对一，不提前支持一个 Task 多次 Run。
- 不把内部 `WorkUnitMetadata` 全量复制成另一份公开巨型 schema。
- 不为了消除 import 环而引入 DI 容器、巨型 shared 模块或用事件总线隐藏依赖。
- 不仅凭仓内 import 搜索删除 v11 数据迁移能力。
- 不在同一票同时更换存储、公开协议和调度模型。

## 3. 目标设计

### 3.1 WorkUnit 公开读模型

在 `packages/studio-contract/src/workunit.ts`  additive 增加按用途划分的只读模型。建议初始分组如下，最终字段以实际消费者盘点为准：

| 读模型 | 主要内容 | 不公开的内容 |
| --- | --- | --- |
| `task` | 标题、描述、AC、依赖、来源、归属 | 内部哨兵、恢复簿记 |
| `execution` | 当前和历史 Attempt、步骤、进度、执行错误 | CLI 恢复所需的内部会话控制字段 |
| `waiting` | 等待原因、问题、裁决、方向选择、人闸信息 | 一次性提醒层级等内部计时状态 |
| `delivery` | 验证、合并、交付证据、Effect/Receipt | LLM 冲突现场锁和进程属主信息 |
| `analysis` | PMO 拆单、方向、巡检机会等展示事实 | 对账重试次数和内部幂等哨兵 |

现有 `mandate`、`execution`、`effects`、`effectReceipts` 继续复用，不建立第二套领域解释。

在 WorkUnit 模块内建立统一投影：

```text
WorkUnitSnapshot / RunState
          │
          ▼
服务端 WorkUnit ReadModel 投影
          │
          ▼
studio-contract ── REST / SSE / Web
```

第一版可以继续挂在现有 WorkUnit 响应中，避免顺手重写全部路由。只有实测证明列表负载不可接受时，才拆 summary/detail。

### 3.2 内部写接口

保留 Repository 层锁内、基于最新值求值的 metadata patch 原语，它是持久化实现细节。

跨模块业务写口按语义收敛：

- 等待、执行、评审、交付和 Effect 继续走现有命名命令。
- Trigger 的内置业务字段改走白名单命名命令。
- Trigger 确有自定义扩展需求时，使用独立、受校验的扩展命名空间，不与领域状态混写。
- 删除生产代码对 deprecated `WorkUnitService.updateMetadata` 的依赖。

`WorkUnitMetadata.[key: string]` 的清理另立一票。先盘点实际扩展键和存量数据，再删除索引签名或建立显式扩展类型，不与公开读模型迁移混票。

### 3.3 频道成员关系

`channel.members` 是唯一正本：

- 创建角色不再要求调用方传 `channels`。
- 创建后加入频道继续走频道成员命令；是否提供组合命令属于另一个产品需求，不在本轮顺带设计。
- 更新角色不再写 `profile.channels`，角色事件也不再追踪该字段。
- 列表过滤、响应者判断和展示只读 `channel.members`。
- 旧磁盘字段只忽略，不反向回填，不要求全量重写历史文件。

### 3.4 模块依赖

沿用已经验证的退出方式：

- 调用方声明自己需要的最小能力。
- 跨域只读使用窄 ReadPort。
- 具体实现由 bootstrap 装配。
- 接口测试覆盖调用方可观察行为，装配测试确认生产 Adapter 已接线。

优先切单出边模块：

1. `triggers→audit-logs`：切掉后 `triggers` 应退出 SCC。
2. `triage→knowledge`：确认调用语义后，以窄能力口切断，预期 `triage` 退出 SCC。
3. 后续根据最新依赖图选择退出成本最低的模块，不先集中攻击最大的 `agent-loop`。

每票必须同步缩减 `scripts/module-cycle-exemptions.mjs`，且 SCC 成员数或簇内边数实际下降。若最终发现两块代码确实是同一内聚模块，应合并模块，而不是永久豁免循环。

### 3.5 Legacy 与性能

Legacy 运行时兼容与数据迁移能力分开治理：

- 正常运行路径只解释当前支持的 schema。
- 旧版本读取集中在显式迁移路径。
- 迁移支持窗口按最低支持版本定义，不以“仓内没有调用”作为删除依据。
- 固定脱敏语料覆盖在途 Run、缺失字段、畸形 JSON、重复迁移和中断恢复。

性能测试数据必须包含真实历史：

- 1k/10k Run。
- 多 Attempt、长 StepRecord 历史。
- Wait、Effect、Receipt。
- 连续更新、并发读写和恢复场景。

只有指标超过事先约定的预算才优化，依次检查目录扫描、快照写入放大和队列排队，每次只改一个变量。

## 4. 分阶段实施

### M0：消费者与兼容策略盘点

实施记录（2026-12-11）：消费者归类和版本窗口见 `docs/architecture/public-contract-consumer-inventory.md`；`pnpm lint:contract-debt` 已接入 `pnpm lint`，基线为 `scripts/public-contract-debt-baseline.json`。

工作内容：

- 将 metadata 键分为公开事实、内部状态、Trigger 扩展、死亡或未知四类。
- 列出 REST、SSE、Web、Trigger、测试和已发布客户端消费者。
- 确定公开字段弃用和删除的最低版本窗口。
- 增加禁止新增 `parseWuMeta`、`AgentProfile.channels` 消费和 deprecated `updateMetadata` 生产调用的检查。

验证：字段映射可追溯；三条自动规则覆盖的新增违规消费会失败。手工 `JSON.parse` 和 shared helper 变体已登记，其迁移与残留验收在 M2 完成，不由 M0 检查器单独保证。

退出条件：每个现有 Web 消费字段都有目标读模型或明确的内部归属。

回退：仅盘点和限制新增，无运行时行为变化。

### M1：公开读模型首个纵切片

实施记录（2026-12-12）：`snapshotToData` 统一投影 additive `task.title`（`BlockedActions` 关闭确认所需）、`waiting` 与 `execution.stepCount/progressLog/hasWorktree`；typed 分区优先、旧 metadata 只读回退，坏 JSON 回退安全空值，原始 metadata 保留。REST 与 SSE 复用同一快照投影；`BlockedActions`、`WuGateActions`、`ExecutionFlow`、`ExecutionSteps` 已停止调用 `parseWuMeta`，公开 `worktreePath` 消费改为布尔 `hasWorktree`。确认表单 prefill 和 shared 展示派生仍按 M2 范围保留。

工作内容：

- 在 contract 中 additive 增加 `waiting` 和必要的 `execution` 字段。
- 服务端建立统一投影，REST/SSE 同时输出。
- 迁移 `BlockedActions`、`WuGateActions`、`ExecutionFlow`、`ExecutionSteps`。
- 保留原始 `metadata`，不破坏旧客户端。

验证：旧磁盘样本、畸形 JSON、REST/SSE 契约和相关 Web 测试通过。

退出条件：首批页面不再调用 `parseWuMeta`，新旧响应可同时工作。

回退：回退 Web 即可，服务端继续同时提供新旧字段。

### M2：迁移剩余消费者并收回开放写口

工作内容：

- 迁移 `EvidenceLedger`、`ChannelWorkBar`、`WuDetail`、`WorkUnitDetailPage`。
- 迁移 PMO、分析和巡检相关组件。
- 替换 `apps/api/src/modules/triggers/trigger-action.ts` 对 deprecated `updateMetadata` 的调用。
- 删除已失去消费者的 Web 解析辅助函数。

验证：完整建单到交付链路、SSE 更新和旧数据展示通过；生产调用搜索不再命中 deprecated 写口。

退出条件：仓内没有原始 WorkUnit `metadata` 的 Web 消费者，公开原始字段只剩外部兼容用途。

回退：仍保留公开原始字段，可逐页回退。

### M3：AgentProfile.channels 退役

本阶段可与 M1/M2 并行。

工作内容：

- Web 停止在创建和更新角色时传 `channels`。
- `agent-profile.service.ts` 停止写入和追踪 `channels`。
- 兼容窗口内服务端接受旧请求字段但忽略，响应暂时保留旧形状。
- 窗口结束后从 `packages/studio-contract/src/agent-profiles.ts` 删除请求和响应字段。

验证：创建角色、添删频道成员、重启、按频道过滤、空频道无响应者等场景通过。

退出条件：成员关系只读 `channel.members`，旧 `profile.channels` 不影响任何行为。

回退：停写阶段可恢复旧响应兼容代码；无需回滚或重写磁盘数据。

### M4：逐边拆环

本阶段与公开读模型迁移解耦，但每票单独交付。

工作内容：

- 第一票切 `triggers→audit-logs`。
- 第二票切 `triage→knowledge`。
- 每票更新依赖豁免基准，再根据最新图选择下一票。

验证：相关行为测试、生产装配测试、模块依赖检查和 `pnpm verify` 通过。

退出条件：每票 SCC 或簇内边严格缩小；长期以跨模块 SCC 清零为目标。

回退：单票只涉及一个能力口和对应装配，可独立回退，不积累半套全局分层。

### M5：删除公开兼容字段

前置条件：M0 确定的兼容窗口已结束，M2/M3 已完成，并核对外部消费者。

工作内容：

- 从公开 WorkUnit 响应和 SSE 负载删除原始 `metadata`。
- 从 AgentProfile 公开契约删除 `channels`。
- 删除已废弃的 Service 写口和兼容测试。
- 保留内部持久化格式和必要的旧数据读取能力。

验证：公开契约、REST/SSE、Web、完整业务链路和旧磁盘数据读取全部通过。

退出条件：公开契约不再暴露内部 WorkUnit 存储形状或重复成员关系。

回退：若外部兼容判断有误，恢复只读兼容字段，不回滚内部实现和磁盘数据。

### M6：Legacy 升级收口

工作内容：

- 宣布最低支持 schema 和升级窗口。
- 将旧格式读取限制在显式迁移路径。
- 补齐备份、恢复、幂等和中断恢复语料。

验证：v11 固定语料升级到 v12 后可正常读取和执行，重复迁移不产生重复状态或副作用。

退出条件：正常请求路径不再包含超出支持窗口的 legacy 分支，旧用户仍有文档化升级路径。

### M7：性能测量与按证据优化

工作内容：

- 先补真实历史性能数据并记录基线。
- 对超过预算的单项指标建立独立优化票。
- 每项优化做前后对比和故障注入验证。

验证：列表、详情、认领、提交、启动恢复、内存、写盘量和 SSE 延迟满足预算。

退出条件：达到性能预算；若已达到，则不产生存储或调度重写票。

## 5. 推荐分票与依赖顺序

1. M0 消费者盘点与新增限制。
2. M1 首个公开读模型纵切片。
3. M3 `AgentProfile.channels` 停写，可与 M1 并行。
4. M2 分批迁移剩余 Web/SSE 消费者，每批独立可回退。
5. M4 每票只切一条或一组为退出单个模块所必需的依赖边。
6. M5 等待兼容窗口结束后删除公开旧字段。
7. M6 按支持政策收口 legacy。
8. M7 性能基线可提前准备，优化票只在数据支持时创建。

## 6. 统一验证与完成定义

每张实施票至少执行：

- 改动相关的 API、contract、Web 或依赖装配测试。
- `pnpm verify`。
- 公开仓内容脱敏检查。
- 当前代码改动要求的 `CONTEXT.md` 同步。

跨阶段端到端场景：

1. 建单 → 派发 → 等待回复 → 恢复 → 评审 → 交付。
2. REST 与 SSE 字段一致，Web 不解析原始 metadata。
3. 服务重启后状态、成员关系和执行事实不变。
4. v11 固定语料只能经显式迁移进入当前格式。
5. 模块依赖门证明 SCC 持续缩小，没有通过间接依赖重新长大。

整项计划完成时必须同时满足：

- `apps/web` 不再消费 WorkUnit 原始 `metadata`。
- 公开契约不再暴露原始 `metadata` 和 `AgentProfile.channels`。
- 生产代码不再调用 deprecated `updateMetadata`。
- 跨模块 SCC 清零，或剩余环通过模块合并消除。
- legacy 有明确支持窗口和迁移路径。
- 性能结论来自包含真实历史的 v12 数据；未超预算的部分不做预防性重写。
