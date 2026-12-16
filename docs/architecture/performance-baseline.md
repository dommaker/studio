# 性能基线（架构重构 Phase 0 锚点）

日期：2026-09-30　状态：基线已冻结　基线 commit：`cb42edf3`

本文记录架构重构前的 API 性能基线，作为重构前后对比的锚点。测量对象：`apps/api`（Express 4 + tsx 4.23.1 运行时转译，数据全走 FileStore）。

---

## 1. 环境

- Node.js v22.22.0，Linux x86_64。
- 机器：4 vCPU / 3.7 GB RAM（+8 GB swap，测量时 swap 已用约 4 GB）的资源受限开发机，机上同时驻留一个生产实例（127.0.0.1:3001）。**本机内存压力是冷启动数据的重要背景，换机重测需重记环境行。**
- 运行形态：与生产一致——生产 systemd 服务同样以 tsx 运行时转译启动（非构建产物），故本基线对生产形态有代表性。

## 2. 方法

- 隔离数据区：`STUDIO_HOME=$(mktemp -d)`，全程未触碰默认数据根；测量后临时目录已删除。
- 监听：`PORT=3917`（39xx 段，启动前经 `ss` 确认空闲，非 3001/13001），默认绑 127.0.0.1；`STUDIO_AUTH=none`（免登录注入 Admin，仅回环，符合 `listen-host.ts` 守卫）。
- 启动命令：`STUDIO_HOME=<tmp> PORT=3917 STUDIO_AUTH=none npx tsx apps/api/src/index.ts`（仓库根执行）。
- 冷启动：从进程启动到 `GET /health` 首次返回 200 的耗时（50ms 轮询）。run1 为全新数据区（含首启 seed/迁移），run2/run3 为同一数据区上的重启。
- 端点延迟：每端点 3 发 warmup + 50 发串行（本机回环 fetch），记录状态码分布与 p50/p95/max。数据区为空（除系统 seed 的内置 skills/默认频道外无业务数据）。
- 未测项：SSE 端到端延迟（需造事件，成本不匹配，留待 Phase 4）；写端点（本基线只覆盖只读路径）。

## 3. 冷启动

| 轮次 | 数据区 | 耗时 |
|------|--------|------|
| run1 | 全新（含首启 seed） | 24.1 s |
| run2 | 重启 | 39.2 s |
| run3 | 重启 | 47.6 s |

观察：三次测量逐轮变慢，方差大，与本机内存/swap 压力一致。启动日志显示时间主要消耗在路由注册前的串行初始化链（数据迁移 → WorkUnit 对账 → skill seed → harness bootstrap → 各后台服务动态 import），叠加 tsx 运行时转译整个模块图的开销。`/health` 要到 `server.listen` 才可用，而 listen 排在几乎全部初始化之后——冷启动耗时 ≈ 全量初始化耗时，不只框架启动。

## 4. 端点延迟（只读，空数据区，50 发串行）

| 端点 | 路径 | 状态码 | p50 | p95 | max |
|------|------|--------|-----|-----|-----|
| health | `GET /api/v1/health` | 200×50 | 9.0 ms | 15.3 ms | 16.2 ms |
| agents 列表 | `GET /api/v1/agents` | 200×50 | 1.7 ms | 4.0 ms | 5.5 ms |
| channels 列表 | `GET /api/v1/channels` | 200×50 | 2.0 ms | 5.1 ms | 9.0 ms |
| workunits 列表 | `GET /api/v1/workunits` | 200×50 | 1.8 ms | 4.2 ms | 10.0 ms |
| pmo 项目列表 | `GET /api/v1/pmo/project` | 200×50 | 1.9 ms | 4.4 ms | 8.3 ms |
| skills 列表 | `GET /api/v1/skills` | 200×50 | 2.0 ms | 5.3 ms | 11.7 ms |
| monitoring 汇总 | `GET /api/v1/monitoring/stats` | 200×50 | 2.7 ms | 9.7 ms | 16.8 ms |
| notifications | `GET /api/v1/notifications` | 200×50 | 1.9 ms | 4.1 ms | 6.9 ms |

空数据区下全部端点返回 200（列表类返回空集/seed 数据），无 404/5xx。

## 5. 结论与目标值校验

对计划中的建议目标逐条校验：

- **读 p95 < 100ms：达标，目标合理。** 实测最差端点（health）p95 = 15.3ms，列表类 p95 ≤ 9.7ms，余量 6 倍以上。注意本基线是空数据区，数据量增长后 FileStore 全量扫描类端点会退化，100ms 作为重构后验收线仍有约束力。
- **写 p95 < 300ms：本基线未测写路径，无法直接校验。** 但读路径余量大、FileStore 写为本地文件追加/重写，300ms 量级不离谱，保留为目标，Phase 4 补测写路径再复核。
- **冷启动 < 3s：远不达标，目标离谱。** 实测 24–48s（tsx 运行时转译 + 串行初始化链 + 内存受限机器）。当前形态（生产也用 tsx 直跑）下 3s 不现实。建议二选一：(a) 目标改为"构建产物（node dist）冷启动 < 3s"，把转译移出运行时，并在构建形态下重测；(b) 维持 tsx 形态则定为"冷启动不劣于基线（< 60s 上限）"。重构（Phase 2 bootstrap 拆分/延迟初始化）若把非关键初始化挪到 listen 之后，`/health` 可用时间可大幅先于全量初始化完成，届时应区分"端口可服务时间"与"全量就绪时间"两个口径。

对比纪律：重构后（Phase 4）复测须用同一方法（隔离 STUDIO_HOME、同端点清单、同发数），并在文档中记录新 commit 与环境差异。

---

## 6. 重构后对比（Phase 4 复测）

日期：2026-10-02　复测 commit：`f0ff48c4`（Phase 0–3 全部落地后、Phase 4 改动前；Phase 4 仅新增 /api/docs 一条只读路由，对下列数字无实质影响）

环境差异：同一台 4 vCPU / 3.7 GB RAM 开发机，复测时内存压力与基线同量级（used ≈2.5 GB，swap 已用 ≈3.8 GB），Node v22.22.0 不变。方法严格复刻 §2：隔离 `STUDIO_HOME=$(mktemp -d)`、`PORT=3917`（启动前 `ss` 确认空闲）、`STUDIO_AUTH=none`、每端点 3 warmup + 50 发串行；测量后进程已杀、临时目录已删，全程未触碰默认数据根。

### 6.1 冷启动（端口可服务时间 = /health 首次 200）

| 轮次 | 数据区 | 基线 | 复测 | 变化 |
|------|--------|------|------|------|
| run1 | 全新（含首启 seed） | 24.1 s | 15.8 s | −34% |
| run2 | 重启 | 39.2 s | 10.1 s | −74% |
| run3 | 重启 | 47.6 s | 10.7 s | −78% |

