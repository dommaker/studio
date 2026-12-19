# 知识检索召回评测（#613）

> 2026-12-01 立。需求正本 = `studio#613`（2026-11-29 按 #761 后架构重写的票面）。

## 公共接口与测试 seam

- 模块：`apps/api/src/modules/knowledge/retrieval-eval/`。
- 唯一功能入口：`runRetrievalEval(options): Promise<RetrievalEvalReport>`；`rootDir` 缺省为 `STUDIO_HOME || ~/.studio`，`force` 控制同日同签名重跑。
- CLI：`studio knowledge eval [--force]`，只解析参数、打印 JSON、按成绩状态设置退出码。
- 测试只跨上述公共 seam：在临时数据区放虚构考卷与知识，执行真实 `rg`、真实 `KnowledgeService` 和真实子进程；不直接测内部判分 helper。

## 模块分工

- 父进程：固定并哈希知识、考卷、快照、prompt overrides 与版本；检查同日同签名成功成绩；建立临时隔离副本；调用子进程；向 `retrieval-evals/runs.jsonl` 追加成功或失败记录。
- 子进程：显式接收隔离的 `STUDIO_HOME`、`STUDIO_DATA_DIR`、`STUDIO_EVENTS_FILE`、`STUDIO_PROMPT_OVERRIDES_DIR`，加载真实知识单例，执行 Grep / keyword / injectContext 评测并返回 metrics。
- 开发形态用本地 `tsx` 启动 TS worker；npm bundle 形态通过同一 CLI 的隐藏 worker 子命令执行，避免发布包遗漏 worker 文件。
- 成绩记录是唯一真实数据区写入；知识引用计数、trim/consumption 事件、配置和快照只能写隔离副本。

## 数据与指标

- 先修订 `docs/architecture/data-directory-contract.md`，新增根级 `retrieval-evals/`：`cases.json` 可人工维护，`runs.jsonl` 为程序 append-only；数据区迁移升 v10，幂等建目录。
- 考卷 `schemaVersion=1`，`searchCases` 与 `injectionCases` 分组；校验稳定题 ID、非空查询/模式、expected ID 唯一且不含归档条目。
- Grep 固定 `rg --files-with-matches --fixed-strings --case-sensitive --glob '*.md'`；#777 起同一考卷的 patterns 以重复 `-e` 合并为一次调用，直接消费命中文件集合并取 ID 并集，只算 recall@all、完全漏召率、归档污染率。考卷之间仍串行，不跨考卷合并。
- keyword 调 `KnowledgeService.search(..., { limit: 10 })`，算 recall@5/10 与归档污染率。
- injectContext 调真实生产实现；裁剪前 ID 只取隔离事件流中对应调用的 `keptIds + trimmedIds`，无 trim 事件时取 `injectedIds`；另列被裁剪 expected ID。
- 空分母使用 `null` / `insufficient-data`；污染率无返回结果时为 `null`。
- 搜索与注入资格判断提取生产共享 predicate，coverage 不复制第二套过滤规则；注入 coverage 按考卷实际 agentType/scope 汇总，并列出不适用原因。

## 文件映射与签名

- 在册文件路径只由 `index.json` 的 `id + type` 构造，核对 frontmatter；索引外命中文件从 frontmatter 取 ID。缺失、重复、不可解析或路径不符均显式失败。
- 哈希采用稳定文件路径序与原始字节；`inputSignature` 同时覆盖四项输入哈希和 runner / Studio / harness 版本。
- 同 UTC 日、同签名已有成功成绩时返回既有报告且不追加；`force` 或输入/版本变化允许新记录；失败不覆盖历史。

## 垂直实施顺序

1. 契约与 v10 迁移测试 → 迁移实现。
2. 虚构样例 + 仅 Grep 题的端到端测试 → schema、worker、Grep 映射与判分、成绩追加。
3. keyword 固定 recall@5/10 测试 → 接真实搜索与共享搜索人口 predicate。
4. 注入裁剪前后与 trim 事件测试 → 接真实注入与共享注入候选/资格 predicate。
5. coverage、空数据、非法数据、缺 `rg` 测试 → 补齐诚实指标和失败记录。
6. 同签名跳过、输入变化、`--force`、真实数据区零写入测试 → 补齐存储与隔离。
7. CLI 端到端、模块 `CONTEXT.md` 与公开仓样例脱敏检查；受影响测试、typecheck、`code-review`、提交并关闭工单。

## #777 按考卷合并 Grep 查询（2026-12-08）

- 内部 `runRg` 接收单个考卷的 `patterns: string[]`，以重复 `-e` 传固定字符串，再经 `--` 分隔知识目录；公共 `grep` 结果形状、ID 映射和指标计算不变。当前未发现有参数总量触及操作系统上限的证据，不引入分批。
- 默认数据区没有正式 `cases.json`，无法统计真实考卷的每题检索词分布，不能声称实盘加速收益。
- 单次隔离对照使用真实知识库副本；241 条原始索引中 216 条通过校验并纳入对照，移除索引外 Markdown，避免既有数据校验错误干扰性能测量。生成 12 张搜索考卷，每题 4 个固定标题字面量，共 48 个检索词。
- 旧版 48 次 `rg`、检索耗时 490ms、公共入口总耗时 3113ms；新版 12 次 `rg`、检索耗时 140ms、总耗时 2674ms。两版 `grep` 指标 JSON 完全一致。该数字只描述这次合成多检索词对照，不预设其他数据上的加速比例。
