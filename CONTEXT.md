# Studio 工程级语言

跨模块共享的术语与约定。模块级上下文（职责/核心导出/注意事项）散置在各源码目录的 `CONTEXT.md`（#299 撤销 #152 归并，回归散置模型）。

## Language

**对账扫描**:
eventBus 一次性投递 + best-effort 断链的统一修复哲学（#66 ReviewDispatcher / #159 analysis-handoff，2026-08-15）：周期比对「应有 vs 实有」→ 幂等重跑自动补差集 → 自愈补建/重派成功后本频道出声「断链已自愈」（#159 决议 5「频道不出声」作废，#516 决议② / #523，2026-09-12：补建的单子是频道可见内容，系统自作主张改了就该说；并发抢建账实相符不出声）→ 告警/失败留痕走 #62 告警管线（系统健康留痕不进频道，非终态迁移）。配套幂等哨兵须清单化（记已建子单 id，重跑只补差集）；人工关闭的子单留在清单中，对账不复活。重跑记尝试数，3 次仍败停跑并升 critical。
_Avoid_: 只告警不自愈、自愈静默不出声、按活体数比对复活人工关单、重试无上限

**大文件**:
超过 600 行软上限、触发「是否该拆分」审查的源码文件。审查看职责内聚度，不强制动刀——天然内聚的逻辑允许留在 600–800 行。拆分验收以单一职责为准，行数只是触发器。
_Avoid_: 超大文件、巨型文件、god file

**告警指纹 / 告警冷却**:
探针告警去重的成对机制（#218，2026-08-17；#220 实现修正）：指纹 = `source + subject`，定义「同一条告警」（subject 探针显式填——实例 id / 工具名 / 聚合固定值，回退 `relatedTaskIds[0]`，再回退 source 单车道；message 文本含周期变量，不作指纹）；冷却 = 同指纹 warning 4h / critical 1h 内四出口（事件流/频道/Triage/KnowledgeBus）只出声一次，级别升级立即再出声并重置计时，同级内容漂移压掉，降级不动作。聚合探针（failure_trend/池滞留/in_review 滞留）**并非**天然单车道——其 relatedTaskIds 首位随 churn 轮换会击穿冷却，#220 起显式填固定 subject（failure_trend/review_stagnation=`global`，pool_stagnation=桶 label 保持指名/未指名分车道），failure_trend 两级同 subject 升级重置才生效。恢复静默（无「已恢复」通知），状态为进程内存 Map 不落盘（FileStore 故障本身是告警条件，避免循环依赖），API 重启活跃条件一次性补发一轮为已接受代价。
_Avoid_: message hash 去重、显示侧折叠、恢复通知、冷却落盘、聚合探针拿 relatedTaskIds[0] 当指纹

**量纲保险丝**:
每日 token 预算熔断的语义定位（#216，2026-08-17）：防 token **量级**失控（急性大出血），不防精确成本。口径 = raw billed（input+output+cacheRead+cacheCreation 全量，不加权）——价格比（cache_read ≈ 全价 0.1x）本身是波动量（DeepSeek 2026-08 命中价上调 400%），揉进 token 单位即成不可解读的伪单位；安全阀不需要成本精度，最坏日成本由国产 API 低单价天然兜底。默认值 50M/日 = 目标承载（10 满会话/日 × 3M billed/50-turn 会话）× 安全系数 ~1.7。慢性失控（C3 型 ~34M/日连烧）不归它管，归趋势探针（#62）。
_Avoid_: 成本保险丝、加权口径、eq token

**分层塔**:
studio 存在理由的四层结构（#198，2026-08-16）：① 信任基座（监控/可视化/开销度量，「看得见」）→ ② 无人值守异步执行（「敢放手」：默认自主不用人盯，卡住/拿不准时频道喊人，人答完继续）→ ③ 知识飞轮（沉淀→蒸馏→注入，「越用越聪明」）→ ④ 进化（约束层蒸馏：系统从执行记录自提炼规矩并生效，「自己会进化」）。下层是上层前提；存在理由只锚塔顶两层（③④），①② 是必经路径——自身有现实价值（飞轮死而 studio 仍日用）但不构成存在理由。③④ 分界 = 规矩谁定：知识由人/agent 参考着用是③，系统自己定规矩并生效是④。派任务并入②，是执行的入口动作，不单列。
_Avoid_: 三件事并列、监控当目的层

