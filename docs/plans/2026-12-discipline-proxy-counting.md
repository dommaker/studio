# 纪律条款违规代理计数（studio#640 Phase 2 影子期）

- 源出：studio#640（enhancement，2026-09-24 立票）；前置 harness#180（channel 字段）已 closed，studio 已依赖 @dommaker/harness ^5.1.0（包根导出 `ConstraintChannel`）。
- 日期：2026-12-08
- 状态：Step 1 实施中（影子采集 + 计数，不发提案）

## 目标

「拦不住但数得出」：对 `channel: discipline` 的纪律条款，用机械代理信号统计违规次数，为后续「阈值 → 晋升提案 → 人审 → 毕业翻 gate」提供数据基底。本阶段**只记账、只计数、不发提案卡**，先小样本标定误报率（吸取 #621 首跑 3/3 误伤教训）。

## 分工（ADR-0035 两轴模型 + 第一性推导）

| 环节 | 归属 | 落点 |
|------|------|------|
| 条款登记（channel 三值） | harness | 已完成（harness#180 / ADR-0035） |
| 代理信号采集 | studio | 本计划 Step 1 |
| 信号 → 条款判定 | studio（业务语义） | 本计划 Step 1，仓内配置 `.harness/discipline-signals.yml` |
| 计数与阈值 | studio | Step 1 计数；Step 2 阈值与提案 |
| 毕业写动作（discipline→gate 原地翻牌） | harness 执行 / studio 编排 | 另票（harness：`promoteConstraint` API） |
| 提案卡与人审 | studio | 复用 review-proposal 正本（#623） |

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
6. **保守安静**：无配置文件 / 条款未登记 / 检测器报错 → 零信号；不产生任何提案（本阶段）。

## 实施步骤

- [x] Step 0：计划落盘；#640 re-triage；harness 子票（`promoteConstraint`）
- [x] Step 1：台账字段 + 检测器 + 计数 + 诊断输出（2026-12-08，commit 50641599；受影响测试 26 绿 + typecheck 通过）
- [ ] Step 2（待标定）：阈值 + `constraint_proposal` 提案（report/on 开关；文案稳定、数字进 evidence、抑重键 `promote:<ruleId>`）
- [ ] Step 3（依赖 harness 子票）：毕业动作 `action='promote'`——模板填参优先，填不出则卡面标待确认、拒落盘

## 待治理人确认

首批登记入 `.harness/constraints.yml` 的纪律条款清单尚未确定（候选：`public_repo_sanitization` 等治理段无 checker 规则）。条款登记是内容决策，本计划只提供机制，不代选。

## 验收标准（Step 1）

- 单测覆盖：配置解析、三类检测器（fixture 回放）、规则过滤、窗口过滤、计数聚合、台账去重（含 ruleId/repo 维度）。
- 临时仓集成：登记 discipline 条款 + 映射配置 + 假 runner → 台账落盘、计数出现在 `GenerationResult`，且零提案。
- 真实仓影子回放：待条款登记后，用 studio/harness 历史数据跑一轮，人工抽查误报（Step 2 前置）。

## 风险

- 代理信号误报（#621）：本阶段不发票，误报只进台账与诊断；标定期人工核 sample。
- git/gh 输出格式漂移：解析器全部纯函数 + fixture 单测；命令失败降级跳过。
- 台账增长：append-only + 去重键，量级 = 违规事件数，可接受；后续如需要再加轮转（不在本阶段）。
