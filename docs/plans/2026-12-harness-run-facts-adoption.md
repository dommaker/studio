# studio 接线 harness RunFacts（五轴检查事实）计划（2026-12-13）

> 依据：`harness/docs/2026-12-12-rewrite-architecture-and-studio-impact.md`（架构评估，§七 studio 影响 + §6.2 五轴语义 + Q2/Q3 开放决策）。
> 范围：studio 接线层/Adapter/契约，不动 agent-loop，不碰 harness 仓代码。
> 后续修订（2026-12-14）：未发布的 6.0 双模探测已删除；当时仅支持实际依赖的 5.1 运行路径。
> 后续修订（2026-12-15，Phase 0b）：harness 6.0.0 已提供包根 `collectConstraintFacts(context, { source, traceRecorder })`
> （含 `CheckFact.message` 与 ADR-0046 v2 trace）。本票接入新事实主路径，并以显式版本闸门保留 `<6` 稳定版
> legacy fallback（`>=5.1.0 <7` 双运行时兼容），退出条件见「Phase 0b 实施段（2026-12-15）」。
> 基线：studio master 干净工作区；`@dommaker/harness` 已发布 5.1.0（无新 API），
> 新实现（createProjectHarness/RunFactReport/readConstraintCatalog/getExecutablePolicy、
> checkpoint reasonCode）在 harness 仓工作区未发布。**不 commit、不发布、不 push**。

## 背景与目标

评估文档认定的最致命债：「没查成」被归一成 `satisfied: true` → `passed: true` → MCP
`allowed: true`（假绿链，§3.2）。本计划做 Phase 0/1 的 studio 侧最小采用集：

1. HTTP `/check-constraints` 与 MCP `checkConstraint` 改经 `createProjectHarness`
   （source=http / source=mcp），加载同一 merged 项目配置（RunFactory 内部装配）。
2. studio-contract 保留旧 wire 键（passed/errors/warnings/warningCount），新增
   `schemaVersion`/`facts`/结构化 `incomplete`（ruleId/reasonCode/message/required 等）。
   **incomplete 非空 ⇒ passed=false；绝不把 unknown 投影成 satisfied:true**（§8.6）。
3. 新增薄政策 Adapter（纯函数）：MCP required unknown→review+allowed:false；
   fail/failed/not_run→deny+false；warning fail→warn+按文档允许（required 全 completed
   且仅 warning fail 时可 allow）；机器可读 `nextAction`。
4. 政策 override：独立审计记录、ruleId+subject 作用域、expiresAt 过期无效、不改写原始
   CheckFact。**不造持久化系统**——纯政策映射 + 审计形状 + 测试。
5. specs gate-checker 消费结构化 reasonCode（validateCheckpoints 优先，CheckpointValidator
   兜底），删除 `message.includes('跳过')` 文案匹配；L1-L4/strictMode canProceed 留 studio。
6. evolution 读取侧切 `readConstraintCatalog`/`getExecutablePolicy`（discipline 不消失、
   登记≠可执行）；constraints.yml 写操作遵守现有所有权（#646 裁定），不新造 mutation 系统。
7. 知识 memo 补 atomic rename / index generation 兼容测试。
8. 翻转旧假绿测试，补跨入口一致性 / 永不放行 / wire 双模型不矛盾测试。

## 兼容策略（依赖处理，硬约束）

- **不伪造 registry lockfile、不提交 `file:` 依赖**（2026-12-15 Phase 0b 更新）：
  根 / `apps/api` / `packages/studio-agent` / `packages/studio-shared` 四处
  `@dommaker/harness` 范围改为兼容双运行时的 `>=5.1.0 <7`；`pnpm-lock.yaml`
  仅同步四处 importer `specifier`，保留锁定版本 `5.1.0` 不动，使旧运行时仍可用、
  6.0.0 发布后正规升级 lockfile 即可接入。