**薄编排层**:
studio 能力边界面的表述（#201，2026-08-16）：与分层塔互补、各管一面——塔答「为什么存在」（价值分层，存在理由锚飞轮/进化），薄答「做多厚」：只做任务级编排，不复刻 agent CLI 能力（@文件/代码级交互/diff 预览等不做），不堆全功能平台。宪法落点 = vision-2026.md §2 能力边界（「Studio 不是什么」并入，随 §1 重写一并落）；§9 决策摘要 D1 行改为「塔定存在理由 + 薄定能力边界」两面表述，编号不动。
_Avoid_: 用薄替代塔、三件事并列、功能堆叠

**契约正本**:
前后端 API 契约的唯一真源 = `packages/studio-contract` 的 zod schema（docs/architecture/target-architecture.md，2026-09-30 架构重构批准）：一份 schema 同时出运行时校验（后端 `core/http.ts` defineRoute）、TS 类型（前后端 import）、OpenAPI 文档（派生物——已复活：`GET /api/docs` 由 contract 派生实时生成 + `GET /api/docs/ui` Swagger 页，装配在 `apps/api/src/openapi/`，2026-10-02 Phase 4）。统一响应壳 = `{ data }` / `{ error: { code, message } }`（分页 `{ data, pagination }`）。配套硬规则：跨模块只 import 对方 `index.ts`；`new FileStore()` 只在 `core/store.ts`；routes.ts 只做 HTTP 翻译；前端禁手抄 API 响应类型。
_Avoid_: 前端手抄 interface、yaml 当契约正本、响应格式第三种形状、模块级 FileStore 单例

**上下文边界**:
单份会话上下文的生命周期边界 = 指称连续性的容器（「上次/改一下这里」能解析到的工作范围），不绑定某个实现概念。当前实现中 = WU（含其线程讨论）；跨边界连续性由角色记忆文件与知识库承载，不由会话续用承载（#79，2026-08-10）。
_Avoid_: 会话边界、续用链

**现场把关 / 全局观测**:
harness 与 studio 的执法/观测分工（#82 D8 事实层裁决，#199 定宪法表述，2026-08-16）：harness 管现场把关——单步动作合规，当场拦截；studio 管全局观测——事件流、token 账本、熔断。不可互换：整体跑偏（如循环空转烧 token）只有全局观测看得见，单步违规（如凭证 diff）只有现场把关拦得住；物理依据 = studio 步内无进程内拦截点，harness 无跨项目车队视角。宪法落点 = vision-2026.md §1 分层塔信任基座旁，随 §1 重写一并落。
_Avoid_: 把熔断/记账塞进 harness、把 checker 塞进 studio 编排层

**token 账本（token ledger）**:
`workunit:tokens` 事件流的写侧累计派生索引（#320，2026-08-24 grilling 定稿）：事件流仍是唯一真源，账本可全量重放重建；per-WU 一行，全口径 token 字段照抄（读方各取所需、口径分叉不进账本）；维度只落事件 payload 自带的 triggerId/provider（last-wins），rootId/profileId 由读方对活 WU index join（payload 本无此二字段，冗余落账会陈旧）。带 watermark（已入账事件偏移），读方发现落后即增量补扫自愈，账本不存在 = watermark=0 即懒回填；写侧在事件落盘点锁内 RMW（FileStore seam，docs/adr/2026-08-24-cache-seam-decision-rules.md 决策树第 1 问）。归属「全局观测」面，不做拦截。byDay 分桶等窗口查询支持待窗口型读方（/overhead）切换票再加——可重建性使加维度为零迁移操作。
_Avoid_: 账本当真源、单维度（per-tree）累计、口径统一混进账本、为分钟级写上写合并、冗余落会陈旧的 rootId/profileId

