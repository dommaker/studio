# 数据目录契约（`~/.studio`）

日期：2026-09-16（2026-12-11 修订 v12 RunState 单文件提交、迁移、M3 读写切换与 M4 同文件 typed 分区；2026-12-12 修订 M6 最低支持版本闸门、显式迁移入口与 Overview v12-only 读口；2026-12-15 修订有界 RunState M1 历史日志与提交水位原语、M2 v13 有界字段正本与 v12→v13 显式迁移；2026-12-15 修订 greenfield 反方改造 M1 第四类 activities 历史水位、ack 搬移协议、Overview 游标扩水位与 v13→v14 显式迁移，CURRENT/MIN 抬至 v14；2026-12-16 修订 greenfield 反方改造 M2 摘要索引 stateFileMtimeNs 增量启动、零变化零 state 读取与排序感知分页查询；2026-12-16 修订 greenfield 反方改造 M5-1 归属字段去双语义：`assigneeRoleId` 角色正本、`assigneeId` 兼容角色别名、`assigneeInstanceId` 执行实例归属，v14→v15 显式迁移，CURRENT/MIN 抬至 v15；2026-12-16 修订 greenfield 反方改造 M5-4 merge 生命周期唯一正本：`mergeIntent` 降级为交付意图元数据、生命周期由 merge Effect/Receipt 派生，新增 `merge-projection.ts` 投影与 v16→v17 显式迁移，CURRENT/MIN 抬至 v17；2026-12-16 增补 greenfield M6 逻辑 WorkQueue 协议：统一容量/深度/候选/认领/错误契约、`STUDIO_WORK_QUEUE_MAX_DEPTH` 默认 10000、`WORK_QUEUE_FULL` 409，持久事实仍为 RunState 不新增队列文件；2026-12-16 增补 greenfield M6-2 AgentLoop 接入与角色公平：候选/认领统一经 WorkQueue 门面、角色公平游标仅进程内内存不落盘、单角色并发与 Provider 生命周期/故障隔离不变、standby 不创建 WorkQueue 写端只读观察、重启后深度/候选/认领由 RunState 重建且游标清零）　状态：冻结（方案 §7 人审通过，2026-09-16；v12 布局修订随 M2 落地，M3 切换正常读写，M4 additive 分区不抬 schemaVersion，M6 最低支持版本/显式迁移/读口收口随闸门落地，M1 历史日志与水位 additive 不抬数据区/state 版本，M2 v13 有界快照与显式迁移随闸门抬至 v13，greenfield M1 activities 第四水位与 v13→v14 显式迁移随闸门抬至 v14，greenfield M5-1 归属三字段与 v14→v15 显式迁移随闸门抬至 v15，greenfield M5-4 merge 生命周期收敛与 v16→v17 显式迁移随闸门抬至 v17）　来源：#570（设计定稿），依据历史参考 `docs/plans/_archive/2026-09-npm-local-form.md` §3.2–3.4 + `docs/research/2026-09-npm-local-form-survey.md` 摸底事实 + `docs/plans/2026-12-run-state-file-architecture.md` M2–M6 + `docs/plans/2026-12-file-native-bounded-run-state.md` M1。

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
    lock             # flock 文件锁目录（v12 正常写与迁移共用同一把跨进程锁）
    runs/<runId>/    # v12 运行态目录（0700；M3 起正常读写唯一落点，M1 起同目录承载分离历史）
      state.json     # Run 当前态唯一权威提交点（0600，schemaVersion/runId/revision/updatedAt/snapshot/outbox，M1 起可选 history 水位）
      attempts.jsonl # Attempt 历史（0600，append-only JSONL，每行含稳定 id；仅 state.history.attempts.offset 之前为已提交）
      steps.jsonl    # StepRecord 历史（0600，同上；state.history.steps.offset）
      receipts.jsonl # Effect/Receipt 历史（0600，同上；state.history.receipts.offset）
      activities.jsonl # M1（2026-12-15 greenfield 反方改造）已处理 outbox 活动摘要历史（0600，同上；state.history.activities.offset）
    indexes/         # M3 可重建摘要索引目录（0700；派生物，绝非第二正本，损坏/删除可从 runs/*/state.json 全量重建）
      changes.jsonl  # 索引增量变化流（0600，append+fsync；{ seq, runId, revision, updatedAt, deleted?, summary }）
      snapshot-<seq>.json # 周期索引检查点（0600，tmp+fsync+rename+目录 fsync；{ version, seq, createdAt, runs }；保留最近 2 代）
    events.jsonl     # v11 事件流（只读遗产；M6 起正常请求路径/恢复均不读取，仅显式迁移 codec 读取）
    index.json       # v11 append-only 历史索引（只读遗产，正常路径不写不读）
    current/         # v11 可重建 per-WU 当前态投影（PERF-02，v3；只读遗产，正常路径不写不读）
      manifest.json  # 全局完整提交 head、projection 文件数
      legacy-pending.json  # legacy 无 events 直写 intent（仅 v12 迁移读取）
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

`logs/`（统一事件流 `studio-events.jsonl`、`audit.jsonl`、`notifications.jsonl`、`incidents.jsonl`、`tasks-*.jsonl` 及轮转归档；`logs/projections/` 为 PERF-05 overview 按日窗口与 notifications 当前态/unreadCount 可重建投影，记录 source `dev/ino/offset`，损坏或代际失配从真源重建）、`worktrees/`（sub-agent git worktree；`worktrees/.delivery-locks/` 为 #704 同腿 Git 跨进程锁，owner/heartbeat 与 stale 回收均可重建，不备份；`worktrees/conflict-resolution/` 为 M5 评审合并冲突的一次性 detached 提案工作区，验证/失败/恢复后由 Delivery 清理）、`events/`（语义迁移中，见 §8）、各 `*.bak-*` / `*-backup-*` 备份。迁移备份（§5）不覆盖本类。

## 3. 可改纪律

- **用户可改**：`config.env`、`providers.json`（深合并）、`skills/*/SKILL.md`（hash 升级机制容忍手改）、`retrieval-evals/cases.json`（人工维护的检索评测考卷；`runs.jsonl` / `proposals.jsonl` / `generation-runs.jsonl` 仍属程序独占）。
- **程序独占**：`data/` 全树、各 `*.jsonl` 事件流、`.daemon/` 密钥、`users.json` / `sessions.json`、各索引文件、①②中其余程序数据目录；`retrieval-evals/cases.lock` 与 `cases.json.tmp-*` 仅由审批写路径创建和清理。
- 用户手改程序独占区 = **未定义行为**（读取端容错不保证兜住）。

