# 数据目录契约（`~/.studio`）

日期：2026-09-16　状态：冻结（方案 §7 人审通过，2026-09-16）　来源：#570（设计定稿），依据历史参考 `docs/plans/_archive/2026-09-npm-local-form.md` §3.2–3.4 + `docs/research/2026-09-npm-local-form-survey.md` 摸底事实。

本文是 `~/.studio` 数据区的唯一权威契约：位置、内容清单、可改纪律、变更纪律、版本迁移框架、网络面与首启/端口策略。`packages/studio-shared/src/file-store.ts` 头注释与根 `AGENTS.md` 仅挂指针，不再各自维护布局描述。

适用范围：systemd 服务器形态与 npm 本地形态**共用同一份代码与本契约**；本地形态特化只走配置/环境变量，不分叉代码路径。dev 形态先例：`STUDIO_HOME=~/.studio-dev`（`apps/api/package.json:9`、`scripts/dev/start.sh:29`）。

---

## 1. 位置与解析入口

- 数据根：`STUDIO_HOME || ~/.studio`。
- 唯一解析入口：`studioDir()` / `studioPath()`（`packages/studio-shared/src/config/studio-dir.ts`）。
- 纪律（成文，现状即纪律）：新代码禁止 `path.join(os.homedir(), '.studio', ...)` 直拼。已知例外全部登记在 §8 漂移清单；新增例外 = 契约违规。
- 多实例：同一数据根只允许一个实例挂 agent loop（`STUDIO_AGENT_LOOP_ENABLED=false` standby 机制，`apps/api/src/index.ts:254-268`）。

## 2. 内容清单（三类）

### ① `data/` —— FileStore 正本子树

baseDir = `STUDIO_DATA_DIR || studioPath('data')`（`file-store-base.ts:88`）。四段正主（布局自 file-store.ts 原头注释迁入）：

```
data/
  agents/{id}/
    profile.json     # AgentProfile
    state.json       # RuntimeState
  channels/{id}/
    config.json      # Channel
    messages.jsonl   # ChannelMessage（append-only + tombstone；#319 写侧压实清死行）
    messages.lock    # 消息写/压实/归档互斥锁目录（#319/#327）
    archive/messages-YYYY-MM.jsonl  # 超龄消息冷文件（#327，按消息 createdAt 归月）
  workunits/
    lock             # flock 文件锁目录
    events.jsonl     # 事件流 (append-only，唯一真源)
    index.json       # append-only 历史索引（派生物，仅供全量查询/fold）
    current/         # 可重建 per-WU 当前态投影（PERF-02，v3）
      manifest.json  # 全局完整提交 head、projection 文件数
      legacy-pending.json  # legacy 无 events 直写 intent；index 写前存在，恢复成功后删除
      <sha256-wu-id>.json  # { version, log, snapshot }；log 精确等于该 WU 提交 head
      heads/<sha256-wu-id>.json  # per-WU 完整提交 head；其他 WU append 不使其失效
  requirements/      # REQ 需求编号体系 (vision §5.3)
    lock             # seq 分配 flock 锁目录
    index.json       # { nextSeq } 序号计数器
    REQ-0042.json    # RequirementData（每需求一个文件）
```

现行扩展段（代码在用，同样属契约内）：`companies/`（companies/routes.ts、mcp/tool-store.ts）、`evolution/`（file-store.ts SeqEntryStore，E1 提案）、`resolutions/`、`trends/`（trend-data.ts，按日 md）、`tasks/`（executions 遗留接口仍活）、`spec-reviews/`（mcp/spec.tools.ts）、`users/`（ops.service/notification 写读）、`skills/`（skill-demotion.ts）、`attachments/`（channels/attachments.ts）、`webhook-replays.json` + `webhook-replays.lock`（core/replay-guard.ts，SEC-09 重放台账与跨进程锁；delivery/interaction 完成项 24h TTL，deploy commit 完成项永久，processing 无 TTL，新 claim 仅清理有过期时间的完成项；v2 幂等迁移建立空台账，已有文件不覆盖）。

