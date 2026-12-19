/**
 * module-cycle-exemptions — 存量模块级循环依赖豁免清单（#666；#695 砍掉互耦对细粒度层）
 *
 * scripts/check-module-cycles.mjs 的比对基准。规则：
 * - 每条必须带 reason（架构成因 + 治理去向），改动本文件须在 commit message 说明；
 * - 实际环与清单任一侧漂移即 CI 红：新增环拆依赖或补豁免，环清零后必须回收对应豁免（stale 也 fail）。
 *
 * 现状（M4 完成，2026-12-12）：**跨模块 SCC 已清零**——32 个模块的 prod 依赖图上
 * 不存在 size>1 的强连通分量，本清单为空（sccs: []）。
 * 根因治疗：docs/plans/2026-12-public-contract-and-module-dependency-refactor.md M4
 * 「逐边拆环」十一票全部落地（T1–T11），主流手法 = caller-owned 窄口注册 +
 * bootstrap/module-sinks.ts 装配期注入（依赖倒置），多顺带退役了躲循环的动态 import
 * 临时招。清零路径（SCC 成员 / 簇内边）：
 *   起点（ARCH-04 后）：16 节点 / 55 边
 *   T1  triggers→audit-logs：16→14（agents 的唯一回路经 triggers，同步退出），55→44
 *   T2  triage→knowledge：14→13，44→41
 *   T3  agent-knowledge→knowledge：13→12，41→38
 *   T4  role-memory→agent-loop：12→10（agent-loop 的唯一回路边中断，同步退出），38→30
 *   T5  skills→channels：10→9，30→25
 *   T6  knowledge→channels：9→8，25→16
 *   T7  evolution→channels：8→6（harness 的唯一回路边中断，同步退出），16→12
 *   T8  audit-logs→agent-auditor：6→4（agent-auditor 的唯一回路边中断，同步退出），12→7
 *   T9  channels→pmo：4→3，7→4
 *   T10 mcp→pmo：3→2，4→2
 *   T11 pmo→ops：2→0（ops↔pmo 互耦对拆开），2→0
 *
 * 历史治理脉络（豁免条目的来龙去脉，供后续新增豁免时参照写法）：
 * #695（2026-10-12）：删除 mutualPairs 逐对豁免层；ARCH-02 起以 SCC 成员集 +
 * intra-SCC 边双层冻结补齐簇内新增边盲区，簇扩大/合并/分裂及簇内新增互耦均撞门。
 * ARCH-04：Requirements 只经 ProjectReadPort 读 PMO，退出 SCC（17→16）。
 * 2026-10-16 Phase 5 第一刀 #1–#3：auth→audit-logs / notifications→channels /
 * review-proposal→channels 三边同手法（caller-owned sink + 装配注入）退出（21→18）。
 * 2026-11 #722：pmo 经 knowledge-outcome Effect 回写学习结果纳入冻结（随 M4 清零回收）。
 *
 * 纪律不变：本清单为空不等于门失效——实际图再出现 size>1 SCC 即 new-scc 违规；
 * 确属合理架构的新环须在此补豁免（成员集 + 簇内边精确匹配 + reason）。
 */

export default {
  sccs: [],
};