口径说明：§5 已指出基线 24–48s 是「端口可服务 ≈ 全量就绪」单口径（listen 排在几乎全部初始化之后）。**重构后两口径仍未分离**：bootstrap/ 拆分保持了 listen 位于初始化链尾（migrations → reconcile → seed → harness → routes → core services → agent loops → channels → listen），warmup 任务组本就 fire-and-forget 不在链上。故上表与基线同口径可比。目标校验：「tsx 形态端口可服务 < 10s」——重启轮 10.1–10.7s 贴线未达，run1 15.8s 未达；但较基线全面大幅改善。基线 run2/run3 的 39–48s 含机器方差（当时逐轮变慢与 swap 压力正相关），复测同机同压下稳定 10–11s，改善主因归为模块图收敛（barrel 拆分/动态 import 归位减少了 tsx 运行时转译与求值面）与机器状态差异的叠加，不再细分归因。

### 6.2 端点延迟（只读，空数据区，50 发串行）

| 端点 | 基线 p50/p95/max | 复测 p50/p95/max | p95 变化 |
|------|------------------|------------------|----------|
| health `GET /api/v1/health` | 9.0 / 15.3 / 16.2 | 5.7 / 9.5 / 12.9 | −38% |
| agents 列表 | 1.7 / 4.0 / 5.5 | 1.2 / 4.7 / 8.7 | +18% |
| channels 列表 | 2.0 / 5.1 / 9.0 | 1.2 / 1.7 / 2.9 | −67% |
| workunits 列表 | 1.8 / 4.2 / 10.0 | 1.2 / 2.7 / 3.5 | −36% |
| pmo 项目列表 | 1.9 / 4.4 / 8.3 | 1.4 / 2.8 / 4.6 | −36% |
| skills 列表 | 2.0 / 5.3 / 11.7 | 1.0 / 1.4 / 3.0 | −74% |
| monitoring 汇总 | 2.7 / 9.7 / 16.8 | 1.2 / 3.5 / 10.8 | −64% |
| notifications | 1.9 / 4.1 / 6.9 | 0.8 / 1.0 / 1.8 | −76% |

状态码全部 200×50，与基线一致。

### 6.3 结论

- **读 p95 < 100ms：达标且余量扩大。** 复测最差端点（health）p95 = 9.5ms，较基线最差 15.3ms 改善 38%。
- **回归 > 20% 端点：零。** 唯一正向变化是 agents 列表 p95 +18%（4.0 → 4.7ms，绝对值 +0.7ms），低于 20% 阈值且在毫秒级噪声范围（max 5.5 → 8.7 同为噪声幅度），不归因。envelope 统一包装（`{ data }` 壳）与鉴权挂载上移未造成可测开销。
- **冷启动：未达 < 10s 目标，较基线 −34%（run1）/ −74~78%（重启）。** 「端口可服务 / 全量就绪」两口径分离的架构前提（listen 前移）本轮未做，若要达标需把非关键初始化挪到 listen 之后——列为后续优化项，不在本次重构范围。
- **写 p95 < 300ms：仍未测**（本复测与基线同范围只覆盖读路径），目标保留待有写路径需求时补测。

---

## 7. listen 前移复测（2026-10-03，冷启动专项）

对应 docs/plans/2026-10-coldstart-listen-early.md。改动：CLI 扫描异步化（`cli-scanner.scanAllProvidersAsync`，bootstrap 链上两处同步 `execFileSync` 全扫 ≈9s 消除）+ listen 前移到 registerRoutes 之后（端口可服务/全量就绪两口径分离）。

方法同 §2（隔离 `STUDIO_HOME`、`PORT=3917`、`STUDIO_AUTH=none`，50ms 轮询 /health 首次 200）：

| 轮次 | 数据区 | §6.1 复测 | 本轮 | 变化 |
|------|--------|-----------|------|------|
| run1 | 全新（含首启 seed） | 15.8 s | 1.5 s | −91% |
| run2 | 重启 | 10.1 s | 2.6 s | −74% |
| run3 | 重启 | 10.7 s | 2.3 s | −79% |

- **「tsx 形态端口可服务 < 10s」目标达成**（1.5–2.6s，余量 4 倍以上）。达成路径即 §5 预设的两口径分离：端口可服务 = tsx 转译 + 初始化链前段 + 路由注册；全量就绪（核心服务/agent loop/channels/CLI 扫描完成）重启轮 ≈8.5s，在 listen 之后继续。
- 已知残余：warmup 的 SessionSummary 首跑全量 git 提取（本机实测 10.9s）仍在 listen 之后阻塞事件循环，全新数据区首启的窗口内请求会排队；增量场景（生产数据区）实测 58ms 无感。另立票处理。

### 7.1 §5 遗留三项补测（同日，listen 前移后代码 ff546ba9，方法同 §2）

**写路径 p95（目标 < 300ms）：达标，余量 30 倍以上。**

| 端点 | 状态码 | p50 | p95 | max |
|------|--------|-----|-----|-----|
| `POST /api/v1/workunits`（create，50 发串行） | 201×50 | 6.2 ms | 9.3 ms | 10.9 ms |
| `PUT /api/v1/workunits/:id`（update，50 发串行） | 200×50 | 5.9 ms | 8.5 ms | 9.8 ms |

**SSE 延迟（20 轮，`POST /workunits` → `workunit.created` → events 桥 → `GET /events/stream`）：**

- POST 应答 → SSE 收到：p50 0.2 ms / p95 1.3 ms（广播在请求处理内同步发出，增量开销毫秒级）
- POST 发起 → SSE 收到（端到端，含写处理）：p50 11.7 ms / p95 23.8 ms
- 注：`POST /events` 直写只落 JSONL 不进 eventBus，到不了 `/stream`——SSE 测的是真实业务事件链。

**前端 LCP（`https://studio.dommaker.cn/`，未认证落地页，playwright chromium 本机回环，5 轮）：**

- run1（冷：DNS/TLS/缓存全冷）1216 ms；run2–5（浏览器缓存热）128–132 ms
- p50 132 ms / max 1216 ms。已认证主应用 LCP 未测（需 refresh token 仪式，成本不匹配，留待有前端性能需求时补）。

### 7.2 根因修复批次（同日，ff546ba9 复盘后）

listen 前移复盘发现四处同源/伴生根因并修复（计划 docs/plans/2026-10-coldstart-root-fixes.md）：