- studio 保留本地 RunFacts 结构类型（`CheckFactWire`/`RunFactsWire` 等 wire 形），
  并以编译期赋值测试锚定 harness 6.0 的 `CheckFact`/`RunFactReport` 可赋给 wire 形：
  - **稳定版 6.x**：直接调 `harness.collectConstraintFacts(context, { source, traceRecorder })`，
    `executionSuccessful`/`evaluationComplete` 直接采信报告，`incomplete` 由结构化事实投影；
    若函数缺失视为包损坏直接抛错，不降级、不吞真实错误。
  - **稳定版 <6**：legacy `collectConstraints` 结果经 `normalizeLegacyResult` 归一化为五轴
    facts：`skipped` 项 → finding=unknown（绝不 satisfied:true）；按桶归 severity；
    本地 `summarizeFacts` 重算 evaluationComplete。HTTP/MCP 在 5.1 下行为已收紧（未评估 ⇒ passed=false）。
  - **稳定版 >6（如 7.x）**：超出 `>=5.1.0 <7` 支持范围，明确抛错「需复核适配」，不走新路径也不降级。
  - **prerelease / 非法版本形状**：明确抛错拒绝，不静默猜比较。
- 测试双模可跑：默认对 5.1（fallback 路径）+ 模块内测试缝覆盖 6.0 新路径；需要新 API 的
  真实验证临时把 4 处 `node_modules/@dommaker/harness` 软链指到本机 harness checkout，验证后**必须恢复**。

## 变更清单

| 文件 | 变更 |
|------|------|
| `packages/studio-contract/src/harness.ts` | constraintCheckResult 扩展：schemaVersion/runId/source/policyHash/executionSuccessful/evaluationComplete/facts/incomplete（全 optional，向后兼容）；新增 checkFact/incompleteItem schema |
| `apps/api/src/modules/harness/run-facts.ts`（新） | 本地结构类型 + `collectConstraintFacts(context, source, options?)`（新 API 优先、legacy 归一化兜底；traceRecorder 注入缝——缺省复用 runtime 单例）+ legacy wire 投影（双模型一致：unknown/failed/not_run 项绝不 satisfied:true） |
| `apps/api/src/modules/harness/constraint-policy.ts`（新） | 纯政策 Adapter：policyOutcome/allowed/nextAction（deny-overrides）+ override 纯映射与审计形状（expiresAt 过期无效，不改写 facts） |
| `apps/api/src/modules/harness/constraints.routes.ts` | /check-constraints 改经 collectConstraintFacts(source=http)，响应带 facts/incomplete |
| `apps/api/src/modules/mcp/safety.tools.ts` | checkConstraint 改经 collectConstraintFacts(source=mcp) + evaluatePolicy：unknown→review+allowed:false 等 |
| `apps/api/src/modules/specs/gate-checker.service.ts` | runHarnessCheckpoint 优先 validateCheckpoints（结构化 reasonCode），5.1 兜底 CheckpointValidator；skipped 计数改 details.skipped 结构化判定，删 `includes('跳过')` |
| `apps/api/src/modules/evolution/{generator,discipline-promotion}.ts` + `constraint-views.ts`（新） | 读取侧切 readConstraintCatalog（catalog 全量含 discipline；可执行面用 getExecutablePolicy），5.1 兜底 getEffectiveConstraints |
| `apps/api/src/modules/knowledge/__tests__/knowledge-store-memo.test.ts` | 补 atomic rename / index generation 兼容测试 |
| 测试：harness-integration / safety.tools / constraints.routes / gate-checker / 新增 run-facts、constraint-policy | 翻转假绿（「skip 不放行」用例改断言 passed=false/incomplete），补一致性/永不放行/双模型测试 |
| CONTEXT.md（harness/mcp/specs/evolution/knowledge 模块、contract 包） | 同步接线事实与 5.1 降级口径 |

## 实施顺序

1. contract schema → 2. run-facts.ts → 3. constraint-policy.ts → 4. HTTP 接线 →
5. MCP 接线 → 6. specs → 7. evolution → 8. 知识 memo 测试 → 9. 翻转/新增测试 →
10. vitest 相关面 + typecheck（必要时临时链 harness 构建产物验证新 API 模式，验证后恢复）→
11. CONTEXT/计划状态同步。