**蒸馏**:
从沉淀知识中提炼可复用模式的函数——知识飞轮创造复利的核心环节，studio 存在的理由之一。沉淀只是积累，蒸馏让系统变聪明。产物按类型各有落地处：skill（过程性知识）→ skills 库；约束（边界性知识）→ 目标项目自己的 harness 约束实例（公共 harness 包只提供 schema/checker/retire 机器，内容不回填）；角色偏好与执行知识 → 角色记忆文件。触发形态按事件门槛理解（攒够新原料才点火），日历 cron 在原料不足时结构性空转（#80，2026-08-10）。闭环定稿：门槛=可蒸馏性信号（同 topic 新条目≥3 或 manual 过审≥5），矿石（session-summary 沉淀）蒸馏即归档，GC 按蒸馏周期计龄不打分，执行走收尾钩子检测+人审卡+system-executor（#83 D1-D5，2026-08-14）。主链路实现：`apps/api/src/modules/distill/`（#143，2026-08-15；门槛纯函数 + distill_proposal 人审卡 + approve 执行 + runs.jsonl 运行记录）。GC 候选清单同人模块（#144；连续 3 周期零引用 → gc_proposal 人审卡 → approve 归档可恢复，manual 3 周期新生豁免，主区 >200 强制出清单）。信号来源口径（#366/#371，2026-08-28）：topic 计数只认「同 tag 聚集蕴含模式真实重复出现」的条目——origin=agent（会话沉淀，钦定矿石 session-summary 显式声明）与 origin=human（人工单发）；机器流一律 origin=system 不计入：monitor 告警（聚集=告警多≠可提炼模式）、knowledge-sync 遥测/design-doc 归档、pattern-miner 统计挖掘产物、resolution 自动落盘。recordPattern 缺省 system（fail-closed），经该门面的写入路径漏标来源不会误触信号（绕过门面直调 store 的写入仍须显式标定，读侧 harness 兜底 agent 仅剩该暴露面）。
_Avoid_: 知识合成、周报式合成

**注入预算**:
prompt 注入段的 token 定额，职责是防注入劣化（防注入段膨胀挤占对话空间、防噪声稀释信噪比），不是防 CLI 上下文溢出（溢出归反应式策略管）。形态为分段软定额 + 池内余量共享（#79，2026-08-10）。
_Avoid_: 2K 红线、截断保护

**三层存储**:
文档/状态归属的唯一裁决（#118 第三轮，2026-08-12）：流转态 → PMO（工单/地图/状态/依赖图的唯一系统）；项目私有冻结/缓变文档 → 业务仓 `.studio/`（入 git，唯一正本：`specs/`、`CONTEXT.md`、`memory/`、`research/`、`prototypes/`；**ADR 例外**：决策记录是工单无关永久导航件，归各仓 `docs/adr/`——2026-08-21 裁决，原 `.studio/adr/` 约定废止，library 聚合面适配完成（#305））；全局/跨项目 → `~/.studio/`（项目注册、跨项目知识库、配置日志）。两个读层：library = 阅览室（按项目路由聚合读，不写作正本），Monitoring 面板 = 运行读层。一个过程留痕：频道线程（讨论过程，不作正本）。归属冲突时按此裁决，不设第四存储。
_Avoid_: 多正本、library 落正本

**library（阅览室）**:
跨项目 `.studio/` 文档面（specs/、research/、CONTEXT.md）+ 各仓 `docs/adr/`（ADR 例外，#305 适配）的聚合只读层（#127 T5 / #155，2026-08-15）：缺省聚合全部有 gitRepo 的 PMO 项目，`?project=` 收窄，无写路径（变更历史 = git 历史），legacy-sdd 遗产打标记只读展示。旧称 **wiki**——凡历史文档/代码注释出现 wiki 即指 library。**概念面收敛 = 2**：library 读人写文档（业务仓 `.studio/`），knowledge 引擎管机器蒸馏知识（`~/.studio/knowledge/`），两者不混。
_Avoid_: wiki、文档中心、第三概念面

**documents / wiki（墓碑）**:
documents（document-store，#149 T11 退役）与 wiki（#155 改名 library）均已注销，不再作为概念使用：文档正本归业务仓 `.studio/`（library 只读聚合），机器知识归 knowledge 引擎。docs/ 仅为目录惯例，不构成概念。

**生效范围**:
文档落点的唯一判别轴（2026-08-21，docs/adr/2026-08-21-agent-docs-three-kinds.md）：内容对「任何 clone 这个仓的人」有效力 → 公共面，入库（AGENTS.md / docs/adr/）；只对「这台机器」有效力 → 本机面，gitignore（CLAUDE.md 薄身）。配套内容三分：**项目说明书**（结构/命令/模块索引，机器可再生）、**治理契约**（改仓必守的规矩，人写）、**本机运维簿**（本机部署/路径/事故史）——「入口文档」一词作废。
_Avoid_: 入口文档、治理锁本机、运维细节入库