## 4. 变更纪律

- 布局新增/改名/删条目 = **契约文档先行修订** + 版本标记（§5）配套抬升；契约修订走 review，迁移代码与契约同 commit 落地。
- 新代码向数据根写入契约外条目而未先修订本契约 = 违规。
- 遗产条目只登记不归位（§8）；清理由专门工单执行，不夹带在功能票里。
- **RunState 单文件提交协议（v12，2026-12-11 M2/M3）**：`data/workunits/runs/<runId>/state.json` 是 Run 当前态与恢复的唯一正本，目录 0700、文件 0600。文件字段：`schemaVersion`（文档版本，当前为 1）、`runId`（安全单段 ID，禁止 `/`、`\\`、`..`）、`revision`（正整数，每次提交 +1）、`updatedAt`（ISO 8601）、`snapshot`（Task/Run 业务字段、当前与历史 Attempt、`currentAssignmentId`、Mandate、StepRecord、Effect/Receipt，以及 M4 起可选 typed 分区 `execution`/`wait`/`approval`/`delivery`——领域状态新写只落对应分区，旧无分区 state 只读回退 `metadata`，公开 `WorkUnitData.metadata` 由兼容适配器组合输出；`snapshot.id === runId`；领域提交同步维护 `snapshot.updatedAt`，outbox ack 与 `touchUpdatedAt:false` 簿记写只推进 envelope `revision`/`updatedAt`，不改写业务 `snapshot.updatedAt`，避免扰动等待水位、租约与 CAS 锚点）与 `outbox`（可靠内部通知数组，条目含 `id`（稳定 ID）、`kind`、`payload`、`createdAt`、可选 `processedAt`/`attempts`）。M4 分区为同文件 additive 可选字段，不抬 `schemaVersion`（仍为 1），不新增持久化文件，v12 迁移对账与恢复协议不变。提交点唯一，顺序固定：在写者串行队列（`RunCommandHandler`）与跨进程锁（`workunits/lock`）内读取最新 state → 校验 schema、`expectedRevision` CAS、`expectedUpdatedAt` 与 `expectedAssignmentId` Attempt fencing → 计算完整新 state 并再次校验 → 同目录写 `state.json.tmp-<pid>-<uuid>`、`chmod 0600`、文件 `fsync` → 原子 `rename` 覆盖 `state.json` → `fsync` 父目录（首次创建 `<runId>/` 时同时 `fsync` `runs/`）→ **仍在锁内**更新内存索引与代际戳，放锁后才在锁外投递 outbox。读侧只能看到完整旧版或完整新版；残留的 `.tmp-*` 不是提交点，扫描时忽略，且仅当文件名中的 pid 已死（或无法解析 pid 且 mtime 超 60s）才清理，绝不删除活进程的临时文件。`scan()` 连续 3 次目录代际不稳时抛带 `runsDir` 的校验错误拒启，禁止返回空索引；v12 迁移重入时遇已存在但损坏的 `state.json` 一律拒启，禁止当不存在洗白覆盖。
- **历史日志与提交水位协议（有界 RunState M1，2026-12-15；2026-12-15 greenfield 反方改造 M1 增第四类 activities 日志并随 v14 显式迁移抬版）**：为消除全量历史随 `state.json` 反复重写，Run 历史拆到同目录 `attempts.jsonl`、`steps.jsonl`、`receipts.jsonl`（目录 0700、文件 0600，首次创建文件时同步父目录），每行是一条带非空稳定 `id` 的 JSON 对象。`state.json` 新增可选 `history: { attempts: { offset, count }, steps: { offset, count }, receipts: { offset, count }, activities: { offset, count } }`（`offset` = 已提交字节数，0 ≤ offset ≤ 文件字节长且必须落在完整行 `\n` 边界；`count` = 已提交条数），缺省 `history` 按各日志 `{ offset: 0, count: 0 }` 处理；该字段为 additive 可选字段，state 文档 `schemaVersion` 仍为 1；greenfield 反方改造 M1 起水位扩为四类（新增 `activities`），**三键 history 的 v13 及更早 state 由 v13→v14 显式迁移升级，正常路径一律 fail-closed 拒启**。提交顺序固定且全部在 `workunits/lock` 内：裸读最新 `state.json`（损坏 fail-closed）→ 校验 `expectedRevision` CAS 与 `expectedAssignmentId` fencing → 对已提交前缀 `[0, offset)` 校验并按稳定 `id` 去重（同 ID 同内容幂等跳过，同 ID 异内容抛冲突）→ 截断超出 `offset` 的未提交尾部，追加新历史行并文件 `fsync`（新建文件连带父目录 `fsync`）→ 写入推进 `revision`/`updatedAt` 与 `history` 水位的完整新 `state.json`（tmp + fsync + 原子 rename + 父目录 fsync）。`AtomicWriteHooks.afterAppend` 为「历史已 append+fsync、state 未提交」故障注入点；该窗口崩溃留下的超水位尾部对所有读口不可见，后续提交同稳定 ID 时先截断到旧水位再续写，已提交历史不重复。读历史只读 `[0, offset)` 切片；普通 `update`/`upsert` 原样保留既有水位、不重写历史。已提交前缀损坏、文件短于 `offset` 或 `offset` 未对齐行边界一律抛 `RunStateValidationError` fail-closed，绝不以未提交尾部冒充已确认事实或静默跳过损坏行。**ack 搬移协议（greenfield M1，2026-12-15）**：`ackOutbox` 在现有锁内先把被 ack 条目经 `processedActivityFromEntry` 提取的紧凑 activity（含稳定 `id: activity:<runId>:<revision>`）追加进 `activities.jsonl` 并 `fsync`，再原子提交「移除这些已处理条目、推进 `history.activities` 水位」的新 `state.json`；**未处理 outbox 条目永远留在 state**，已处理条目不再以任何形态回写 state（旧 `compactProcessedOutbox` 保留语义退役），`activities.jsonl` 长期追加不按 30 天删除（Overview 90 天投影重建依赖完整真源，窗口裁剪由投影负责）。**评审修订（2026-12-15）**：有界拆分/重组唯一正本收敛到 shared `run-state/bounded-snapshot.ts`（API codec 与 v13 迁移共用，含当前轮次 `progress` 截断 5 条 + `progressTotal`）；`attempts.jsonl` 允许同稳定 ID 追加版本化修正行（如终结遗留非终态旧轮次），读侧按 ID 折叠取最新且保留首次出现顺序，`steps`/`receipts` 同 ID 异内容仍抛冲突；常规 codec 增量追加去重只读 O(1) 尾部窗口（≤64 KiB），显式 `history` 重试则读取已提交前缀做全量稳定 ID 对账，避免尾窗外重复；有 codec 时 mutator 直接基于有界当前态计算，常规写路径不做全历史 join；`RunStateSnapshotCodec.split(current, next, { mode, currentWatermarks })` 显式区分 `bounded-update`（`update`/`updateWithHistory`：attempts 仅产出刚离开内联槽位的上一轮次，steps/receipts 数组即本次新增增量，`attemptSummary`/`effectSummary` 在旧摘要上增量累计）与 `full-snapshot`（`create`/`upsert`/迁移：调用方传完整业务快照，attempts 仅产出上一轮次内联项或 `attempt > maxAttempt` 的新轮次，steps/receipts 按已提交 `count` 截取前缀，摘要从完整输入重算），保证大历史下完整快照重复提交零历史追加；`updateWithHistory` 同时存在 codec delta 与显式 `history` 批次时按 log 合并追加（同 log 同 ID 时显式版本排在 codec delta 后，同事务不丢退休轮次或显式修正）；`bounded-update` 换新/清空当前轮次时累计摘要按「旧摘要 - 旧内联值 + 退休轮次最终值 + 新当前值」折叠，原地更新仅加 delta；`full-snapshot` 切换 `currentAssignmentId` 时退休内联轮次必须在场，编号未递增的非内联条目须经 `assumedCommitted` 核验确在已提交日志中（未知新 ID 抛 `RunStateValidationError`，内容修正追加版本行），杜绝静默蒸发；`appendJsonlDurable` 强制显式非负 `committedOffset`，禁止缺省截断已有文件。
- **v13 有界 RunState 磁盘形状（2026-12-15 M2）**：`state.json` 内 `snapshot` 落盘类型为有界 `PersistedWorkUnitSnapshot`，完整业务 `WorkUnitSnapshot` 仅作内存读写兼容形状，拆分/重组唯一集中在 `apps/api/src/modules/workunit/persistence/run-codec.ts`（经 shared `RunStateStore` `snapshotCodec` 接缝），任何调用方不得自行读 JSONL 拼装历史。落盘字段边界：① `assignments` 只保留 `currentAssignmentId` 指向的当前轮次（刚终态尚未被新轮次接替时也保留，供详情 `execution.current` 与知识提取读取），其余历史轮次只进 `attempts.jsonl`；② 新增有界 `attemptSummary: { count, maxAttempt, lastAssignmentId, totals: { tokenCount, transcriptCount, progressCount, evidenceCount } }`，轮次编号与累计计数不随历史增长；当前内联 Attempt 的 `progress` 只保留最近 5 条，完整步数以 `progressTotal` 计数（M5-3 起这两字段仅作 legacy 只读回退，新写路径清空并在有 StepRecord 时以 StepRecord 派生，见 v16 补充）；③ `stepRecords`、`effectReceipts` 一律不内联，只进 `steps.jsonl`、`receipts.jsonl`；④ `effects` 保留全部未完结项（`queued`/`running`/`needs_reconciliation`）+ 最近 50 条完整终态幂等卡（含 `payload` 供结果查询与对账，条数硬封顶），超出 50 条发生淘汰且未命中内联卡时，`EffectService.enqueue` 回查该 Run 已提交 `receipts.jsonl` 认养终局，保证相同幂等键不重复产生副作用；新增有界 `effectSummary: { total, byStatus }` 与 `receiptSummary: { byOutcome, recoveryChecks, duplicatesPrevented }` 供 Overview 聚合读口免扫回执（`full-snapshot` 重算、`bounded-update` 增量累计）；⑤ outbox 未处理项 + 紧凑 `payload.activity`（30 天窗口）不变，`payload.snapshot` 只存同一有界快照，绝不回写全量历史；提交时随条目记录 `payload.history`（本次提交后的三类历史水位），投递器在锁外发布前按该水位经 `readHistoryAt` 截断重组单 Run 快照，迟到投递不混入后续步骤（无水位旧条目回退当前已提交水位），SSE/EventBus 形状不变。点查 `getIndex({ id })` 与无 id `getIndex()` 均经同一历史读口重组完整已提交历史（保留存量冷调用与迁移对账语义）；有界热读口 `listCurrentSnapshots()`、`listBoundedSnapshots()`、`querySummaries()` 及无 `persistentIndex` 时的 `FileWorkUnitEventLogReader` 回退只读有界 `state.json`（`listBounded`，零 JSONL，保留完整 Mandate、当前内联轮次、有界 Effect 卡与累计摘要，损坏 `state.json` 在冷读时仍 fail-closed）；全量历史重组 `runStates.list()` 仅限 `getIndex()` 等冷调用。
- **可重建摘要索引与列表下推协议（M3，2026-12-15）**：`data/workunits/indexes/` 存放 `changes.jsonl` 与周期 `snapshot-<seq>.json`（目录 0700、文件 0600）。索引只存列表过滤/排序所需的有界摘要（含 `revision`/`updatedAt`、归属/状态/时间列、当前轮次摘要、`mandateRevokedAt`、outbox 紧凑 `activity` 与未处理 outbox 元数据），**不复制 StepRecord/历史 Attempt/Receipt 正文**。写路径在 `workunits/lock` 内先原子提交权威 `state.json`（或删除），再更新内存索引并向 `changes.jsonl` 追加单条变化 + fsync；累计达阈值（默认 500 条）时原子写新一代 `snapshot-<seq>.json` 并保留最近 2 代（当前代 + 紧邻上一代，供恢复回退）；索引全量重建提升 `seq` 后仅保留新基线代并清理全部旧代际。崩溃于「state 已提交、索引未追加」窗口时，由启动 `scan()`/`reconcileIndex()` 对账（比对 Run 目录代际与索引记录，只补读缺失/滞后 Run 的 `state.json`）及写锁回收死进程锁（`onStaleReclaimed`）后在锁内对账兜底；索引全量重建生成严格大于旧检查点的 `seq` 并清理旧检查点，读侧触发的重建同样在写锁内完成；outbox 投递按条目创建时刻的有界快照重组，快速连续提交不串状态；正常运行中其他进程追加 `changes.jsonl` 后，读侧只需 `stat` 单个 `changes.jsonl` + `readdir(indexes)`（不逐 Run `stat`），按 `(ino, offset)` 增量读取并应用新 `seq`。检查点/增量流损坏、代际回绕或索引被删除时，自动丢弃派生索引并从权威 `runs/*/state.json` 全量重建（只读有界 `state.json`，不读 JSONL 历史）；权威 `state.json` 损坏仍 fail-closed。`WorkUnitStore.querySummaries` 在摘要索引上下推过滤、排序与分页，仅对最终页 `page × limit` 个 Run 重组已提交历史以保持公开 `WorkUnitData` 响应形状；点查与详情行为不变。**M2 增量启动与有界列表查询（2026-12-16）**：索引记录补充 `stateFileMtimeNs`（`state.json` 的 `mtimeNs`，缺省或缺失视为不确定项）；启动与读侧对账先加载 checkpoint + `changes.jsonl` 增量尾，再只对观察到的 Run 目录做 `stat`（不读 state 内容），仅当 Run 为新增、目录代际变化、`stateFileMtimeNs` 不一致或缺失（不确定）时才读取该 Run 的 `state.json` 并更新摘要索引；零变化二次启动的 `state.json` 读取数为 0（`scan()` 走增量对账，返回本次变化的 Run 集合；`list()` 等冷调用仍返回全量）。崩溃窗口（state 已提交、索引未追加）由观察到的 `stateFileMtimeNs`/目录代际差异补读对账，索引删除/损坏仍从权威 `runs/*/state.json` 全量重建（只读有界 state，不读 JSONL 历史），权威 `state.json` 损坏仍 fail-closed。`RunSummaryIndex.iterate()`/`query()` 流式遍历，`total` 单遍谓词计数；带 `limit` 的排序查询额外内存只与 `offset+limit` 页窗口相关（最大堆保留窗口），不随 Run 总数增长，不再全量物化数组、深克隆和排序。`RunStateStore` 暴露 `iterateIndexedSummaries`/`queryIndexedSummaries`/`countIndexedSummaries` 与流式 `guardSummaries`（create/upsert 热路径默认不再 `listBounded()` 全量深克隆）；兼容的 `guard` 选项仍保留原全量谓词语义，但只裸读有界 state、不深克隆。
- **Outbox 投递与保留纪律（M3；ack 搬移语义随 greenfield M1 修订，2026-12-15）**：状态迁移与评审证据写（`workunit.created` / `workunit.status_changed`）随 `state.json` 同一原子提交写入 outbox；提交返回后在写锁外经 `eventBus` 即时派发（SSE 桥与既有订阅方行为不变），派发成功后经命令队列 `ackOutbox` 处理（已完成 Effect 由同快照 Effect/Receipt 稳定幂等键去重，不重复执行）。进程在提交后、派发前崩溃时，下次启动 `reconcileWorkUnitIndex()` 扫描未处理 outbox 续投。M1 起 ack 不再把已处理条目压缩保留在 state outbox（旧 `compactProcessedOutbox` 30 天/200 条保留语义退役），而是把紧凑 `payload.activity`（`revision/type/timestamp/assigneeId/waitingForInput/waitingReason`）追加进 `activities.jsonl` 后从 outbox 移除（详见上条 ack 搬移协议）；删除 Run（`commitRemoval`）经 `unlinkFileAtomic` 在锁内 unlink `state.json` 与全部四类历史 JSONL 并 fsync 父目录，提交后 best-effort 发布 `workunit:removed`。best-effort 频道系统消息不强行事务化。
- **Overview 活动指标读口（M3 建立，M6 收口为 v12-only，greenfield M1 改读 activities 历史）**：`FileWorkUnitEventLogReader` 改读各 Run 已提交 `activities.jsonl`（按 `state.history.activities` 水位截断，未提交尾部不可见），按 Run 代际游标 `WorkUnitEventLogPosition.v12 = runId → {revision, updatedAt, activities?, createdAt?}` 去重——`activities` 为该 Run 已投递的最大 activity revision、`createdAt` 为业务快照创建时刻（均为 M1 新增水位/代际锚；缺省视为需整 Run 重读，旧 v4 投影文件随格式 v5 一次性失效重建，杜绝「状态已读、activity 尚未 ack 落日志」的静默跳过与同 id 重建代际的 revision 交错漏报）；Run revision 未前进的 Run 零 JSONL 读取。`sourceId` 保持原 events 路径哈希以原位复用 `logs/projections/overview-<hash>.json`（沿用 `events.jsonl.overview.lock` 投影锁路径）；读口只读 state 与 activities 日志，不触发写或新 revision，重启、ack 搬移与投影删除重建均不丢 24h/30d 增量。代际三元组 `dev/ino/offset` 自 M6 起退役（恒 0）。**reset 语义**：Run 整批删除不 reset（游标随 Run 消失自动丢弃，已投影活动按保留窗口自然过期）；Run 代际回绕（state 被别代版本替换：revision 更低或同 revision 但 `updatedAt` 不同）读口返回 `reset=true` 并全量重放一次（投影整窗重建），之后恢复增量游标，不在每次读取时全量重放。**旧投影一次性失效**：投影文件格式 v5 起生效（greenfield M1），v4 及更早文件（v11 计数/legacy 水位/无 activities 水位的 v12 游标）首次 load 时整窗重建、旧计数不保留。**M6 起正常 Overview/event-log 请求路径不再合并只读遗产 `events.jsonl`**：迁移根的历史 v11 事件不进入活动指标，统计窗口自迁移后的 v12 outbox 活动起算；v11 格式读取只保留在显式迁移实现（shared legacy codec）；只有测试消费者的 API 参照 Store 已删除。
- **逻辑 WorkQueue 协议（greenfield M6，2026-12-16）**：一个逻辑 WorkQueue 统一容量、认领、深度与错误契约；角色只影响候选过滤与调度，不拥有独立权威队列。持久事实仍只有 `data/workunits/runs/<runId>/state.json` 的 RunState/current 投影，**不新增每角色队列文件或队列状态文件**。深度口径：`runnable = status ∈ {unassigned, active} 且 blockedBy 全 done/closed`；`pending`（人工确认人闸）与 `blocked`/`in_review`/`done`/`closed` 不计；claim（unassigned→active）不改变占用，unclaim/requeue/超时释放回 unassigned 不新增占用；依赖未满足的 unassigned 不计入，依赖了结后新进入 runnable 的写入按新深度校验。容量配置 `STUDIO_WORK_QUEUE_MAX_DEPTH`（正整数，默认 10000；空串/未设置取默认；非正整数或超过安全整数在启动 `initConfig()` fail-fast 拒绝），仅内存配置不落盘。容量校验必须在同一 `workunits/lock` + 写者串行队列临界区内与写入一起完成（`WorkUnitStore` 提交原语 `guardTransition` → `work-queue-policy.assertWorkQueueTransition`），禁止先 count 再 write 造成并发超卖；所有新进入 runnable 的写路径（create 目标 unassigned、pending/closed/blocked/waiting/in_review 转回 unassigned、路由展开子单 unassigned、timeout-release/unclaim）满员时抛 `WorkQueueFullError`（稳定错误码 `WORK_QUEUE_FULL`，REST 409，不静默丢弃）；已有 unassigned/active 的更新/patch/claim 不受影响。只读入口（`GET /workunits/queue/depth`、候选视图）零写，standby 实例可安全调用；重启后深度、候选与认领状态全部由 RunState 重建，不依赖内存队列。去重由 WU id + 状态机与 store CAS 保证：重复 claim 返回 `ALREADY_CLAIMED`/冲突，不重复建 Assignment。**AgentLoop 接入（M6-2）**：待认领候选唯一入口 = `WorkQueue.claimableView`（共享观察协调器按角色过滤视图下发 `unassignedOldest`，保留 `newestFirst` 轮询关注语义，不再直接扫描 reader 或复制过滤）；认领唯一入口 = `WorkQueue.claim` 包装的 store CAS，仍经 `claimWorkUnitAndAnnounce` 保留频道公告；`resolveTarget` 优先级保持“人类新回复 > 我的 active > 队列候选”。角色只做候选过滤与调度，不再拥有独立权威队列。角色公平游标位于共享 `LoopObservationCoordinator`（按 observation reader 进程内单例，跨同进程各角色 loop 实例共享）：记录每角色最少服务次数/最近服务时间/TTL 活跃窗口，共同候选（未指定角色且未指名实例）按最少服务次数轮转可见，CAS 成功才推进计数、失败不推进；已被角色指派/实例指名的候选不进共享池。该游标**仅内存、不落盘**，重启/新进程自然清零（可接受；不影响任何 WU 字段/状态，仅影响选择顺序与配额），不改变单角色内并发、角色 Provider 生命周期、故障隔离与在飞步 StepRecord/Assignment 收尾及 `assignmentId === currentAssignmentId` fencing。`WORK_QUEUE_FULL` 由循环退避且不重试刷屏；`ASSIGNEE_MISMATCH`/`ALREADY_CLAIMED`/`NOT_CLAIMABLE` 跳过，`VERSION_CONFLICT` 失效观察后下轮重取。过期租约由 `timeout-release.ts` 按既有逻辑释放回 unassigned 并重新过容量入口；重启后队列深度、候选、认领状态全由 RunState 重建，无反向内存依赖。standby（`STUDIO_AGENT_LOOP_ENABLED=false`）不挂 AgentLoop、不创建 WorkQueue 写端、不执行迁移/补建，只允许只读观察/查询且 store 零写入。
- **启动 fail-closed（M3）**：`reconcileWorkUnitIndex()` 扫描/校验/恢复 `runs/*/state.json` 或续投 outbox 失败时向上抛错，`bootstrap()` 捕获后 `exit(1)` 拒绝启动，禁止以空/旧内存索引开放新写或覆盖损坏文件。
- **派生索引与旧文件定位（v12）**：查询索引、列表投影、SSE 通知与缓存均为可重建派生物，不进入 `state.json` 提交点；启动扫描 `runs/*/state.json` 重建内存索引，点查直读目标 `state.json`、列表读内存索引（同进程写后即时更新；跨进程经 `workunits/` + `runs/` 目录纳秒级 mtime/ctime 代际变化触发重扫）。M3 起正常读写由 `RunStateStore` 独立承担，旧 `workunits/events.jsonl`、`workunits/index.json`、`workunits/current/` 保留为**只读遗产**，不删除、不进入新写路径、不再作为当前态恢复前提。损坏的 `state.json` 启动扫描与点查一律 fail-closed 抛错，禁止当作不存在覆盖。
- **v11 当前态投影协议（历史参考，M3 起退出正常路径）**：M2 及以前 `commitSnapshot` 按 `events.jsonl → index.json → current/<id>.json → current/heads/<id>.json → current/manifest.json` 多文件顺序提交，靠 `legacy-pending.json` 与 events head 对账恢复。M3 切换后生产启动与业务读写不再调用该协议；原 API 参照 Store 已随 M2-T2 删除，真实 v12 显式迁移继续使用 shared legacy codec 与固定语料对账。