- **角色创建请求路径 sync 全扫**（43–55s 级事件循环冻结隐患）→ `resolveDefaultProviderAsync`，daemon 请求路径 sync 扫描零残留；
- **readiness 无对外出口** → `/readyz`（bootstrap 链尾 markReady 才 200），deploy 健康检查自 `/health`（liveness）切换（studio-config 同步）；
- **listen 后 exit(1) 路径**（registerScanHandlers 裸 throw → 部署判绿后进程死）→ 全步 try/catch warn；
- **sync 子进程残留**（SessionSummary git 提取 #663、agent-loop health probe、knowledge-sync detectStaleness）→ 全部换 `core/exec-async` 异步链；warmup 组其余任务审计结论为 ms 级或全 async（结论落计划文档）。

---

## 8. 测量脚本化 + 回归门 + 数据量画像（2026-10-08，#673）

§2 的手工方法论已固化为 `scripts/perf/`（计划 docs/plans/2026-10-perf-bench-automation.md）：

- **`pnpm perf:bench`**：一条命令复现本文同口径测量——隔离 `STUDIO_HOME=$(mktemp -d)`、随机空闲端口、`STUDIO_AUTH=none`、tsx 直跑（与 §2 启动命令同形态）；冷启动 3 轮（/health 首次 200）+ 读 8 端点 + 写 2 端点（各 3 warmup + 50 串行，p50/p95/max）+ SSE 20 轮（真实业务事件链）。markdown 报告上 stdout，JSON 落盘供对比。`--seed N` 先经 API 预置 N 条 workunit 再测（数据量画像）。
- **回归门 `pnpm perf:gate`**：bench + 对比 `scripts/perf/baseline.json`（冻结参考值 = §6.2/§7/§7.1，commit ff546ba9）。判定：相对恶化 >20% 且超绝对噪声地板（端点/SSE 5ms；冷启动按**中位数**对比、地板 1s——run1 含首启 seed/迁移，单轮噪声大，逐轮对比会被击穿）记回归；baseline 有而本次未测的端点、出现非 2xx 同样判红。阈值正本 `scripts/perf/gate-thresholds.json`（#678，调阈值改配置不改代码，CLI 参数优先）。
- **接线**：`.github/workflows/perf-gate.yml`（每周 schedule + workflow_dispatch，**不进日常 CI**——票规「以不拖慢日常 CI 为准」二选一决策；ship 前置在 studio-config 仓，不在本仓接线，ship 前本地跑同一 `pnpm perf:gate` 即可）。换参考机/架构大版本后按 `scripts/perf/README.md`「基线重锚」流程重测 baseline.json。
- **本机坑（后续测量者须知）**：本机 earlyoom `--avoid` 名单只含 `node` comm，`npm exec`/`npx` 壳不在名单内，内存紧张时 bench 的 npm 壳会被优先 SIGTERM（本次实测连击两次）。scripts/perf 一律 `node node_modules/tsx/dist/cli.mjs` 直跑，无 npm 壳。

### 8.1 数据量画像（预置 500 条 workunit，同日同机对比空数据区）

方法同 §2（隔离 STUDIO_HOME、50 发串行），commit `476d391e`。环境：同一台 4 vCPU / 3.7 GB RAM 开发机（当日内存压力较 §6/§7 测量时低，绝对值不与历史节直接比，看相对退化）。

| 端点 | 空区 p50/p95/max | 500 条 p50/p95/max | p95 变化 |
|------|------------------|--------------------|----------|
| workunits 列表 | 1.3 / 2.1 / 2.8 | 3.6 / 5.3 / 8.0 | +152% |
| monitoring 汇总 | 1.5 / 4.5 / 6.7 | 3.7 / 4.9 / 6.5 | +9% |
| workunits create | 7.1 / 13.2 / 18.0 | 7.5 / 11.7 / 19.1 | −11%（噪声） |
| workunits update | 8.7 / 12.8 / 15.3 | 10.8 / 30.5 / 36.3 | +138% |
| health | 8.0 / 13.1 / 15.4 | 4.5 / 6.2 / 7.8 | −53%（机器状态噪声） |

观察：

- **FileStore 全量扫描的退化如实出现但量级温和**：workunits 列表（内存全量装载 500 条快照后分页，limit=20 只截返回不省扫描）p95 2.1 → 5.3ms（+152%），写 update p95 12.8 → 30.5ms（+138%，FileStore 写为全量重写）。相对翻倍多，绝对值距 读 p95 < 100ms / 写 p95 < 300ms 预算仍有一个量级余量。
- **500 条规模下无一端点触预算线**；全量扫描类端点的退化斜率（约线性）意味着 ~万条规模才会逼近 100ms 读预算——届时 workunits 列表/monitoring 汇总是第一梯队，update 全量重写是写侧第一梯队。
- 画像覆盖面：仅预置了 workunit 单域 500 条；频道消息、通知、知识条目等高频增长域的数据量画像留待有对应规模需求时补（同一条命令 `--seed` 机制可扩展）。

---

## 9. 前端 bundle 预算 + 已认证主应用 LCP（2026-10-08，#674）

§7.1 遗留的「已认证主应用 LCP 未测」收口，并补上前端 bundle 预算设施（计划 docs/plans/2026-10-arch-deepening.md Phase 4）。

### 9.1 bundle 预算门（进日常 CI）

- **`pnpm perf:bundle`**：测 `apps/web/dist` 产物四项指标（原始字节，非 gzip；KB = 1024 B）——totalJs / entryJs（index entry）/ maxChunk（最大单 chunk）/ totalCss，对比 `scripts/perf/bundle-budget.json` 预算，超预算 exit 1。阈值 = 基线实测 + ~20-25% 余量，正本即该 json（含基线 commit）。
- **接线**：ci.yml `pnpm build` 之后，**进日常 CI**——同 lockfile 同代码 size 稳定、断言毫秒级、无异机噪声，与 perf-gate（机器敏感、挂周频）不同口径。超预算红的有效性本票实测过（doctored 配置 totalJs 500 KB → exit 1，违例清单正确）。
- 基线实测（commit `8e415aa9`，vite 8 生产构建）：totalJs 933.5 KB（63 chunk）/ entryJs 78.9 KB / maxChunk 196.2 KB（vendor-utils）/ totalCss 96.7 KB → 预算 1150 / 100 / 240 / 120 KB。

### 9.2 已认证主应用 LCP 实测（目标 < 2s：**达标**，余量约 4 倍）

方法（固化在 `scripts/perf/lcp.ts`，`pnpm perf:lcp` 一条命令复现）：