**入口文档（墓碑）**:
旧称已作废（2026-08-21 内容三分，docs/adr/2026-08-21-agent-docs-three-kinds.md）：原指 CLAUDE.md / AGENTS.md 里混居的全部 agent 导读内容，拆为项目说明书 / 治理契约 / 本机运维簿，落点判别见「生效范围」词条。凡历史文档出现「入口文档」即指此旧称。

**工单绑定产物**:
有归属工单、随工单生灭归档的产物（2026-08-21，docs/adr/2026-08-21-agent-docs-placement-model.md）：spec 归需求工单（`.studio/specs/`）、research 归 analysis 工单（`.studio/research/`）、决策结论记于工单。判别反例 = ADR：决策单关闭后仍约束未来决策者，不随工单死，故不落 `.studio/`，归 `docs/adr/`。
_Avoid_: ADR 落 .studio/、产物无归属工单

**工单类型**:
工单的唯一分类词表（#118 第三轮，2026-08-12；#471 增 plan，2026-09-09——票体决议 + Triage 定稿评论即批准单，走单批准留痕见该票 commit trailer）：需求 / 决策单 / spec单 / 任务单 / implement / review / analysis / plan（规划单：派生链收敛后「需求→任务清单」一脉会话单，对齐 matt requirement-clarify + to-tickets 单会话契约；analysis 保留给巡检/调研等系统单与存量链）。**增删类型 = 治理变更**，须先过治理流程（AGENTS.md「治理变更流程」节，#166）再改词表。操作载体 = PMO 工单类型字段（单一权威）；本条目是词表的文档化；GitHub label 仅 studio 自研特例，不构成第二平面（用户工程可能是任意 git 托管，流程信息零外泄，远端只见分支名/commit 指针）。agent 只见工单不见机制：类型决定默认方法论与产出契约（见 AGENTS.md 工单类型索引表），派单/解锁/打回等流转由机制承载。**类型认领属性（#126 T4，2026-08-15）**：扩范围类型（需求=feature / 任务单=task / spec单=spec）创建落「待确认」（pending），人工确认才进 frontier 可认领；圈内类型（implement / review / analysis / plan / 决策单 / bug）创建即可认领——机制载体 = workunit.types.ts `PENDING_CONFIRM_TYPES` + `resolveInitialStatus`。**变体不增类型（#128 T6 / #130 T8）**：类型内的用途变体用显式 metadata 标记表达（原型单 `prototype: true`、巡检单 `inspection: true`），不隐式判定、不进词表。**触发器人闸（#130 T8，2026-08-15）**：无人在环的自动触发（定时/事件）模型调用单，建单显式 `status='pending'` 待人确认才执行（按来源不按类型，不动 PENDING_CONFIRM_TYPES；doc-semantic-review 自周五自动跑改为建单待人确认）。**超期自动关闭（#610，2026-09-24 决策单裁定）**：人闸保留不豁免，但 trigger 建的 pending 单超期（默认 7 天，`TRIGGER_PENDING_EXPIRY_DAYS` 覆盖）未确认由 monitor 周期扫描自动关闭并留痕（`metadata.autoClosedBy='trigger-pending-expiry'` + `autoClosedAt`）；判据唯一 = `metadata.triggerSource==='trigger-registry'`，人工建的 pending 单永不受影响。**WU 级 token 预算（#162 T8-E1，2026-08-15）**：任何类型工单可带显式 `metadata.tokenBudget` 数值上限，对照 `_cumulativeTokens`（billed 口径）超线即暂停待人三选（追加预算 / 现有产出收尾 / 放弃）；首个消费 = 巡检单。
_Avoid_: 自创类型、label 当词表载体、隐式判定变体

**频道相关工程**:
频道交互（@文件补全、文件引用渲染等）的候选工程集（#249，2026-08-19）= 频道默认工程 ∪ 本频道需求挂接 PMO 的全部工程 ∪ 杂务 PMO 工程，去重、频道内最近使用优先。性质 = UX 划界（收窄补全候选），**非安全边界**——安全边界在 agent CLI 权限层。其中「频道默认工程」自 #272（决策 #251 Q2'）起 = `channel.defaultPath`（本地 repo）；#759 起 legacy `defaultWorkspaceId` 候选读取已删除，历史频道 JSON 的旧键可加载但无业务效果。
_Avoid_: 全量扫描工程当候选、把候选集当权限边界

