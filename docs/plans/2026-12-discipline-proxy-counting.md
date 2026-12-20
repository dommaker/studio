# 纪律条款违规代理计数（studio#640 Phase 2 影子期）

- 源出：studio#640（enhancement，2026-09-24 立票）；前置 harness#180（channel 字段）已 closed，studio 已依赖 @dommaker/harness ^5.1.0（包根导出 `ConstraintChannel`）。
- 日期：2026-12-08（2026-12-09 补入池人闸、证据模型与标注回写）
- 状态：Step 1 / Step 1.5 / Step 2 已落地（Step 2 默认 report-only，阈值待治理人配置；Step 3 待 harness#223）

## 目标

「拦不住但数得出」：对 `channel: discipline` 的纪律条款，用机械代理信号统计违规次数，为后续「阈值 → 晋升提案 → 人审 → 毕业翻 gate」提供数据基底。本阶段**只记账、只计数、不发提案卡**，先小样本标定误报率（吸取 #621 首跑 3/3 误伤教训）。

## 分工（ADR-0035 两轴模型 + 第一性推导）

| 环节 | 归属 | 落点 |
|------|------|------|
| 条款登记（channel 三值） | harness | 已完成（harness#180 / ADR-0035） |
| 代理信号采集 | studio | 本计划 Step 1 |
| 信号 → 条款判定 | studio（业务语义） | 本计划 Step 1，仓内配置 `.harness/discipline-signals.yml` |
| 计数与阈值 | studio | Step 1 计数；Step 2 阈值与提案 |
| 毕业写动作（discipline→gate 原地翻牌） | harness 执行 / studio 编排 | harness#223（`promoteConstraint` API） |
| 提案卡与人审 | studio | 复用 review-proposal 正本（#623） |

## 闸门与证据模型（第一性，2026-12-09）

统一结构：**证据生产器 → 证据 → 决策人 → 后果**。检测器是证据生产器；闸门是有后果的决策点；阈值是决定「何时值得打扰人」的又一个检测器。

审查强度按**错误代价不对称**分级，而不是三个闸共用一种卡：

| 闸门 | 决策 | 错了的代价 | 需要的证据 | 证据从哪来 |
|------|------|-----------|-----------|-----------|
| 入池 | 该规则开始被计数 | 低（多算不拦） | 能否机械观测？历史有无真实事件？ | 代理检测器 dry-run + 治理原文出处（文档核对） |
| 晋升 | 从计数变成拦截 | **高**（拦住合法工作） | 定义准不准？违规是否真有害？拦错代价？ | 代理检测器频率+精确率、后果检测器（回归率/CI 红/回滚）、目标 checker dry-run |
| 退役 | 停止执行/计数 | 中（保护消失或噪声继续） | 是否误伤？退役后是否恶化？ | usage report 触发统计 + 落地后观察窗口指标 |

四条原则：

1. **不是每条规则都要检测器，但没有检测器的规则不进池**——进不了池就继续人工治理，不硬凑。
2. **不是每个闸门都有「检测器」，但都有证据生产器**：gate 必须有 checker；workflow 由流程结构承载（无需检测器）；人审闸门必须有证据，否则是橡皮图章。
3. **代理检测器与 gate checker 是两个物种**：前者异步、回顾、容忍噪声；后者同步、预防、误伤必须极低。**毕业是换装，不是原样升格**；一开始就能写出低误伤 checker 的规则不走 discipline 通道，直接进 gate。
4. **人审结论必须回写检测器**：没有标注就没有精确率，没有精确率就没有晋升依据（#621 的本质是拿次数当证据，不是拿精度当证据）。

## 设计决定