## 5. 版本标记与迁移框架（冻结：方案 A，人审 2026-09-16）

- **最低支持版本与升级窗口（M6 建立 2026-12-12，M2 抬至 v13 2026-12-15，greenfield M1 抬至 v14 2026-12-15，greenfield M5-1 抬至 v15 2026-12-16，greenfield M5-2 抬至 v16 2026-12-16，M5-3 不抬版，greenfield M5-4 抬至 v17 2026-12-16）**：正常运行（启动链 `runDataMigrations`）只接受 `MIN_SUPPORTED_SCHEMA_VERSION`（= `CURRENT_SCHEMA_VERSION`，当前 v17）。兼容断面是「**低于当前版本只能显式迁移**」：**已有旧版本 manifest（`schemaVersion < 17`，含 v12 无界 RunState、v13 三键水位 RunState、v14 归属双语义 RunState、v15 无 Attempt 热数据正本 RunState 与 v16 merge 生命周期平行状态机 RunState）的数据区无论是否探测到 v11 WU 数据文件一律 fail-closed 拒启**（旧 manifest 本身即「存量数据区」判据，不因无 WU 遗产就自动升级），错误指向显式迁移命令 `studio migrate`（`apps/api/src/cli/migrate.ts` → `runMigrationsExplicitly`）。唯一例外是**全新数据区**（无 manifest 且无 v11 数据文件：`events.jsonl` 非空 / `index.json` / `current/` 投影或 `legacy-pending.json` 均不存在）：不受闸门限制，正常启动自动建链到当前版本（npm 首启路径不变）；无 manifest 但存在上述 v11 文件的「无标记旧区」按遗产探针拒启。v12 已迁移根保留的只读遗产（`events.jsonl`/`index.json`）不触发闸门（版本已达标）。显式迁移保留全部四性质（备份/幂等/可重入/失败拒启）与对账；重复执行零副作用（不重写 state、不新增备份、不推进 revision、不制造 outbox）。
- **v12 内旧 metadata 回退 ≠ v11 格式迁移（M6 澄清）**：这是两件独立的事——① **metadata 回退**是 v12 正常读行为：M2/M3 时代写入的 `state.json` 无 M4 typed 分区（`execution`/`wait`/`approval`/`delivery`），读口只读回退到 legacy `metadata` 键展示，公开 `WorkUnitData.metadata` 由兼容适配器组合输出，旧 v12 数据展示不受影响（M4 additive 分区不抬 schemaVersion）；② **v11 格式迁移**是 `events.jsonl`/`index.json`/`current/` → `runs/<runId>/state.json` 的格式升级，只在显式迁移路径（`applyV12RunStateMigration` / shared legacy codec）发生。v12 state 文件损坏在启动扫描与点查一律 fail-closed，与 metadata 回退无关（回退只处理「合法 state、缺分区」，不兜底「损坏 state」）。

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
- **v12（M2 RunState 单文件正本，2026-12-11）**：
  - **备份**：runner 在任何写盘前按本节四性质备份 `data/` 与根级 `*.json`/`*.jsonl`；失败抛 `MigrationError`（含备份路径与回滚指引）并拒绝启动。
  - **恢复与迁移顺序**：在 `workunits/lock` 内先处理 `current/legacy-pending.json`（存在时按现行协议以 `index.json` fold 为准，保留无事件直写、应用 index 删除墓碑，不假设状态只在 events），再校验 `events.jsonl` 尾部无未提交半行并 fold events（`closed + deleted:true` 墓碑不生成 Run）；无 events 时回退 index bootstrap（与 v11 `rebuildCurrentLocked` 同口径），缺失/损坏 projection 一律视为可重建派生物不参与真源判定。恢复与 fold 复用 `studio-shared/run-state` 纯 codec，与 v11 `WorkUnitStore` 同一实现。
  - **逐 Run 原子写与对账**：每个 Run 独立写 `runs/<runId>/state.json`（临时文件 + fsync + rename + 目录 fsync），已存在合法且业务快照一致的 state 直接复用（中断续跑与重复迁移结果字节一致）。全部写完后逐项对账：Run 数与 ID 集、终态（`done`/`closed`）、当前 Attempt 与历史 Assignment、Effect/Receipt、Delivery（mergeIntent/mergeReceipt 等 metadata 事实）、Mandate 与关键业务字段；任一不一致拒绝抬版。
  - **抬版**：对账全部通过后才原子更新 `data/manifest.json` 至 v12。旧 `events.jsonl`/`index.json`/`current/` 保留只读，不删除。
  - **幂等与可重入**：重复执行 v12 迁移幂等（manifest 已为 v12 直接跳过；manifest 停在 v11 但部分 `state.json` 已写时跳过一致项续跑）；`legacy-pending.json` 由迁移在锁内按 index fold 读取并保留原文件，不制造新 events。
  - **M3 切换**：`reconcileWorkUnitIndex()` 改为扫描 `runs/*/state.json` 重建内存索引并续投未处理 outbox；后续 `migrateLegacyWorkUnits`、`recoverWorktreeMerges`、`EffectService.recover` 等恢复例程统一经快照读口读 Run 当前态，只处理未完成 Attempt/Effect/Delivery。
  - **回滚**：v12 迁移尚未抬 manifest 时失败，保留 v11 原文件与备份，拒绝启动；抬版前可停服删除半成品 `data/workunits/runs/` 并以 `data.bak-*` 还原。一旦 M3 切换新写者并接受 v12 写入，不支持静默降级回 v11（需显式导出/逆向迁移工具或停服还原备份，禁止新旧写者混跑）。
  - **M6 闸门**：v11→v12 仅经显式迁移（`studio migrate` / `runMigrationsExplicitly`）执行；正常启动路径由 `MIN_SUPPORTED_SCHEMA_VERSION` 闸门 fail-closed 拦截（见本节开头「最低支持版本与升级窗口」）。备份/恢复/幂等/可重入/对账全套语义不变。
