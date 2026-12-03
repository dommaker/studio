# 知识检索评测周调度与监控展示（#774）

> 2026-12-04 立。需求正本 = `studio#774`；执行入口与运行记录正本 = #613。

## 公共接口与测试 seam

- 知识调度服务：现有 `EvolutionScheduler` 接每周评测定时器；定时任务只调用 `runRetrievalEval()`，可选候选检查回调在评测前执行。测试经调度器公开 start/stop/run 接口，不测 runner 内部。
- `MonitoringService.getFlywheelStats()`：只读 `retrieval-evals/runs.jsonl`，折叠 `retrievalEval`；HTTP 路由只透传，不同步执行评测。
- `flywheelStatsSchema`：`retrievalEval` 与 `RetrievalEvalSummary` 的 wire 正本，保留空数据 `null` / `insufficient-data`。
- `MonitoringPage`：经既有 `/flywheel` 拉取并展示状态、两个时间、三链路指标、覆盖率、失败与 stale；不增加评测触发 API。

以上接缝已在会话中确认。

## 实现约定

- 周定时器不立即补跑，进程停机期间错过即错过；`force` 不传，幂等完全由 #613 runner 决定。失败记录与历史保留也由 runner 原逻辑负责。
- `lastAttemptAt` 取最近记录 `startedAt`，`lastSuccessAt` 取最近成功记录 `finishedAt`；stale 只按后者计算，严格超过 7 天为 true。从未成功时 stale 为 null。
- 最近失败且无历史成功仍为 `insufficient-data`；最近失败且有历史成功为 `failed`，report 保留历史成功。
- summary 直接提供哈希/版本、三链路 status+macro、注入裁剪漏失数，以及覆盖率和未覆盖数量；不把逐题明细传给页面。
- 页面复用 `FlywheelSection`，在既有学习成效区增加只读评测面板；空指标显示「暂无数据」，失败与历史成功同时呈现。

## 垂直实施顺序

1. 调度公开接口测试（每周调用、候选检查顺序、不启动补跑、停止清理）→ 定时器实现与 EvolutionScheduler 接线。
2. MonitoringService 无记录/仅失败/成功后失败/stale 测试 → 只读折叠；契约 schema 测试与类型同步。
3. MonitoringPage 正常、无数据、null 指标、失败保留历史、stale 测试 → 展示实现。
4. 同步 knowledge/ops/web CONTEXT；跑相关测试、`vitest run --changed origin/master`、typecheck、code-review、提交并关闭工单。