### ② 根级配置、索引与程序数据

- 用户配置：`config.env`、`providers.json`（provider 覆盖，深合并语义，`packages/studio-shared/src/providers.ts:242`；可选，用户创建）。
- 认证与密钥：`users.json`、`sessions.json`（auth session 数组）、`.daemon/`（`jwt-secret`、`encryption-key`、`admin-token` 等，CLI 自举，`apps/api/src/cli/server.ts:39-61`）。
- 索引与状态：`skills-index.json`、`mcp-permissions.json`、`projects.json`（CLI 工程注册清单，与 `projects/` 目录是两回事）、`active-project`（CLI 当前项目指针）。`session-checkpoint.json` 自 #716 起仅为退役 Git 伪会话摘要的 legacy 遗留，不再有活跃读写方。
- 程序数据目录：`agents-registry/`、`auditor/`（daily-snapshots.jsonl append-only）、`data/` 见①、`distill/`（提案与 runs jsonl）、`knowledge/`（FileKnowledgeStore 唯一库 + resolution md）、`memory/<roleId>/`（角色记忆 MEMORY.md、topics/*.md、draft.jsonl；#718 增 maintenance.jsonl 持久维护 run，topic frontmatter 记录 learning/usage/verification/lifecycle，archive 保留原文可恢复）、`okr/`（含 kr-history.jsonl append-only）、`projects/`（PMO 项目逐文件 JSON）、`retrieval-evals/`（#613：人工维护 `cases.json`，程序追加 `runs.jsonl`；#775：程序追加 `proposals.jsonl` / `generation-runs.jsonl`，审批在 `cases.lock` 内合并考卷并经 `cases.json.tmp-*` 原子替换；不放进 `knowledge/`，避免被条目扫描）、`skills/`（每 skill 一子目录，hash 升级机制）、`snapshots/`（环境快照）、`transcripts/`（按 WU 会话原文；#712 起同一 JSONL 内 additive 记录 step/terminal/per-consumer watermark，旧无 kind 步骤兼容，不新增目录或 schema 版本）、`triggers/`、`workspaces/`（`{id}.json`，内嵌 runtimes）、`.analyst/`（CLI analyst 工作目录）。
- 事件流：`mcp-audit-logs.jsonl`（append-only）。
- 契约新增（本票冻结，实现票落地）：`harness-knowledge/`（KNOWLEDGE_DIR 归数据根，见 §8）、`tunnel-url`（TUNNEL_URL_FILE 归数据根，见 §8）、`data/manifest.json`（版本标记，见 §5）。

### ③ 可再生产物

`logs/`（统一事件流 `studio-events.jsonl`、`audit.jsonl`、`notifications.jsonl`、`incidents.jsonl`、`tasks-*.jsonl` 及轮转归档；`logs/projections/` 为 PERF-05 overview 按日窗口与 notifications 当前态/unreadCount 可重建投影，记录 source `dev/ino/offset`，损坏或代际失配从真源重建）、`worktrees/`（sub-agent git worktree；`worktrees/.delivery-locks/` 为 #704 同腿 Git 跨进程锁，owner/heartbeat 与 stale 回收均可重建，不备份）、`events/`（语义迁移中，见 §8）、各 `*.bak-*` / `*-backup-*` 备份。迁移备份（§5）不覆盖本类。

## 3. 可改纪律

- **用户可改**：`config.env`、`providers.json`（深合并）、`skills/*/SKILL.md`（hash 升级机制容忍手改）、`retrieval-evals/cases.json`（人工维护的检索评测考卷；`runs.jsonl` / `proposals.jsonl` / `generation-runs.jsonl` 仍属程序独占）。
- **程序独占**：`data/` 全树、各 `*.jsonl` 事件流、`.daemon/` 密钥、`users.json` / `sessions.json`、各索引文件、①②中其余程序数据目录；`retrieval-evals/cases.lock` 与 `cases.json.tmp-*` 仅由审批写路径创建和清理。
- 用户手改程序独占区 = **未定义行为**（读取端容错不保证兜住）。

## 4. 变更纪律

- 布局新增/改名/删条目 = **契约文档先行修订** + 版本标记（§5）配套抬升；契约修订走 review，迁移代码与契约同 commit 落地。
- 新代码向数据根写入契约外条目而未先修订本契约 = 违规。
- 遗产条目只登记不归位（§8）；清理由专门工单执行，不夹带在功能票里。
- **WU 当前态投影协议（PERF-02）**：`commitSnapshot`/`commitRemoval`/claim/updateMetadata/guarded create/lease flush 等正常事件写仍在同一把 `workunits/lock` 内按 `events.jsonl → index.json → current/<id>.json → current/heads/<id>.json → current/manifest.json` 提交，全局 manifest 最后落盘，协议不变。legacy `upsertSnapshot`/`removeSnapshot` **不写 events**：index 写前先追加持久 pending intent，随后仍走增量 `finalizeCurrentLocked(rows)`，成功后清 pending；正常路径不全量 replace。统一 `recoverLegacyPendingLocked` 在 ensure/rebuild/reconcile/append 最先执行：仅从**当前 index fold** 全量恢复，replace 全程保留 pending，完整提交后清除。pending 后的 rebuild 返回恢复结果且不再按 events 覆盖；reconcile 返回本次恢复一致的安全报告；appendEvent 恢复后 fail-closed 零事件，下一事件改走 `commitSnapshot`，避免只写事件契约与 legacy current 冲突。remove 不存在保持 no-op，撕裂 index 抛错不洗白。
- **提交 head 与恢复**：projection.log 必须与对应 per-WU head 的 byte offset + `dev:ino` **精确一致**，不得接受同代旧 offset；其他 WU 的后续 append 不改变本 WU head。全局 manifest 与 events 当前完整 head 不符、projection/head 损坏或缺失、projection 文件数不符均自动从 events 重建。events 尾部非换行 = 未提交半行，所有 events/RMW 写 fail-closed 且零副作用，禁止提交或粘连 append；截断该未提交半行后可恢复。锁内点查只读全局 manifest + 目标 projection/head，禁止 fold 历史 index 或使用 mtime cache；guarded create 枚举全当前 projection，也不得 fold index。所有投影写入与重建持锁，旧进程/读者不得锁外回写旧快照。projection/head 是可重建派生物，采用原子 tmp+rename 但不逐个 fsync；全局 manifest 仍 fsync 作为提交点，崩溃由 events head 或 legacy pending 驱动恢复。

## 5. 版本标记与迁移框架（冻结：方案 A，人审 2026-09-16）

- **标记位置**：`data/manifest.json`，记数据区 schema 版本（`{ schemaVersion: number, ... }`）。无 manifest = v0（现存全部数据区）。
- **迁移链**：`packages/studio-shared/src/migrations/`（新模块，纯函数迁移链 + runner），`v1→v2→…` 顺序执行；接入点 `apps/api/src/index.ts` 启动链 `reconcileIndex()` 之前。
- **迁移器四性质**（设计契约，实现票照此验收）：
  - 幂等：同一迁移重复执行结果不变；每条迁移执行前先探针判断是否已应用。
  - 可重入：迁移中断（进程被杀）后重跑能续；单条迁移内部原子（写临时文件 + `rename`，不原地改写）。
  - 失败拒启：迁移前对受影响文件做 `*.bak-<YYYYMMDD-HHMMSS>` 备份（沿用数据区既有备份命名先例）；任一迁移失败 → 拒绝启动，打错误 + 备份路径 + 回滚指引，不留半迁移态带病运行。（决策：备份 + 拒启，方案 §7.2）
  - 备份范围：只备 `data/` 与根级 JSON/jsonl；`logs/`、`worktrees/` 等可再生产物不备。
- **骨架先行**：首个迁移 = 空迁移（v0 无标记 → v1 写 manifest），机制跑通；真实迁移随首次布局变更进。
- 实现票：#572（**已落地，2026-09-16**：`packages/studio-shared/src/migrations/` + `apps/api/src/index.ts` 接入点）。
- **v3（PERF-02）**：幂等建立 `workunits/current/`（0700）；projection 与 manifest 由锁内写/重建懒生成，迁移不 fold 历史、不预填十万级派生文件。
- **v4（PERF-05）**：幂等建立 `logs/projections/`（0700）；overview/notification 投影首次读取时懒生成，迁移不扫描历史。通知写路径与投影恢复共用 `notifications.jsonl.lock`；批量已读一次归属过滤、单句柄批量 append 后推进投影。
- **v5（#704）**：幂等建立 `worktrees/.delivery-locks/`（0700）；同腿 Git 操作共用真实 common-dir + 分支键控的跨进程锁，锁目录与 owner/heartbeat 属可再生产物，迁移不扫描或备份历史锁。
- **v6（#707）**：WU events/index/current 的既有快照新增可选 typed `effects` / `effectReceipts`，Effect 意图与 WU 领域状态继续共用 `commitSnapshot` 和 `workunits/lock`；旧事件缺省为空，迁移仅抬版本、不重写历史，也不新增数据目录。#708 将 Effect kind additive 扩为 `review-dispatch | merge`，merge/cleanup 继续复用该快照与 Receipt。#709 再扩为 `external-reply` 并增加可选 `payload`，固定外部回复正文与 messageId 供恢复认养。#716 再扩为 `knowledge-extraction`；`distill/runs.jsonl` 以同 id 追加状态行折叠，新增 triggered/running/succeeded/failed/retry-after 与重试/恢复清单字段，legacy executed/failed 原样兼容；均无新目录或迁移。
- **v7（#718）**：`memory/<roleId>/maintenance.jsonl` 以同 id 追加 triggered/running/succeeded/failed 完整快照并读侧折叠；promote/merge/archive/restore/capacity 意图先于副作用，启动重放 triggered/running 并重试 failed（单 run 最多 3 次）。既有 MEMORY.md/topics/draft 不重写，maintenance 文件懒创建，迁移仅抬版本。
- **v8（#720）**：PMO 项目 JSON additive 增加整体评审开关与候选评审记录；WU Effect kind 增加 `pmo-review-dispatch | pmo-review-result`，候选派单/结果继续复用 events/index/current 的 Effect/Receipt 与恢复协议。既有项目和 WU 缺省不启用整体评审，不重写历史，不新增目录，迁移仅抬版本。
- **v9（#722）**：WU Effect kind 增加 `knowledge-outcome`，payload 固定终局学习 eventId/kind/workUnitIds；知识条目仍在既有 `sourceReferences[].learning` 追加 outcome/revision，条目级 eventId 保证部分写入后的恢复幂等。既有 WU 与知识条目不重写，不新增目录，迁移仅抬版本。
- **v10（#613）**：幂等建立根级 `retrieval-evals/`（0700）；`cases.json` 由维护者提供，`runs.jsonl` 首次评测时懒追加，迁移不预填考卷或成绩。
- **v11（#775）**：`proposals.jsonl` / `generation-runs.jsonl` 首次生成时懒追加，`cases.lock` 仅审批期间持有；考卷在锁内重读、去重合并后经同目录 `cases.json.tmp-*` + rename 原子替换。迁移仅抬版本，不预填提案、生成记录或锁，不重写 `cases.json` / `runs.jsonl`。

## 6. 网络面（回环纪律）

`resolveListenHost()`（`apps/api/src/utils/listen-host.ts`）现状即正确设计，**不做代码改动**，纪律成文：

- 默认绑 `127.0.0.1`；`STUDIO_AUTH=none` 下绑非回环直接拒启（硬守卫）。
- 本地形态永远回环；对外暴露 = 显式 `HOST=0.0.0.0` + 开认证，守卫保持拒启语义。

## 7. 首启检测与端口（冻结，人审 2026-09-16）

- **首启检测块**：`studio run web` 首启打印——Node 版本（对 engines `>=20`）、agent CLI 探测结果（复用 `cli-scanner.scanAllProviders()` 现成输出：provider/path/version，覆盖注册表全部 provider）、数据根位置、实际监听地址。缺失 CLI 不阻断（对齐 checkPrerequisites 现有警告语义），但标注「至少需要一个 agent CLI 才能跑执行」。
- **端口动态顺延**：默认 3001，占用则顺次探测 3002…（上限 +100，即 3101）；顺延结果在面板/日志标明实际端口。
- **显式指定语义**：`--port` / `PORT` 显式指定时占用即拒启报错——显式意图不被顺延覆盖。
- **双口径收口**（摸底冲突 4）：`apps/api/src/index.ts:471-478` 的 EADDRINUSE 3s 无限重试**删除**；`ops.service.ts:114-127` preflight lsof 占用即 abort 的语义**收编为动态顺延的一条分支**；顺延耗尽（> +100）报错拒启。全系统只此一套口径。
- 实现票：#573（首启面板 + 顺延）；`studio run web` 总入口：#571。

## 8. 根级条目逐条归类与已知漂移

实测口径：2026-09-16 `ls -A` 共 **45 条**（42 可见 + `.analyst`、`.daemon`、`.harness` 三个隐藏目录）。摸底报告「41 条」为当时快照（隐藏目录未计入、`sessions.json` 的 `.bak` 实为 1 个），本表以复测为准。**只归类，不归位。**

### 契约内（现行，25 条）

| 条目 | 代码出处（写/读） |
|------|------|
| `active-project` | cli/admin.ts:35 写，cli/shared.ts:17 读 |
| `agents-registry/` | studio-agent/agent-registry.ts:40（逐文件 JSON） |
| `auditor/` | agents/auditor/auditor-reports.ts:140（append-only 快照流） |
| `config.env` | studio-shared/config/index.ts:21 读；cli/config.ts:9 写 |
| `data/` | file-store-base.ts:88（FileStore 主数据根，§2①） |
| `distill/` | distill/distill-runtime.ts:23（append-only jsonl） |
| `knowledge/` | knowledge/knowledge-singletons.ts:35（FileKnowledgeStore 唯一库） |
| `logs/` | studio-shared/log-path.ts:44（统一事件流 + 轮转，§2③） |
| `mcp-audit-logs.jsonl` | mcp/permission.service.ts:15（append-only） |
| `mcp-permissions.json` | mcp/permission.service.ts:12 |
| `okr/` | pmo/okr.service.ts:9（含 kr-history.jsonl append-only） |
| `projects/` | pmo/project.service.ts:17 |
| `projects.json` | cli/admin.ts:13,23（CLI 工程注册清单） |
| `retrieval-evals/` | knowledge/retrieval-eval（`cases.json` + append-only `runs.jsonl` / `proposals.jsonl` / `generation-runs.jsonl` + 审批 `cases.lock`，§2②、v10/v11） |
| `session-checkpoint.json` | #716 起 legacy-only；原 Git 伪会话摘要已退役，无活跃读写方 |
| `sessions.json` | auth/service.ts:85、middleware/auth.ts:20 |
| `skills/` | studio-skill/loader.ts:25、seed.ts:54（每 skill 一子目录） |
| `skills-index.json` | skills/skill-store.ts:98 |
| `snapshots/` | knowledge/env-snapper.ts:31 |
| `transcripts/` | transcripts/transcript-archive.ts:17 |
| `triggers/` | triggers/trigger-store.ts:73 |
| `users.json` | auth/service.ts:84、middleware/auth.ts:19 |
| `workspaces/` | workspaces/workspace-store.ts:13（`{id}.json`，根级非 data/ 级） |
| `worktrees/` | index.ts:37 注入 `WORKTREES_DIR`（漂移见下） |
| `.analyst/` | cli/server.ts:28（CLI analyst 工作目录） |
| `.daemon/` | cli/server.ts:29,39-61（jwt-secret/encryption-key/admin-token 自举） |

### 待归位（语义漂移/双口径，归位动作在实现票或专门工单）

| 条目 | 漂移事实 | 冻结结论 |
|------|---------|---------|
| `events/` | 统一事件流正本已迁 `logs/studio-events.jsonl`（D18 收敛）；此处仅剩 ensureDir（index.ts:38、cli/server.ts:31-36）、evolution/signals.ts:44 默认读径与一次性死文件清理（studio-log-rotation.ts:242） | 收编：默认读径改指 `logs/`，ensureDir 移除；实现票执行后降级为遗产。**已执行（#571，2026-09-16）**：signals 缺省指 `studioPath('logs')`、index.ts/cli server.ts 的 EVENTS_DIR 注入与 ensureDir 移除 |
| `worktrees/` | API 进程内经 env 注入写 `<studioDir>/worktrees`；但 7 处模块 fallback 直拼 `~/worktrees`（agent-loop-parsers.ts:35、merge-on-review-pass.ts:53、monitor-system-probes.ts:30、system-health.ts:257、discord/routes.ts:141、studio-shared/config/index.ts:80、agent-runner.ts:58），双口径 | 目录本身契约内；fallback 全部改走 `studioPath('worktrees')`，实现票统一。**#571 声明留待后续工单**（超出本票边界，未动） |
| `KNOWLEDGE_DIR`（index.ts:5，未落盘为条目时） | 缺省硬编码 `__dirname/../.harness/knowledge`（monorepo 相对路径） | 缺省改 `studioPath('harness-knowledge')`（新根级条目，§2②已登记），env 可覆盖；实现票执行。**已执行（#571）**：缺省收敛到 `apps/api/src/utils/runtime-paths.ts` defaultKnowledgeDir() |
| `TUNNEL_URL_FILE`（index.ts:488，当前落在 `~/.claude/`） | studioDir() 之外的路径例外，写第三方 CLI 目录 | 改 `studioPath('tunnel-url')`（§2②已登记）；实现票核实是否有外部读取方。**已执行（#571）**：迁 `studioPath('tunnel-url')`（runtime-paths.ts tunnelUrlFile()，env 可覆盖）；核实全仓无代码读取方，纯人工查看文件 |
| `~/.studio/.harness`（空目录） | 零代码引用（仓内 `.harness` 引用均为 repo/worktree 级） | 疑似手工产物；首启若不需则归遗产，实现票核实 bootstrapHarness 行为后定性 |

### 遗产（零引用或代码内已声明死亡，18 条，只登记不清理）

| 条目 | 判据 |
|------|------|
| `backup-acceptedTypes-70-20260816-012135`、`backup-knowledge-pollution-20260729-145707`、`backups/` | 零引用，手工迁移备份 |
| `mcp-audit-logs.jsonl.test-polluted.bak` | 零引用，测试污染清理残留 |
| `notify-config.json` | outbound-notify/routes.ts:8 注释明言「不再读写」 |
| `proposals.json` | skills/review-adapter.ts:13 注释：旧自持存储，#354 已迁 review-proposal jsonl |
| `raft/`、`research-scratch/`、`tools/` | 零代码引用 |
| `sessions/`（根级） | 仅读/GC（monitor-lifecycle.ts:86、system-health.ts:281），**无写入方**，旧 session 日志 |
| `sessions.json` 的 `.bak-visual-audit`、`users.json` 两个 `.bak-*`、`skills-backup-20260612183804` | 零引用，手工/e2e 备份 |
| `sessions.jsonl` | 零写入；auth/service.ts:5 头注释提及与实现不符（注释漂移，随实现票修正） |
| `spec-reviews/`（根级） | 零引用；现行在 `data/spec-reviews/` |
| `workspace-runtimes/`、`workspace-tokens/`（根级） | 零引用；runtimes 已并入 `workspaces/{id}.json`，tokens 随 #481 退役 |

### 其他已知漂移（登记，不修）

- `log-path.ts:46-48` 生产分支直拼 `STUDIO_HOME/logs`（有意不走 studioDir() 防测试 env 泄漏，注释已注明）——语义等价的重复实现，登记为已知例外。
- scripts/bench 直拼数据根路径（`scripts/normalize-archive-maturity.ts:132`、`cleanup-stuck-in-review-no-channel.ts:194`、`apps/api/bench/*`）——脚本/bench-only，登记；新脚本禁止新增。
- `data/` 内遗产：`sessions/`、`workspaces/`、`workspace-runtimes/`、`workspace-tokens/`、`req-pmo-map.json`、三个 knowledge-synthesis/audit md、`documents.retired-20260815.tar.gz`——零引用或已退役 trigger 产出，只登记。

## 9. 摸底冲突处置结论（10 条逐条）

| # | 冲突 | 处置结论 |
|---|------|---------|
| 1 | `studio run` 动词冲突（现状 = 提交需求到 #研发） | 按方案 §7.5：`studio run web` = 一体起服务总入口；旧 `studio run`（legacy，`@Analyst` 角色已不存在）删除让位，chore 票 #569 已开，本票不重复开 |
| 2 | 非 private 包是 4 个不是 2 个 | #571 scope 校准：`studio-audit`、`studio-notification` 一并处理（补 `private: true` 或明确不发布） |
| 3 | tsx 在根 `dependencies`（生产依赖语义） | #571 scope 校准：tsx 退场范围含根包 dependencies 整改 |
| 4 | 端口双口径（preflight abort vs EADDRINUSE 无限重试） | §7 冻结：删无限重试，preflight abort 收编为顺延分支，全系统单口径；#573 执行 |
| 5 | cloudflared 默认自启 + tunnel-url 写 `~/.claude` | **默认关**：仅显式 `CLOUDFLARED_ENABLED=true` 拉起（现有服务器形态部署需在 config.env 显式开启，#571 发布说明标注）；tunnel-url 归数据根 `studioPath('tunnel-url')`（§8 待归位） |
| 6 | KNOWLEDGE_DIR 硬编码 monorepo 相对路径 | 缺省归数据根 `studioPath('harness-knowledge')`，env 可覆盖（§8 待归位）；#571 执行并核实 bootstrapHarness 无 `.harness` 时行为 |
| 7 | Linux-only 探测面的平台支持范围 | **首版支持 Linux + macOS**：核心路径（服务启动、FileStore、agent CLI 探测、端口顺延）跨平台；Linux-only 探测面（`/proc` 直读、`ss`、`systemctl`、`lsof`）属服务器运维面，macOS 下降级为跳过 + 提示，不阻断核心启动；Windows 不在支持范围（worktree/shell 语义未验证） |
| 8 | preflight 前端 auto-build 在 npm 形态必然失败 | npm 形态：包内 `frontend/dist` 缺失 = 包损坏，报错退出并提示重装；monorepo dev 形态（`apps/web` 源码存在）保留 auto-build 分支；#571 执行 |
| 9 | file-store.ts 头注释「数据留 DB」过时表述 | 本票执行：头注释布局段整段重写为指向本契约的指针，「留 DB」表述删除（DB 已随 Spec 4 Phase 4 移除） |
| 10 | 根级条目数量与归类工作量 | §8 复测 45 条逐条归类（票面 41 为快照）；只归类不归位 |

## 10. 未查实项（移交实现票）

- `pnpm pack` 对 `workspace:*` 协议的重写行为与发布包体积（摸底未查实，#571 实测收口）。**已查实（#571）**：单包走 esbuild bundle 内嵌全部 workspace 代码，根 dependencies 零 `workspace:*`，重写问题不适用；发布包（tgz）≈ 0.9 MB。
- `bootstrapHarness()` 缺 `.harness/config.yml` 时的行为（代码 try/catch 倾向容错，未实跑；#571 随 KNOWLEDGE_DIR 归位一并核实）。**已查实（#571）**：从无 `.harness` 的 cwd 起服务实测——bootstrap 正常完成（hooks: 7 注册成功），容错成立，无副作用。

---

脱敏自查：全篇无凭证、主机名、内网域名、内部部署路径；`127.0.0.1` 为回环保留地址，用户 HOME 路径以 `~` 表示。
