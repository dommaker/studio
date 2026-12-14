# apps/api/src/modules/harness

### 职责

Harness 监控与治理 API（FL-029 / T-015）：轨迹采集分析、约束生命周期、
知识引擎、token 估算、错误分类与验证、仪表盘。
（安全护栏 guards.routes 已随 harness 1.2.0 删除 InputGuardrail/OutputGuardrail/Sandbox（ADR-0003）移除，2026-08。）

路由结构（T3 大文件拆分 5/N，2026-07-19）：`routes.ts` 为挂载门面，
处理器按资源拆分为子路由，共享运行时集中于 `runtime.ts`：

| 文件 | 职责 |
|------|------|
| `runtime.ts` | @dommaker/harness 懒加载、Collector/Analyzer/KnowledgeStore 单例、TTL 缓存 |
| `routes.ts` | 挂载门面（默认导出 Router，route-registry 挂 /api/v1/harness，2026-07 起 requireAuth+requireAdmin） |
| `traces.routes.ts` | 轨迹采集/分析（/traces、/analysis；/diagnose 随 harness 1.2.0 ADR-0003 断链删除）。/analysis* 走 harness#100 报告入口 `analyzeRecentReport()`，响应含 `skippedLines` 坏行计数（>0 打 warn，#451）。harness 1.10.0（ADR-0029）起 trace 字段 level→severity：/traces 查询参数与 POST body 均收 `severity`，错误文案同步 |
| `constraints.routes.ts` | 约束清单 + 质量门（/constraints*、/check-constraints——#641 起同样剥离请求体自报的 hasRequirement 并以 strippedEvidenceFlags 标注，不再缺省 true；#748 起 collectConstraints 返回完整 errors/warnings，500 只留真实 harness 故障；degrade/schedule 已随 0.17.0 移除；条目字段随 harness 1.10.0 换 severity 显式面，stats 聚合桶 byLevel→bySeverity；harness 3.0.0/ADR-0041 kind 出清→投影不再带 kind、stats 仅 bySeverity；retired/rollback = config.yml 单落点——custom-constraints.yml 落点通道已随 #617 拆除，customConstraintsPath 一并删除；#646 起 rollback 写操作走 harness reactivate CLI，见注意事项）。`POST /constraints/propose-upgrade`（ADR-0033 子项 8，harness ≥1.12.0）：校验 constraintId 是应用层约束（`<repoRoot>/.harness/constraints.yml` 有定义）→ 建 constraint kind 提案卡（action='upgrade'，带 traces 统计白话）发 #系统；approve 后落点（spawn pack-proposal + 材料回帖）归 evolution/constraint-adapter。**2026-12 RunFacts 接线（Phase 0b）：/check-constraints 改经 `collectConstraintFacts(source=http)`**（run-facts.ts：harness ≥6 直采包根事实报告，<6 legacy 归一化），响应带 schemaVersion/facts/结构化 incomplete，incomplete 非空 ⇒ passed=false，未评估项绝不投影 satisfied:true |
| `run-facts.ts` | RunFacts 接线层（2026-12 Phase 0b，docs/plans/2026-12-harness-run-facts-adoption.md）：保留本地结构兼容类型（ExecutionState/FindingKind/ReasonCode/CheckFactWire/HarnessFactReport/RunFactsWire，lock 5.1 类型面可编译；`__tests__/run-facts.types.test.ts` 编译期锚定 harness 6.0 判别联合 CheckFact/RunFactReport 可赋给 wire 形）+ `collectConstraintFacts(context, source, options?)` + `toCheckConstraintsWire`（旧键 + facts/incomplete 双模型投影：unknown 与 execution=failed/not_run 一律 satisfied:false+skipped:true+reasonCode 进桶——绝不 satisfied:true；只有 not_applicable 允许 satisfied:true+skipped:true）。**版本闸门（稳定版 major.minor.patch，可带 build metadata；prerelease/畸形版本明确抛错）**：经 `createRequire.resolve('@dommaker/harness')` 向上定位同名 `package.json` 读版本并进程内缓存——稳定 `6.x` 直接调 `harness.collectConstraintFacts(context, { source, traceRecorder })`，采信报告 executionSuccessful/evaluationComplete，incomplete 由结构化事实投影（不猜文案），包根缺 `collectConstraintFacts` 视为包损坏直接抛、真实故障不吞不降级；`<6` 才走 legacy `collectConstraints` + `normalizeLegacyResult`（`summarizeFacts` 仅 legacy 用；ReadOnlyPolicy skip → execution='not_run' 且 finding 缺省）；`>6` 超出 `>=5.1.0 <7` 支持范围明确抛错待复核适配。**trace 落盘**：缺省记录器走 **per-root 收集器缓存**（`new TraceCollector({ projectPath })` 按 resolve 后的项目根 Map——同根复用同一实例、异根各落各的 traces.log，不经 runtime.getCollector() 全局单例、不改其 /traces 消费语义），options.traceRecorder 为注入缝（传 null 关闭落盘）；6.x 交给 harness 直接写 ADR-0046 v2 trace（带 runId/source/五轴），<6 用 `onTrace` 手转 v1 trace。测试缝 `setHarnessRuntimeForTesting`/`setHarnessRuntimeResolverForTesting` 仅在 `run-facts.ts` 导出，无生产环境变量开关。**fallback 退出条件**：四处依赖下界升 `>=6`、lockfile 锁定 6.x 且生产部署证据核验完成后，才删 legacy fallback |
| `constraint-policy.ts` | 薄政策 Adapter（2026-12，纯函数）：五轴事实 → policyOutcome（allow/warn/review/deny，deny-overrides）。MCP 口径：required unknown→review+allowed:false（Q2）、fail/failed/not_run→deny+false、warning fail→warn（仅 warning fail 可 allow）、机器可读 nextAction。政策 override 纯映射：`applyPolicyOverrides`（ruleId+subject 作用域、expiresAt 过期无效、独立审计记录 OverrideAuditRecord[]、不改写原始 CheckFact）；**不接持久化存储**——override 签发/台账待真实需求 |
| `knowledge.routes.ts` | 知识引擎（/knowledge*） |
| `sessions.routes.ts` | token 估算（/estimate-tokens）；原 /sessions* 四端点已于 2026-12-10 删除 |
| ~~agents.routes.ts~~ | 2026-12-10 整体删除：/agents* 六端点只是与真实 agent-loop 无关的内存状态，当前生产请求日志零命中 |
| `diagnostics.routes.ts` | 错误分类（/classify、/failures；/check-spec、/verify* 随 harness 1.2.0 ADR-0003 断链删除） |
| `dashboard.routes.ts` | 健康检查（/health；/dashboard 随 harness 1.2.0 ADR-0003 断链删除） |
| ~~cso.routes.ts~~ | #659（2026-11-29）整体删除：CSO 验证恒返回 valid 且无消费方；路由、公开契约、Lurk Wall 白名单、route-registry 挂载与专属测试一并摘除 |
| ~~iron-laws.routes.ts~~ | P4.4（2026-10-17）整体删除：/api/v1/iron-laws 四端点（GET /、GET /:id、POST /check、POST /check-all）为孤儿面（前端/CLI/MCP/studio-config 均无消费方；MCP checkConstraint 直连 @dommaker/harness 库不经 HTTP），路由文件 + 契约 iron-laws.ts + 路由测试 + response-map 映射 + route-registry 挂载一并摘除；sanitize-context.ts 保留（constraints.routes /check-constraints 与 mcp/safety.tools 消费） |
| `sanitize-context.ts` | #641 证据标志信任边界唯一口（mcp/safety.tools 复用）：被检查者不能自证，sanitizeConstraintContext 剥离请求侧 has* 标志；harness 3.0.0/ADR-0041 起死证据标志管道自 ConstraintContext 类型面出清（仅剩 hasPlanApproval），本清单转 studio 本地 wire 卫生面、入参放宽为候选 context——客户端自报键仍被剥、绝不进 harness 约束检查；downgradeAnnotation 负责响应面降级标注（strippedEvidenceFlags）。#748 起不再承担违规异常或部分视图转换 |

