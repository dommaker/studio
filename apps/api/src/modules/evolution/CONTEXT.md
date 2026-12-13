# apps/api/src/modules/evolution

### 职责

E1 约束进化（vision §6 / docs/plans/2026-07-flywheel-repair.md §4）：从执行 traces/outcomes 中加载信号，生成约束进化提案，经人审提案卡（review-proposal 正本，#623）审核后生效到 harness 约束配置。

### 核心导出

- `index.ts` / `evolution-agent-profile-port.ts` — 模块公共出口 barrel + caller-owned `EvolutionAgentProfilePort`，只暴露 persona 读回/写入语义；#770 起由 bootstrap 适配 AgentStore，applier 的 apply/rollback snapshot、写后复读和错误语义不变，service 不再向 applier 传旧 FileStore
- `constraint-views.ts` — 约束读取侧逻辑视图接线（2026-12 RunFacts 采用）：`readConstraintCatalogEntries`（catalog 全量含 discipline——进化视野不消失）/`readExecutableConstraintEntries`（仅 gate 通道），运行时探测 harness `readConstraintCatalog`/`getExecutablePolicy`（≥6.0.0 未发布，公共面/行为 breaking），5.1 降级 `getEffectiveConstraints` 等价口径；generator 的 discipline 条款枚举与 discipline-promotion 的晋升候选解析均已切本视图。**写操作不在此**——constraints.yml 追加/改仍归 constraint-adapter（#646 所有权裁定）+ 复读验证
- `signals.ts` — 路径解析 + 信号加载（traces/outcomes）
- `generator.ts` — 提案生成器（信号 → 约束提案）。三条链路全部在线（#602）：
  (a) harness usage report 退役候选 → retire 提案（buildConstraintsUsageReport，
  需 harness ≥1.10.1 公共导出；每轮上限 3）。**自动提案只留 high_noise**（#624）：
  zero_trigger/unevaluable/zero_intercept 三类 report-only（跳过计入
  skipped['report-only-candidate']，诊断面 = `harness constraints report`），
  人工退役走人工提案通道；proposedText/rationale 用稳定表述不带统计数字（数字在
  evidence.eventCounts）。constraint 类提案抑重键 = `targetType:targetId:constraintChange`
  （#624：原按 proposedText 全文比对，内嵌统计数字每日漂移导致 rejected 提案换数字
  复现）；其余类型维持 `targetType:targetId:proposedText` 原口径。
  (b) 注入知识仍高失败 → prompt-template；
  (c) 角色 caller 高频工具失败 → role-preset。TTL 清扫：pending/approved 超 14d 未审
  惰性转 stale（EVOLUTION_PROPOSAL_TTL_MS），不占 open-exists/duplicate 位（EP-0002 自锁修复）。
  (d) discipline 代理信号（#640）：disciplineSignalCounts 先于三条链路执行——
  读 `.harness/discipline-signals.yml` 映射 + harness getEffectiveConstraints 过滤
  channel='discipline'，采集结果写事故台账，30 天窗口按 (repo, ruleId) 聚合进
  `GenerationResult.disciplineCounts` / `scanned.disciplineSignals`。阈值判断与晋升
  提案归 runScan 侧 discipline-promotion（Step 2，默认 report-only）；配置缺失/无条款/
  命令失败一律零信号。
- `incident-ledger.ts` — 历史事故台账（#602 D5）：append-only incident-ledger.jsonl
  （ci-red/review-reject/incident-commit），runScan scanned.incidents 只观测不进启发式；
  #640 Phase 2 扩展可选 `ruleId`/`detector`/`repo` 字段（source='counter:<rule>'），
  去重键 = repo+ruleId+kind+ref（历史条目三字段缺失按空串，口径兼容）。存量回填已于 #602 一次性完成