1. **台账扩展**（`incident-ledger.ts`）：`IncidentEntry` 增加可选 `ruleId` / `detector` / `repo`；去重键改 `repo:ruleId:kind:ref`，历史条目零迁移。Phase 2 写入 `source: 'counter:<ruleId>'`（Phase 1 注释预留的口径）。
2. **映射配置**：`<repoRoot>/.harness/discipline-signals.yml`，仓内文件、可 git 评审；harness 不消费。参数用正则字符串（不引入 glob 依赖）。
   ```yaml
   signals:
     - detector: test-deletion
       ruleId: <constraints.yml 中的 discipline 条款 id>
       params: { pathRegex: '...', sinceDays: 30 }
   ```
3. **首批检测器**（确定性优先，模糊信号不上）：
   - `test-deletion`：git log 中删除测试文件的 commit（默认正则覆盖 `*.test.*` / `*.spec.*` / `__tests__/`）；
   - `protected-path-change`：commit 改动配置的受保护路径（阈值/门禁配置）；
   - `ci-red`：`gh run list` 窗口内失败 run（repo slug 从 origin 解析，可配置覆盖）。
   网络/命令失败 → warn 跳过，不拖垮扫描。
4. **计数口径**：30 天窗口（常量 `DISCIPLINE_COUNT_WINDOW_DAYS`），按 `(repo, ruleId)` 聚合，仅统计当前仍为 discipline 通道的条款；达到阈值的判断留到 Step 2。
5. **采集窗口**：默认 = 扫描窗口（`EVOLUTION_WINDOW_HOURS`，24h）；标定回放可经 `sinceDays` 放大。
6. **保守安静**：无配置文件 / 条款未登记 / 检测器报错 → 零信号；本机制不自动发现规则。
7. **检测器目录与激活解耦（修「鸡生蛋」）**：
   - 检测器定义 = 代码中的能力目录（id + params schema，`discipline-signals.ts` 的 DETECTORS）；映射文件只是**激活开关**
   - 提案生成时对仓库做 **dry-run**（同一实现、显式窗口/参数），证据嵌入提案卡，可复核、可复现
   - 批准只做激活：写 `constraints.yml` 条目 + `discipline-signals.yml` 映射，**不首次运行检测器**
8. **人审标注回写（修「单向」）**：
   - 新文件 `<dataDir>/evolution/discipline-labels.jsonl`（append-only；**独立于事故台账**——台账保持原始事实，不掺裁定）
   - 条目：`{ repo, ruleId, ref, verdict: 'violation' | 'false-positive', note?, labeledAt, labeledBy }`；同 `(repo, ruleId, ref)` 最新裁定生效
   - 精确率 = violation / 已标注总数，按 ruleId+detector 聚合；白名单与参数调整以标注为依据
   - 标注来源：入池/晋升/退役卡审阅时的样本核对；MVP 用脚本写入，后续可接 UI
9. **入池人闸（提案 + 人审，与出池对称）**：
   - 提案必填：规则原文 + 出处锚点；检测器 id + 参数；dry-run 证据（窗口、命中数、代表性 ref、复现参数）；预计误报类；建议阈值
   - 受理门槛：无 dry-run 证据不受理；同 ruleId 已有任意状态（含 rejected）的提案不重复提，重提须携新证据
   - approve 写两处并复读验证（`getEffectiveConstraints`）+ git commit（trailer `Governance-Approved: EP-XXXX`）；reject 零副作用
   - 出池对称：晋升走 promote 提案（harness#223），退役走 retire/disable 既有面
   - 落点：复用 review-proposal 正本（`kind='constraint'` 卡 + 新 action `register`），不新建存储
10. **晋升证据门槛（Step 2）**：频率 + 标注精确率 + 后果相关性（对照违规/非违规事件之后的回归率、CI 红、回滚）+ 目标 checker dry-run 误拦评估——四样缺一不上会。

## 实施步骤

