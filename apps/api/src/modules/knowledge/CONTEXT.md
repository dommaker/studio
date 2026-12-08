# apps/api/src/modules/knowledge

> Updated: 2026-12-08（#777：检索评测按考卷合并 rg 查询；前次：2026-12-04 #775）

### 职责

知识引擎：让系统越来越聪明。三层分离架构（Producer → Engine → Consumer）。

- **摄入（Ingest）**: 7 类 producer 往里写（preference/rule/env/decision/pattern/external/behavior）
- **消费（Consume）**: 2 条路径 — prompt 注入（knowledgeService.injectContext）+ 按需查询（search/UnifiedQuery）
- **质量（Quality）**: 去重、衰减、成熟度、low_quality 过滤
- **演化（Evolve）**: 重复知识 → Skill 化

### 核心导出

| 模块 | 路径 | 职责 |
|------|------|------|
| index.ts | 模块公共出口（barrel） | P2-c 立界：跨模块唯一合法 import 面（实际消费反推生成）；深路径 import 由 eslint `local/no-deep-module-import` 拦截 |
| `knowledge-singletons` | `knowledge-singletons.ts` | 共享单例唯一所有者（sharedStore 等）+ 统一质量门（R4）+ `publishKnowledgeEntryChanged`（条目变更 SSE 广播，见注意事项 Step 2 条）；sharedInjector 自 2026-09-30 起为本地 `KnowledgeInjector`（harness 侧类移除收口）；#761 起无任何向量库同步或外部索引进程 |
| `KnowledgeInjector` | `knowledge-injector.ts` | 知识注入策略本地正本（harness KnowledgeInjector 收口承接，ADR-0031~0034 分工：消费编排归 studio）：按阶段/预算查询 → exclude 去重 → 预算不足摘要降级 → ContextSource（本地同构类型）；token 尺子用 harness `estimateTokens`；EXTERNAL_SOURCE_MARKER 自 harness 2.0.0 起 import 包根正本并 re-export；formatEntry/formatEntrySummary 为本地复刻（harness formatForPrompt 是简化格式，与注入路径富格式不等价） |
| `MtimeMemoKnowledgeStore` | `knowledge-store-memo.ts` | sharedStore 的 manifest generation 聚合 memo 包装（#343 / PERF-04，缓存 seam ADR 外部包条款）：FileKnowledgeStore 的 `index.json` 是所有条目写的单点 manifest，读前仅以 dev/ino/mtimeNs/ctimeNs/size stat 该校验 generation，同代复用只读快照，稳态 O(1)；跨进程写与本进程写穿透均失效；命中深克隆保持「每次读全新对象」契约；readEntriesFromDisk/snapshot 直通不缓存；`getConsumptionStats` 直通不缓存（stats 文件不在 manifest 内） |
| `UnifiedQuery` | `engine/unified-query.ts` | 双存储统一查询（Prisma + KnowledgeStore），knowledgeService 的 query 引擎（R4 修复接线） |
| `knowledgeService.injectContext` | `knowledge-service.ts`（门面薄封装；实现体 `knowledge-consume.ts injectContextImpl`） | 统一 prompt 注入入口（absorbed from prompt-builder）；E2：有注入时附「何时查知识库」指引（`KNOWLEDGE_QUERY_GUIDANCE`），#761 起插值 `UNIFIED_KNOWLEDGE_DIR`，指导 Agent 用 Grep 搜该目录 `*.md`、Read 命中全文，新 Markdown 无需后台索引立即可查；#91：maxTokens 由 prompt-composer 按分段定额传入（knowledge 493 新尺子反推值 + 池余量；缺省回退 INJECT_TOKEN_BUDGET=927，同为 estimateTokens 口径旧窗口反推值，推导正本见 agents/__tests__/prompt-composer.test.ts 反推块），`knowledge:inject-trimmed` 事件补 originalTokens/keptTokens 尺寸字段，返回值带 `usage` 供 `prompt:section_trimmed` 埋点；#602 D3：「## 系统约束」段经 `renderWithOverride('knowledge.rules-section', …)` 渲染（E1 prompt-template 提案生效落点的真实消费端；无覆盖文件时逐字节等同原行为，token 计量按渲染后文本） |
| `knowledge-types` | `knowledge-types.ts` | KnowledgeService 的 Studio 侧类型 + `KnowledgeServiceDeps` + `ENTRY_TYPE_MAP` 正本（#669 刀1 归位：PatternEntry.origin #371 / InjectContextResult.usage #91 漂移字段补齐，Measure 类型正本在 knowledge-metrics.ts 不重复定义）；门面 re-export 保持导出面；ARCH-06 起 query/eventEmitter 分别为 `UnifiedQuery`/`EventEmitter`，不再 any；#761 起 SearchOpts.mode 仅 `'keyword'` |
| `learning-metadata` | `learning-metadata.ts` | #715 学习元模型：global/company/project/repo/role scope + WU/Assignment/StepRecord/repo/commit/transcript/evidence + extractionVersion/revision/supersedes + outcome；存于既有 `sourceReferences[].learning`，提供保守召回匹配与 proven 资格判定；#722 起最新 provenance/revision 沿用新来源，但带 outcomeEventId 的终局失败不被迟到的早期 WU 成功反转 |
| `knowledge-ports` | `knowledge-ports.ts` | ARCH-06 六能力窄端口 Produce/Consume/Track/Lifecycle/Resolve/Measure；`knowledgePorts` 各口当前指向同一兼容 facade。真实消费链：prompt-composer=Consume，loop-step=Produce/Track，review-adapter=Lifecycle，triage=Produce/Resolve，auditor-rules=Measure；结构测试防止这些调用回退完整 facade |
| `knowledge-produce` | `knowledge-produce.ts` | Produce 实现体（#669 刀2）：extractFromExecution/extractFromConversation/recordPattern/recordIncident/recordTrend/recordAnalystAccuracy 的模块级 impl（deps 显式传入） |
| `knowledge-consume` | `knowledge-consume.ts` | Consume 实现体（#669 刀3）：injectContext/keyword search impl + 注入/检索 helpers（STOP_WORDS/TYPE_WEIGHT/extractKeywords/stripFormat/注入闸门/injectPriority）+ INJECT_TOKEN_BUDGET / KNOWLEDGE_QUERY_GUIDANCE 常量正本（门面 re-export）；#761 删除 semantic/hybrid 与 RAG probe；#613 导出搜索资格 predicate 与注入候选查询正本供生产与评测共用 |
| `runRetrievalEval` | `retrieval-eval/index.ts` | #613 离线检索评测唯一功能入口：固定并哈希知识/考卷/快照/prompt overrides，在隔离子进程执行真实 rg、KnowledgeService.search/injectContext 与 UnifiedQuery，输出三路径指标和分路径覆盖率；#777 起同一考卷的固定字符串以重复 `-e` 合并为一次 rg，考卷间仍串行，命中并集、公共 `grep` 形状和指标不变；仅向真实数据区追加 `retrieval-evals/runs.jsonl`，同 UTC 日同签名成功成绩默认跳过，`force` 可重跑 |
| `generateRetrievalEvalCandidates` | `retrieval-eval/candidate-generator.ts` | #775 候选生成独立入口（CLI/周调度共用，不进 runner barrel，避免父进程提前装配知识单例）：与 worker 共用 `coverage.ts`，按引用数与 entryId 排序，版本化哈希去重，候选数/真实 LLM token 双预算；聚合卡与成功/失败/剩余缺口分别落 `proposals.jsonl` / `generation-runs.jsonl`，不改 `runs.jsonl` |
| `retrieval-eval/review-adapter` | `retrieval-eval/review-adapter.ts` + `case-store.ts` | 独立 kind=`knowledge-retrieval-eval`；审批整卡重算内容版本，过期/冲突失败零写，临时 IO 失败保持 pending；`cases.lock` 内 uncached 读取、稳定题 ID 去重、原 case schema 投影与 `writeJson` 原子替换；reject 不改考卷、approve 不改条目成熟度 |
| `RetrievalEvalScheduler` | `scheduling/retrieval-eval-scheduler.ts` | #774 每周调用 `runRetrievalEval`，启动不补跑、停止清 timer；#775 `beforeRun` 已接候选检查，前置失败仅 warn 并继续既有考卷；不复制 runner 幂等或失败记录逻辑 |
| `knowledge-track` | `knowledge-track.ts` | Track 实现体（#669 刀2）：recordConsumption/recordOutcome/recordSkillExecution impl；#718 outcome 与最终 consumption 均携带 WU/Assignment/StepRecord/final verification，referencedBy 优先关联 Assignment |
| `knowledge-lifecycle` | `knowledge-lifecycle.ts` | Lifecycle 实现体（#669 刀2）：promote/demote/decay/merge/graduateConstraint impl；#723 起 draft 人审 promote 为 verified 时清除 `low_quality` 待审标记，避免审批后仍被浏览与注入过滤 |
| `knowledge-measure` | `knowledge-measure.ts` | Measure 实现体（#669 刀2）：getFlywheelMetrics/getHealthReport/getAuditReport/getAnalystAccuracy/getStats impl（实算内核在 knowledge-metrics 纯函数） |
| `conversation-extractor` | `producers/conversation-extractor.ts` | R3 会话提取：transcript 构建 + 单条入库 proposal 闸门；#716 起存储异常向上传播，不再冒充普通门禁拒绝。总开关 `STUDIO_KNOWLEDGE_EXTRACTION=false`（默认开） |
| `KnowledgeExtractionEffects` | `knowledge-extraction-effects.ts` | #716：WU 完成后的知识提取持久 Effect/Receipt；从 committed transcript + 独立 watermark 恢复输入，queued+nextAttemptAt 即 retry-after，启动恢复未完成 Effect 并补扫 done WU；不再使用 `knowledgeExtractedAt` 触达哨兵冒充成功；#722 提取成功后对账终局 outcome，补标失败后才首次提取的条目 |
| `applyTerminalLearningOutcome` | `learning-outcomes.ts` | #722：PMO 整体评审拒绝/auto-merge 真实交付失败的统一学习结果回写；按任一来源 WU + `sourceReferences[].entryId` 派生闭包追加 revision，保留失败经验、既有 proven 降 verified，eventId 防重复修订 |
| `KnowledgeOutcomeEffects` | `knowledge-outcome-effects.ts` | #722：`knowledge-outcome` 持久 Effect/Receipt；payload 固定终局事件与受影响 WU，条目 eventId 支持部分写入后恢复；成功 Effect 作为终局台账在启动及迟到提取后幂等对账，不重复追加或反转结果 |
| `review-adapter` | `review-adapter.ts` | #355：knowledge 人审提案 adapter（kind='knowledge'），接线 review-proposal 正本——聚合卡渲染（knowledge_proposal 旧文案，cardData 旧形状 + proposalId）+ onApprove 逐条目 promote / onReject 逐条目 demote；存取物化 <dataDir>/knowledge-proposals.jsonl；ARCH-06 起由 bootstrap/knowledge.ts 显式注册，导入 KnowledgeService 无注册副作用；装配样板走正本 createJsonlReviewAdapter 工厂（P2.2）；#770 起 #系统 频道经 core ChannelConfigReadPort 解析，pattern-miner/eval-case-generator 同走该口，不直调旧 FileStore |
| `knowledge-metrics` | `knowledge-metrics.ts` | R1/M1 事件流度量纯函数；#718 computeOutcomeMetrics 以 final Assignment outcome 计算有/无知识对照成功率差（可为负）+ per-entry retrievalQuality/negativeFeedback，两组都有数据才声明 improvement 可算；scanKnowledgeEvents 负责审计计数 |
| `knowledgeRoutes` | `routes/routes.ts` | REST API 挂载门面（挂载同目录 3 个公共子路由 + internal，P4.2 起 files 子路由已删） |
| `ImproverScheduler` | `improver-scheduler.service.ts` | 自文档化调度器（每小时刷新 stale CONTEXT.md + 生成架构文档） |

