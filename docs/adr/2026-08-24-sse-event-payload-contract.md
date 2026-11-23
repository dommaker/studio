# SSE 事件负载契约（2026-08-24）

> 来源：架构评审「studio 性能优化方向」候选 2 的 grilling 决策树（计划：docs/plans/2026-08-sse-event-payload-deepening.md），全树经所有者确认。
> 状态：**active**（2026-08-24 实施收尾，验证：vitest --changed 749 passed + tsc-gate 绿）。
> 落地回写（#665，2026-10-08）：D1/D2 的事件负载从「口径共识」落成「同源契约」——SSE 事件词表 +
> payload zod 判别联合落 `packages/studio-contract/src/sse-events.ts`（14 个收编事件 +
> loose 信封兜底词表外遗留），后端发射点类型同源（import type 契约 payload）+
> wire parity 测试锁定（apps/api events/__tests__/sse-payload-contract.test.ts），
> 前端本地事件类型声明清零（types/workunit.ts 删除，stores/组件改 import 契约）。
> 两个 wire 特例如实记录不改形状（D2 additive 纪律）：connection.established 裸帧
> （无信封无 event_type）、knowledge 桥 `payload` 键；workunit:removed 冒号命名如实入词表。

## 背景

SSE 事件曾长期处于「门铃」形态：负载只够通知「有事发生」，消费端无法就地更新，每条事件触发 REST 补拉——事件越多 REST 越多，事件总线的杠杆为负。根因不是缺某个字段，而是事件 interface 从未被当作状态同步 interface 设计。

## 决策

**D1 事件负载契约**：凡 SSE 事件必带两样——

1. **归属身份**：channelId 或对应聚合 id，消费端据此回答「这事件归谁」；
2. **就地更新所需的足量负载**：消费端据此回答「变了什么」，无需 REST 补拉。

新事件上线前过此检查；存量事件按此体检，不合格者排期补全。

**D2 演进方式一律 additive**：只加字段，不改现有字段语义。同一事件上挂着多个后端订阅者 + audit 落盘 + triggers，改形状 = 全部消费方同日切换，风险实打实、收益为零。

**#742 一次性窄例外（2026-11-23，#752 实施）**：仅删除 `channel.message_updated` 顶层重复的可选 `content` / `meta` / `workUnitId`，最终负载固定为 `{ channelId, messageId, message }`。前置事实是全量 `message` 已必填、仓内唯一语义消费者已只读 `message`，维护者确认无已知仓外消费者，且当日公开搜索未发现可确认消费者；不做 v2、双发或额外观察期，随下一 minor 发布并在 CHANGELOG 给出迁移映射，回滚为单提交 revert。此例外不得泛化为其他事件或后续变更可删字段；D2 对其余 SSE 演进仍是默认纪律。

**D3 事件不回放**：SSE 断线期间的 missed events 不做序号/校验机制；消费端在重连时对受影响面做一次性 REST refetch 打底对齐（对齐「对账扫描」词条哲学：一次性投递 + best-effort 断链修复）。

## 存量事件体检验收（本批）

- `workunit.status_changed`：已合规（17 字段全量快照）——问题在消费侧不读负载，本批修消费侧。
- `workunit.execution.step` / `stream`：补 `channelId`（归属身份缺失）。
- `requirement.created` / `updated`：接入 SSE 桥（原只发进程内 eventBus），负载 = `{ requirement }` 信封全量对象（id/seq/title/status/channelId/createdAt/createdBy 等全字段，与 REST get 同源）。
- `workunit:tokens` → `workunit.tokens`：写 jsonl 处顺带发 SSE（原只落盘不推送）。

## 已知待体检事件（延期，各建工单）

- ~~`channel.message_updated`：负载带消息本体。~~ ✅ 已体检（#311 生产侧 commit 6deefd83 + #315 消费端迁移，2026-08）：两发射点 additive 挂 `message` 全量本体，消费端以 `message` 为准就地更新。
- ~~`agent.instance.status_changed`：负载带摘要。~~ ✅ 已体检（#312，2026-08-24）：负载 additive 带 `currentWorkUnit` 快照 + `channelId` + `lastError/lastErrorAt`，发布面扩到 error；roster/ChannelRail 就地消费，30s 轮询退位纯兜底。
- ~~requirement.\* 消费端解析错位~~ ✅ #415（2026-09）：信封自桥接入起即 `{ requirement }` 全量，前端 `parseRequirementRef` 读顶层平铺字段从不匹配——事件被静默丢弃且补拉是死代码（两侧测试各测各的假设掩盖了错位）。修前端解信封就地 upsert 零补拉；notificationStore 接 onReconnect（D3 最后一个漏网消费面）。边界记录：atHuman 通知不持久化（后端唯一通知写入方 auditor），断线漏接的 SSE 条目 refetch 找不回，持久化另票。
- 前端共享 poll adapter（架构评审候选 8）：端点去重 + visibility 门禁 + SSE 健康联动。