- `discipline-signals.ts` — 纪律违规代理计数（#640 影子期 / Step 1.5 检测器目录）：
  映射配置 `.harness/discipline-signals.yml`（detector → discipline 条款 id，params 用
  正则字符串，不引入 glob 依赖）；确定性检测器目录 = test-deletion / protected-path-change /
  ci-red / infra-shape-in-docs / fix-without-test（前三个为影子期存量；后两个 Step 1.5
  只登记目录、治理确认前不激活，均纯函数解析 + fixture 测试，不碰网络：
  infra-shape 只查窗口内 *.md 的 `+` 新增行是否含开发机绝对路径或内网形状，证据只存
  commit ref + 命中行数，不存命中内容；fix-without-test 命中「fix 标题 + apps|packages|
  scripts 源码变更 + 无任何测试文件变更」）。`dryRunDisciplineDetector`（Step 1.5）是
  检测器目录与激活解耦的正门：给定 repoRoot + detector + params + windowDays，绕过
  `disciplineRuleIds` 过滤直接跑检测器，产出可复现证据（hits/sampleRefs/generatedAt）；
  未知检测器 / 非法窗口 / 不可行参数一律 throw（不静默）。采集侧命令失败仍 warn 跳过；
  只统计当前仍为 discipline 通道的条款。summarizeDisciplineViolations 30 天窗口聚合，
  阈值判断归 discipline-promotion；同窗口同参数下 dry-run 与激活后计数一致（测试锁定）。
  映射条目可选 `promoteThreshold`（Step 2）：30 天计数 ≥ 阈值才具备晋升候选资格；
  缺省 = 永不提案（阈值是治理配置，机制不代选），非法值 warn 降级为未配置、条目继续计数
- `discipline-labels.ts` — 纪律标注回写（#640 Step 1.5，设计决定 8）：
  `<dataDir>/evolution/discipline-labels.jsonl` append-only（独立于事故台账——台账保持
  原始事实，不掺裁定）；条目 { repo, ruleId, ref, verdict: violation|false-positive,
  note?, labeledAt, labeledBy }，同 (repo, ruleId, ref) 最新裁定生效（后写胜）。
  summarizeDisciplinePrecision 按 ruleId+detector 聚合已标注数/真违规数/精确率，detector
  从事故台账反查（ref 无对应 → unknown）。MVP 写入口 = `scripts/discipline-label.ts`
  （add/list，带测试），不做 UI；白名单与参数调整以标注为依据
- `discipline-promotion.ts` — 纪律晋升机制（#640 Step 2，默认 report-only）：
  `evaluateDisciplinePromotionThresholds` 阈值纯函数（有效阈值 = 同 ruleId 映射条目最小
  promoteThreshold，count ≥ threshold 达标，无配置永不提案）；`summarizeDisciplineConsequence`
  后果相关性（违规事件后 `DISCIPLINE_CONSEQUENCE_FOLLOW_HOURS`=48h 内、无 ruleId 的
  ci-red/review-reject 台账条目的对照，违规或后果样本 <3 → null「待采集」）；
  `aggregateDisciplinePromotionPrecision` 标注精确率（全量最新裁定、不按窗口截断，
  无标注 → null）。`scanDisciplinePromotions`：report 模式零写零卡只出诊断
  （runScan 返回值 candidates + 日志）；on 模式经 review-proposal 正本 kind='constraint'
  发 action='promote' 卡。开关三处注入（构造选项 / runScan 选项 / env
  `EVOLUTION_DISCIPLINE_PROMOTE`），**只有显式 on 才发卡**；抑重键
  `promote:<ruleId>`（任意状态含 rejected 不重复提）；证据四样中 checker dry-run
  固定 'pending-step3'（毕业换装依赖 harness#223，不产假数据）
- `scripts/discipline-label.ts`（仓根 scripts/）— 标注 MVP 手工脚本：add 写标注、
  list 出最新裁定与精确率；数据根缺省 studioDir()，测试注入 tmp
- `persistence-types.ts` / `persistence.ts` — #770 Evolution persistence 正本：提案全部
  persistence 类型/filter、`formatEvolutionId` 与 `EvolutionProposalStore`（构造接
  `FileStoreCore`，allocateSeq/create/get/list/update 复用 core `SeqEntryStore`）。
  保持 `<dataDir>/evolution/EP-XXXX.json` + flock/index 恢复、严格 EP 文件枚举、过滤、
  seq 排序与 id/seq 不可变；store 不进模块 barrel，#773 已删除 shared 旧实现与兼容面