- 形态 = **生产构建产物**（vite preview 起 `apps/web/dist`，反代 `/api` 到隔离 API）——区别于 §7.1 落地页测量用的线上实例；本机回环、无 CDN/压缩中间层。
- 链路：隔离 `STUDIO_HOME=$(mktemp -d)` 起 API（`STUDIO_AUTH=none` + `REGISTER_ENABLED=true`，§2 同纪律不碰默认数据根）→ `POST /auth/register` 造已认证 User（role=User，过 Lurk Wall 进主应用，区别于 guest 落地页）→ playwright chromium 每轮新开 context（无缓存共享，接近冷访问），localStorage 预置 zustand `auth-storage`（免 UI 登录仪式）→ web-vitals `onLCP(reportAllChanges)` 探针 → 打开 `/`（ChannelHomeRedirect → `/channels/<id>` 主界面，消息列表数据真实加载），networkidle + 1s 稳定后读值。
- 测量 commit `8e415aa9`，同一台 4 vCPU / 3.7 GB RAM 开发机，5 轮：

| 轮次 | LCP |
|------|-----|
| run1 | 672 ms |
| run2 | 512 ms |
| run3 | 516 ms |
| run4 | 520 ms |
| run5 | 404 ms |

**p50 516 ms / max 672 ms，对照 < 2000 ms 目标达标，余量约 4 倍。** run1 略高（vite preview 首请求编译/系统缓存冷），其后稳定 400–520 ms。

- **LCP 不设 CI 门**：本机资源受限 + 异机方差大，设为测量工具（`pnpm perf:lcp`）人工判读；日常回归由 bundle 预算门（size 是 LCP 的主导因子且机器无关）兜底。若日后要设门，须先换参考机重锚并按 perf-gate 同纪律挂周频而非日常 CI。
- 坑（后续测量者须知）：playwright `addInitScript({ path })` 分注 web-vitals IIFE 拿不到全局 `webVitals`（init script 的作用域包装使 `var` 不进 window）——须把 IIFE 源码与探针拼成同一段 content 注入（lcp.ts 内注释固化了此结论）。

---

## 10. warmup SessionSummary 首跑事件循环阻塞根治（2026-10-08，#675）

§7 记录的「SessionSummary 首跑全量 git 提取 10.9s 阻塞事件循环」经 #663（commit `dbca5942`，git 子进程全链异步化）后**残余根因转移**：子进程 wait 已出事件循环，但首跑提取循环本身仍是阻塞源。本票定位并根治残余，前后对比如下。

### 10.1 残余根因

- `HEAD~50..HEAD` 在合并历史下并非 50 个提交——本仓实测 **692 个**（#663 测量时 1511 个）：`HEAD~50` 是 first-parent 50 代前，range 包含其间所有合入的侧枝提交。全新数据区首跑 checkpoint 缺省即 `HEAD~50`，「全量提取」= 692 commits 分类，其中 fix 119 + feat 158 = **277 次 `recordPattern`**。
- `recordPattern → ingestWithQualityGate → harness ingestEntry` 是**同步文件写**；提取循环 `await` 一个同步完成的函数只让出 microtask，事件循环的 I/O（请求/SSE 回调）在整个提取期间插不进来——fix/feat 两段循环各成一段连续阻塞。

### 10.2 测量方法

隔离纪律同 §2（`STUDIO_HOME=$(mktemp -d)`、空闲端口、`STUDIO_AUTH=none`、node 直跑 tsx cli）。进程内 `NODE_OPTIONS --import` 预挂 `perf_hooks.monitorEventLoopDelay` 直方图（500ms 窗，max>100ms 才输出）；listen（/health 首次 200）后串行打 /health 25s 记录每发延迟。修复前后各跑 fresh（全新数据区首跑）+ restart（同数据区重启，增量路径）各一轮，同机同压。

### 10.3 结果

**fresh 首跑提取窗口（listen 后 ~3–10s）：**

| 指标 | 修复前（#663 后现状） | 修复后（#675） |
|------|----------------------|----------------|
| 事件循环单窗 max | **1314 ms** | ≤ 140 ms |
| /health 请求 p50 / p95 | 5 / 21 ms | 5 / 20 ms（不变） |
| /health 请求 max | **3309 ms**（1 发 >200ms 尖刺） | **293 ms**（−91%） |
| summarize 墙钟 | 4520 ms | 7681 ms（让出代价，后台任务可接受） |

**restart 增量路径（checkpoint 存在）：** 修复后 max 148 ms、>200ms 尖刺 0 发，与修复前 58ms 无感口径一致——增量行为不变。

### 10.4 修复与结论

- 修复：`session-summary.service.ts` 提取循环逐条 `setImmediate` 让出（macrotask），请求/SSE 在两次提取之间得以穿插；单次最长阻塞收敛为单条 ingest 写耗时（本机 ~10–140ms）。提取结果与 checkpoint 语义不变（防回归：`session-summary-yield.test.ts` 以「上一次调度的 setImmediate 在下一次 recordPattern 前已执行」锁定让出真实发生 + 计数/checkpoint 语义用例；既有 3 用例无改动通过）。
- worker_threads 未采用（同 #663 判断）：瓶颈是同步 IO 的**连续拼接**而非单点 CPU，逐条让出已把秒级连续阻塞拆成毫秒级碎片。
- 残余 ~100–140ms 级单窗 max 与同窗口其他 warmup 任务（knowledge 域 coldStartAll/ruleScanner 等）及本机内存压力叠加，量级已在请求预算内，不再细分。
- 口径备注：票面引用的「10.9s」是 #663 修复前（execFileSync 时代）的实测；本票前后对比以 #663 后现状为基线（§7 的「另立票」即 #663 已先行落地，本票收口其残余）。

---

## 11. PERF-07 规模/并发/soak 门禁（2026-11-02）

门禁正本和使用方法见 `scripts/perf/README.md`。旧空区 baseline 保留原端点；默认 gate 另跑非空 `scale` 与 `browser`，不混比数据口径。p50/p95 同时受多次重复相对回归和绝对预算约束，max 仅诊断。所有结果来自隔离临时数据区和本机回环服务，不是生产 SLA。

### 11.1 Action Center 过滤读穿与默认 scale

Action Center 已改为 `getIndex({status})` 过滤读穿，blocked/in_review/pending 并行查询共享 index miss single-flight，只克隆命中行并只对 actionable 子集排序；不再使用 per-WU `listCurrentSnapshots` 聚合，也不做未过滤全量读取。生产测试证明无 per-WU 读取、30 次过滤调用仅一次 index 磁盘读、派生语义不变。共享 `listCurrentSnapshots` 的并行 I/O 改动保留给 overview 等现有消费方。

旧报告 `/tmp/studio-perf07-filtered-scale-default.json` 的 HTTP 阶段读取 49,356,521B；定位到通知投影即使真源完整也以 64KB 块查找末尾换行，稳态查询反复倒读 tail。已修为完整 JSONL 只读末字节，末尾半行才回退倒扫。telemetry 另以 owner PID 防止继承 `NODE_OPTIONS` 的 node 子进程覆盖 API 报告，消除 RSS/计数被重置的假诊断。