## 验收

全部完成（2026-12-13，未 commit）：

- [x] 同 fixture 下 HTTP/MCP/包根归一化事实一致（source 除外）——`tests/harness-integration.test.ts` 跨入口一致性用例；5.1 与新 API 构建产物双模各跑一遍全绿
- [x] required unknown/failed/not_run 永不放行（HTTP passed=false；MCP allowed=false）——run-facts / constraint-policy / safety.tools 用例锁定
- [x] wire 双模型不矛盾：incomplete 非空 ⇒ passed=false；无 satisfied:true 的 unknown 投影——run-facts 用例锁定
- [x] `message.includes('跳过')` 从 specs 消失（details.skipped 结构化）；discipline 在 evolution 视野不消失（catalog 视图 + constraint-views 用例）
- [x] 相关 vitest 面绿（40 文件 338 测试，5.1 模式）+ 新 API 模式（25 文件 213 测试）+ typecheck（tsc-gate）绿；contract 16 测试绿
- [x] 知识 memo 原子 rename / index generation（新 `{schemaVersion, generation, entries}` 包装格式）兼容测试

## 实施记录（实际落点）

| 文件 | 状态 |
|------|------|
| `packages/studio-contract/src/harness.ts` | constraintCheckResult 扩展 schemaVersion/facts/incomplete 等（全 optional） |
| `apps/api/src/modules/harness/run-facts.ts` | 新建：本地五轴类型 + collectConstraintFacts + legacy 归一化 + wire 投影 + probeHarnessExport |
| `apps/api/src/modules/harness/constraint-policy.ts` | 新建：evaluateConstraintPolicy + applyPolicyOverrides（纯映射 + 审计形状，无持久化） |
| `apps/api/src/modules/harness/{constraints.routes.ts,index.ts}` | /check-constraints 接线 source=http；barrel 导出新符号 |
| `apps/api/src/modules/mcp/safety.tools.ts` | checkConstraint 接线 source=mcp + 政策 Adapter |
| `apps/api/src/modules/specs/gate-checker.service.ts` | validateCheckpoints 优先 + 结构化 skipped 计数（删 includes('跳过')） |
| `apps/api/src/modules/evolution/constraint-views.ts` | 新建：catalog/executable 双视图 + 5.1 降级；generator/discipline-promotion 读侧已切 |
| 测试 | run-facts / constraint-policy / constraint-views / gate-checker.run-facts 新建；constraints.routes / safety.tools / knowledge-store-memo / harness-integration（翻转假绿）/ contract harness.test 更新 |

依赖处理：package.json 四处 `@dommaker/harness@^5.1.0` 未动；未伪造 lockfile、未提交 file:
依赖。验证新 API 时临时把实际消费的 harness 依赖链接到本机 harness checkout
构建产物，验证后已恢复（已核对 createProjectHarness
恢复为 undefined）。**发布前置：待 harness 6.0.0 发布后把四处依赖升 `^6.0.0` 并正规
更新 lockfile**；升级时核对 harness index.json 新格式（memo 已兼容，格式无关指纹）。

## 开放假设（无人在场，按推荐默认）

- MCP required unknown 用 `review` + allowed:false（Q2 推荐）。
- L2 非严格降级暂时保留（Q3 推荐），但检查未执行不再伪装 passed（本计划 natural 达成）。
- override 仅出纯函数与审计形状，不接持久化存储（评估文档 §8.2「不造大系统」）。

## 终审修订（2026-12-13 第二轮，全部完成未 commit）

1. **wire 投影反假绿补口**：`toCheckConstraintsWire` 对 execution=failed/not_run 的项
   一律投影 satisfied:false+skipped:true+reasonCode（required→errors、非 required→
   warnings）——此前无 finding 的 failed/not_run 项会掉进 pass 分支 satisfied:true。
   补 required/非 required 双模型一致性测试（run-facts.test.ts）。
