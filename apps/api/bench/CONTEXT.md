# apps/api/bench

### 职责

#323 阶段一（周期循环读口量化测量）的基准 harness：以真实 `~/.studio` 为 1x 模板合成 1x/10x/50x 数据集到 tmp，子进程驱动 8 个周期循环体各 N 轮（外加 monitor 日级窗口补测），聚合产出 markdown 报告。**去留随 #323 评审**（阶段一为一次性测量，不作为常驻工具维护）。

#521（2026-09-13）新增常驻测量工具：`mainline-align.ts`（频道主链路离线对齐，随六份走查 bench 先例 `npx tsx` 直跑）——只读三家数据源（频道消息热文件 / WU 快照 / studio-events 事件流）对齐出「派单 / 等认领 / 执行总时长（含步级分解）/ 回执落库」四段 p50/p95 分布 + 按 traceId 单链明细；口径与数据结构见 `mainline-align-core.ts` 头注。

#524（2026-09-12）验收复跑：`route-dispatch-merge-window.ts`（走查②尺子）B/E 改测新读口（`readMessagesTail` 倒扫 / `getMessageById` 频道直查）并保留 B0/E0 旧路径对照，新增 `--wuscales`（commitSnapshot 写侧随 WU 数扫档）；`walk5-page-load.ts` 复跑验证分页首页快径。直读 workunits/index.json 的脚本（本目录 mainline-align/loop-read-worker/synthesize-dataset）统一走 `parseWorkUnitIndexContent` 双格式 fold（#524 P1-2 起 index.json 为 append-only JSONL，旧 JSON 数组兼容；synthesize-dataset 产出新格式；其测试一度残留旧 JSON.parse 断言（#524 遗留红），#525 同改 fold 读口修复）。#771 起 parser 与 WU store/options 深引 `modules/workunit/persistence`，以 `createFileStoreCore` 组合；Messages 和其他 FileStore 能力不变。

### 核心导出

| 导出 | 文件 | 说明 |
| --- | --- | --- |
| `synthesizeDataset` | synthesize-dataset.ts | 数据合成：WU index/events/agents ×scale（id 重映射），channels/knowledge/users 原样复制；模板只读 |
| `parseArgs` | loop-read-metrics.ts | bench 入口参数解析（`--rounds`/`--scales`）；入口脚本（tsx 直跑）合成 → 子进程驱动 → 聚合 |
| `bucketOfFor` | loop-read-worker.ts | 读口事件按存储源分桶（wu-index/studio-events/agent-state/...）；worker 为每档子进程 |
| `summarize` / `renderMarkdown` / `loadWorkerResults` | read-metrics-aggregate.ts | 轮次聚合（分桶计数、各阶段 P50/P95、残差）与 markdown 渲染纯函数 |
| `buildChains` / `summarizeChains` / `filterChainsByWindow` / `findChainsByTraceId` | mainline-align-core.ts | #521 主链路对齐纯函数：三家数据行 → 单链四段（缺失段 skips 标注）→ 分布/明细 |
| `parseArgs` / `loadInput` | mainline-align.ts | #521 CLI 壳参数解析（`--since 24h\|7d\|ISO` / `--until` / `--traceId` / `--studio-home` / `--events-file`）与三家数据源读取（缺文件降级空源 + 数据提示） |

### 注意事项

- worker 经 env 注入（`STUDIO_HOME`/`STUDIO_DATA_DIR` 等必须在 app 模块 import 前生效——多处模块级常量 import 期冻结）；父进程 `execFileSync` 子进程隔离每档。
- 事件副本时间单调（#335）：studio-events.jsonl ×scale 时第 k 份副本时间戳偏移 `-k*12h`（createdAt/timestamp 都移），最旧副本在前——整段复制会让全局时间非单调，`readStudioEventsSince` 窗口读口的早停前提（append-only 单调）在合成数据上不成立。
- 安全闸：Triage 升级换记录桩（升级路径会拉 systemExecutor 跑 LLM）。#761 起知识写入不再启动外部索引进程，原 `systemd-run` 假桩与 worker exports 桩已删除；PATH 前置假 `npx` 仅用于 monitor user-model 更新的 exec 段测量。
- monitor 常态轮预置跳过日级子项；日级窗口（dailyReflection/dataLifecycle/knowledge decay）单列 label 补测，窗口条件强制（状态重置 / Date 冻结到 23:55），只测 1x/50x。
- ops-round 依赖本地 stub HTTP（端口 39100+scale）让 `apiResponding=true`，避开自动重启/退出分支。
- 只读引用 `~/.studio`，合成与驱动全部落在 tmp；metrics 当次 bench root 保留（结果文件所在，启动时自清 >24h 旧根），worker 的 `bench-repo-` 目录经 `process.on('exit')` 自清（2026-08-26 /tmp 泄漏修复）。
- #363（2026-08-26）：worker 驱动循环前跑一次 `fileStore.sweepEmptyAgentDirs()`——模拟 API 启动时的一次性存量清扫；合成数据集继承模板的历史空实例目录，不先清扫测不出目录闭环的读口收益（生产同路径在 apps/api index.ts 启动段）。