- **v13（M2 有界 RunState 历史分离，2026-12-15）**：
  - **适用范围**：存量 v12 `runs/<runId>/state.json`（含全量内联 `assignments`/`stepRecords`/`effectReceipts`）；正常启动对 v12 manifest fail-closed 指向 `studio migrate`，全新数据区自动建链至 v13。
  - **逐 Run 拆分与提交**：持 `workunits/lock`，裸读并校验 v12 `state.json`（损坏拒启不洗白）；已是有界 v13 且重组结果与源一致的 Run 直接跳过（可重入）；否则经 M1 `appendJsonlDurable` + `state.json` 原子 rename 将非当前历史 Attempt、全部 StepRecord、全部 Effect Receipt 追加到对应 JSONL 并推进 `history` 水位，原 `revision`/`updatedAt`/业务字段与未完成 outbox 保持不变，不制造新活动摘要。
  - **逐项对账**：全部写完后重新扫描并重组完整 `WorkUnitSnapshot`，与迁移前源快照逐项深比较（ID 集、状态、当前/历史 Attempt、StepRecord、Effect/Receipt、Mandate、Delivery、outbox）；任一不一致拒绝抬版。旧 v11 遗产文件继续只读保留。
  - **幂等与回滚**：manifest 已为 v13 重复执行零副作用；中断停在 v12 时重跑跳过已完成 Run 续跑。失败抛 `MigrationError`（含 `.bak-*` 备份路径与回滚指引），未抬版前可停服以备份还原。