**默认工程**:
「哪个 repo」的唯一频道级配置点（#251 Q2'，2026-08-19；#272 落地；#481 收敛）：**默认工程** = 本地 repo 路径，落 `channel.defaultPath`，顶栏下拉数据源 = `/projects/discover` 本地工程发现（非 Admin 可用），归属链 rung 在文件引用之后、none 之前（`source=channel-default-path`）。**「默认执行机器」语义已随 #481（2026-09-11）退役**：设置面与归属链机器指针已删除，`channel.defaultWorkspaceId` 与 WU `workspaceId` 均不参与执行 cwd。#759 已删除频道字段的存储/公开契约、PATCH 写口、文件候选与 auditor 抄传；#760 已删除 WU 字段的快照/DTO/REST/SSE 契约、更新写口、loop 透传与全部派生链。历史事件旧键仅由通用 replay 容忍，无业务效果。方案见 #743。历史上「哪个 repo」与「在哪跑」曾分家为两个概念，远程节点方向判死后「在哪跑」不再成立。
_Avoid_: 用 defaultWorkspaceId 表达工程归属、重新引入「执行机器」类配置面

**频道工作区**:
频道域的唯一页面形态（#377 map charting 决议，2026-08-28）：三栏 = 左频道列表 / 中会话流 / 右「频道动态」。旧频道列表页（max-w-lg 居中）删除，`/` 与 `/channels` 重定向进工作区并记住最近访问频道。风格 = Slack/Discord 式三栏骨架 + Linear 式克制密度。改版实施前的现状描述见 `apps/web/docs/CONTEXT.md`。
_Avoid_: 频道列表页与工作区双形态并存

**频道动态**:
频道工作区右栏内容（#377）：「这个频道正在发生什么」的时间线/链路流——消息、WU 状态变化、REQ 推进等条目按时间/链路组织，点击跳对应详情（阅览室文档 / PMO / WU / 角色详情）。明确不做 tab 切换（右栏窄，tab 不适用）。具体形态归 #381 原型票。
_Avoid_: tab 面板、静态状态堆叠

**流转（两义分家）**:
「流转信息」按场景分两个词（#377 Q7 决议）：频道域 = **流转链路**——一条需求从频道讨论 → REQ → 拆 WU → 交付的端到端链路（「正在做的事情的链路」）；WU 详情 = **流转时间线**——单 WU 生命周期（待领取→进行中→待验收→完成 + 挂起/恢复等事件）。两者数据源与形态不同，不混用。
_Avoid_: 一个词两种用法、频道右栏放单 WU 时间线

**频道主链路**:
一条频道消息的系统旅程（2026-09-12 频道流程与性能优化图开图决议；#632 更新路由段）：消息进（发送/附件）→ 路由派单（routeMessage：replyTo 线程 → @mention → 合并窗口（唯一在途并入，歧义/窗口外纯存储））→ 认领（loop 拾取 WU）→ 回执呈现（系统播报/SSE）→ 页面加载（消息分页/列表渲染）。与「流转链路」分家：主链路 = 单条消息在系统内的处理路径，流转链路 = 一条需求跨模块的端到端推进；两者只在「流转链路频道可感知段」（派单慢、状态不回传、断链）相交。
_Avoid_: 一词混指两条链路、把 PMO 内部流程算作主链路

**项目阶段**:
项目级生命周期四词（#385 决议，2026-08-29）：**讨论→开发→验收→交付**，PMO 项目页 stepper 专用。与 WU 状态词（待领取/进行中/待验收/完成）刻意不同词——同名不同义曾是「三处进度表达互相矛盾」观感的来源。
_Avoid_: 项目阶段复用 WU 状态词（进行中/待验收）

**界面文案用词**:
面向人的 UI 文案规矩（#385 决议，2026-08-29）：禁用内部缩写——WU 一律写「任务」（REQ-</WU-> 编号本身除外，编号是身份不是术语）；WU 状态呈现用词表正词（待领取/进行中/待验收/完成，不用待认领/执行中/评审中/已完成）；交付证据三级写白话——**自动验证 / Agent 评审 / 人工确认**（内部编号 L1/L2/L3 不上界面）。与 #384 监控页「黑话改人话」决议同源。**全称同缩写（#401 决议，2026-08-31）**：界面上的全称「WorkUnit」同样一律写「任务」（侧栏导航、/workunits h1、空态、title 文案），仅代码标识符（组件名/变量/路由路径）保留 WorkUnit；PMO/Agent 作产品级专名保留英文。
_Avoid_: 界面出现 WU/L1/L2/L3 字样、状态名一词多写

