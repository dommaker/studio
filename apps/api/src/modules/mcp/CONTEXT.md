# apps/api/src/modules/mcp

> MCP（Model Context Protocol）模块 — 将 Studio 系统能力暴露为 MCP tools，供 Agent 和 UI 共享调用。

### 结构

| 文件 | 职责 |
|------|------|
| `tools.ts` | 注册门面：导入各域 tool 数组、组装 allTools、风险级别标注、注册、权限种子、导出 getToolSchemas/executeTool |
| `tool-store.ts` | 共享 FileStore 存取助手（数据目录惰性解析 getTasksDir 等 + 通用 JSON 实体读写） |
| `tool-registry.ts` | MCPToolRegistry：动态注册、健康检查、限流、调用追踪 |
| `server.ts` | MCP Server：JSON-RPC 2.0 协议处理（initialize / tools/list / tools/call） |
| `routes.ts` | HTTP 路由：POST /mcp、SSE transport、tools 列表+调用、health |
| `permission.service.ts` | MCP 权限服务：RBAC 授权 + 审计日志 |
| `admin.routes.ts` | 管理路由（需认证） |
| `*.tools.ts` | 各域 tool 定义（见下表） |

### 域 tool 文件

| 文件 | 数量 | Tools |
|------|------|-------|
| `pmo.tools.ts` | 3 | createProject / listProjects / getProjectStatus |
| `task.tools.ts` | 5 | getTaskBoard / createTask / assignTask / updateTaskStatus / getTaskStats |
| `economy.tools.ts` | 1 | getBalance |
| `spec.tools.ts` | 4 | createSpec / approveSpec / getSpecStatus / listSpecs |
| `safety.tools.ts` | 1 | checkConstraint（checkGuardrail/getSandboxLevel 已随 harness 1.2.0 ADR-0003 删除；#641 起剥离调用方自报的 has* 证据标志，降级标注 strippedEvidenceFlags；#748 起用 collectConstraints 汇总全部 error/warning 违规，harnessUnavailable 只留给真实调不通 harness）。**2026-12 RunFacts 接线**：改经 `collectConstraintFacts(source=mcp)` + `evaluateConstraintPolicy`（harness 模块 constraint-policy.ts）——required unknown→review+allowed:false（绝不放行）、fail/failed/not_run→deny+false、warning fail→warn（仅 warning fail 可 allow）、附机器可读 nextAction / policyOutcome / incomplete / facts；violations 计数口径 = 全部非放行事实（fail+unknown+execution failed/not_run，failed/not_run 被准确描述不藏进 facts）；Phase 0b 起 harness 6.x 稳定版直采包根事实报告并由 harness 写 v2 trace，<6 稳定版走 legacy 归一化同口径 + onTrace 写 v1 trace，>6 稳定版超出支持范围抛错待复核适配（退出条件：四处依赖下界 ≥6、lock/部署均 6.x 且部署证据完成后删 fallback）。**§5.5 收窄（2026-12，harness 架构评估 Phase 1）**：MCP 明确为声明范围内通用事实查询、不承担完成授权；新增 `selectedChecksSatisfied`（选中检查事实满足口径：无任何 fail/unknown/execution failed/not_run；空 items 合法 ⇒ true，不制造失败；与 policy.allowed 的政策口径区分——warning fail 时 allowed 可为 true 而 selectedChecksSatisfied=false），旧 `allowed` 保留语义不变但加 `@deprecated` 标注 + `deprecated.allowed` 弃用说明，完成路径禁止消费（仓内完成链本就不经 MCP：agent-loop completion-gates / wu-verification 直连受控 runWuVerification） |
| `system.tools.ts` | 2 | systemHealth / emitEvent |
| `devops.tools.ts` | 1 | publishPackage |
| `skill.tools.ts` | 1 | loadSkill |
| `workunit.tools.ts` | 3 | createWorkUnit / getWorkUnit / listWorkUnits |
| `channel.tools.ts` | 1 | getChannelMessages（热层尾部，新→旧） |
| `requirement.tools.ts` | 2 | getRequirement / listRequirements |
| **合计** | **24** | |