### 目录结构

```
knowledge/
├── engine/                    # 存储/查询层
│   └── unified-query.ts       # 双存储统一查询
├── knowledge-singletons.ts    # 共享单例/统一质量门（R4 收敛；sharedStore 已包 memo）
├── knowledge-injector.ts      # 知识注入策略本地正本（harness KnowledgeInjector 收口承接）+ ContextSource 同构类型
├── knowledge-store-memo.ts    # MtimeMemoKnowledgeStore：sharedStore 的 manifest generation 聚合 memo（#343 / PERF-04）
├── knowledge-design-doc.ts    # 设计时知识沉淀：upsertKnowledge + checkDocumentFreshness（#343 起自 KnowledgeBus 迁出）
├── knowledge-service.ts       # 统一知识能力层短期兼容 facade（KnowledgeService 类 + 单例接线，方法为薄封装）
├── knowledge-ports.ts         # ARCH-06 六能力窄端口
├── knowledge-types.ts         # KnowledgeService 类型 + KnowledgeServiceDeps + ENTRY_TYPE_MAP 正本（#669 刀1 归位）
├── knowledge-produce.ts       # Produce 实现体（#669 刀2）
├── knowledge-consume.ts       # Consume 实现体 + 注入常量正本（#669 刀3）
├── knowledge-track.ts         # Track 实现体（#669 刀2）
├── knowledge-lifecycle.ts     # Lifecycle 实现体（#669 刀2）
├── knowledge-measure.ts       # Measure 实现体（#669 刀2）
├── knowledge-metrics.ts       # Measure 纯函数内核：飞轮度量/健康/审计 + 度量类型（工单 29 拆出）
├── trend-data.ts              # trends 数据层 writeTrendData（工单 29 拆出）
├── knowledge-form-gate.ts     # 知识形态门禁 validateKnowledgeForm（工单 29 拆出）
├── retrieval-eval/            # #613 离线检索评测 + #775 共享 coverage、候选生成、独立人审 adapter、锁内考卷写入与虚构测试
├── review-adapter.ts          # #355：knowledge 提案审批 adapter（kind='knowledge'，接线 review-proposal 正本）
├── knowledge-query.service.ts # 5 类缺口查询（query；getStats 随 P4.2 端点删除已摘）
├── resolution.service.ts      # 解法库（独立子系统）；#361 起错误匹配核心（regex 回退子串）下沉 studio-shared/resolutions.ts，本模块是该共享核心的唯一生产消费方（#587 后）
├── improver-scheduler.service.ts # 自文档化调度器（refreshStaleContext + runArchDocs）
├── producers/                 # Producer 层（2026-10-16 P1.5 归位）
│   ├── preference-observer.ts # Producer: 用户偏好
│   ├── rule-scanner.ts        # Producer: 业务规则
│   ├── env-snapper.ts         # Producer: 环境快照
│   ├── pattern-miner.ts       # Producer: 交互模式（读口走 pattern-entry 口径）
│   ├── pattern-entry.ts       # 交互模式条目统一口径：listInteractionPatterns（types:['pattern'] 判别）+ parsePatternContent（安全解析）
│   ├── decision-chain-extractor.ts # #716 起仅历史 decision_chain 查询；生产提取已退役
│   ├── conversation-extractor.ts # R3 会话提取管道
│   ├── eval-case-generator.ts # Producer: 评估用例
│   └── eval-case-store.ts     # EvalCaseStore（评估用例持久化）
├── scheduling/                # 周期调度（2026-10-16 P1.5 归位）
│   ├── evolution-scheduler.ts # 周期任务调度（G-005 模式挖掘 + eval spring cleaning + #774 周评测）
│   ├── retrieval-eval-scheduler.ts # 每周检索评测 + #775 候选检查挂接点
│   └── knowledge-sync.service.ts # 自动同步 + 新鲜度检测（detectStaleness async——git log 走 core/exec-async）
├── routes/                    # HTTP 路由层（2026-10-16 P1.5 归位）
│   ├── routes.ts              # API 路由门面（挂载子路由，导出 knowledgeRoutes/knowledgeInternalRoutes 不变）
│   ├── knowledge-service.routes.ts # KnowledgeService HTTP API（P4.1 后仅审核闭环 3 端点：GET /entries、POST /promote、POST /demote）+ EventEmitter→eventBus 桥
│   ├── maintenance.routes.ts  # 子路由：维护操作
│   ├── entries.routes.ts      # 子路由：知识条目（/gaps/:type /unified，P4.2 删 /export /ask /gaps）
│   ├── search.routes.ts       # 子路由：检索（/resolutions /search，P4.2 删 /resolution/density /resolution/cross-session）
│   └── internal.routes.ts     # 子路由：内部端点（/sync-status /upsert，无 auth）
```