- `review-adapter.ts` — review-proposal 正本 adapter（kind='evolution'，#623：频道文本
  审核退役、归位正本卡片）：renderCardContent（当前/提案/理由/证据窗口）、onApprove/
  onReject 调 EvolutionService.decide（apply/幂等/APPLY_FAILED 重试语义复用）；
  EvolutionReviewProposalStore 显式包本域 proposalStore 读写（EP-XXXX.json 零迁移），
  读侧归一 applied→executed / approved→pending（保重试通道）/ stale→stale，
  appendStatus no-op（状态唯一写入点 = decide）
- `constraint-adapter.ts` — review-proposal 正本 adapter（kind='constraint'，
  cardType `constraint_proposal`，ADR-0033 块 3 子项 7/8，harness ≥1.12.0）：约束
  生命周期提案。action='new'（知识→约束）：runScan 经 scanConstraintCandidates 查
  知识库 `constraintCandidate` 标签条目（升 proven 时 harness 自动打标）产新约束
  提案卡；草稿推断 inferCheckerDraft（内容含可编译正则 → 预填 regex-scan pattern，
  否则 checker=null 卡面标「待确认」，approve 以 aborted 拒落盘——参数残缺条目会让
  harness 加载期抛错）；approve → append 写 `<repoRoot>/.harness/constraints.yml`
  （不动既有条目）+ getEffectiveConstraints 写后验证（失败回滚）+ git commit 留痕
  （trailer `Governance-Approved: <提案号>`，同退休 applier 口径，commit 失败降级
  warn 不阻断）。action='upgrade'（应用层→通用层）：发起端点在
  harness/constraints.routes.ts `POST /constraints/propose-upgrade`；approve →
  调 harness `packProposal` 库函数，使用返回的材料路径与正文回帖 #系统（不自动开 issue）；#770 起频道经 core ChannelConfigReadPort 解析，接 ChannelConfigStore。
  防重复提案消耗标记 = 提案记录本身（同 entryId 任何状态含 rejected 即跳过），
  不回写知识条目。存储走正本默认物化 `<dataDir>/constraint-proposals.jsonl`。
  action='register'（#640 Step 1.5 入池人闸）：buildRegisterProposal 立案时现场跑
  `dryRunDisciplineDetector`（受理门槛：app_ 前缀 + 规则原文 + 出处 {doc,anchor?} +
  dry-run 证据；证据含 windowDays/hits/sampleRefs/generatedAt，不可行配置 throw 不受理），
  submitRegisterProposal 先查同 ruleId 任意状态（含 rejected）提案防重（#624 口径，
  命中则不跑 dry-run）。卡面四段：未入池现状（只读探测两文件）/ 登记提案（条款+出处+
  检测器映射）/ 理由 / dry-run 证据（+预计误报类、建议阈值）。approve 双文件写入
  `<repoRoot>/.harness/constraints.yml`（id app_ 前缀、severity warning、
  channel: discipline、无 checker/params）+ `.harness/discipline-signals.yml`（检测器映射），
  getEffectiveConstraints + 映射复读验证（失败恢复两文件），git commit 留 trailer
  `Governance-Approved: <提案号>`（失败降级 warn）；**只激活映射，不触发检测器首次运行**
  （dry-run 已在立案时完成，同窗口同参数计数一致有测试锁定）；两处均已存在幂等短路，
  既有条款非 discipline 通道拒绝覆盖；reject 零副作用。
  action='promote'（#640 Step 2 晋升闸）：由 discipline-promotion 立案，证据四样
  { frequency, precision|null, consequence|null, checkerDryRun:'pending-step3' } 只进
  evidence（卡面文案稳定、不随统计漂移）；卡面四行白话（频率/精确率/后果相关性/
  checker dry-run）；approve 一律 aborted（毕业写入归 Step 3 / harness#223）——不假成功、
  不写任何配置、提案保持 pending 待 Step 3 落地后重试；reject 零副作用
