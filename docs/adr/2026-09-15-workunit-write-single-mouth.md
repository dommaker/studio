# WorkUnit 写路径单口（2026-09-15）

> 来源：架构评审候选 C1（写路径 seam 泄漏收口）grilling 定稿。
> 状态：**accepted，已落地**（实施链见文末「落地回写」，2026-10-08 #667 盘点确认）。

## 背景

4 个写点绕过 WorkUnitService 直摸 FileStore 写原语：discord/routes（按钮 retry/abandon + `/studio stop`）、agents/monitor/monitor-lifecycle（90 天 TTL）、agents/ops/system-health（30 天 GC，**无生产接线，仅测试可达**）、triggers/trigger-action（UPDATE 动作，**当前零注册消费者**）。

#170 已统一锁内成对原语（commitSnapshot/commitRemoval 同一把 workunits flock），这四点绕过的是 **service 层语义**：状态机校验、workunit.status_changed 广播、wu-closure 双出声。已发生的实际损害：discord closeAndEmit 的 metadata 整写覆盖摧毁全部既有 metadata、不写 closedAt、不发 status_changed；墓碑事件行（closed + deleted:true）在三个调用方手抄；删除零事件 → 前端列表/抽屉悬挂到 SSE 重连 refetch。

## 决策

1. **WU 全部写路径唯一出口 = WorkUnitService 语义方法**（create/transitionStatus/update/delete/unclaim/claim + wu-closure 统一关闭 + updateMetadata 增量）。业务模块直调 FileStore 写原语即违规。#523 auditor 建单收口（消灭第二个建单口）的推广。**语义化入口，不开通用 safeCommit**——通用口过不了删除测试（删掉它复杂度只是搬家），且不知道调用意图就挂不住校验。
2. **discord**：abandon / `/studio stop` → `closeWorkUnitWithNotice`（原因走 opts，补 closedAt，落 workunit:closed 记录，频道出声）；retry → `unclaim`（回 unassigned + status_changed）+ 额外字段 updateMetadata 合并。停发 legacy `events:goal-execution` 事件（Goal 体系已退役）。
3. **GC / TTL**：筛选逻辑留调用方，删除循环调 `service.delete(id, { reason })`；delete 加 reason 参数。**不开批量方法**——当前只有一个活调用方（monitor TTL），一个调用方不成缝，等第二个真调用方出现再议。
4. **墓碑格式归存储层**：events 流墓碑事件行（closed + deleted:true）由 service.delete 单点构造，调用方不自拼（现状三处手抄收一处）。
5. **删除出声**：service.delete 发 `workunit:removed`（eventBus → SSE 桥转发白名单加条目），负载带 id + channelId（SSE 事件负载契约）。**只走事件流/SSE，不进频道**——GC 是数据卫生不是对账修复，不适用 #523「系统自作主张改了就该说」的频道口径。web 消费：workunitStore / channelWorkStore 各加删行分支。
6. **trigger UPDATE**：禁改 status（TriggerStore 注册校验拒 + executeUpdateAction 执行守卫，双保险），其余字段走 patchSnapshot 白名单，metadata 走 updateMetadata 合并。理由：当前零消费者（default-triggers 全 EXECUTE/CREATE，trigger store 空），YAGNI；将来真需要状态变更再转 transitionStatus，成本不变。
7. **TTL 筛选语义不动**（90 天无状态过滤照旧）——本收口只搬家不改行为，语义问题独立开票。

## 否决的备选（勿再提）

- **通用 safeWrite / commitSnapshot 包装口**：浅模块换名，删掉后复杂度只是搬家，校验挂不住意图。
- **批量 removeStale service 方法**：只有一个活调用方，不成缝。
- **GC 删除时频道出声**：数据卫生 ≠ 对账修复，频道出声口径（#516/#523）不适用。
- **trigger UPDATE 支持状态变更**：零消费者先收紧，将来按需开。

## 不修（另议，勿并进收口票）