### 依赖关系

- **上游**: `@dommaker/harness`（KnowledgeStore/KnowledgeIngest/KnowledgeLifecycle）
- **上游**: `@dommaker/studio-shared`（FileStore / logger / modelGateway）
- **下游**: `agents/*`（通过 knowledgeService.injectContext 注入 prompt）
- **下游**: `channels/*`（conversation-handler）

### 注意事项

- **fs 直写保留理由（P2-e 登记）**：~~`files.routes.ts` 裸 fs 读的是**用户目录**~~（P4.2 已删——文件浏览三端点无消费方，整条子路由摘除）；`writeTrendData` 写 `data/trends/*.md` 按日 markdown（FileStore 不管的追加形态，契约 §2① 登记）；`eval-case-store.ts` 持久化根级 `eval-cases.json`（同步自持 store，布局冻结）；#613 `retrieval-eval/runner.ts` 向根级 `retrieval-evals/runs.jsonl` 追加成绩（append-only，契约 v10），知识/事件/配置等副作用由子进程写隔离副本。#775 候选生成只追加 `generation-runs.jsonl`，review-proposal 正本追加 `proposals.jsonl`，考卷审批经 `case-store.ts` 在 `cases.lock` 内 RMW + `FileStore.writeJson` 原子替换（契约 v11）。resolution 影子库清单已收口 `listJsonInDir`（P2-e）。
- **`KnowledgeQueryService` 面只剩 `query`，且本模块单测不得实跑 `query()`**：`getStats`（五类统计概览）随其唯一消费方 `GET /knowledge/gaps` 于 P4.2（2026-10-17）删除，面收缩由 `tests/services/knowledge-gaps.test.ts` 断言锁死（原先残留的旧断言 + 一个 try/catch 吞错的假绿测试同批清掉，2026-10-25）。不实跑的理由：`decision_chain` 支路走 `sharedStore.list()` 读**开发机真实知识库**，harness 3.0.0 起对「索引在册但条目文件缺失/不可解析」直接抛错（本机实测 `decision-2026-07-31` 漂移即命中），修复入口 `harness knowledge index`（rebuildIndex）；要覆盖五条支路得先给 store 做测试隔离，禁止再用 try/catch 把抛错吞成绿。
- **KnowledgeInjector 已收口为 studio 本地模块（2026-09-30）**：`knowledge-injector.ts` 承接 harness `KnowledgeInjector` 的注入策略（harness 2.0.0 起该类删除；消费编排归 studio 的定案分工）。格式化未走 `KnowledgeQuery.formatForPrompt`——该方法是简化格式（`title: content`），与注入路径富格式（ID/成熟度/层级/标签头）不等价，切换会改变注入输出，故 formatEntry/formatEntrySummary 保留本地复刻；`EXTERNAL_SOURCE_MARKER` 自 harness 2.0.0 包根导出起已切 import 正本 + re-export（字面量全仓唯一）。整体 mock '@dommaker/harness' 的知识测试（quality-gate-events 等）须补 `estimateTokens` + `EXTERNAL_SOURCE_MARKER` 桩。
- **harness 2.0.0 IngestResult 判别联合（2026-09-30 适配，docs/plans/2026-09-harness-2-upgrade.md）**：`ingestEntry/ingestBatch/ingestExternal` 返回值 `KnowledgeEntry` → `{status:'accepted',entry} | {status:'rejected',entry,reasons}`，`__rejected`/`__rejectReasons` 私有挂字段删除。消费纪律：`status` 窄化后取 `entry`——`ingestWithQualityGate`（rejected → quality_gate 事件 + null）、`conversation-extractor`（rejected → null）、`knowledge-design-doc`（rejected → throw，旧行为拿未落盘 id 谎报 created）。`IngestResult` 未从包根导出，靠返回类型推断窄化，不可 `import type`。
- **消费链路三条已知坑（M2 诊断，2026-09-21）**：① 已修（#611）：`verifyConsumptionChain`（每次进程启动跑）**真走 `recordReference`**——哨兵条目 `__consumption_chain_probe__`（archived，不进默认 list/注入面；每次启动删旧存新以绕过同日去重，保证必触发 onReference）+ 轮询验证 `knowledge:consumption` 事件落盘（5s 超时），断链 → false + error 出声，不再直写 `knowledge:probe` 假绿；配套 monitor 日级门控新增 consumption 归零告警（连续 3 天无 consumption 事件 → `monitor:alert` warning，source `knowledge_consumption_silence`，monitor-system-probes.checkKnowledgeHealth）；② 已修（#612）：injectContext 以 `wu.type` 作 agentType 过滤 `applicableAgents`（unified-query.ts:71-75），rule 条目的 affects 词表曾用角色词表（agent/reviewer/executor/monitor）与 WU type **零交集**——「## 系统约束」rule 段对任何真实 WU 恒空；修复 = RuleScanner 的 affects 改用阶段词表（决策 8 单一词表，harness 约束/架构规则/环境阈值等全局规则写 `[]` = 全阶段可见，inferAffects 仅路径明确指向阶段时定向）+ injectContext 入口经 `normalizeToStage` 归一化 legacy 类型（feature/bug→implement、task→general）；③ 已修（#614）：`guideline-rule-*.md` 的 tags 曾被弃置/清理循环**无去重反复追加 `deprecated`**（实盘 63 文件、单文件千余次）——根因是 rule-scanner 弃置路径与 pattern-miner 旧模式清理对已终态条目仍每次 `save` 追加；修复 = 已达终态（deprecated/outdated）条目跳过不写 + 写入时保序去重（防回归 tag-append-dedup.test.ts）；存量清洗两轮：09-22 首轮（备份 outputs/tag-dedup-backup-20260922）发生在修复部署前，被残留腐蚀重新污染（长回 ~194 重复/文件）；09-24 修复部署后终洗（#609）：63 个 md + index.json 保序去重（备份 outputs/tag-dedup-backup-20260924.tar.gz，脚本 outputs/tag-dedup-20260924.py），重启触发 cold-start fullScan 后复扫零重复、终态条目不再被重写，修复实盘生效。harness 侧同类 append 路径审计结论：均已带存在性判断或 Set 去重，无需修。
- **Resolution maturity/layer 值域（M1，2026-09-21 脏值源头修复）**：resolution 走 `FileStore.writeDoc` 直写 markdown、**绕开 harness store 写入闸**，值域须写入方自守——maturity ∈ `draft`/`verified`/`proven`（`pending`/`canonical` 是 harness 知识 schema 未声明脏值，已退役；`isActionableMaturity` 注入闸仍兼容 legacy `canonical` 至存量清洗完成）；layer 写 harness StorageLayer 合法值（现统一 `'project'`），原 `L3_tool_behavior`/`L4_env_config` 分层值挪进 tags 保信息。写入点：`createResolution`（draft）/`verifyResolution`（3 次验证 → proven）/`ensureSeedResolutions`（proven seed，注意 seed 判重只看 title+fix hash，存量脏 seed 不会被本路径重写，归存量清洗线）+ agents 侧 triage.service B13-002 回写、auditor-execution autoCreateResolutions。读侧口径同步：/resolutions 浏览与 /search 解法源 = draft+proven（proven 命中加分）
- **知识条目变更 SSE 事件（2026-09 web-ux-optional-fixes Step 2）**：`publishKnowledgeEntryChanged(action, { entryId?, entryType?, title? })`（knowledge-singletons）经 eventBus `events` 频道广播 `knowledge.entry_changed`（sse.routes 前缀映射进 knowledge topic，载荷只带轻量元信息 = 前端「重拉信号」，信封不带 event_id 同 knowledge bridge 惯例）。三个发射点：`ingestWithQualityGate` 成功入库（agent 产出主路径）、`knowledgeService.promote/demote` 成熟度迁移实际发生（不在迁移表不发）、`POST /knowledge/unified` 人工创建。绕过门面直调 `sharedStore.save` 的机器流（pattern-miner/rule-scanner/decision-chain-extractor）**不广播**——高频机器写库经 store 层 chokepoint 广播会造成事件风暴，是有意排除。消费方：KnowledgePage 订阅后防抖重拉当前 tab。