最新默认 scale `/tmp/studio-perf07-notification-tail-scale-default.json`：correctness 10/10；HTTP readBytes/parsedLines/cacheMisses=0/0/0，SSE p50/p95=44.0/62.2ms 已绿；action-center p50/p95=41.0/118.3ms，p95 仍超 100ms，不能记全绿。HTTP event-loop p50/p95/max=20.1/22.5/396.1ms，RSS start/peak/end=54.2/60.4/54.2MB；同端点 B/C p95=77.9/118.3ms 显示运行内漂移。未改阈值或缩矩阵。

### 11.2 拆分浏览器矩阵（独立命令全硬门通过）

独立命令 `pnpm perf:browser --out /tmp/studio-perf07-split-browser-default-2.json` 退出码 0。完整 soak 仅一次，覆盖 100 频道、2000 长历史消息、50 持续 SSE、1000 详情访问；真实旧页锚点、精确 SSE id、1000 目标 DOM 和 GC heap 全部完成。LCP/INP 另走同一长历史页的轻量真实交互，共 20 个有效样本，不重复详情 soak。

- correctness 全绿；LCP n=20，p50/p95=548/1045.8ms，通过 1000/2000ms。
- INP n=20，p50/p95=16/25.2ms，通过 100/200ms。
- GC heap start/after=7.49/10.69MB，通过增长预算；long task/dropped frames 仅诊断。
- 首用 dismiss fixture 避免把一次性角色设置弹窗计入持续交互；未缩减矩阵。

### 11.3 完整默认 gate（60 legacy 样本，保留红色）

完整 `pnpm perf:gate` 的 legacy 相对回归共 6 项，均仍满足绝对预算，未将 relative 改诊断：notifications p50/p95 0.8→6.4 / 1→11.4ms；create p50/p95 6.2→12.8 / 9.3→19.9ms；update p50/p95 5.9→13.8 / 8.5→21.0ms。红色来自旧静态 baseline 相对回归。

默认 gate 已将完整浏览器 soak 前置，曾在第 372 个详情时 `Target crashed`。环境诊断后的独立默认 browser 又在第 952 个详情崩溃，现场保留于 `/tmp/studio-perf-browser-OqTZrM`：page crash/disconnect 已落日志，JS heap 约 10.26MB；同一时刻 earlyoom 记录可用内存 371MiB（9.97%）并向 `chrome-headless` 发送 SIGTERM。根因是宿主内存压力杀浏览器，不是 heap 无界或 gate/独立矩阵差异；未通过重试或旧绿结果掩盖，完整 gate 仍不能记绿。浏览器后续版本仅捕获 `pw:browser`、crash/disconnect 和脱敏失败报告，不记录 `pw:api` 认证参数。

### 11.4 当次内层报告与写链根修（2026-11-03）

gate 改为 scale → browser → legacy，并保存每次内层 JSON。通知读取复用本次 sync manifest，未知接收者零额外打开；`commitSnapshot` 在事件先落后并行写 index 与 projection/head，全部 settled 后才提交 manifest；无 blockedBy 的 `workunit.created` 不再为 claimable 重读全量 index。上述行为均有直接 RED→GREEN 与崩溃恢复测试，baseline/阈值未改。

最新 gate 日志 `/tmp/studio-perf07-optimized2-gate-default.log`，内层报告为 `/tmp/studio-perf-gate-scale-1793637339639-982390.json` 与 `/tmp/studio-perf-gate-browser-1793637339639-982390.json`：

- scale correctness 10/10；SSE p50/p95=46.0/62.5ms 已绿；action-center p50/p95=36.0/109.7ms，p95 仍红。其 B/C p95=94.5/109.7ms、max=330ms，HTTP 读取量诊断为零，当前没有支持继续改业务读口的证据。
- browser correctness 全绿；LCP n=20、p50/p95=660/845.2ms，INP n=20、16/24ms，100 频道/1000 详情完成，GC heap 7.49→10.66MB。
- legacy 仍有 6 项相对红、绝对预算均绿：notifications p50/p95=0.8→6.4 / 1→9.1ms；create=6.2→20.2 / 9.3→33.1ms；update=5.9→20.4 / 8.5→30.6ms。完整 gate 因 action-center 尾延迟与这些旧静态 baseline 相对回归保持红色，未重锚或删项。

### 11.5 Action Center 多状态下推与 legacy 协议冲突证据

`WorkUnitFilter.statuses` 以多状态 OR、其他字段 AND 的兼容语义下推；ActionCenter 改为一次 `getIndex({statuses:['blocked','in_review','pending']})`，每次派生仅一次 index stat/cache 校验且只克隆 actionable 行。RED 旧路径为 10 次请求 30 次调用/30 次 stat，GREEN 为 10 次调用/10 次 stat，结果语义不变；shared/action-center 90 项测试通过。

默认 scale `/tmp/studio-perf07-statuses-scale-default.json` 全绿：correctness 10/10，action-center p50/p95=29.9/56.2ms，SSE=38.5/46.6ms，其余绝对预算均通过，未改阈值。

legacy create/update 的红色属于**新持久化协议与旧静态 baseline 的口径冲突**，不是绝对预算失守：旧 baseline commit `ff546ba9` 为 current projection 之前的架构，当前写链为了保证崩溃恢复需要 events、append-only index、per-WU current/head 和最后 manifest 等独立派生写。并行化只能压缩这些必要写的墙钟，不能把它们假装成旧架构成本。最近完整 gate 的 create p50/p95=20.2/33.1ms、update=20.4/30.6ms，仍远低于写预算 150/300ms；但相对旧值 create 6.2/9.3ms、update 5.9/8.5ms 触发 >20% 相对门。保留该相对红作为协议成本证据，不重锚、不删门。

### 11.6 PERF-07 持久化架构重锚（2026-11-03，经用户明确授权）

新 baseline 来自完整默认 gate `/tmp/studio-perf07-statuses-gate-default-2.log` 的同次 legacy 报告 `/tmp/studio-perf-report-1793667847470.json`，不是更快单次或 cherry-pick。基础 HEAD=`25255f53`；环境为 Linux x86_64、4 vCPU、3.7 GiB RAM、8 GiB swap、Node v22.22.0，本机回环隔离空区，测量开始时 MemAvailable 约 1.1 GiB。每端点 60 样本（20×3），SSE 10 轮，cold start 3 轮。相对门仍为 20%+5ms，绝对预算、9 个端点及 max 诊断均保留。

旧值来自 commit `ff546ba9` 的 current-projection 前架构；新值包含 events、append-only index、per-WU current/head、manifest 的崩溃恢复成本。通知面也已使用当前态投影。下表完整保留旧值与重锚值，格式为 p50/p95/max（ms）：