### 核心导出

- `index.ts` — 模块公共出口 barrel（P2-c 立界：跨模块唯一合法 import 面，实际消费反推生成；深路径 import 由 eslint `local/no-deep-module-import` 拦截）
- `routes.ts` default export：express Router（21 个端点，见门面注释）

### 依赖关系

- 依赖 `@dommaker/harness`（懒加载，不可用时端点降级 503）
- 依赖 `@dommaker/studio-shared`（logger）、`../knowledge/knowledge-singletons.js`（UNIFIED_KNOWLEDGE_DIR）
- 被 `apps/api/src/route-registry.ts` 引用（/api/v1/harness = requireAuth+requireAdmin）

### 注意事项

- `.harness/` 文件所有权裁定（#646 grilling，2026-09-28）：`config.yml` 归 harness（写操作只能走
  harness API/CLI，如 constraints retire/reactivate）；`constraints.yml`（应用层约束正本）归应用仓，
  harness 仅加载期读+schema 校验——studio 读写它不算绕过 harness。格式漂移由读方校验暴露。
- rollback 落点（#646 实现，2026-09-28）：POST /constraints/:id/rollback 改 spawn harness
  `constraints reactivate <id> --yes`（复用 evolution/applier 的 resolveHarnessBin/runCmd 纪律，
  并同 retire 路径钉 KNOWLEDGE_BASE_DIR=UNIFIED_KNOWLEDGE_DIR——复活与退役沉淀同根）。
  CLI 的 skip 与成功退出码同为 0，判定不碰 stdout 文案：前置读墓碑定 404（只认 retired+enabled:false，
  裸 disable 404）、写后复查墓碑摘除定成功、非零退出 500。retired 清单读取自 #657 起走
  listRetiredConstraints 公共面；rollback 的前置判定与写后复查仍直读 config.yml。