2. **trace 真正落盘**：`collectConstraintFacts` 新 API 路径 options 注入真实
   traceRecorder（按 context 项目根锚定，source 透传 RunFactory——v2 trace 带
   runId/source）；legacy 路径用执行中 `onTrace`（checker recordTrace 同式映射，
   skip/unknown 不丢）。记录器缺省复用 runtime.getCollector() 既有单例（不新造、
   不 chdir 全局 cwd）；options.traceRecorder 为注入缝（null 关闭）。补实际写入
   测试：harness-integration（tmp 项目根 traces.log 真落盘，5.1/6.0 双模断言）、
   constraints.routes（默认装配落盘 tmp cwd）。
3. **specs legacy 降级去假绿**：harness 不可用时检查事实 passed=false+skipped=true
   （原「跳过并判通过」翻转，gate-checker.degradation.test.ts 同步改断言）；
   canProceed 由 L1-L4/strictMode 独立决定——仅 reason=harness_unavailable 的降级
   跳过不阻断放行（结构化路径的未执行/unknown 跳过与失败照常阻断）——
   补 gate-checker.legacy-degrade.test.ts 钉 L1/L2 可放行但事实不伪装 passed。
4. **ReadOnlyPolicy → not_run**：legacy 文案启发中 read-only/未执行类 skip 归一化为
   execution='not_run'（不是 completed+unknown）。
5. **计数/口径清理**：normalizeLegacyResult 的 evaluationComplete 改经 summarizeFacts
   单一口径（删本地重复表达式）；MCP violations 计数纳入 execution failed/not_run
   （failed/not_run 被准确描述，不藏进 facts）。
6. **版本口径**：harness 下一版统一写 6.0.0（本次公共面/行为 breaking，非 5.2.0）；
   package.json 四处 `^5.1.0` 不动、不伪造 lockfile 的纪律不变。

## 终审残留修复（2026-12-13 第三轮，未 commit）

1. **trace recorder 按项目根锚定**：默认装配从 runtime.getCollector() 全局单例改为
   per-root 收集器缓存（`new TraceCollector({ projectPath })`，resolve 归一 key）——
   复用同根收集器、不同项目根相互隔离，绝不把项目 B 的轨迹写进进程 cwd 项目 A；
   不动 runtime 单例的 /traces 消费语义。补两项目根各写各 traces.log、同根复用
   异根隔离的集成测试（harness-integration）。
2. **ReadOnlyPolicy 归一化 finding 缺省**：execution='not_run' 是「没执行」，不存在
   判定轴——finding 必须缺省（此前错钉成 'unknown' 的测试已更新），补合法组合
   断言（not_run ⇒ 无 finding；completed ⇒ 必有 finding）。

## Phase 0b 实施段（2026-12-15，studio 侧同源消费，不 commit）

依据 `harness/docs/2026-12-15-architecture-adversarial-review-handoff.md` Phase 0b 与 ADR-0046：

1. **新路径直通事实**：`run-facts.ts` 在稳定版 `6.x` 时直接调用
   `harness.collectConstraintFacts(context, { source, traceRecorder })`，返回报告原字段 +
   由 `items` 结构化投影的 `incomplete`（required 且 execution≠completed 或 finding=unknown）；
   新路径不再经过 `normalizeLegacyResult` / `guessSkipReasonCode` / `legacyTraceOf`，
   `executionSuccessful` / `evaluationComplete` 直接采信报告（`summarizeFacts` 仅 legacy 用），
   `message` / `reasonCode` 原样透传，不按文案猜语义。
2. **v2 trace**：新路径把按项目根锚定的 `TraceCollector`（per-root Map 缓存，同根复用、
   异根隔离；`options.traceRecorder = null` 显式关闭）作为 `traceRecorder` 交给 harness，
   由 harness 直接写 ADR-0046 v2 trace（`schemaVersion: 2` + `runId`/`source`/五轴）。
   legacy `<6` 路径保留 `onTrace` 手转 v1 trace。