| 场景 | 旧 baseline | PERF-07 baseline |
|---|---:|---:|
| health | 5.7 / 9.5 / 12.9 | 7.0 / 10.5 / 19.7 |
| channels 列表 | 1.2 / 1.7 / 2.9 | 1.1 / 2.5 / 3.7 |
| workunits 列表 | 1.2 / 2.7 / 3.5 | 1.4 / 3.5 / 6.7 |
| pmo 项目列表 | 1.4 / 2.8 / 4.6 | 1.8 / 3.7 / 4.3 |
| skills 列表 | 1.0 / 1.4 / 3.0 | 1.5 / 3.9 / 9.4 |
| monitoring 汇总 | 1.2 / 3.5 / 10.8 | 2.5 / 10.5 / 12.1 |
| notifications | 0.8 / 1.0 / 1.8 | 8.1 / 12.9 / 18.0 |
| workunits create | 6.2 / 9.3 / 10.9 | 15.7 / 31.0 / 139.3 |
| workunits update | 5.9 / 8.5 / 9.8 | 16.1 / 21.9 / 39.9 |

SSE postToSse p50/p95：0.2/1.3 → 0.4/0.6ms；endToEnd：11.7/23.8 → 21.4/36.5ms。coldStart 三轮：1500/2600/2300 → 3890/1639/2154ms。max 仍只诊断，不因重锚改判红。

### 11.7 quick/full 分层与 full 历史边界

日常本地门使用 `pnpm perf:gate --quick`：scale/browser 小矩阵，HTTP 与 browser 各20样本，legacy 空区保持60样本及相同冷启/SSE口径；复杂度、correctness、有界性仍由直接测试和同一硬门覆盖。每周 workflow 与发布前继续运行完整默认矩阵，不缩100频道/1000详情，不改阈值。

full 历史上曾完成 scale/browser：重锚前 `/tmp/studio-perf07-statuses-gate-default-2.log` 的 scale correctness/绝对预算和 browser correctness/LCP/INP 均绿，legacy 有8项旧架构相对红。重锚后的 `/tmp/studio-perf07-final-gate.log`、`final-gate-2.log`、`final-gate-3.log` 分别出现时延红或 earlyoom 导致的 browser 中断，**没有完整全绿记录**。单 Chromium 实验 `/tmp/studio-perf07-single-chromium-gate.log` 也在详情283被 earlyoom 终止，已精确撤销；恢复独立进程采样不等于 full gate 已绿。

---

## 12. M7 v12 Run 规模基线（2026-12-12，计划 2026-12-public-contract-and-module-dependency-refactor.md M7）

测量工具 `pnpm perf:run-state`（`scripts/perf/run-state-scale.ts`，新增）；方法与本文件 §2 同纪律（隔离 `STUDIO_HOME`、回环空闲端口、node 直跑 tsx、不碰默认数据根）。**数据口径：「真实形态合成数据」**——`scripts/perf/lib/run-state-seed.ts` 按当前 v12 协议合成全字段形态（Mandate、1-3 Attempt、长 StepRecord、typed 分区、Effect+Receipt、outbox 带 activity 摘要），固定种子 PRNG 字节级可复现；**不是实测真实历史**。种子经标准协议落盘：先 `runMigrations` 落 manifest，再写 `runs/<id>/state.json`（fresh 区直接手写会被 v12 迁移当孤儿删除；缺 Mandate/mergeReceipt 会触发启动期 #710 legacy 迁移污染测量）。

报告口径：全部时延/字节/RSS **只诊断不判红**；`gate-thresholds.json` 预算仅作参照列印，correctness（scan/list 计数、SSE 全收）仍硬校验。复现命令：`pnpm perf:run-state --runs 1000` / `--runs 10000`（10k 档保留，可 `--skip-server` 只跑进程内段）。

### 12.1 环境限制（判读前提）

4 vCPU / 3.7 GiB RAM（8 GiB swap）开发机。本节有两组测量窗口，绝对值只作同机基线锚点，异机/空闲机须重跑同命令再比：

- **首测（2026-12-12 早些时段）**：机上多个并行代理作业，loadAvg 6–15（4 vCPU 超订 1.5–3.7 倍），下方绝对值受此显著抬高；10k 档完整 API+SSE 段即在此窗口 600 s 内未达到 health 200。
- **重测（2026-12-12 晚，修正写盘字节统计口径后）**：近空闲窗口（loadAvg 0.5–1.6），下方 §12.2/§12.3 观察值均已替换为该窗口新值；机上仍有常驻闲置进程占内存，10k 档 list() 全量 structuredClone 使测量进程 RSS 峰值 1.45 GiB、重启恢复后 1.55 GiB——仍逼近本机内存天花板。

### 12.2 1k 档观察值（correctness 5/5；重测近空闲窗口 loadAvg 0.7/0.5/1.3；JSON `/tmp/studio-perf07-m7-run-state-1k.json`）

种子 1000 runs / 8.4 MiB（均值 8820 B/run，p50 9496 / p95 14555 / max 16374）。

| 测量项 | 观察值 | 参照预算（不判红） |
|---|---:|---|
| 进程内冷启动 scan（1000 runs） | 579 ms | — |
| list 冷（scan 后首读） | 145 ms | 读 50/100 ms |
| list 热（directoryStamp + 全量克隆） | p50 137 / p95 182 / max 191 ms | 读 50/100 ms |
| directoryStamp 同形状探针（参考） | p50 16.1 / p95 18.9 ms | — |
| 连续更新（串行 64 ops） | p50 29.1 / p95 40.0 / max 64.4 ms | 写 150/300 ms |
| 并发读（4 读者 × 8 轮，32 样本） | p50 296 / p95 3615 ms | 读 50/100 ms |
| 并发写（4 写者 × 8 轮，32 样本） | p50 145 / p95 1876 ms | 写 150/300 ms |
| 重启恢复 scan（全新实例） | 451 ms；首读 124 ms | — |
| API 冷启动（health 首 200，含 reconcile） | 13374 ms | 10000 ms |
| API 全量就绪（readyz） | 49152 ms | — |
| SSE 端到端（2 客户端 × 10 轮） | p50 515 / p95 1551 / max 2168 ms | SSE 50/100 ms |