**文件引用（频道）**:
频道消息里指向频道相关工程内文件的结构化轻引用（#249，2026-08-19）：只记「哪个工程 + 仓内路径」，agent 按需读文件本体；不含内容快照、无行范围。归属语义 = 用户显式指向的工程信号：全部引用同仓时参与工程归属（位于需求继承之后、频道默认工程之前），跨仓不参与、按只读预期。mention 仍是纯文本不结构化（#254 备查）。
_Avoid_: 附件/上传语义、内容快照、引用当权限授权

**事件负载契约**:
SSE 事件作为状态同步 interface 的设计规矩（2026-08-24，docs/adr/2026-08-24-sse-event-payload-contract.md）：凡事件必带 ①归属身份（channelId/聚合 id，答「归谁」）②就地更新所需的足量负载（答「变了什么」），消费端不得 REST 补拉；演进一律 additive（只加字段不改语义）；事件不回放，断线由消费端重连时一次性 refetch 对齐（同「对账扫描」哲学）。反例形态 = **门铃事件**：负载只够通知「有事发生」，每条事件撬起 N 个 REST 补拉，事件总线杠杆为负。
_Avoid_: 门铃事件、改现有字段语义、序号/校验回放机制

**降级 / 骨架（频道消息）**:
频道数据层裁剪形态（#326 grilling 定稿，docs/adr/2026-08-25-channel-message-data-pruning.md）：远离视口的上方历史消息对象留在 `messages` 数组原位、剥离 `content`/`meta` 大头，只留结构字段（id/createdAt/authorType/agentName/replyToId/workUnitId）+ `degraded` 标记 = **骨架**，渲染为固定小高度占位行；该过程 = **降级**。只裁上方，最近 K 条保底全量，其外按视口距离迟滞双阈值（降级 D₁ > 水合 D₂）。验收 = 字节口径（content+meta 合计字节有上界，与频道总长解耦）。PERF-06 另加驻留生命周期：非活跃频道整键 LRU/超时释放，单频道历史对象硬上限，淘汰后可按 id 游标重新分页；这不改变活跃窗口内的骨架/水合语义。
_Avoid_: 活跃窗口无界增长、骨架留摘要、裁下方

**水合（频道消息）**:
骨架恢复全量本体的过程（#326）：virtualizer range 进降级区（防抖）→ 以骨架 mid 为 `before` 游标调现有分页接口整页取数（后端冷热穿透支持任意存在 id 锚点）→ `mergePage` 归并原位复活。唯一复活规则 = 拿到全量本体的任何路径都原位复活（SSE `message_updated` 命中骨架同此，无特例）。
_Avoid_: 按 mid 精确取（需新后端端点）、骨架特例更新

**粗锚 / 精锚（阅读位置）**:
`readingPosition` 锚行两级语义（#326）：锚行全量 = **精锚**（`{mid, top}` 完整语义，两段式恢复含像素级精校正，#325 现状不变）；锚行是骨架 = **粗锚**（恢复 = 定位到锚行 + 触发水合，不做像素级精校正；存档时锚行已降级同样存粗锚，`top` 以哨兵值表达）。占位行高上量出的 top 对水合后行高原理上无效。
_Avoid_: 骨架锚行强行精校正、粗锚以外的第三兜底

**系统状态快照**:
周期循环群共享的一致性系统状态视图（#323 grilling 定稿，2026-08-25）：定位 = 跨多文件的聚合 memo（docs/adr/2026-08-24-cache-seam-decision-rules.md 决策树第 3 问）——磁盘文件真源仍归 FileStore seam，快照层只存加工结果，不抄文件内容（真源唯一）。消费面 = 周期循环群（cron 触发器 + Monitor 探针 + Ops/Auditor 周期任务），不含事件订阅链下游 rollup（推式消费形态，另议）。磁盘重复读已由 #314 mtime 读穿消解，本概念剩余价值 = 口径统一 + 各循环重复全量归约的 CPU 去重；**已结案不建**（#323 阶段一量化，2026-08-25 关单：读口收敛后快照层杠杆不成立），词条保留作「曾考虑而否决」记录，未来评审勿再提。**适用面排除（#363 grilling，2026-08-25）**：校验成本 = 重建成本的场景不适用——memo 的 mtime 校验若需 stat 全部底层文件（如 agent-state 每实例一文件的 fan-out 形态），校验即全扫，memo 杠杆为零；该形态的正解是数据生命周期闭环（判空删目录），不是快照。
_Avoid_: 快照层抄文件内容当第二真源、塞进 FileStore seam、服务事件订阅链、对 fan-out 散文件形态套 memo

