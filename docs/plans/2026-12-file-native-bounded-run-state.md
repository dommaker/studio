# 文件原生有界 RunState 实施计划

日期：2026-12-15
状态：已完成（M1–M5，统一评审、完整验证与构建通过）
来源：`docs/architecture/file-native-greenfield-analysis.md`（用户已在会话中明确要求实施）

## 1. 目标与边界

在现有 v12 RunState 上增量实现：有界当前态、分离历史、单一权威提交点、可重建持久索引、分页摘要读取和组件健康状态。保留文件存储、npm 单包、角色 worker、REST/SSE 契约、Effect/Receipt、真实 Git 对账与现有安全纪律。

不引入数据库，不合并角色 AgentLoop，不新建中央总控，不重写前端或学习系统，不提前删除公开 `metadata`。现有工作区其他未提交改动全部保留，不回滚、不夹带提交。

## 2. 公开 seam 与测试面

- `RunStateStore`：新增历史提交/读取能力。测试只经过 store 公开接口，验证 CAS/fencing、提交水位、稳定 ID 去重、崩溃尾部不可见和损坏拒启。
- `WorkUnitStore` / 现有语义命令：业务调用方仍经既有写入口。测试经过建单、Attempt、Step、Effect/Receipt、恢复包、REST/SSE，验证历史外置不改变外部行为。
- WorkUnit 列表查询：过滤、排序和分页下推到摘要读口；详情仍返回既有完整契约。测试经过公开查询服务和 REST。
- `/readyz`：返回必需、执行、可选能力的明确状态；必需失败不 ready，其他失败可见 degraded。

## 3. 实施阶段

### M1：历史日志与提交水位原语

- 先修订 `docs/architecture/data-directory-contract.md`，登记 v13 的 `attempts.jsonl`、`steps.jsonl`、`receipts.jsonl` 和索引文件。
- 扩展 `RunState` envelope 与 codec，记录三个日志的已提交字节水位。
- 在同一个 `workunits/lock` 内完成最新 state 读取、CAS/fencing、JSONL append + fsync、水位计算、`state.json` 原子 rename 和父目录同步。
- 历史读取严格截断到 state 水位；未提交尾部不可见。重复稳定 ID 按协议去重，不能让旧 Attempt 追加脏历史。
- 用故障注入和真实子进程 SIGKILL 覆盖追加后、state 提交前崩溃，以及提交后恢复。

### M2：v13 业务接入与显式迁移

- `state.json` 只保留当前 Attempt、必要执行摘要、未完成 Effect、未处理 outbox 与水位；终态 Attempt、StepRecord、Effect Receipt 移到 JSONL。
- 保持 `WorkUnitSnapshot` 作为业务读写面的兼容形状，在 WorkUnit 持久化模块集中拆分/重组，禁止各调用方自行拼装历史。
- 恢复包、Effect 恢复、REST/SSE 投影改走同一历史读口，避免恢复时无界全扫；必要时在当前态保存有界折叠摘要。
- 新增 v12→v13 显式迁移：备份、幂等、可重入、失败拒启、逐项对账；正常启动对旧版本继续 fail-closed，并指向 `studio migrate`。
- 保持现有公开 WorkUnit 契约、outbox 活动和 Effect 幂等行为。

### M3：可重建索引与分页摘要

- 增加 `changes.jsonl` 和周期 `snapshot-<generation>.json`，索引只存列表摘要、revision/updatedAt 和 outbox 游标，不复制历史正文。
- 正常启动从最近检查点与增量尾恢复；索引缺失、损坏或代际不符时从权威 state 全量重建。
- 写后只更新变化项。列表查询下推过滤、排序、分页，不再对全部 Run 做 `structuredClone`，不再每次 stat 全部 Run。
- `create/upsert` guard、pending outbox 与 Overview 增量读取避免引入全量历史重组。
- 扩展规模基线，验证小更新写字节与历史长度解耦、列表内存由页大小决定、正常启动不扫全量历史。

### M4：组件健康与 standby 写边界

- readiness 分离必需能力、执行能力和可选能力，保留 soft start 的可用性取舍。
- 必需失败保持 503/拒启；执行或可选能力失败在 `/readyz` 明确 degraded。
- standby 不启动会写运行态的调度和事件订阅，避免第二个活动控制面写者。

### M5：统一评审与交付验证

- 按 spec 与仓库规范统一 code-review，修复后复验。
- 运行受影响行为/崩溃/迁移/REST/SSE 测试、`pnpm typecheck`、`pnpm lint:cycles`、`pnpm lint:contract-debt`、`pnpm verify` 和相关规模测试。
- 同步实际涉及模块的 `CONTEXT.md`、数据目录契约与性能基线。
- 公开仓脱敏自查后，按 shared 协议、API 接入与索引、健康能力、文档/验证收尾分批提交；不 push、不部署。

## 4. 验收

逐项覆盖分析稿第 13 节：未提交历史不可见、outbox 可恢复、迟到 Attempt 被拒绝、副作用不重复、provider 在飞步切换不回退、索引可重建且正常启动无全历史扫描、小更新和列表读取与总历史解耦、损坏 state fail-closed、权限/原子 rename/父目录同步/显式迁移不回退。

## 5. 假设

- 本次采用 v13 显式迁移，不让存量 v12 数据区在正常启动时静默升级。
- 公开 REST/SSE 形状保持兼容；内部快照类型可继续作为兼容读模型，但磁盘当前态必须有界。
- 现有未提交的“删减过度抽象”和 harness 改动属于其他工作线，最终提交只包含本计划新增或修改的 hunk。
