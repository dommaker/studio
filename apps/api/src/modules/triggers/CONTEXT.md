# apps/api/src/modules/triggers

### 职责

Trigger 子系统（AS-026，3.28c-4）：SCHEDULE（cron）+ EVENT（EventBus）两类条件的触发器调度与持久化，动作包括 CREATE WorkUnit / UPDATE / EXECUTE。系统默认 trigger 定义在 agents/default-triggers.ts（配置真相源 = 代码注册块，`getDefaultTriggerConfigs()` 已随 #102 删除，测试从 `TriggerScheduler.getStates()` 取数）。

### 核心导出

- `index.ts` / `trigger-agent-profile-port.ts` — 模块公共出口 barrel + #770 caller-owned `TriggerAgentProfileReadPort` 局部 `{id,name,status}` 投影；trigger-action 与 trigger-assignee-check 经它读角色，由 bootstrap 接 AgentStore，Triggers 不新增 Agents import/cycle
- `index.ts` / `trigger-decision-sink.ts` — M4 T1 caller-owned 触发决策埋点出口缝 `TriggerDecisionSink`/`TriggerDecisionEntry` + `registerTriggerDecisionSink`/`recordTriggerDecision`；bootstrap/module-sinks 装配期注入 audit-logs `recordAgentDecision`，未注册语义 warn 一次+丢弃（与 fire-and-forget 一致），Triggers 不再 import audit-logs（退出 SCC）
- `trigger.types.ts` — Trigger 类型定义（SCHEDULE + EVENT 判别联合）
- `cron-matcher.ts` — 最小 cron 表达式求值器
- `trigger-store.ts` — YAML 持久化
- `trigger-scheduler.ts` — SCHEDULE tick + EVENT EventBus 订阅
- `trigger-registry.ts` — 单例 TriggerScheduler（注入 eventBus）
- `trigger-action.ts` — CREATE 动作执行（从 trigger payload 创建 WorkUnit；#162 T8-E1：建单显式 `status='pending'` 人闸，按来源不按类型，人工确认 pending→unassigned 后才可认领；#610 起超期未确认（默认 7 天，`TRIGGER_PENDING_EXPIRY_DAYS` 覆盖）由 monitor 周期扫描自动关闭，判据 = `metadata.triggerSource==='trigger-registry'`，人工建单不受影响；#591 起 opts.traceId 落 WU metadata.traceId 与触发埋点同值）+ UPDATE 动作执行（#538 ADR 决策 6：禁改 status——TriggerStore 注册校验 + executeUpdateAction 执行守卫双保险；其余字段走 patchSnapshot 白名单经 service.update，白名单外字段丢弃并 warn；#760 起 legacy `workspaceId` 移出白名单，单独配置该键零写入；M2（2026-12 公共契约计划）起 metadata 不再走 deprecated `WorkUnitService.updateMetadata`，改经 workunit 域命名命令 `TriggerExtensionsLedger.apply`：溯源键 triggerId/triggeredAt/triggerSource 保留可写，自定义扩展只进受校验 `triggerExtensions` 命名空间（JSON 安全、内层拒载领域键），命名空间外键（含领域键与未确认业务键）fail-closed 拒绝不静默丢弃；executeUpdateAction 在任何写入前先完整校验 update（status、metadata 形状、日期合法性），杜绝半次动作）
- **#591 触发决策埋点**：`trigger-scheduler.ts executeTrigger` 单点落 create/execute/update 行（audit-logs 轨，经 trigger-decision-sink 出口缝，traceId 现场生成贯穿建单，outcome=created/deduped/executed/updated/error，失败 status=failure 原样上抛）；手动 fire（trigger.routes.ts）同落账，details.manual 区分自动路径
- `trigger-assignee-check.ts` — 指名执行者可运行性自检 `checkTriggerAssignees`（2026-09-10，doc-semantic-review 滞留 143h 事故根治）：CREATE 类 trigger 的 `assigneeRole` 指名 = 独占认领（仅该角色 loop 可见），角色不存在/loop 非 running 即结构性死单；index.ts 启动挂载 loop 后调用，问题逐条 logger.error
- `trigger.routes.ts` — Trigger 活面 REST API（Phase 4 批5 后只剩 GET /costs + POST /:id/fire 两条；管理面 6 条孤儿端点已删——store/scheduler 管理不经 HTTP：default-triggers 代码注册、store YAML 用户可改）

### 依赖关系

