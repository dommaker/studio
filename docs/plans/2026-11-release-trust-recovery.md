# Release 链可信、可恢复、无并发冲突

来源：`.scratch/studio-0.2.0-release-hardening/issues/02-release-trust-recovery.md`。

## 测试边界

按票据既定替身策略，在以下公开 seam 做 RED-GREEN，不测内部实现细节：

- Release workflow 的 ancestry 验证 run 步骤：临时 Git 仓验证 master 祖先与非祖先 tag。
- `studio-ship release` 命令：临时 Git 仓及 `gh` / `npm` / `git` 替身覆盖 PR 身份、并发锁、半程恢复、DRYRUN、脱敏和 pre-push 拒绝。
- `changelog_release.py` CLI：长 stdin、原子替换及写入失败时原文件字节不变。
- 共享 `sanitize_gate` 接口：harness-ship 与 studio-ship 复用同一份判据。

## 实施步骤

1. 在 Release workflow 的依赖安装和项目脚本之前验证 tag commit 属于远端 master；将 job token 收紧为 `contents: read`，保持 npm 凭证仅在最终 publish 步骤出现。
2. 为 release PR 反查增加唯一结果、同仓、非 fork、分支名和 head SHA 校验；远端遗留分支的 merged PR 反查走同一接口。
3. 真实 release 在首个写操作前取得按仓库隔离的非阻塞 `flock`；DRYRUN 禁用可选 Git 锁并断言索引字节不变。
4. 将脱敏门抽成共享库并接入 release 分支 push 前；release 网络重试捕获 git 输出，确定性 pre-push 拒绝立即失败，禁止 `--no-verify` 旁路。
5. 为合并后的 checkout、pull、tag create、tag push 分现场打印恢复序列；本地同名同 SHA tag 只补推。
6. CHANGELOG 在同目录临时文件中写入、复读校验并 `os.replace`；任何失败清理临时文件且保留原文件。
7. 运行新增回归、既有 ship guards、changelog 单测、workflow 测试、相关 Vitest、shell 语法和 typecheck，再执行 code-review。