- **v14（greenfield 反方改造 M1 已处理 activity 追加历史，2026-12-15）**：
  - **适用范围**：存量 v13 `runs/<runId>/state.json`（三键 `history` 水位 + 已处理 activity 仍以压缩形态留在 state outbox，30 天/200 条保留）；正常启动对 v13 manifest fail-closed 指向 `studio migrate`，全新数据区自动建链至 v14。
  - **逐 Run 搬移与提交**：持 `workunits/lock`，裸读并校验 v13 `state.json`（损坏拒启不洗白；`history` 容忍三键/缺省，按各日志零水位补齐）；已带 `activities` 水位的 Run 直接跳过（幂等探针，可重入）；否则把已处理条目的紧凑 `payload.activity` 加稳定 `id`（`activity:<runId>:<revision>`）后经 `appendJsonlDurable`（committedOffset 显式截断，崩溃残留整文件重放不重复）追加到 `activities.jsonl` 并推进第四类水位，同锁原子重写「移除已处理条目、保留全部未处理 outbox、`history` 抬为四键」的 state，原 `revision`/`updatedAt`/业务快照保持不变，不制造新活动。
  - **逐项对账**：全部写完后经 `RunStateStore` 读口逐 Run 重组——搬移后的 activities 与迁移前源条目逐项深比较、outbox 不再含已处理项、`history.activities` 水位与已提交日志条数一致、业务快照/revision/updatedAt 不变；任一不一致拒绝抬版。
  - **幂等与回滚**：manifest 已为 v14 重复执行零副作用；中断停在 v13 时重跑跳过已完成 Run 续跑。失败抛 `MigrationError`（含 `.bak-*` 备份路径与回滚指引），未抬版前可停服以备份还原。

