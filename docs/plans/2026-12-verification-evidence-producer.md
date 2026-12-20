# 验证证据生产方：`.harness/evidence` 落盘（#650）

> 2026-12-08 立。需求正本 = `studio#650`（承接 harness#183 证据源改造）。
> 背景：`no_completion_without_verification`（error 级，`code_implementation` 触发）自 harness 1.15.0
> 起读 `<projectPath>/.harness/evidence/` 的独立证据，要求最新证据 mtime 严格晚于全部可读变更；
> 证据缺失/过期即 fail。studio 侧无证据生产方，唯一写方 `PassesGate.runTests` 未接入。

## 方案结论

走 issue 可选路径 2：在 studio 既有验证执行点写证据，**全绿才写、失败/无命令不写**。

不接 `PassesGate.runTests`：它测试失败也落证据（`harness/src/core/validators/passes-gate.ts`
`generateEvidence` 无条件调用），接进完成链等于给失败留假绿证据；且 studio 既有
`runWuVerification` 的固定模板（test+typecheck+lint）比 `npm test` 探测更严格。

两个落点：

- **A. WU 完成链路（产品运行时）**：证据写进 `runWuVerification` 成功路径，自动覆盖三个调用方
  （COMPLETE 自动验证守卫 / 步骤超限强制收口补验 / 合并后验证）。
- **B. 本地开发入口（studio 仓自身）**：`pnpm verify` 跑受影响测试 + typecheck，全绿落证据；
  供 ticket-loop / CLI agent 直接改 studio 仓的收尾验证使用。

## 公共接口与测试 seam

- `runHostCheck(check, cwd)` 返回 `{ stdout, stderr }`（`execSh` 原生返回值透传）；检查模板、
  沙箱、超时、env 白名单不变。
- `runWuVerification` 返回值 `WuVerifyOutcome` 形状不变；新增副作用 = 全绿且 `ran.length > 0`
  时写 `<projectPath>/.harness/evidence/verify-<ISO ts>.log`。证据写失败 best-effort
  （`logger.warn`），不改变验证结论。
- `scripts/verify.mjs` 导出 `runVerification({ repoRoot, run })` 与 `writeEvidence()`；
  测试注入假 `run`，不真实跑 vitest/tsc。
- 证据文件内容给人看（命令名、时间、各命令 stdout/stderr），checker 只核存在性与 mtime，不读内容。

## 实现约定

- 证据文件名 `verify-<timestamp>.log`，时间戳按 `toISOString().replace(/[:.]/g, '-')`（与
  PassesGate 的 `test-` 前缀区分，便于人分辨来源）。
- 新鲜度语义交给 checker：不手动触碰旧证据文件，不删除历史证据（`probeEvidence` 取最新
  mtime，旧文件不影响判定）。
- 防脏：studio 主仓 `.gitignore` 已忽略 `.harness/*`；studio 生成的 worktree 已在
  `.git/info/exclude` 排除 `.harness/`（`worktree-resolver.ts` `GIT_EXCLUDE_PATTERNS`）。
  证据落盘不会弄脏 `git status`，不触发提交守卫。
- `pnpm verify` 命令固定：`pnpm exec vitest run --changed origin/master` +
  `node bin/tsc-gate.js --check`（对齐 AGENTS.md `no_completion_without_verification` 条口径）。
- 明确不做：不接 PassesGate；不动 CI（干净 checkout 推断不出 `code_implementation`，
  该约束在 CI 不评估）；不做证据内容防伪（checker 只核存在+时间，出界）。

## 垂直实施顺序

1. 计划落盘（本文档）。
2. A 段 RED：扩展 `apps/api/src/modules/agent-loop/__tests__/wu-verification.test.ts`
   （全绿落证据 / 失败不落 / 无命令不落 / 合并场景落合并目标 / 写失败不影响 outcome）
   → 实现 `host-execution-policy.ts` 返回值与 `wu-verification.ts` 证据落盘 → GREEN。
3. B 段 RED：新增 `scripts/__tests__/verify.test.ts`（成功写 / 失败不写 / 命名形状）
   → 实现 `scripts/verify.mjs` + `package.json` `verify` 脚本 → GREEN。
4. 治理文本（人闸已过，2026-12-08 会话当场批准）：AGENTS.md `no_completion_without_verification`
   条补 `pnpm verify` 入口；同步 `apps/api/src/core/CONTEXT.md` 与
   `apps/api/src/modules/agent-loop/CONTEXT.md`。
5. 收尾自举：`pnpm verify` 产新鲜证据 → `pnpm exec harness check` 通过 → 提交并关闭 #650。

## 验收

- 全绿场景：对应 projectPath 下出现 `verify-*.log`，mtime 晚于全部变更文件；
  `harness check` 的 `no_completion_without_verification` 判 pass。
- 失败/无命令场景：不产生证据文件，失败计数与降级行为不变。
- 证据写入故障：验证结论不误伤（best-effort）。