- **关闭路径不广播**：wu-closure 不发 status_changed → 前端列表不实时刷新（discord abandon 收口后同现状，不回退也不提前修）= 架构评审候选 C2（双关闭路径合并）的开放问题。
- **monitor TTL「满 90 天删任何状态（含 active/blocked）」是否合理**：~~needs-triage~~ 已裁决（#540，2026-09-15）：非有意设计——90 天无状态过滤是 G31 GoalExecution TTL（执行记录无生命周期）迁到 WorkUnit 时机械沿用的产物；monitor TTL 加终态守卫，仅删 done/closed，缺 status 按非终态保留。
- **system-health runGC 无生产接线**：接线 or 删除，needs-triage（收口票只迁它的写路径，不动接线状态）。

## 实施切票

1. **C4 前置票（机械）**：workunit-api.test 的 CI skip 根因排查 + 复活；workunit.types.ts L244-306 死 DTO 副本删除（三轴 grep 验证零消费）；两个占位桩测试文件处理。
2. **C1 主票**：四点按点 phase commit。测试面：service.delete 不变式（墓碑 + workunit:removed + reason）；trigger-update 既有「可写 status」断言随决策 6 反转（语义变更非删测试）；discord 按钮两路径从零补测试；system-health 测试补 WU 删除分支断言（现状未断言）。

## 落地回写（2026-10-08，#667 盘点）

决策 1–7 已全部落地，实施链：

| 票 | 兑现 |
|---|---|
| #537 | C4 前置票：死 DTO 副本删除 + workunit 核心域测试 CI 复活 |
| #538 | C1 主票：四绕过点收口（discord 按钮 retry/abandon 与 `/studio stop`、monitor TTL、ops GC、trigger UPDATE）+ service.delete 加 reason / 墓碑单点构造 / workunit:removed + SSE 桥白名单 + web 两 store 删行分支 |
| #540 | 「不修」项 2 的后续裁决落地：monitor TTL 加终态守卫，仅删 done/closed |
| #550 | 关闭单口深化：wu-closure 收编为 `WorkUnitService.close()`（决策 2 的 closeWorkUnitWithNotice 形态演进），迁移类写路径统一尾部 persistSnapshot |
| #554 | `WorkUnitService.updateMetadata(id, patch)` 语义口补齐，discord retry 与 trigger UPDATE 两处跨模块 FileStore 原语直调收口（决策 1/2/6） |

**与决策 1 的偏差注明（2026-10-08 历史状态）**：「业务模块直调 FileStore 写原语即违规」对 **metadata 簿记 mutator 直调**的存量未完全成立——agent-loop（recordResult 簿记 / dispatch-reconciliation）、pmo（plan-ruling / plan-direction / analysis-handoff）、channels（message-routing）、agent-monitor（monitor-probes 沉睡守卫）等约 12 处仍直调 `fileStore.updateMetadata(id, mutator)`。这些调用依赖锁内 mutator（基于最新值计算/尾部追加，个别带 `touchUpdatedAt` 选项），service 语义口的 patch 浅并入形态承接不了；#554 已裁决「存量收口另议」（收口需先把 service 口扩为可承接锁内 mutator 的形态，属设计变更）——跟踪票 #676。现状权威记录见 workunit CONTEXT.md「写单口与并发收口」。

**后续收口（2026-10-29，#676）**：`02b1a08a` 按 #676 的逐调用方语义方法方案消除上述偏差。执行结果簿记、派生哨兵与对账计数、消息 trace 关联、等待人输入分别收归 WorkUnit 域的 `ExecutionJournal`、`DerivationLedger`、`TraceLink`、`WaitingGate`；锁内 mutator 只留在域内实现，不向业务模块暴露。沉睡守卫后续经 `workUnitMaintenancePort.markStaleClaim` 具名端口写入。`semantic-write-boundary.test.ts` 以 AST 扫描生产代码并禁止业务模块直调物理 `updateMetadata` / `repository.mutate`，防止回退。