- **v15（greenfield 反方改造 M5-1 归属字段去双语义，2026-12-16）**：
  - **领域口径（additive 三字段）**：`assigneeRoleId` = 角色归属正本；`assigneeId` 保留为只读/兼容角色别名（新写路径写角色值，不得再写实例 id）；`assigneeInstanceId` = 执行实例归属（claim 成功后非空，unclaim/release/超时释放/requeue 清空）。未认领指名 WU 的 `assigneeId`/`assigneeRoleId` 写被指名 profile.id，`assigneeInstanceId` 为 null；人工 REST 认领无实例档案时只写 `assigneeId` 别名、`assigneeRoleId`/`assigneeInstanceId` 为 null。三字段均为可选 additive 字段，不新增文件、不抬 state 文档 `schemaVersion`（仍为 1）；集中解释逻辑在 `apps/api/src/modules/workunit/assignment-identity.ts`。
  - **适用范围**：存量 v14 `runs/<runId>/state.json` 中把执行实例 id 写进 `assigneeId` 的旧快照；只读 `agents/<id>/profile.json`（角色登记表）与 `agents/<id>/state.json`（实例 → `roleId`），不改 agents 目录。正常启动对 v14 manifest fail-closed 指向 `studio migrate`，全新数据区自动建链至 v15。
  - **映射与拒绝**：持 `workunits/lock` 遍历 runs；旧 `assigneeId` 命中 profile → 角色（`assigneeInstanceId=null`）；命中实例登记 → 写映射角色到 `assigneeId`/`assigneeRoleId`、实例写 `assigneeInstanceId`（旧 `assigneeRoleId` 与映射冲突则拒绝）；空 → 三字段清空；未处理 outbox 的 `payload.snapshot` 同步规范化，历史活动 `payload.activity` 只读不动。既非已登记 profile 也非已登记实例（含 profile/实例重合、角色冲突）→ 拒绝抬版，错误包含 WU ID 与文件路径；损坏 state/登记表同样拒绝，不静默丢数据。
  - **幂等与对账**：已带 `assigneeInstanceId` 字段（含 null）的快照作为幂等探针只做一致性校验，不重写；全部写完后重读逐项对账——`revision`/`updatedAt`/envelope 不变、快照三字段与期望深相等、outbox 保留与活动日志不变；任一不一致拒绝抬版。
  - **回滚**：失败抛 `MigrationError`（含 `.bak-*` 备份路径与回滚指引），未抬版前可停服以备份还原；manifest 已为 v15 重复执行零副作用，中断停在 v14 时重跑跳过已规范化 Run 续跑。