- [x] Step 0：计划落盘；#640 re-triage；harness#223（`promoteConstraint`）
- [x] Step 1：台账字段 + 检测器 + 计数 + 诊断输出（2026-12-08，commit 50641599；受影响测试 26 绿 + typecheck 通过）
- [x] Step 1.5（2026-12-09）：入池人闸——constraint-adapter 新 action `register`（dry-run 证据 + 双文件激活 + 复读验证 + commit 留痕）；检测器目录与激活解耦（dryRunDisciplineDetector）；标注文件 `discipline-labels.jsonl` + 精确率聚合 + MVP 脚本；新增 infra-shape-in-docs / fix-without-test 检测器（只登记不激活）。commit 8385fb10 / 3287bea7 / bad914e6；受影响测试 62 绿 + `tsc --noEmit` 通过。首批条款清单仍待治理人确认，本步未登记任何真实规则（首两条候选届时经 register 卡入池）
- [x] Step 2（2026-12-09，commit beb56121）：阈值 + `constraint_proposal` 晋升提案。
  - 阈值：映射条目可选 `promoteThreshold`（正数才生效，坏值 warn 降级为未配置、条目继续计数）；有效阈值 = 同 ruleId 条目最小值，count ≥ threshold 达标；缺省无阈值 = 永不提案（阈值是治理配置，机制不代选）
  - 开关：`EVOLUTION_DISCIPLINE_PROMOTE=on` / 构造选项 / runScan 选项三处注入，**缺省 report**——只出诊断（runScan 返回 `disciplinePromotion.candidates` + 日志），零卡零写入
  - 证据四样（数字只进 evidence，卡面文案稳定）：频率；标注精确率（无标注 → null「待采集」；口径定为全量最新裁定、不按窗口截断——人工标注稀缺，样本本身固定）；后果相关性（违规后 48h 内 ci-red/review-reject 对照，样本 <3 → null「待采集」）；checker dry-run 固定 `pending-step3`（不产假数据）
  - 抑重键 `promote:<ruleId>`（任意状态含 rejected 不重复提）；approve 一律 aborted（标「待 Step 3 / harness#223」），零配置写入
  - 受影响测试 197 绿（evolution + review-proposal）+ `pnpm typecheck` 通过；本步未登记任何真实条款、未改任何 .harness 配置
- [ ] Step 3（依赖 harness#223）：毕业动作 `action='promote'`——模板填参优先，填不出则卡面标待确认、拒落盘

## 待治理人确认

首批登记入 `.harness/constraints.yml` 的纪律条款清单尚未确定（候选：`public_repo_sanitization` 等治理段无 checker 规则）。条款登记是内容决策，本计划只提供机制，不代选；确定后经 Step 1.5 的 register 提案卡入池，不直接改配置。

## 验收标准

Step 1（已完成）：
- 单测覆盖：配置解析、三类检测器（fixture 回放）、规则过滤、窗口过滤、计数聚合、台账去重（含 ruleId/repo 维度）。
- 临时仓集成：登记 discipline 条款 + 映射配置 + 假 runner → 台账落盘、计数出现在 `GenerationResult`，且零提案。

Step 1.5：
- register 卡批准只写配置并激活，不触发检测器首次运行；dry-run 与激活后同窗口计数一致（可复现）
- 标注文件 append-only；精确率聚合覆盖已标注样本，误报裁定可驱动白名单调整
- 无 dry-run 证据 / 重复 ruleId 的提案被拒受理

## 风险

- 代理信号误报（#621）：本阶段不发票，误报只进台账与标注；标定期人工核 sample，精确率不达标不动晋升闸。
- git/gh 输出格式漂移：解析器全部纯函数 + fixture 单测；命令失败降级跳过。
- 台账增长：append-only + 去重键，量级 = 违规事件数，可接受；后续如需要再加轮转（不在本阶段）。
- 标注漂移：裁定按「最新生效」消解；重标历史样本须记录 labeledAt。精确率口径 Step 2 定为**不按窗口截断**——全量最新裁定参与聚合（人工标注稀缺、样本本身固定；截断会让晋升证据随窗口抖动）。