- 子路由路径首段字面前缀互不重叠；唯一前缀包含关系 /constraints/stats 先于
  /constraints/:id 注册（constraints.routes.ts 内保持顺序）。
- 提案面退役（#648，2026-09-28）：proposals.routes（GET /proposals、POST /:id/review、
  POST /:id/execute，持久化 `process.cwd()/.harness/proposals/`）整体删除——生产者早随
  harness 0.17.0 移除（GET 恒空 / review 恒 404 / execute 恒 410），web 零调用，提案生命周期
 归 review-proposal 正本（#351）；CLI `studio approve skill` 断链分支同票改为明确不支持提示。
- 原 Session/AgentLifecycle 内存态端点已删除；token 估算保留。Session/Agent 与 shared bootstrap 消费端收缩计划见 `docs/plans/2026-12-harness-dormant-consumer-trim.md`，harness 供给须待本改动上线后再删。
- GET /knowledge 有 30s TTL 缓存（runtime.ts）。
- harness 1.15.0 采纳（harness#183 证据源重构，2026-09-28）：`no_completion_without_verification`
  不再读 `ConstraintContext.hasVerificationEvidence`（字段已退役），改读
  `<projectPath>/.harness/evidence/` 独立链路证据，新鲜度 = 最新证据 mtime ≥ 变更文件 mtime；
  证据缺失 = error 级 fail（本仓暂无证据生产方，触发域含 code_implementation 的直调面会恒 fail，
  生产方建设待 harness 侧口径落定）。`sanitize-context.ts` 剥离清单同步缩为 7 项。
- 违规数据面（#748，harness#215 后续；2026-12 Phase 0b 修订）：constraints
  `/check-constraints` 与 MCP `checkConstraint` 统一经 `collectConstraintFacts`
  （harness ≥6 直调包根 collectConstraintFacts；<6 稳定版底层调 collectConstraints 归一化，
  依赖范围四处 `>=5.1.0 <7`、lockfile 暂锁 5.1.0），一次返回完整
  errors/warnings + facts/incomplete；违规是结果数据，不捕获 `ConstraintViolationError`，
  不再返回 `violationPartialView`。HTTP 500 与 MCP `harnessUnavailable` 只留给真实
  harness 故障，证据标志剥离及 `strippedEvidenceFlags` 标注不变。
  `checkConstraint(id)` 单约束面与 docs-freshness 的 `checkConstraints` 消费不在本票范围。
- **契约驱动迁移（2026-10 批次 6/7）**：harness 现存六子路由全端点走 defineRoute——必填 guard 收进 zod（traces 三件套/knowledge budget+三件套/estimate-tokens 二选一 refine/diagnostics message/propose-upgrade constraintId 字符集/check-constraints operation；已删 iron-laws 的 lawId/context，MISSING_LAW_ID/MISSING_CONTEXT 手写码退役）；列表壳内层 data 键改名词键进 `{ data }` 壳（traces/constraints/retired/knowledge entries/lint issues，避免 data.data 双包，无消费方）；propose-upgrade success 标志与已删 iron-laws `{ success, data, count, source }` 壳退役；rollback rolledBack、check-constraints 与 iron-laws 标注键收进 data 内（violationPartialView 后由 #748 删除）；#641 证据标志剥离依赖 schema 声明保留 has* 键（check-constraints hasRequirement 声明、iron-laws context 用 record）；503 统一 code SERVICE_UNAVAILABLE（GET /health 的 status:'unknown' 兄弟键退役）；500 message 由固定串变为实际错误消息。
- **活消费方台账（P4.4 补记，2026-10-17）**：`POST /harness/check-constraints`（constraints.routes.ts）有活消费方 = CLI `studio test` 冒烟（apps/api/src/cli/dev.ts:118 live 冒烟，删面禁区）；harness knowledge 面（GET/POST /harness/knowledge*）CLI 消费方 = `studio test` 冒烟（cli/dev.ts:131）。`/api/v1/iron-laws` 四端点无消费方已删（见路由表 iron-laws 条）；MCP checkConstraint（mcp/safety.tools.ts:17）直连 @dommaker/harness 库不经 HTTP，不受影响。