- **v16（greenfield 反方改造 M5-2 当前 Attempt 热数据唯一正本，2026-12-16）**：
  - **领域口径**：当前 Attempt 的 `AssignmentRecord`（`snapshot.assignments` 中 `id === snapshot.currentAssignmentId`）是 provider/session/worktree 热数据的唯一正本；`RunExecutionState` 只保留角色级聚合计数/提示。`sessionId`/`cliSessionId`/`worktreePath`/`worktreeBranch`/`worktreeBaseBranch`/`worktreeBaseRepo` 在旧 execution 分区与 legacy metadata 中是只读回退键，新写路径不再写入；公开 `WorkUnitData.metadata.worktreePath` 等由当前 Attempt 派生投影，additive 兼容输出。访问器集中在 `apps/api/src/modules/workunit/current-attempt.ts`（`currentAssignmentId` 缺失/悬空 fail-closed，不猜），写入经 `updateCurrentAttempt(expectedAssignmentId, patch)` 做 `assignmentId === currentAssignmentId` fencing。不新增目录，不抬 state 文档 `schemaVersion`（仍为 1）；`clearSessionBookkeeping` 仅清 legacy 会话簿记键，不清当前 Attempt 的 Assignment。
  - **适用范围**：存量 v15 `runs/<runId>/state.json`；正常启动对 v15 manifest fail-closed 指向 `studio migrate`，全新数据区自动建链至 v16。
  - **映射与拒绝**：持 `workunits/lock` 遍历 runs，裸读校验 `schemaVersion=1`/`runId`/`revision`/`updatedAt`/`snapshot`/`outbox`（损坏拒绝抬版）。仅当 `currentAssignmentId` 指向存在的 Assignment 才搬迁：legacy execution 与 metadata 同键不同值、当前 Assignment 已有不同值、或其它历史 Assignment 持有不同值 → 归属歧义，保留旧键供只读回退不搬；当前 Attempt 无法定位 → 整个 Run 不猜、保留 legacy。可搬迁键落到当前 Assignment 并从 legacy execution/metadata 清掉（execution 变空则删分区，metadata 重序列化）；`revision`/`updatedAt`/`outbox` 与历史活动、outbox 历史 payload 不动。
  - **幂等与对账**：无可搬字段的 Run 不写（幂等探针，可重入）；全部写完后重读逐项对账——`revision`/`updatedAt`/envelope 不变、state 与预期深相等、已搬键在当前 Assignment 且 legacy 旧键已清、归属不明键未丢失；任一不一致拒绝抬版。
  - **回滚**：失败抛 `MigrationError`（含 `.bak-*` 备份路径与回滚指引），未抬版前可停服以备份还原；manifest 已为 v16 重复执行零副作用。
