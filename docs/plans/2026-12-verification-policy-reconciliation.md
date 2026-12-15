# WU 验证政策与计划—实跑对账

日期：2026-12-15
状态：已实现并完成评审修复（2026-12-15，studio 本地未提交；harness 包未改动）
来源：`harness/docs/2026-12-15-from-scratch-architecture-adversarial-reassessment.md`

## 目标

在 studio 内补齐业务验证政策层：声明当前 WU 的最低检查集，与实际命令观察对账，并把对账结果用于提交评审和最终交付。通用 `evaluationComplete` 继续只描述 harness 本次所选检查，不进入 WU 完成授权链。

## 已确认决策

- 代码 WU 默认可要求 `test`、`typecheck`、`lint`；项目可声明子集，WU 类型可覆盖；非代码 WU 不自动要求。
- 无可执行检查为 `not_run`，配置或执行环境不可用为 `unavailable`，命令非零退出为 `failed`。代码 WU 的 `not_run` 与 `unavailable` 均阻断进入评审并回到 `progress`。
- 最低检查集未完整执行不得记为 `passed`。
- 人工 L3 仅能接受最终交付的 `unavailable`，不能豁免 `not_run`、`failed` 或缺失检查；例外只改变政策决定，不改写原始事实。
- 项目/WU 只能声明允许的检查名，不接受命令文本、参数或 cwd。

## 实施

1. 在 API core 增加小型验证政策模块，解析项目默认值与 WU 类型覆盖，并对 required/actual/missing/unavailable/failed 做纯对账。复用现有 `HostCheckName` 与 `resolveVerifyCommands()`，不新建 harness 公共包装。
2. 调整命令解析结果，区分缺脚本、坏配置与执行环境不可用；保留固定 argv、受控 cwd/env 和 harness `runAndRecord()`。
3. 在 PMO 项目政策中增加验证声明及类型覆盖，经现有项目读取端口传入完成守卫和合并后重验。
4. 提交评审守卫消费对账结果：代码 WU 的缺失、未运行、不可用和失败均不得进入 `in_review`；本轮无有效验证时清除旧 `verifyReport` 与 L1，避免返工后复用陈旧证据。
5. 最终交付复用同一对账，保留 mergeCommit/sourceCommit/targetBranch 主体及现有 `unavailable + L3` 接受口径；证据摘要不得把缺失检查描述为通过。
6. 同步直接受影响的 `CONTEXT.md` 事实说明。

## 测试边界

经用户确认，只从公共业务行为验证：

- 提交评审守卫：默认检查集、项目/WU 类型覆盖、缺脚本、坏配置、部分执行、失败、返工后旧证据清理。
- 最终交付回执：最低检查集不全不通过，mergeCommit 保持不变，最终 `unavailable + L3` 可接受且原始状态不被改写。
- 既有 harness run-facts/MCP 测试确认空选择与 `evaluationComplete` 语义未改变。

每个行为切片先写失败反例，再写最小实现。收尾运行改动相关 API/contract 测试、类型检查及 `pnpm verify`。