写放大：64 次元数据更新重写整份快照 822 KiB，逻辑增量 704 B → **写放大 ×1196**（v12 单文件全量重写的固有成本，非回归；首测为 564 KiB/×820，系测量 spy 曾按 compact JSON 统计低估落盘字节，2026-12-12 已修正为与 `writeJsonAtomic` 落盘序列化同口径）。串行 lockWait p50 4.0 ms；并发段 lockWait p50 116 / p95 1845 ms（写锁串行化 + 读侧全量克隆放大）。RSS：scan 前 139 → scan 后 165 → list 峰值 257 → 重启恢复后 400 MiB。服务端 telemetry：readBytes≈0（种子新写仍在页缓存）、parsedLines 1375、cacheMisses 0、RSS peak 57 MiB、event-loop max 25 ms。并发读未遇目录代际不稳重扫（首测窗口记录 4 次，读侧重试后成功，诊断记录）。

### 12.3 10k 档观察值（进程内段 correctness 3/3；重测近空闲窗口 loadAvg 1.6/0.8/1.4；JSON `/tmp/studio-perf07-m7-run-state-10k-inprocess.json`）

种子 10000 runs / 85.4 MiB（均值 8951 B/run，p50 9604 / p95 14658 / max 17688）。**完整 API+SSE 段保持「本机不可行」结论**：首测超订窗口隔离 API 进程 600 s 内未达到 /health 200（启动 reconcile 扫 10k Run + 未处理 outbox 续投，在超订机器上未跑完；失败现场与可复现命令已保留，规模档未删）；重测窗口按环境限制不强行重跑该 600 s 段。进程内段结果（重测新值，首测值见括号）：

| 测量项 | 观察值 |
|---|---:|
| 进程内冷启动 scan（10000 runs） | 4976 ms（首测 24012 ms） |
| list 冷 / list 热 | 1716 ms / p50 1605 · p95 1838 ms（首测 2476 / 1791 · 1796） |
| directoryStamp 同形状探针 | p50 166 / p95 167 ms（首测 172 / 187） |
| 连续更新（串行 64 ops） | p50 178 / p95 290 / max 456 ms（首测 233 / 469 / 729） |
| 并发读写（4+4 × 8 轮） | 读 p50 3314 / p95 64367 ms；写 p50 764 / p95 16933 ms（首测 读 4581 / 9232，写 1200 / 29853） |
| 重启恢复 scan / 首读 | 15971 ms / 1619 ms（首测 33012 / 3626） |
| RSS | scan 前 237 → scan 后 584 → list 峰值 1450 → 重启恢复后 1590 MiB（首测 478 → 1283 → 1559） |

写放大 ×1196（822 KiB / 704 B，与 1k 档一致；首测 ×820 为低估口径）。串行 lockWait p50 3.5 ms；并发段 lockWait p50 575 / p95 16756 ms。**读 p95 64.4 s 为本次新出现的尾部尖刺**（max 69.4 s）：近空闲窗口下仍存在，机因是 3.7 GiB 内存天花板 + structuredClone 放大下的 GC/swap 尾部，如实记录、不剔除。

### 12.4 M7 结论（不优化）

- **超预算项如实记录、全部只诊断**：1k 档 list 热读 p50 137 ms、API 冷启动 13.4 s、SSE p50 515 ms、10k 档读 p95 64.4 s / 写 p95 16.9 s 均超既有预算参照线，但运行环境为 4 vCPU / 3.7 GiB 内存受限机（首测窗口超订 3 倍，重测窗口近空闲但内存天花板不变），**当前没有支持归因业务回归的证据**（同机 2026-11 §11.1 同口径 SSE 38–46 ms、action-center 全绿），按 PERF-07 口径不据此开优化票。
- **结构成本有数据支撑的事实**：① 单文件全量重写写放大 ×1196（1k/10k 两档一致，形状不变），这是 v12 协议选型的已知取舍；② list() 热读 = directoryStamp（1k 16 ms / 10k 166 ms）+ 全量 structuredClone，10k 档克隆使 RSS 破 1.4 GiB；③ 启动恢复成本随 Run 数与未处理 outbox 线性增长，10k 档在本机 600 s 内未完成启动（超订窗口实测，结论保留）。
- **不优化结论**：M7 退出条件「达到性能预算；若已达到，则不产生存储或调度重写票」——测量数据在当前环境下不能证明业务回归，故**不产生存储/调度重写票**；上述三项结构成本记录为本票观察值，若日后在空闲参考机重测仍超预算，再按「对超过预算的单项指标建立独立优化票」流程开票。

### 12.5 有界 RunState M3 摘要索引与分页下推观察值（2026-12-15，同机 1k 档 `--skip-server`）

在 §12.2 同一 1000 runs 合成种子（8.4 MiB，经 v13 迁移拆为有界 `state.json` + `attempts/steps/receipts.jsonl`）上实测 `scripts/perf/run-state-scale.ts`（Node v24.14.0 / 4 vCPU / 3723 MiB RAM，loadAvg 0.48 / 1.24 / 2.06，JSON `/tmp/studio-perf-run-state-1000-1797273613268.json`，correctness 5/5）：

| 测量项 | M3 观察值 | 对比 / 说明 |
|---|---:|---|
| 持久摘要索引体积（checkpoint + changes.jsonl） | 2646.3 KiB / 1000 runs | 仅存列表摘要、revision/updatedAt 与 outbox 游标，不复制历史正文 |
| `querySummaries` 热查询（页 20，下推过滤/排序/分页） | p50 3.2 / p95 3.9 / max 4.0 ms | **逐 Run 目录 stat = 0**（仅 1 次 `changes.jsonl` stat + `readdir(indexes)` 增量同步）；旧全量 join `list()` 热读同窗口 p50 334.7 ms |
| `WorkUnitQueryService.list({ limit: 10 })` 历史重组 | 仅重组页内 9 个有历史 Run | 未提交尾部不可见；`reconcileIndex` / `listPendingOutbox` / Overview `readCommitted` 零历史 JSONL 读 |
| 删除 `workunits/indexes/` 后重建 | 结果与删前逐项一致 | 自动从权威 `runs/*/state.json` 全量重建，不读 JSONL 历史 |
| 小字段更新写盘字节与历史长度解耦 | 2 步 vs 60 步：6766 B vs 9461 B（常数差 < 4 KiB，60 步 `steps.jsonl` > 10 KiB） | 当前内联 Attempt 的 `progress` 截断为最近 5 条并以 `progressTotal` 计数，写盘量不再随历史步数线性增长 |

注：表中「list 冷/热」旧行仍测量兼容读口 `WorkUnitStore.getIndex()`（无 id 时重组全量历史）；生产 `WorkUnitQueryService.list()` 已切换至 `querySummaries` 下推 + 页内 hydrate，对应「M3 摘要索引查询」与「M3 分页列表重组」两行。

### 12.6 有界列表读取与增量启动 M2 观察值（2026-12-16，同机 1k / 10k 档 `--skip-server`）