> #149（2026-08-15）：`knowledge.tools.ts`（5 个知识工具，全是 document-store CRUD）随 document-store 退役删除。
> 2026-08-19：checkGuardrail / getSandboxLevel 随 harness 1.2.0 删除 InputGuardrail/OutputGuardrail/Sandbox（ADR-0003）移除（21 → 19）。
> #566 P2（2026-09-16）：补只读查询 5 个（getWorkUnit/listWorkUnits/getChannelMessages/getRequirement/listRequirements），全部 exposure='external'（19 → 24）。
> #172（2026-08-15）：`loadSkill` 入参加可选 `workUnitId`（透传 skill-loader，skill_used 事件补 WU 归属，#60 决策 Q2）。
> #751（2026-11-23）：`loadSkill` 统一经 `skillLoaderService.loadSkill()` 加载，不再读取包级 `getFullPrompt()` 旧 Map，成功结果统一 `source: 'file'`。顶层 `knowledge:skill_used` 仅由 `skill-loader.ts` 发射（channel=loadSkill，level=info，带 skillId 与可选 workUnitId），MCP 层不重复发射；required 各自发事件且不遗传 workUnitId。transcript scanner 对直读路径的后验补记由聚合侧按 `(skillName, workUnitId)` 去重，不属于 MCP 顶层双发。实测与收敛边界见 `.studio/research/2026-11-23-skillloader-cache-on-demand.md`。

### 核心导出

- `index.ts` — 模块公共出口 barrel（P2-c 立界：跨模块唯一合法 import 面，实际消费反推生成；深路径 import 由 eslint `local/no-deep-module-import` 拦截）
- `getToolSchemas(audience?)` — 获取 tool 的 JSON schema（不含 handler）；audience='external' 只出 exposure=external 子集，缺省全量
- `executeTool(name, input, roleId?, traceCtx?)` — 按名称执行 tool（含权限检查 + 限流 + 审计）
- `MCPToolRegistry` / `toolRegistry` — Tool 注册与生命周期管理
- `mcpPermissionService` — 权限与审计

### 依赖关系

- 依赖：`@dommaker/studio-shared`（logger, FileStore 通用 IO）+ studio-events（D18 统一事件写入，emitEvent / tool:call traces）；#772 起频道消息经 core `ChannelMessageReadPort`，不直调 shared Messages
- 依赖：各业务模块（workunit, knowledge, skills；**M4 T10（2026-12）起 pmo 不再直依**——pmo.tools 三 handler 改经本模块 `pmo-service-port.ts` 出口缝，bootstrap/module-sinks 装配期注入 projectService create/list/get，未注册 fail-fast throw）
- 被依赖：`routes.ts` / `server.ts`（HTTP 与 JSON-RPC 入口）

### 注意事项