- `format-constraint-stats.ts` — 约束统计白话渲染唯一出口（ADR-0033 子项 9，审卡 UI
  禁黑话硬要求）：formatConstraintStats 产「累计评估 N 次，拦到 M 次」句式（零触发/
  全跳过有专用句），CONSTRAINT_CANDIDATE_KIND_LABELS 候选类别整句词表（口径搬 harness
  CANDIDATE_KIND_LABEL）。消费方：renderEvolutionCard 证据行（约束类提案）、
  harness/constraints.routes.ts propose-upgrade 统计行、constraint-adapter 卡面 statsText
- `applier.ts` — 提案生效器（审核通过后写入生效落点）。约束类（iron-law/guideline）
  落点 = `<repoRoot>/.harness/config.yml`；动作集已收敛（M3.2，2026-09-21）为
  **retire / disable 唯二**（message/exception/new-entry 无生效落点已出词表，存量
  历史提案落笔前抛「落点已退役」）：
  · retire（M3.3）复用 harness `constraints retire <id> --yes` CLI（spawn 本仓
    node_modules 的 bin/harness.js，非 npx）——config.yml 墓碑 +
    `constraint-retired-<id>` 知识条目（飞轮唯一自动入水口）都由 harness 写，
    applier 不自写 config.yml 绕开；频道 approve 即执行层人确认，故直达带 --yes。
    幂等短路只认 retired 墓碑（`constraints.<id>.retired`，落盘形态 =
    `enabled:false + retired:{at,reason,stats}`）：裸 disable（enabled:false 无墓碑）
    不算已退役——harness CLI 的 already_retired 保护只认 enabled:false，直接 spawn
    会被吞掉拿不到墓碑/知识条目，故升级路径先摘除裸 disable 的 enabled 标记再 spawn。
  · disable（#658）：经 harness `disableConstraint` 写 enabled:false，无墓碑/知识条目。
  两者由 harness 验证生效集缩小并处理失败恢复；applier 保留观察期备份与幂等结果。
  retire 另验证 retired 墓碑已落盘（CLI retired/already_retired/unknown_id 退出码
  同为 0，stdout 文案是脆弱契约，不作判定依据）。
  生效后（M3.5）立即 `git -C <repoRoot> add .harness/config.yml && git commit`
  自动留痕（正文带提案号，trailer `Governance-Approved: EP-XXXX`）；commit 失败
  降级 warn + `ApplyResult.trail.committed=false`（随 evolution.applied 事件暴露），
  不阻断生效；幂等未写文件则无 commit。
  退休生效后 spawn CLI 显式传 `KNOWLEDGE_BASE_DIR=UNIFIED_KNOWLEDGE_DIR`（退休沉淀落唯一正本
  ~/.studio/knowledge，harness 侧 legacy 目录兼容已随 ADR-0034 收编退役；旧版
  harness pre-#177 写口硬编码 repoRoot 会忽略此 env，无害降级）。#761 起沉淀 Markdown
  落盘即可由 Agent 经 Grep/Read 检索，不再触发外部向量同步。
  文本手术 retireConstraintEntry 已随 #617 拆除（唯一消费方 distill 存量约束审计
  子通道同票拆除；amendConstraintMessage/appendConstraintEntry/loadCustomConstraints/
  applyConstraintChange 早前已随死格式删除）
- `evolution.service.ts` — 聚合服务（扫描 → 生成 → 发卡 → 审核 → 生效编排）。构造即注册
  review-proposal adapter（kind='evolution' 与 kind='constraint' 两个）；runScan 新提案
  发 evolution_proposal 卡到 #系统（正本 postReviewProposalCard，替代旧频道文本消息）；
  约束候选扫描（子项 7）显式装配才启用——`constraintCandidates.listEntries` 缺省不扫
  （测试封闭），生产单例 getEvolutionService 接 knowledge-singletons sharedStore；
  #640 Step 2 起 disciplineCounts 非空时跑晋升扫描：默认 report 只把 candidates 诊断
  放返回值（`disciplinePromotion`）并记日志，显式 on 才发 constraint_proposal 卡；
  `disciplineRunner` 可注入（测试）；decide 对超期 pending/approved 拒决策并转 stale（#602 D2）