3. **版本闸门与缓存**：`createRequire(import.meta.url).resolve('@dommaker/harness')` 后向上定位
   同名 `package.json`（不依赖 subpath export）。仅接受稳定 `major.minor.patch`（可带 build
   metadata）；prerelease 与畸形版本明确抛错。`major === 6` 要求包根存在 `collectConstraintFacts`，
   缺失即抛「包损坏」错误；`major < 6` 走 legacy fallback；`major > 6` 超出支持范围抛错待复核适配。
   运行时解析结果进程内缓存（失败不缓存），
   提供模块内测试缝 `setHarnessRuntimeForTesting`，不加生产环境变量开关。调用链不包 try/catch，
   真实检查故障原样上抛（HTTP 500 / MCP harnessUnavailable）。
4. **类型兼容**：保留 `CheckFactWire`/`RunFactsWire` 结构兼容类型（lock 5.1 类型面可编译），
   新增 `.types.test.ts` 编译期赋值测试锚定 harness 6.0 判别联合 `CheckFact` 可赋给 `CheckFactWire`；
   清理「新 API 无 message / 无 v2 trace」过时注释。旧 `/check-constraints` wire 字段与
   `constraint-policy.ts` 政策语义不变。
5. **依赖范围与退出条件**：四处 `package.json` 改 `>=5.1.0 <7`，`pnpm-lock.yaml` 同步 specifier、
   保留 `5.1.0`。**退出条件**：四处依赖下界提升至 `>=6`、lockfile 锁定 6.x、生产部署完成且
   部署证据核验通过后，才删除 legacy fallback（`normalizeLegacyResult`/`guessSkipReasonCode`/
   `legacyTraceOf`）；本票不删旧 fallback。
6. **测试与真实验证**：先红后绿——run-facts 新路径直通/不猜文案/故障不吞/版本分发、
   routes 与 MCP 按 6.0 新路径 mock、harness-integration 以包根 `collectConstraintFacts`
   为基准逐项比对 execution/finding/required/reasonCode 并验证 v2 trace；保留旧 wire 测试。
   真实验证临时替换 4 处 node_modules 软链指向本机 harness checkout（先记录原目标、测后恢复），
   跑 run-facts/policy/routes、MCP safety、harness-integration 与 tsc-gate。

### Phase 0b 验证记录（2026-12-15，未 commit）

- **RED**：`run-facts.test.ts` 新增 Phase 0b 用例先行失败（初轮 9 条报 `setHarnessRuntimeForTesting is not a function`；
  review 修订补 stable `7.0.0`/`7.2.1+build.1` 用例先红后绿），其余旧 wire/legacy 用例保持通过。
  版本口径与 `>=5.1.0 <7` 对齐：仅稳定 `6.x` 走新路径，`<6` legacy，`>6` 抛超出支持范围待复核适配错误。
- **GREEN（lock 5.1.0 运行时）**：`apps/api` 下 run-facts(24) + run-facts.types(1) +
  constraint-policy(12) + constraints.routes(22) + safety.tools(12) + harness-integration(14)
  = 6 文件 85 测试全绿；`studio-contract` harness.test 16 测试绿；四包
  `tsc-gate`（含 `tsconfig.type-tests.json`）绿；eslint 改动文件 0 error。
- **真实 6.0.0 链接验证**：4 处 `node_modules/@dommaker/harness` 软链原目标记录于 `/tmp` 后临时改指
  本机 harness 6.0.0 checkout（未改 `.pnpm`、未写 tracked 绝对路径），同一套 6 文件 85 测试 +
  `tsc-gate` 全绿（`.types.test.ts` 对真实 6.0 导出做赋值校验；`harness-integration` 以包根
  `collectConstraintFacts` 为基准比对并断言 v2 trace `schemaVersion:2/runId/source/五轴`）；
  另以无测试缝 `tsx` 直调验证真实版本解析、真实 `policyHash` 与 v2 trace 落盘
  （未接线 → `finding:unknown`、`reasonCode:ChangedFilesNotWired`、`passed:false`）。
  测后按原记录恢复 4 处软链并复核版本回到 `5.1.0`、`collectConstraintFacts === undefined`（`RESTORE_OK`）。