- 上游：`@dommaker/studio-shared`（eventBus、FileStore）、workunit 模块
- 下游：agents 模块（default-triggers 注册）、apps/api 路由挂载

### 注意事项

- EVENT 类型由 PMO-Channel-Agent-Flow SDD AC-1 重新引入；旧 subscribeEvent API 已删除
- **fs 直写保留理由（P2-e 登记）**：TriggerStore 落 `~/.studio/triggers/*.yaml`——YAML 形态 FileStore（JSON/JSONL/md）不管，且属用户可改配置面；路径经 `studioPath('triggers')`，构造注入可覆盖。
- 默认 trigger 清单变更需同步 agents/__tests__/default-triggers.test.ts 与 triggers/__tests__/trigger-cleanup.test.ts（两者均从 `TriggerScheduler.getStates()` 注册块取数，不再读 `getDefaultTriggerConfigs()`）
- **#102 触发器五删（2026-08-14）**：`knowledge-quality-audit`（闸口移写时两档人审）、`session-knowledge-extraction`（收尾钩子替代）、`zero-consumption-audit`（读率降格为 GC 打分输入）、`knowledge-synthesis`（蒸馏职能移交 #83）四者从代码注册块删除；`daily-health-check` LLM 形态数据区 yaml 删除，监控面归 agents/monitor/monitor-system-probes.ts 确定性探针。保留 6 个：workunit-timeout / agent-timeout / okr-metric-sync / workunit-input-reminder / evolution-daily-scan / doc-semantic-review（enabled:false，恢复归 #103）
- **鉴权（2026-07-24 收紧）**：`/api/v1/triggers` 挂载级 `requireAuth()+requireAdmin()` —— fire 会直接驱动 AgentLoop 执行。
- **Phase 4 批5（2026-10-17）孤儿端点删除**：GET /、GET /status、GET /:id、POST /、DELETE /:id、GET /:id/logs 六条管理面删除（零消费方；防遮蔽回归测试 trigger-status-route.test.ts 随 /status 同删——遮蔽前提消失）。保留两条活面：GET /costs（前端 api/maintenance.ts:24 getCosts，手动触发按钮成本展示）、POST /:id/fire（前端 api/maintenance.ts:18 fireTrigger，ProjectDetailPage/LibraryPage 手动任务按钮）。contract triggers.ts 同批收缩（list/save/delete/logs/status/config 系 schema 全删，TriggerConfig 正本 = 本模块 trigger.types.ts）。
- **契约驱动（2026-10 批次 3/7；ARCH-01 响应接回）**：trigger.routes.ts 全端点走 core/http.ts defineRoute 并显式 response（契约 packages/studio-contract/src/triggers.ts）。wire 变化：`{ days, ... }` / `{ fired, ... }` 统一 `{ data }` 壳；fire 的 workUnit 是 executeCreateAction 实际返回的六字段摘要（id/type/scope/status/channelId/metadata），不是完整 WorkUnit，null 在边界转为省略；前端仅 api/maintenance.ts 消费 fire/costs，解包同步。
- **#163（T8-E2，2026-08-15）inspection-scan 巡检触发器**：`inspection-scan.ts` 事件闸挂 `trigger-scheduler.handleEvent` 分叉——判定链 = 嵌套 payload 自判（`payload.workunit.type==='bug' && status==='closed'`；**matchFilter 是顶层浅匹配，吃不了 `{workunit:{...}}` 嵌套形态，EVENT filter 对 WU 事件永不命中**）→ bug 关闭计数达 N（`INSPECTION_SCAN_THRESHOLD` 默认 3，<=0 关事件触发；计数 = 最近巡检单创建后关闭的 bug 数，从 `workUnitSnapshotReader().list` 现算无独立计数器，建单即归零）→ 冷却（最近 `metadata.inspection===true` 单的 opportunities 有待处理条目 → 跳过落 `trigger:inspection_scan_skipped` 事件留痕含待处理条数，频道不打扰；无历史单放行）。**手动 fire 直调 executeCreateAction 不过闸**（T9 决策：人点按钮是显式意图）。`inspection-scan-schedule` = SCHEDULE 留位默认关闭（`INSPECTION_SCAN_SCHEDULE_ENABLED=true` 启用，tick 路径同过冷却闸 `checkInspectionCooldown`）。闸模块经 `trigger-action.getTriggerActionFileStore()` 共享 store（`setTriggerActionFileStore` 一处注入全覆盖）。本工程 tsconfig 非 strict：**union 判别窄化必须用显式判等（`verdict.fire === true`），真值窄化不能消除分支**