**人审提案卡**:
「pending 提案 → 发审核卡到 #系统 → 人审 approve/reject → 墓碑终态」生命周期的统一称谓与唯一实现归属（2026-08-25 grilling 定稿，docs/adr/2026-08-25-review-proposal-lifecycle-module.md）：此前该生命周期在 distill 内部逐字复印 3 份、跨模块 4 份近亲（role-memory/skills/knowledge/auditor）、前端 5 张卡再复印，状态词汇表漂移成 3 套。唯一正本 = `apps/api/src/modules/review-proposal`——提案存取（append-only JSONL + 墓碑折叠）、发卡（含 #系统频道解析与 card-failed 降级落墓碑）、approve/reject、状态查询全收；业务方只做 adapter，注册配置对象 `{ kind, store 命名空间, renderCardContent, onApprove, onReject? }`。状态词表唯一口径 = `pending | executed | rejected | failed | card-failed`（role-memory 的 `promoted` 读取时归一为 `executed`，历史行不改写）。HTTP 面 = 通用端点 `/api/review-proposals/:kind/:id/{approve,reject,status}`；前端 = 单一 ReviewProposalCard + useProposalReview hook，各卡只剩条目清单与文案。卡片状态不实时推送（打开时查一次），实时化归 SSE 契约层改造（架构评审候选 2）。新提案类型必须走正本，禁止再抄第 N+1 份。
_Avoid_: 各业务自抄生命周期、新建专有审批端点、promoted/executed 并存、重写历史 JSONL

**数据面 store**:
前端某域运行时数据的唯一管家（#346 rosterStore 首创；2026-08-31 架构评审第三轮 N2 grilling 扩为模式，docs/adr/2026-08-31-channel-data-plane-store.md）：统一拉取 + 短 TTL + SSE 就地维护 + 断线重连强对齐，组件全是订阅者——不各自拉取、同域数据不住第二份（agent 列表即读 rosterStore 正本，不进频道数据面）。新域数据面一律照此模式建，禁止退回组件各自拉取。现有实例：rosterStore、channelDataStore（词表/当前 PMO/成员，TTL 型）、requirementChainStore、**channelWorkStore**（频道工作面：频道 WU/REQ/引导片/当前工单/WU 文件集，事件驱动型，2026-09-14 架构评审定）。
_Avoid_: 组件各自拉取、同端点多份 state、store 间复制同一份数据

**取数纪律**:
数据面 store 共享的取数机制统称（2026-08-31 N2 grilling 定稿抽共用底座）：TTL 锚点、single-flight + seq 守卫（晚到旧响应不回写）、断线重连强制重拉、useGatedPoll 断推兜底、引用计数接线。只抽纪律、不抽数据存法——全局单份（rosterStore）与 per-key map（频道数据面）形状各自保留。第三个使用者已落地（#412 REQ chain 数据面 = requirementChainStore，per-reqId map，App 级单点接线 useRequirementChainStoreSync；workunit.status_changed 负载带全量 WU 快照 → 本地推导链增量：已知 WU 就地 patch 零请求，未知 WU 但 reqId 命中缓存 → 失效强刷一次）。
_Avoid_: 逐 store 复印机制（人审提案卡漂移前科）、把数据存法也抽象进去、为状态变化重拉已缓存 chain

## 大文件治理

**拆分模式**: 整块原样抽出 + 原文件门面 re-export（导出面不变）+ 测试零改动；验收后按需对重模块定向回填直接单测，不要求每个抽出的轻模块/类型文件配同名测试。

**TDD 门禁豁免**: `.git/hooks/pre-commit` 的 TDD 段要求新增源文件配同名测试。纯移动拆分 commit 用 `PURE_MOVE=1 git commit ...` 豁免——仅跳过 TDD 段，credential 扫描 / plan 覆盖 / tsc-gate 仍执行。适用条件：整块抽出、门面 re-export、测试零改动，且 commit body 注明拆分来源文件。含任何新逻辑的代码不得使用（2026-08-04 立法；此前 8 个拆分 commit 以 HARNESS_NO_CHECK=1 临时覆盖落地，先例见 `0aca188b..edbddcdc`）。