- **交互模式条目判别口径（2026-09-10 生产 /search 500 根因修复）**：tag `pattern` 是自由命名空间——guideline 条目（session-summary 等）合法携带且正文为 markdown；交互模式条目的唯一可靠判别是结构化字段 `type='pattern'`（off-schema，harness `KnowledgeSubsystem` 词表未收录，upsertPattern 以 `as any` 写入）。消费方（search.routes /search、pattern-miner 5 处）统一走 `pattern-entry.ts` 的 `listInteractionPatterns`（types 口径）+ `parsePatternContent`（正文 JSON 解析失败 = 数据损坏，返回 null 跳过，不抛异常打垮读路径）。同类裸 `JSON.parse(entry.content)` 在 rule-scanner / decision-chain-extractor / unified-query 仍存在，其 tag 词表（rule/decision 等）当前无冲突条目，属同类潜在 hazard。

- **knowledge-service 路由面 P4.1 孤儿端点删除（2026-10-17）**：勘察确认 web/cli/mcp/studio-config 均无消费方后，`/api/v1/knowledge-service` 从 23 条端点收到 3 条——保留 **GET /entries**（监控页待审列表数据源 `?maturity=draft`，消费方 apps/web/src/api/knowledge.ts:48）、**POST /promote**、**POST /demote**（同文件 :52/:54，MonitoringPage 人工 promote/reject）。删除 20 条：stats/search/entries CRUD 与 entries/stats（纯删）+ trend/decay/merge/events/analyst-accuracy（纯删）+ pattern/incident/health/flywheel/audit/inject-context/match-resolutions/record-outcome（删端点留 service——recordPattern 被 session-summary/knowledge-sync/monitor-alerts/auditor 直调、recordIncident 被 ops.service 直调、getHealthReport/getFlywheelMetrics/getAuditReport 被 ops/monitoring.service 直调、injectContext 是 prompt-composer 注入口、matchResolutions 被 agent-auditor 直调、recordOutcome 被 agent-loop recordOutcomeEvent 直调）。service 层（knowledge-service 门面 + 六能力 impl 模块）零改动——prototype 33 方法锁定（knowledge-service-structure.test.ts）不动，HTTP 面不再暴露不等于能力下线；配套 contract schema（22 个）与 response-map 映射随端点删除。随删测试：entries-stats-route.test.ts（防遮蔽回归，遮蔽源 /entries/:id 已删）、knowledge-service.routes.test.ts 的 /pattern origin 用例（#371 fail-closed 语义在 service 层测试网覆盖）、pagination-clamp.test.ts 的 /search 两例、contract knowledge.test.ts 对应 schema 用例。事件桥 initKnowledgeEventBridge 保留（与已删 /events 301 端点无关，route-registry 启动时接线 KnowledgeService EventEmitter → eventBus）。
- **/api/v1/knowledge 路由面 P4.2 孤儿端点删除（2026-10-17）**：勘察确认 web/cli/mcp/studio-config 均无消费方后，`/api/v1/knowledge` 从 16 条端点收到 8 条。保留：**GET|POST /unified**（KnowledgePage，apps/web/src/api/knowledge.ts）、**GET /resolutions** + **GET /search**（CommandPalette/KnowledgePage，同文件）、**GET /gaps/:type**（KnowledgePage 五类缺口 tab + CLI `studio env`）、**POST /maintenance/run**（前端手动维护按钮，apps/web/src/api/maintenance.ts）；内部面 **GET /api/knowledge/sync-status** + **POST /api/knowledge/upsert**（CLI `studio knowledge`，internal.routes 无 auth 本机限定）不在本批范围。删除 8 条：**GET /export**、**POST /ask**、**GET /gaps**（统计概览，KnowledgeQueryService.getStats 随之删——原唯一消费方）、**GET /requirements**、**POST /read-file**、**GET /file**（files 子路由三端点整体孤儿，文件与子路由挂载一并摘除，KNOWLEDGE_BASE_PATH/ALLOWED_DIRS 文件浏览面随之消失）、**GET /resolution/density**、**GET /resolution/cross-session**（ResolutionService.getDensityScore/getCrossSessionStats 随之删——原唯一消费方均为这两个端点）。配套 contract 删 12 个 schema（ask 请求/响应、gap stats 概览、density/cross-session 响应、requirements 列表响应×2 层、read-file/file 响应与请求、export query）+ 7 个响应壳（ask/gaps-stats/files×3/density/cross-session）+ response-map 映射 8 行（顺带修正：/gaps/:type 原误挂 gaps-stats 壳，已改回 knowledgeGapsResponseSchema 与实测 wire 对齐）。随删测试：files.routes.test.ts（整文件）、entries.routes.test.ts /export /ask 三例、search.routes.test.ts density/cross-session 两例、pagination-clamp.test.ts /export 两例、routes.test.ts EXPECTED_PUBLIC 与 /requirements 可达性用例、contract knowledge.test.ts 对应 schema 用例。运行时行为不变——纯删无消费方面。
- **分页口径统一（#359，2026-08-26；P4.1/P4.2 注）**：knowledge 全部 limit 入口（~~/export~~【端点已删，P4.2】、/gaps/:type、/unified、~~/knowledge-service/search~~【端点已删】、/knowledge-service/entries）统一走 `utils/pagination.ts parsePagination`（clamp 1..100，缺省 20）。修复前三处三个口径（search clamp 50 / entries|unified clamp 100 / ~~export 无 clamp~~）。缺省值变化：search 10→20、~~export 100→20~~、unified 50→20、entries 无 limit 时从不设限 → 20。
- **ARCH-06 显式装配与窄端口**：`KnowledgeService` 28 方法仅作短期兼容 facade（#761 自 33 删除 semanticSearch/execMcpQuery/resolveEntryId/searchSemantic/searchHybrid）；`knowledge-ports.ts` 按既有 Produce/Consume/Track/Lifecycle/Resolve/Measure 六能力提供窄口，`KnowledgeServiceDeps.query/eventEmitter` 已分别收窄为 `UnifiedQuery`/`EventEmitter`。review adapter 由 `bootstrap/knowledge.ts` 在路由前注册，导入 `knowledge-service.ts` 不再隐式注册；重复注册仍是后者生效，重启后存量 pending 提案审批链不变。
- **#355 审核闭环接线 review-proposal 正本（2026-08-26）**：knowledge_proposal 卡生命周期（建提案/发卡/approve/reject/status）归 review-proposal 正本（kind='knowledge'，存储 `knowledge-proposals.jsonl`）；业务侧只留 `review-adapter.ts`（卡渲染 + onApprove 逐条目 promote / onReject 逐条目 demote）。审批改走通用端点 `/api/v1/review-proposals/knowledge/:proposalId/{approve,reject,status}`（整卡一次审批）；`/knowledge-service/promote|demote` 是条目生命周期端点（MonitoringPage 人工 promote 在用），保留。接线前发出的存量卡（cardData 无 proposalId）不可再审批——条目保持 draft 不注入（同 #354 存量口径）。`conversation-extraction.ts`（拆分时遗留的死拷贝，零 importer）随本票删除。
- **知识库边界（#93，2026-08-13）**：KB = 项目级共享知识（跨角色 rule/context/signal/reference）。角色记忆（#100 的 per-role `MEMORY.md` + topic 文件体系）**不进知识库、不走 injectContext**；守卫约定 = 角色记忆条目带 `role-memory` tag，注入闸门（`isRoleMemory`）一律拦截，回归测试见 `__tests__/knowledge-service-inject-wiring.test.ts`。
- **#93 注入修复（2026-08-13）**：rule/context 注入曾恒空——`unified-query.ts` 合成条目 `sourceReferences` 恒 `[]` 被 `hasSourceReferences` 闸门全拦。修复 = 合成端（preferenceToEntry/ruleToEntry/envToEntry）从 store 条目 id / snapshot 文件名派生真实出处；手动创建 API（entries.routes.ts POST /unified）stamp `manual:<user>` 出处。闸门语义不变：无凭证不注入。
- **inject-context.ts 已删（#357，2026-08-26）**：拆分后未接线的死副本（R3 闸门/来源凭证/INJECT_TOKEN_BUDGET/injectPriority/KNOWLEDGE_QUERY_GUIDANCE/stripFormat）。处置结论 = 反向删副本：活实现一直在 knowledge-service.ts 底部（测试全从该门面导入），接线抽出版对 1182 行热文件零收益，故删抽出版、保留 knowledge-service 自持。
- **#761 写入零外部索引副作用**：`ingestWithQualityGate` 成功写入只发 `knowledge:entry_created` 与 SSE，不调用 `execFile`/`execFileSync`；质量门测试推进旧 5s 防抖窗口证明两者零调用。`knowledge-vector-sync.test.ts` 与 `knowledge-semantic-search.ts` 整文件删除，不再保留 timer/mutex/retry 或 RAG probe。
- **#343 / PERF-04 知识库存储栈过缓存 seam（2026-08-28 / 2026-11-01）**：`sharedStore` = `MtimeMemoKnowledgeStore`（manifest generation 聚合 memo）——此前 FileKnowledgeStore `list()` = readIndex + 逐条目 readFileSync（N+1 同步读），injectContext 每执行步 4 次全库扫描（queryEntries×2+getIndexes+count）。#343 已消除逐条目 read/parse；PERF-04 再把每次 `readdirSync + 全条目 statSync` 指纹收口为单点 `index.json` manifest stat（dev/ino/mtimeNs/ctimeNs/size），同 generation 复用只读快照，稳态每步仅 4 次 O(1) manifest 校验（recordReference 同日去重保证跨步稳定），真实外部写经 manifest 变更同步失效。语义基线：命中深克隆（调用方如 recordOutcome 原地改嵌套数组，不得污染 memo）；读口埋点 op=`knowledgeRead`（bench 分桶 `knowledge`）。KnowledgeBus 兼容类已删：`upsertKnowledge`/`checkDocumentFreshness`/`KnowledgeSource` 迁 `knowledge-design-doc.ts`；`knowledgeBus.search`（search.routes）→ `knowledgeService.search` + 路由层补发 `knowledge:search_hit`（monitor-reports 指标消费）；`knowledge-quality-gate-events.test.ts`（原 knowledge-bus-events）直测 ingestWithQualityGate。ADR 增补见 docs/adr/2026-08-24-cache-seam-decision-rules.md「外部包存储栈」条款。
- **knowledge-service.ts 已沿六能力边界拆分（#669，2026-10-08）**：KnowledgeService 类整体保留在门面，#761 起 28 个 prototype 方法全为薄封装，委托 knowledge-produce / knowledge-consume / knowledge-track / knowledge-lifecycle / knowledge-measure 的模块级 impl 函数（deps 显式传入）。`knowledge-service.test.ts` 锁定 prototype 恰好 28 方法，`knowledge-service-structure.test.ts` 锁定能力模块导出/门面公共面/门面 <500 行；调整公共能力须同步两处测试。同期清账：类型正本归位 knowledge-types.ts，历史死副本与 #761 的 knowledge-semantic-search.ts 均已删除。
- Producer（preference-observer 等）直写 KnowledgeStore（FileStore 存储；Prisma 已全量移除）
- **运行时知识库目录正本 = `studioPath('knowledge')`（即 `~/.studio/knowledge`，`knowledge-singletons.ts:36` 的 `UNIFIED_KNOWLEDGE_DIR`）**，不是仓内 `.harness/knowledge/`。后者是 harness 自己读的项目侧文档面，两者互不写入。判"某版 harness 的 store 写入闸会不会打脸 studio 存量数据"时，清点是前者（2026-09-22 采纳 harness 1.11.0 时实测：前者 180 条 lint `invalid_enum` = 0，后者脏值不进入运行时写路径）。
- Resolution 和 Incident 是独立子系统，不纳入统一查询
- `knowledgeBus` 的 `formatIndexSummary()` 已删除（零调用方；替代者 `buildKnowledgeContext` 亦已于 2026-07-27 清理，现注入入口为 `knowledgeService.injectContext`）
- `applicableAgents` 存储在 tags 中（`agent:executor` 格式），KnowledgeEntry 无此字段
- **鉴权（2026-07-24 收紧）**：`/api/knowledge`（internal.routes，不在 /api/v1 大门内）2026-07-24 起挂载 requireLocalhost——此前全匿名：POST /upsert 可污染知识库、GET /sync-status 有 heal 写副作用；本机脚本经回环调用不受影响。**2026-08-25 补洞**：requireLocalhost 曾被同机反代架空（公网流量 TCP 对端=127.0.0.1 恒放行，upsert 实测匿名可达），修复为拒绝带转发头的请求 + nginx 层 deny /api/knowledge 双保险。（POST /extract-text-sync 已于 2026-07-28 删除：直连 DeepSeek HTTP API 时代的 debug 路由，绕过 CLI 且零调用方）
- **契约驱动迁移（2026-10 批次 4/7；P4.1/P4.2 注）**：三套路由（entries/search/maintenance + knowledge-service + internal）全端点走 `core/http.ts defineRoute`——手写 guard（~~question~~【P4.2 端点已删】/~~filePath~~【同】/scope/entryId/gaps type 词表/必填字段）收进 zod（均仍 400，文案变 zod 格式）；404 走 HttpError；响应统一 `{ data }` 壳（原平铺/裸对象）；错误统一 `{ error: { code, message } }`（500 文案由固定串变为实际错误消息）。~~GET /export 附件下载 handler 自写 res 不进壳~~（P4.2 端点已删；/knowledge-service/events 301 端点已随 P4.1 删除）。契约正本 = `packages/studio-contract/src/knowledge.ts`（harness KnowledgeEntry / studio-shared Resolution 的 wire 形状在契约内重声明，Node 依赖不 import）。
- **鉴权（2026-07-24 收紧；P2-e 声明式统一）**：/api/v1/knowledge 与 /api/v1/knowledge-service 的 requireAuth 统一由 route-registry entry 挂载（原路由内重复挂载已删）；写端点（~~entries /ask+~~/unified【/ask 已删，P4.2】、~~files /read-file~~【子路由已删，P4.2】、knowledge-service 写 2 条 /promote+/demote【P4.1 后】）的 requireNotGuest 保留路由内。~~knowledge-service GET /entries/stats 被 :id 遮蔽~~ **已修（2026-10-03 收尾）后随 P4.1 双双删除**：/entries/stats 与 /entries/:id 均无消费方，整条参数路由与防回归测试 entries-stats-route.test.ts 一并摘除。
- **document-store 退役（#149，2026-08-15）**：`~/.studio/data/documents`（DocRecord FileStore）整体退役——角色已由业务仓 `.studio/` 与知识引擎 unified entries 接管，生产数据为零（24 个文件全是 p1/c1 测试夹具，已归档为 `~/.studio/data/documents.retired-20260815.tar.gz`）。摘除面：document-store.ts、documents.routes.ts（文档 CRUD/审核）、evolution.service.ts + evolution.routes.ts（知识进化引擎 §12.12，持久化只落在该目录；evolution-scheduler 保留模式挖掘/eval cleaning）、import.routes.ts（冷启动导入，execute 写该目录）、mcp/knowledge.tools.ts（5 个 MCP 知识工具全是该目录 CRUD）、internal /upsert 的 Document 投影、search 的 document 源；web 侧 KnowledgeDocGrid/DocReaderDrawer/KnowledgeImportPage/PMO 文档计数徽章同步摘除。
- **#90 outcome 事件 errorType（2026-08-13）**：`ExecutionOutcome` 增 `errorType?`（knowledge-service.ts 门面内联定义与 knowledge-types.ts 同构两处）；`recordOutcome` payload 携带 errorType（success 时 undefined 被 JSON.stringify 丢弃）。失败步（success=false + errorType=execution_failed）由 agent-loop `recordOutcomeEvent` 落 `knowledge:outcome:failure`，供失败分析/门禁消费。
- **#323 外部索引副作用已由 #761 根除**：历史上知识写入会经 `scheduleVectorDbSync` 启动 `systemd-run`/local-rag，bench 需要假命令隔离；现该同步链及全部生产调用方已删除，知识写入落 Markdown 即可检索，bench/perf/e2e 不再保留对应假桩。
- **#371 origin 标定 fail-closed（2026-08-28）**：`recordPattern` 增 `origin?`（PatternEntry 透传，`ingestWithQualityGate` 落 `ingestEntry` options），缺省从 harness 的 `'agent'` 兜底翻转为 `'system'`——蒸馏 topic 信号只认 agent/human（#366），机器流（monitor 告警/knowledge-sync 遥测与 design-doc/pattern-miner 挖掘/resolution 落盘，resolution 经 writeDoc frontmatter 补 `origin: system`）漏标来源不得借兜底挤进「会话沉淀」；真会话沉淀由调用方显式 `origin: 'agent'`（现仅 session-summary）；~~HTTP 人工写入口 `POST /knowledge-service/pattern` 接受白名单内 `origin: human|agent` 自声明~~（P4.1 端点已删，origin 语义仅在 service 层 recordPattern 保留）。`recordIncident` 同步显式 system。覆盖面限于经 recordPattern/质量门面的写入——绕过门面直调 `sharedStore.save` 的路径（如 pattern-miner 形态）仍须自标，读侧 harness 兜底 agent 仅剩该暴露面。存量 44 条一次性重标：studio-config/bin/knowledge-relabel-origins-371（幂等，签名规则 = 文件名 resolution-*/frontmatter design-doc/pattern-miner/title 机器前缀，真分析产物 ARC/PIT 不动）。
- **#715 学习元数据与迁移口径**：新字段挂在 `sourceReferences[].learning`（harness 嵌套 SourceRef 原样往返，不改外部包）。自动注入统一先过滤 scope/superseded/low_quality，再做成熟度、limit 与 token 预算；缺 learning/scope 的 legacy 条目暂停注入但 `/unified` 仍可浏览（含 archived/deprecated），`PATCH /unified/:entryId` 供非 Guest 人工补全 scope，不自动猜 global。draft→verified 仍走人审；verified→proven 无论手工还是日级自动晋升都要求 execution=succeeded + verification=passed + delivery=merged/not-required。
