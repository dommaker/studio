# apps/api/src/modules/review-proposal

### 职责

人审提案卡生命周期唯一正本（#351，docs/adr/2026-08-25-review-proposal-lifecycle-module.md）：
「pending 提案 → 发审核卡到 #系统 → 人审 approve/reject → 墓碑终态」。提案存取（append-only
JSONL + 状态墓碑折叠）、发卡（含 #系统频道解析与 card-failed 降级落墓碑）、approve/reject、
状态查询全部收在本模块；业务方只做 adapter，注册配置对象
`{ kind, cardType, storeNamespace, dataDir, fileStore, renderCardContent, onApprove, onReject? }`。
状态词表唯一口径 = `pending | executed | rejected | failed | card-failed`（+ `stale`：#623 evolution
读侧归一保留原值，墓碑写路径不产生）。

### 核心导出

- `index.ts` — 模块公共出口 barrel（P2-c 立界：跨模块唯一合法 import 面，实际消费反推生成；深路径 import 由 eslint `local/no-deep-module-import` 拦截）
- `store.ts` -- `ReviewProposalStore<P>`：append-only JSONL 提案行 + 墓碑折叠（`ReviewProposalRecord<P>`；#360 起分组折叠走共享 `foldJsonlById`，「末个状态行 = 最新状态」语义留本模块 adapter）。状态词表 `pending | executed | rejected | failed | card-failed` + `stale`（#623：仅 evolution 自定义 store 读侧归一带出，墓碑写路径不产生）
- `card.ts` -- `postReviewProposalCard`：#系统 频道解析 + 发卡；失败静默 false 不抛。发卡出口缝（Phase 5 SCC 第一刀 #3，2026-10-16）：`ChannelCardPost`/`ChannelCardPoster` + `registerChannelCardPoster(fn|null)` 注册口，实现由 bootstrap/module-sinks.ts 装配期注入（channels 的 createCardMessage）；原动态 import 躲循环的临时招随之退役。#770 起 #系统 频道经 `core/channel-config-read-port` 解析，由 bootstrap 接 ChannelConfigStore。**未注册语义：抛错（被本文件 catch 收成 warn + false，与发卡失败同口径）**
- `registry.ts` -- adapter 注册表：`registerReviewProposalAdapter` / `getReviewProposalAdapter` / `listReviewProposalAdapters`（#591 审计聚合读面遍历用）/ `ApproveOutcome`（config.store 可选注入自定义存取——仅供存储形态例外域：#353 memory per-role draft.jsonl、#623 evolution EP-XXXX.json 单提案文件；缺省正本物化单文件）
- `jsonl-adapter.ts` -- `createJsonlReviewAdapter`：JSONL 存储路径 adapter 工厂（P2.2 收敛 agent-auditor #356 / knowledge #355 / skills #354 三家装配样板）——产出 register(deps?)/get()/submit() 三件套；deps 缺省 fileStore=getStore() / dataDir=studioDir()（register 时解析）；onApprove 第二参 ctx.fileStore = 注册时解析实例（auditor 建工单闭包语义）；空载荷早退是业务语义，留各域 submit 包装。存储形态例外域（#353/#623）不经本工厂
- `service.ts` -- 生命周期：`submitProposal`（建卡+card-failed 降级）/ `repostProposal`（#716：pending 直接认养，card-failed 重发成功后回 pending）/ `approveProposal` / `rejectProposal` / `getProposalStatus`
- `routes.ts` -- 通用端点 `/api/v1/review-proposals/:kind/:id/{approve,reject,status}`，kind 走注册表分发。契约驱动迁移（2026-10 批次 4/7）：defineRoute 化——approve executed `{ success:true, ...adapterData }` / skipped 200 `{ success:false, skipped }` / reject `{ success:true }` 原平铺进 `{ data }` 壳；status 的 success 标志退役 → `{ data: { status } }`；错误统一 `{ error: { code, message } }`（unknown-kind 404 / not-found|not-pending 400 / failed|aborted 500 状态码不变，message 保留 `proposal-not-pending:<status>` 机器串——前端 notPendingAs 按 message 分类）。契约正本 = `packages/studio-contract/src/review-proposals.ts`

### 依赖关系

**上游**: `@dommaker/studio-shared`（FileStore/logger）、`middleware/auth.js`、`core/store.js`（jsonl-adapter 工厂 deps 缺省解析 getStore()，register 时调用——静态 import 仅为函数引用，无 import 期实例捕获）。~~channels/channel-message.service.ts（发卡，动态 import）~~——无（Phase 5 #3 起发卡走装配注入的 ChannelCardPoster，见 card.ts）

**下游**: modules/distill（distill/GC 两 adapter，kind: distill/gc；存量约束审计 adapter 已随 #617 拆除）；role-memory（#353，kind: memory，自定义 store 落 per-role draft.jsonl，旧 promoted 读侧归一）；skills（#354，kind: skill，默认物化 skill-proposals.jsonl，onApprove 生成 SKILL.md）；knowledge（#355，kind: knowledge，默认物化 knowledge-proposals.jsonl，onApprove 逐条目 promote / onReject 逐条目 demote，bootstrap/knowledge.ts 显式注册（ARCH-06））；knowledge retrieval eval（#775，kind: knowledge-retrieval-eval，物化 retrieval-evals/proposals.jsonl，onApprove 复核内容版本并锁内合并 cases.json，onReject 缺省零考卷副作用，同一 bootstrap 显式注册）；agents/auditor（#356，kind: auditor，默认物化 auditor-proposals.jsonl，onApprove 建未指派 task 工单——自旧 channels/card-decision.service 搬入，卡片作者经 payload.author 透传保持 Auditor，auditor.service 模块加载即注册）；evolution（#623/#770，kind: evolution，EvolutionReviewProposalStore 显式包本域 EvolutionProposalStore 的 EP-XXXX.json 单提案文件读写——第二个存储形态例外，读侧归一 applied→executed / approved→pending 保 APPLY_FAILED 重试 / stale→stale，onApprove/onReject 调 EvolutionService.decide，EvolutionService 构造即注册，频道文本审核通道同票退役）

### 运行时约定

- **鉴权（P2-e 声明式统一）**：routes.ts 拆 open（status 只读，route-registry 挂 auth）/ write（approve/reject，挂 authNotGuest）双 router，路由内零鉴权挂载。
- adapter 在运行时装配时注册（如 distill-runtime `getDistillService`）；同 kind 重复注册后者生效。
- `ApproveOutcome` 四态：executed（落墓碑+data 透传）/ failed（落墓碑+500）/ pending+skipped（熔断不落墓碑，提案可重试）/ aborted（前置条件不可用，不落墓碑+500，装配修复后可重试）。
- 去重（pending 不重复发卡）归业务触发侧，正本只管生命周期一致。
- 中间态规矩（ADR 决策 8）：新提案类型必须走本正本，禁止再抄第 N+1 份。
