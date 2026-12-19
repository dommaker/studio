# #768 PMO 任务合并恢复与收尾清理

来源：studio#768。承接 #701 多仓交付腿、#703 merge receipt、#704 同腿串行恢复；不改变 PMO 需求分支归属规则，不执行 PMO 分支到默认分支的合并。

## 已确认接缝与验收

- 任务合并：`WorkUnitService.reviewPassed()` / `waitForReviewPassSettled()`、`performMergeEffect()`、`recoverWorktreeMerges()`。
- PMO 收尾：`summarizeEvidence()`、`syncProjectProgress()` 与交付证据台账。
- 冲突、脏 worktree、目标验证失败后，人工修复并再次评审会创建新轮 Effect；旧回执进入 `mergeReceiptHistory`，不被覆盖。
- 每轮自动合并前重解析当前 PMO、仓库和需求分支；任务记录、`task/<wuId>` 来源分支、真实 worktree/集成交合身份及回执目标必须一致，否则零 merge。
- 已清理任务在重启、对账和重复收尾时不重复 merge；清理只续跑真实未完成阶段。
- PMO 证据增加 `cleanupMissing` 与 `missing='cleanup'`；任一所属代码任务缺 `mergeCleanedAt` 时项目不 completed。
- 某仓最后一个代码任务清理时，在同腿锁内删除对应 PMO 集成交合目录；删除失败不落实最后一个 `mergeCleanedAt`，由持久 Effect 重试并告警。PMO 需求分支保留。

## 实施步骤

1. **失败重试 RED→GREEN**
   - 在现有 merge/review 测试中复现旧失败回执阻断再次评审。
   - 为 merge intent 增加终态，失败回执在新轮开始时追加到历史；新轮使用独立幂等键，清掉仅属于当前轮的完成镜像。
   - 验证冲突与目标验证失败修复后的新提交进入原 PMO 分支，旧证据可追溯。

2. **目标与来源守卫 RED→GREEN**
   - 通过 `projectRead` 端口接入现有 `resolvePmoBranchForWU()`，不反向 import requirements。
   - 在腿锁外确定锁身份、锁内按 fresh WU 重解析并复核；增加任务来源分支、真实仓库/检出分支和已有回执目标校验。
   - 用真实临时 Git 仓覆盖陈旧分支、错误来源/目标、同仓不同 PMO 与多仓同名分支的零 merge。

3. **清理缺口与集成交合生命周期 RED→GREEN**
   - 扩展证据汇总、DeliveryStatus 契约和缺口文案，要求 `mergeCleanedAt` 并复核回执目标等于当前 PMO 腿分支。
   - 在现有 worktree resolver 增加幂等 PMO 集成交合删除能力；仅同腿全部代码任务完成清理后由最后一个任务触发。
   - 验证单仓/多仓成功、删除失败恢复、跨 PMO 隔离、未评审/拒绝/原型不被强合，全程无默认分支合并。

4. **验证与交付**
   - 运行直接相关测试、最终 `pnpm vitest run --changed origin/master`、`pnpm typecheck`。
   - 按 `/code-review` 做 Standards/Spec 两轴评审并修复发现；提交当前 master，勾选 #768 AC 并关闭 issue。
   - CONTEXT.md 只形成更新建议，不在本票未经频道批准写入。