- tools.ts 是门面，不包含 tool 定义。新增 tool 在对应域 *.tools.ts 中添加，并在 tools.ts 的 allTools 数组中展开（注册顺序即数组顺序）。
- **三件套复查结论（#689，2026-10-09，保留）**：tools.ts / tool-registry.ts / tool-store.ts 各有活消费方与独立职责，非多余间接层——tools.ts 承载注册组装 + 风险级别标注 + 权限种子 + executeTool 执行包装（限流/权限/审计/追踪），被 server.ts 与 routes.ts 消费；tool-registry.ts 承载注册表本体 + 健康/统计/限流/故障检测，被 routes.ts/admin.routes.ts/index.ts 直用；tool-store.ts 是 6 个域 tools 文件与单测 mock 锚点的共享存储助手。收敛为三合一反而把装配、机制、存储三种关注点糊成一团，维持现状。
- 风险级别按工具名前缀自动分配（create/store/extract/approve/assign/update 等 → medium，delete/drop/truncate → high，其余 → low）。
- 权限模型默认 executor（本地 Agent）可调用普通 tool；**危险工具收口（2026-08-25）**：publishPackage 仅 admin/deploy 默认允许，其余系统角色 seed 为 allowed:false，且历史过度授权记录启动时强制纠正（permission.service.ts seedDefaultPermissions，旧 seed 只增不改不会自愈）。publishPackage 本体同步收口：bumpType 白名单 fail-fast + 全部 execFileSync 数组参数 + git tag 前 semver 校验；dist 完整性校验调 @dommaker/harness 的 verifyReleaseArtifacts 自检（清单由包声明面运行时推导，不硬编码，#425）。
- **HTTP 端点鉴权分层（2026-07-24 收紧；2026-08-25 补洞）**：`GET /tools`、`GET /health` 保持公开（Lurk）；`POST /tools/:name` → `requireAuth+requireAdmin`；`POST /messages`、`GET /sse`、**`POST /`（完整 JSON-RPC 面，2026-08-25 补挂）** → `requireLocalhost`（legacy 本机客户端）；`/admin/*` → `requireAuth+requireAdmin`。permission.service 的 RBAC 是 agent 角色维度，与 HTTP 用户鉴权是两层。**requireLocalhost 语义（2026-08-25 修复）**：拒绝携带 X-Forwarded-For/CF-Connecting-IP 的请求——同机反代下公网流量 TCP 对端也是 127.0.0.1，单靠 IP 判不出，须靠转发头识别（middleware/auth.ts）。**SEC-05 起 broker `sab_` 来源标记与 `sta_` Agent 服务身份均不属于 localhost 信任，app 全局 allowlist 在 MCP handler 前拒绝；省略/换非 sta token 也不会降回本机面。Agent 唯一 HTTP 回调是 `/api/v1/executions/events`，不得以回环地址代替授权。**
- **对外只读入口（#566，2026-09-16，方案 docs/plans/2026-09-mcp-installer.md）**：tool 定义加 `exposure?: 'internal'|'external'`（缺省 internal，D1 default-deny 同构），`GET /external/sse` + `POST /external/messages` 挂 requireLocalhost 并钉死 `roleId='external'`（忽略自声明，D2）+ tools/list 只出 external 子集；RBAC seed 的 external 角色权限由 exposure 标记派生且双向纠正漂移。外放子集 = 8 个既有读 tool（listProjects/getProjectStatus/getTaskBoard/getTaskStats/getSpecStatus/listSpecs/systemHealth/loadSkill）+ P2 新增 5 个只读 tool；getBalance/checkConstraint 不外放（Q1 决策）。内部入口（/sse /messages /）行为不变。配套 CLI：`studio mcp install`（cli/mcp-install.ts）。
- tool-store.ts（#362，2026-08-27）：`listJsonFiles`/`getEntity`/`writeEntity` 全部委托 FileStore 原语（`listJsonInDir`/`readJson`/`writeJson`），不再自持 readdir 副本；本地 ensureDir 已删（writeJson 自带建目录）。行为差异：list 走读穿缓存 + 并发读、目录不存在返回 [] 且不建目录。
- **契约驱动迁移（2026-10 批次 7/8）**：REST 管理面（GET /tools、POST /tools/:name、GET /health + admin 六端点）走 defineRoute（schema = studio-contract mcp.ts）——列表壳内层 data 键改名词键进 `{ data }` 壳（GET /tools 与 admin/tools 均 `{ data: { tools, total } }`，避免 data.data 双包）；PATCH enabled boolean、permissions roleId/三件套、audit success 词表收进 zod（原手写 400 退役）；POST /tools/:name 抛错由清一色 500 细分（Unknown tool→404、Permission denied→403、Rate limit→429）；GET /health 的 unhealthy 503 保持裸健康体例外（handler 自写 res）。协议面（POST / JSON-RPC、/sse、/messages、/external/*）不在 REST 契约范围，保持原样。