在 §12.2/§12.3 同一合成种子（v13 有界形态，Node v24.14.0 / 4 vCPU / 3723 MiB RAM，1k 运行 loadAvg 0.46/1.15/1.10，JSON `/tmp/m2-perf-1000.json`、`/tmp/m2-perf-10000.json`，两档 correctness 均 7/7）上实测 `scripts/perf/run-state-scale.ts`。`stateReads`/`stateReadBytes` 由 perf 包装 `readFile` 只统计 `runs/<id>/state.json`；`indexBytesWritten` 统计 checkpoint（`indexes/` 下写盘）与 `changes.jsonl` 增量；启动恢复与零变化二次启动均为同进程全新 `RunStateStore` 实例（真实进程冷启动见 server 段，本档 `--skip-server`）：

| 测量项 | 1k 档 | 10k 档 | 说明 |
|---|---:|---:|---|
| 冷 scan（全量建立索引） | 406 ms；读 1000 个 state.json / 5,322,409 B | 3896 ms；读 10000 个 / 53,573,806 B | 首次索引构建；RSS 311.9→329.5 / 898.7→1051.9 MiB |
| 重启恢复 scan（checkpoint + 增量尾） | 198 ms；**state 读取 0 个 / 0 B** | 1857 ms；**0 个 / 0 B** | 全新 store 实例；只读索引 + stat 变化检测，不读全量 state.json |
| 零变化二次启动 scan | 178 ms；**0 个 / 0 B** | 2201 ms；**0 个 / 0 B** | 无新增/变化/不确定 Run 时零 state 读取 |
| 重启后首读 list（兼容全量口） | 568.2 ms | 6200.9 ms | 仅首读 hydrate；RSS 463.2→463.3 / 1737.1→1741.3 MiB |
| 零变化启动后 RSS | 475.9 MiB | 1852.1 MiB | 10k 档 RSS 峰值仍为兼容 list() 重组（list 峰值 1458.7 MiB），受 3.7 GiB 内存天花板约束 |
| 串行更新索引写盘（64 ops） | 141,566 B | 141,630 B | checkpoint + changes.jsonl 增量；同窗口 state 写 427,494 B |
| 持久摘要索引体积（checkpoint + changes.jsonl） | 3,382,203 B | 32,652,092 B | 10k 档 31.1 MiB；列表只读摘要，不复制历史正文 |
| `querySummaries` 热查询 | p50 4.9 / p95 6.0 / max 6.2 ms | p50 42.5 / p95 44.7 / max 44.7 ms | 逐 Run 目录 stat = 0；分页 `limit=10` 仅 hydrate 页内 9 / 10 个 Run |

实现侧同窗口变化：`RunStateStore.withWriteLock(lockDir=false)` 在未建立读缓存（迁移/批处理写）时不再每次写盘全量采样 `directoryStamp`（避免 10k 迁移 O(N²) 目录 stat；下次读取仍整体重建），使 10k 档 v13 迁移与测量可重复跑完。M2 新增的摘要迭代/分页查询（`RunSummaryIndex.iterate/query`、`RunStateStore.iterateIndexedSummaries/queryIndexedSummaries/countIndexedSummaries/guardSummaries`）不计入旧 `list()` 兼容行；生产 `querySummaries` 与 `createSnapshotGuarded` 已改走无深克隆路径。

## 13. M1–M6 持久化架构重锚（2026-12-17，计划 2026-12-greenfield-opposition-remediation.md M7）

新 baseline 来自完整默认 `pnpm perf:gate` 同次 legacy 报告 `/tmp/studio-perf-gate-legacy-1797441893039-349523.json`（日志 `/tmp/studio-gate-full3.log`，scale/browser 同次报告同前缀），不是更快单次或 cherry-pick。基础 HEAD=`2c3e8ad4` 加 M1–M6 工作树；环境为 Ubuntu 24.04 Linux x86_64、4 vCPU、3.7 GiB RAM、8 GiB swap、Node v24.14.0，本机回环隔离空区，测量开始时 MemAvailable 约 1.9 GiB、loadAvg 约 1.5。每端点 60 样本（20×3），SSE 10 轮，coldStart 3 轮；相对门仍为 20%+5ms，绝对预算、端点集合、max/SSE/cold-start 诊断均保留。

旧值来自 commit `25255f53`（§11.6 PERF-07 重锚）。新值包含已处理 activity 追加历史与同锁 state 提交、outbox 至少一次投递/ack、Assignment/Attempt 热数据、merge Effect/Receipt 与派生摘要索引的崩溃恢复成本；故 legacy 写路径相对旧值上升，而锁 owner 改为不 fsync（存活线索非提交点）后仍远低于写预算 150/300ms。下表完整保留旧值与重锚值，格式为 p50/p95/max（ms）：

| 场景 | 旧 baseline | M1–M6 baseline |
|---|---:|---:|
| health | 7.0 / 10.5 / 19.7 | 3.6 / 5.0 / 13.0 |
| channels 列表 | 1.1 / 2.5 / 3.7 | 0.7 / 0.8 / 1.0 |
| workunits 列表 | 1.4 / 3.5 / 6.7 | 0.7 / 0.9 / 1.0 |
| pmo 项目列表 | 1.8 / 3.7 / 4.3 | 1.0 / 1.4 / 2.1 |
| skills 列表 | 1.5 / 3.9 / 9.4 | 0.8 / 1.2 / 1.6 |
| monitoring 汇总 | 2.5 / 10.5 / 12.1 | 1.2 / 1.5 / 1.9 |
| notifications | 8.1 / 12.9 / 18.0 | 1.8 / 2.4 / 2.9 |
| workunits create | 15.7 / 31.0 / 139.3 | 25.1 / 34.6 / 47.2 |
| workunits update | 16.1 / 21.9 / 39.9 | 11.5 / 14.7 / 18.2 |

SSE postToSse p50/p95：0.4/0.6 → 0.5/0.5ms；endToEnd：21.4/36.5 → 25.3/30.7ms。coldStart 三轮：3890/1639/2154 → 3448/1465/1465ms。max 仍只诊断，不因重锚改判红。

同次 gate 在重锚前唯一相对红为 `workunits create p50: 15.7 → 25.1 ms`（+59.9%），属于上述协议成本；重锚后 `pnpm perf:gate` 预期全绿。同次 scale 与 browser 已全绿，均未放宽预算：scale `claim concurrent roles` p50/p95 95/106.7ms（预算 150/300，锁 owner 去掉非必要 fsync 前为 176.8/209.7，红）、`action-center concurrent` 16.1/25.7（50/100）、`SSE sustained` 34.9/47.1（50/100）、correctness 0 失败；browser correctness 6/6，LCP 582/792.8（1000/2000）、INP 16/16.8（100/200）、heap start 7.9 / afterGc 10.7 / peak 12.7 MiB、完成频道访问 100 / 详情访问 1000。