- **v16 补充（greenfield 反方改造 M5-3 步骤进展唯一正本，2026-12-16，不抬 schemaVersion）**：
  - **领域口径**：`snapshot.stepRecords` 是步骤进展的唯一正本（append-only，每条记录带 `assignmentId`，新增可选 additive 字段 `sessionSummary`）；`AssignmentRecord.progress`/`progressTotal`、execution 分区与 legacy metadata 的 `progressLog`/`sessionSummary` 全部降为只读回退，新写路径（`ExecutionJournal.recordStepResult` 等）不再写第二份副本，`stepRecords` 只追加结构化记录；该 Attempt 一旦有 StepRecord，旧 `progress` 副本同步清空。公开 `WorkUnitData.metadata.progressLog`/`sessionSummary`/`execution.stepCount` 由 `apps/api/src/modules/workunit/progress-projection.ts` 从 `stepRecords` 派生（保持 REST/SSE additive 形状与摘要长度约束）；TUI/prompt/resume/execution summary 统一读该投影。**有界摘要**：`attemptSummary.totals.progressCount` 同样由 `snapshot.stepRecords` 按 `assignmentId` 统计 `progress`/`complete` 派生，仅当该 Attempt 没有任何 StepRecord 时回退旧 `AssignmentRecord.progressTotal`/`progress.length`；`bounded-update` 按本批 `steps` 增量折叠，公开列表 `execution.totals` 形状不变。
  - **legacy 回退**：仅 `progress-projection.ts` 读取旧 execution/metadata `progressLog`/`sessionSummary` 与 `Assignment.progress`，触发条件为对应 Attempt 无任何 StepRecord（无 Attempt 上下文的历史快照按全量 StepRecord 视为单轮次）；有 StepRecord 的 Attempt 忽略旧副本。`clearSessionBookkeeping` 只清旧簿记键，不删 StepRecord。`legacy-migration.ts` 经投影导出的 legacy-only 读取入口复用旧进度映射旧 Assignment，不伪造历史 StepRecord。
  - **写边界与版本**：`progressLog`/`sessionSummary` 列为 legacy-only 字段，开放 metadata 写入拒绝（`RunPartitions` domain key 校验）。本次为 additive 字段与派生读口径改造，不新增文件、不改变磁盘布局、不抬 state 文档 `schemaVersion`（仍为 1）/数据区 manifest 版本（仍为 v16）；既有快照由 codec 原样接受，旧数据继续只读回退，无需显式迁移或版本抬升。

- **v17（greenfield 反方改造 M5-4 merge 生命周期唯一正本，2026-12-16）**：
  - **正本口径**：merge 生命周期 = `snapshot.effects` 中 `kind='merge'` 且 `idempotencyKey` 对应当前 `mergeIntent.id` 的 `EffectRecord` 状态 + `mergeReceipt`（最终结果/verification/failure）。`mergeIntent` 降级为交付意图元数据（`id`/`requestedAt`/`sourceBranch`/`targetBranch`/`rebasedSourceHead`），不再持久化 `state`/`startedAt`；`mergeIntent.id` 保留为 attempt 关联键与 Effect 幂等键稳定来源（重试生成新 intent id 与 `merge:${wuId}:attempt:N`）。唯一派生口 = `apps/api/src/modules/workunit/merge-projection.ts`（`mergeStage` 优先级 receipt 终态 > 当前 intent 对应 Effect 状态 > 旧 intent.state 只读回退 > none；公开 delivery 新增 additive `mergeStage`，`mergeIntent.state` 仅在投影中派生给旧客户端并标 deprecated，`mergeReceipt` 原样透传；SSE `status_changed` 负载不变）。
  - **适用范围**：存量 v16 `runs/<runId>/state.json`（含 `delivery.mergeIntent` 或 legacy `metadata.mergeIntent` 的 `state`）；正常启动对 v16 manifest fail-closed 指向 `studio migrate`，全新数据区自动建链至 v17。
  - **逐 Run 迁移**：持 `workunits/lock` 裸读校验 `state.json`（损坏拒启）；`queued`/`running` 且无同幂等键 merge Effect → 按 `newMergeEffect` 同形状（`id=effect-<sha256(wuId:key).slice(0,32)>`、`kind='merge'`、`trigger='automatic'`、`status='queued'`、`attempts=0`、`maxAttempts=3`）追加；`failed` 且无 `mergeReceipt` → 按 `blockForMergeFailure` 最小形状补 `{ id, merged:false, targetBranch, verification:{ status:'not-run', ran:[] }, failure:{ kind:'merge-error' } }`（已有 receipt 不覆盖）；`succeeded` 必须已有终态 receipt（`merged:true`），缺失或 receipt 非成功拒绝抬版；未知 state 拒绝抬版；随后从 intent 删除 `state`/`startedAt`。只改当前快照，不改 `revision`/`updatedAt`/outbox 与历史 JSONL；写路径同 v12 原子协议。
  - **对账**：逐 Run 深比较迁移后 state 与预期、envelope `revision`/`updatedAt` 不变、`mergeIntent.state`/`startedAt` 已清除；任一不一致拒绝抬版。
  - **幂等与回滚**：manifest 已为 v17 重复执行零副作用（无 `state` 的 Run 零写入）；中断停在 v16 时重跑幂等。失败抛 `MigrationError`（含 `.bak-*` 备份路径与回滚指引），未抬版前可停服以备份还原。恢复补建判据改为 intent 存在 + 无已结算 receipt + 无对应 merge Effect；清理由 receipt `merged:true && verification not-run/passed && !mergeCleanedAt` 驱动；真实 Git 对账、leg diff 锁与 receipt 归属校验仍是最终防重。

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