- ~~evolution.routes.ts~~ — E1 约束进化 admin API，P4.4（2026-10-17）已整体删除（孤儿面，
  无 HTTP 消费方；决策/扫描仍由 scheduler、review-adapter、audit-logs/proposal-source 直调
  service），见注意事项删除清单条

### 依赖关系

- 上游：`@dommaker/studio-shared`（eventBus、FileStore、logger）、review-proposal 正本（adapter 注册/发卡/通用审批端点）。**M4 T7（2026-12）起 channels 不再直依**：constraint-adapter 升级材料回帖改经本模块 `upgrade-note-poster.ts` 出口缝（bootstrap/module-sinks 装配期注入 channels createAgentMessage，未注册 warn 一次+丢弃），原动态 import 躲循环临时招退役
- 下游：review-proposal 正本（发卡/审批）；`evolution-daily-scan` trigger（agents/default-triggers）驱动每日扫描；bootstrap/handlers.ts:52 scheduler 与 audit-logs/proposal-source.ts 直调 service（原 /api/v1/evolution 挂载已随 P4.4 摘除）

### 注意事项

- 保守策略：信号不足时零提案；`EVOLUTION_ENABLED=false` 关闭每日扫描 trigger（agents/default-triggers），不影响提案卡审批
- **fs 直写保留理由（P2-e 登记；#658 收窄）**：applier.ts / constraint-adapter.ts 的裸 fs 落在 retire/备份所需的 config.yml、应用自有 constraints.yml、`.agents/roles/` 与 `~/.studio/prompt-overrides/*.md`；disable 与 upgrade 材料生成已改走 harness 库，reports 路径不再由 Studio 读写。markdown/备份/回滚形态不收 FileStore。
- **harness 0.17.1 适配（2026-08-09，ADR-0001）**：E1 完整保留仅拆弹——存量 source='harness-autoEvolve' 提案仅为兼容保留。harness 侧 /evolve /degrade /schedule 端点已删除（见本文 `apps/api/src/modules/harness` 锚点）
- **#602 Phase 1 全链路打通（2026-09-21）**：四断点全修——(a) 链路改吃 usage report 退役候选（harness 仓 5d0d84a 加公共导出，**ship 前须发布 harness patch 并 bump 本仓 lockfile**）；(b) override 文件接生产读者（knowledge-service injectContext「## 系统约束」段经 renderWithOverride，D3）；EP-0002 自锁修（TTL→stale，D2）；tool:call 埋点写真值（D4，见 agents/loop 锚点）。验收：scratch 环境五步全链路绿（信号→提案→人审→override 落盘→injectContext 消费；当时人审走频道，#623 起走正本卡片）
- **#623 归位正本卡片（2026-09-22）**：频道文本审核通道（人类回复 approve/reject + EP 编号的文本解析）整体退役，提案改发 review-proposal 正本卡（cardType `evolution_proposal`）到 #系统，审批走通用端点 `/api/v1/review-proposals/evolution/:id/{approve,reject,status}`；存量 `evolution/` 数据零迁移（EP 编号体系保留）
- **harness 1.10.0 适配（2026-09-20，ADR-0029 / studio#606）**：applier 的内置定义查表从 IRON_LAWS/GUIDELINES/PROMPTS 三桶改为 CONSTRAINTS 单桶（行为不变）；targetType 'iron-law'/'guideline' 是 studio 提案自有词表，不随 harness 三层命名退役；约束类提案落点（custom-constraints.yml）已随 #606 从本仓退役（#602 D1 新落点 config.yml，见核心导出 applier 条）。
- **约束类提案落点加闸（2026-09-21 上午加闸，同日 #602 D1 裁定新落点后收窄）**：落笔前抛错闸仍对存量历史词表（message/new-entry/exception）生效（无消费端）；M3.2 后词表收敛为 retire/disable，retire 走 harness CLI（M3.3）+ 生效自动 commit 留痕（M3.5，trailer `Governance-Approved: EP-XXXX`）。
- **disable 公共面已切换（#658）**：`applyConstraintDisable` 调 `disableConstraint(projectRoot, id)`，harness 负责 config.yml 写入、生效集验证与失败恢复；Studio 仍保留观察期备份和 git 留痕。disable→retire 升级路径的 enabled 标记摘除仍属 retire 前置状态处理。spawn harness CLI 一律钉 `KNOWLEDGE_BASE_DIR=UNIFIED_KNOWLEDGE_DIR`（ADR-0034，retire 路径原有纪律，#646 rollback 同此）。
- `loadWindowSignals` 对统一事件文件（studioEventsFile）整个窗口扫描只读一次，toolCalls/outcomes 在内存内分两次 filter（#329，2026-08-25）；加信号类型时复用同一 `eventRows`，不要再开新 readJsonl
- traces 信号读取（#646，2026-09-28；harness 3.0.0/ADR-0041 起改 `readProjectTracesReport(repoRoot).traces`，兼容包装 readProjectTraces 出清）：constraint traces 走 harness 公共 API（缺失/坏行容错在 harness 侧），`EvolutionPaths.traceFile` 字段随之退役——traces 落点路径不再由 studio 拼，测试注入 tmp dir 用 `repoRoot` 即可（写 `<tmp>/.harness/logs/traces.log`）；`loadWindowSignals` 签名同步去掉不再使用的 fileStore 参数
- 信号面无外部输入口：`loadWindowSignals` 只读三个固定文件源（traces.log + studio-events.jsonl 的 tool:call / knowledge:outcome:*），外部语义信号（如 distill 判出的「疑似过时约束」）要进飞轮须新建摄入机制，不是接线（#622 查实，2026-09-22）
- 提案必须经人确认后才由 applier 生效，不做自动落地
- **#719 生效后治理（2026-11-17）**：`runScan(repoRoot)` 只扫显式选择的 PMO 绑定仓库，新提案持久化 `targetRepo`；旧提案缺目标时拒绝生效，禁止回退 `process.cwd()`。`decide('approve')` 成功后写 `observation`（Git revision，非 Git 以生效内容 SHA-256 代替；另存前后 hash、备份、观察窗口、前窗指标；retire 另记关联知识 id），`settleObservations()` 随扫描以记录的 endsAt 为固定右端结算：role 看 caller 工具失败率，prompt/约束看整体执行失败率（约束退役后自身 trace 消失，不能误判改善）；不恶化 = keep，恶化 = rollback。回退经 hash 防第三方漂移，恢复目标文件与显式 AgentProfile 并做写后验证，关联知识转 archived + `evolution-rolled-back`；恢复失败写 `rollbackError` 且不阻断其他提案。role-preset 缺省只改未来 profile 读取的 preset；调用方经 `runScan(..., { roleProfileTargets })` 显式点名、卡面展示并审批才更新既有档案。prompt override 也已补读回验证。
- **鉴权（2026-07-24 收紧；2026-10-17 P4.4 整体摘除）**：原 `/api/v1/evolution` 挂载级 `requireAuth()+requireAdmin()`——该 admin API（GET /proposals、GET /proposals/:id、POST /proposals/:id/approve|reject、POST /run 五端点）为孤儿面（前端只走 /review-proposals/evolution/:id/*，无 HTTP 消费方），同批删 evolution.routes.ts + 契约 evolution.ts + 路由测试 + response-map 映射 + route-registry 挂载；EvolutionService 本体全保留（scheduler/review-adapter/audit-logs 直调）。删后决策唯一入口 = review-proposal 正本卡。
- **契约驱动（2026-10 批次 3/7；P4.4 随路由整体出清）**：evolution.routes.ts 曾全端点走 core/http.ts defineRoute（契约 packages/studio-contract/src/evolution.ts）。wire 变化：`{ success: true, data }` 壳的 success 标志退役（`{ data }`）；`{ success: false, error: string }` 统一 `{ error: { code, message } }`，EvolutionError code 即 envelope code（NOT_FOUND→404 / CONFLICT→409 / APPLY_FAILED→500 保持）；decide body 的 reason/decidedBy 非字符串原静默忽略现 zod 400。通用提案卡审批端点 /review-proposals/evolution/:id/* 归批次 4 未动，本批未触碰。
