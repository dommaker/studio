---
status: active
---

# FileStore 业务 persistence 垂直归域

> 来源：#697；前置：#681、#685。代码事实基线：`79daa6fbbc67dcdeccf2731168d41f9fbb97570c`。
> 调研正本：`.studio/research/2026-11-27-file-store-domain-types.md` 第 1–6 节；其中第 7–9 节的 domain 类型包方案已作废。
> 本票只交付本计划和五张实施票，不直接迁移生产代码。

## 1. 最终目标与边界

shared 的 FileStore/file-io 面最终只保留通用文件、锁、读穿缓存和 Docs 能力，不再持有业务实体、业务 store、业务 facade 或指向 API 业务域的依赖。Agent、Channel、WorkUnit、Requirement、Evolution 各自拥有 persistence 类型和 store，复杂持久化语义随域整体迁移。

硬约束：

- 不新增 domain 类型包，不以 shared 内拆 model 文件代替归域。
- 不建立 API 版总 FileStore，不公开 WorkUnit 或 Messages 的通用物理写口。
- 跨模块读取只走 provider-owned 窄读口；跨域业务动作走 caller-owned port + bootstrap adapter。
- 组合根只深引 `modules/*/persistence.ts` 等 persistence 叶文件，不引业务 barrel；persistence 不反引 service、barrel 或 `core/store`。
- 所有域共享同一 `FileStoreCore` 的物理 IO、锁和缓存；有内存状态的 store 按 core 单实例，不复制 `CachedFileIo`。
- REST/SSE/OpenAPI、contract zod schema、磁盘布局、历史文件格式和状态词表不变，不新增数据迁移或双写。
- 旧 shared TypeScript 业务面只在迁移期保留；Phase 4 全部删除，不留永久兼容壳。

## 2. 所有权与跨域接缝

| 域 | 最终拥有的 persistence |
|---|---|
| Requirements | `RequirementData/Status/Filter`、`formatRequirementId`、序号分配和 CRUD |
| Evolution | Proposal 全部 persistence 类型/filter、`formatEvolutionId`、序号分配和 CRUD |
| Agents | `AgentProfileData`、`RuntimeStateData`、共享 `agents/<id>/` namespace 的 CRUD 与目录回收 |
| Channels | `ChannelData`；`ChannelMessageData` 及 row/query/page/compaction/archive 类型；消息 tombstone、压实、分页、水位、冷热归档和 thaw |
| WorkUnit | Snapshot/Event、Assignment、Step、Mandate、Effect/Receipt 全部类型；事件溯源、CAS、projection、lease、replay/reconcile/recovery |

通用序号和目录 CRUD 算法可作为 API `core/persistence/` 私有 helper 复用；业务路径、过滤、formatter 和错误语义留在各域，不形成新的公共存储门面。

关键窄口：

- `WorkUnitArchiveAnchorReader`：Messages 每轮归档只读 `{ id, status, closedAt, updatedAt }` 锚点集合，不接触完整 WU store。
- `WorkUnitMessagePort`：WU reopen 只经 thaw 能力协作，best-effort 且失败不阻断状态迁移，不反向 import Channels。
- `WorkUnitSnapshotReader` / `WorkUnitObservationReader` / `WorkUnitEventLogReader`：分别服务普通读取、AgentLoop observation 和 Ops committed delta，不暴露物理路径或写能力。
- `WorkUnitLeasePort`：只提供语义化 lease refresh，保留 assignee/claimedAt/Assignment fencing，不公开物理 store。
- Channels message read provider：提供既有查询/delta/page 及 Ops source head；Ops 不再自行拼 `channels/<id>/messages.jsonl`。
- 域 store 和 repository 不进模块 barrel；跨域写仍走业务 service/语义命令，不开放 append/commit/mutate 等物理原语。

## 3. contract 分源与兼容不变量

contract 继续是独立 wire 正本，不反向 import API persistence：

- Phase 0 将 `AgentProfile`、`AgentInstance` 改为各自 zod schema 的 `z.infer`，删除对 shared persistence 的 alias/`MutualExtends`；schema 和导出名称不变。
- `knowledge.ts`、`harness.ts` 对 shared `/types` 的通用类型依赖保留，不误删 shared devDependency。
- Channel、WorkUnit、Requirement 保持独立 zod + API mapper；persistence `meta: string`、service `Date/object`、不同端点投影等有意差异不得用 alias 抹平。
- 不复活已删除的 `contract/evolution.ts`，不恢复 parity 双写层。
- API 域侧用 mapper 测试和必要的编译期形状断言保护共同字段，而非强求完整 persistence ↔ wire 同构。

全程不变：数据目录契约、锁内裸读、缓存结构克隆与精确失效、原子写、Docs 安全语义、历史 JSON/JSONL 读取、REST/SSE/OpenAPI 形状。

## 4. 阶段票与依赖

依赖严格为 Phase 0 → Phase 1 → Phase 2 → Phase 3 → Phase 4。每阶段独立验收；有后续依赖时按逆序回滚。

| 阶段 | 实施票 | 交付与回滚单位 |
|---|---|---|
| Phase 0 | #769 | 通用 file-io、contract 解依赖、ports、组合根 lint；单阶段 revert |
| Phase 1 | #770（blocked by #769） | Requirements → Evolution → Agents → Channel config；每域 commit，逆序回滚 |
| Phase 2 | #771（blocked by #770） | WorkUnit 整体迁移及读取方收口；整阶段 revert |
| Phase 3 | #772（blocked by #771） | Messages 整体迁移及只读 provider；整阶段 revert |
| Phase 4 | #773（blocked by #772） | 删除 shared 旧业务面和迁移壳；整阶段 revert，npm 发布不在回滚范围内 |

## 5. Phase 0：通用底座、ports 与门禁

### 范围

- 新增 Node-only `@dommaker/studio-shared/file-io`，公开 `FileStoreCore`、创建函数和通用 JSON/JSONL/readdir/Docs/lock 能力；包根和 `/web` 不新增此面。
- 新增通用默认 IO holder，保持按 env 根缓存、pin/reset 语义；旧 FileStore pin/reset 同步通用 holder，避免分裂实例。
- `studio-events`、`vps-workspace`、`sdd-legacy` 改用通用 IO；旧 FileStore 和默认持有器暂留。
- contract Agent 类型改由 schema 推型。
- Messages archive 先改依赖窄锚点 reader；WU reopen 先接 message thaw port，adapter 暂委托旧 FileStore。
- 为 Phase 1 非 owner 消费方建立 read/business ports 和 bootstrap adapters，先适配旧 FileStore。
- `core/store.ts` 建立按 core 缓存的组合位置；deep-import lint 只放行组合根到 persistence 叶文件，并禁止 persistence 反向上层。

### 非目标

不迁业务类型/store，不删旧导出，不改 wire/磁盘/锁/缓存，不建立 API 总 FileStore。

### AC 与验证

- 通用 IO 可独立构造；旧 FileStore facade 方法/value exports 不变，通用消费者不再引用旧业务 holder。
- Agent contract 不再依赖 shared persistence，schema 测试不变。
- reopen 只经 thaw port；archive 只经窄 reader，`closedAt ?? updatedAt`、活 WU/悬空/坏日期行为不变。
- 仅组合根 persistence 深引被放行；无业务 barrel 初始化环、无新增 cycle 豁免。

```bash
pnpm --filter @dommaker/studio-shared exec vitest run src/__tests__
pnpm --filter @dommaker/studio-contract exec vitest run src/__tests__/agent-profiles.test.ts
pnpm --filter @dommaker/studio-api exec vitest run src/core/__tests__ src/bootstrap/__tests__ src/modules/workunit/__tests__ src/__tests__/module-barrels.test.ts
pnpm exec eslint packages/studio-shared/src/file-store packages/studio-contract/src/agent-profiles.ts apps/api/src/core apps/api/src/bootstrap apps/api/src/modules/workunit scripts/eslint-rules
pnpm lint:cycles
pnpm typecheck
git diff --exit-code -- scripts/module-cycle-exemptions.mjs docs/architecture/data-directory-contract.md
```

回滚：Phase 1 未开始时单阶段 revert；无数据回滚。

## 6. Phase 1：四个普通域垂直归域

### 范围与顺序

1. **Requirements**：引入序号 helper，迁类型/filter/formatter/store，切内部及 Ops read adapter。
2. **Evolution**：复用序号 helper，迁 Proposal 全部类型/filter/formatter/store，切 generator/service/review adapter。
3. **Agents**：引入目录实体 helper，以单 AgentStore 同持 Profile/State，切 agents 和全部 profile/state ports/adapters。
4. **Channel config**：复用目录 helper，只迁 `ChannelData` 和 config store；Messages 留 Phase 3。

每域落 `persistence-types.ts`、`persistence.ts` 和 persistence 测试；`core/store.ts` 只装配 persistence 叶文件。shared 旧实现暂作迁移壳，不双写、不反 import API。

### 非目标

不迁 WU/Messages，不删 shared 兼容面，不补 `RequirementData.projectId`，不合并 wire，不从 barrel 导出 store，不重写业务 service/状态机。

### AC 与验证

- REQ/EP 并发序号唯一、index 恢复、padding、排序和 id/seq 不可变不变；两域文件枚举差异不变。
- Profile/Channel 删除目录、State 只删 `state.json` 且不误删 Profile、空目录回收和 sweep 幂等不变。
- API 生产代码不再调用四组旧 FileStore 方法，已迁类型 canonical 来源为所属域；跨域仍经 Phase 0 ports。
- 每域独立 commit，顺序固定；回滚按 Channel → Agents → Evolution → Requirements。

```bash
pnpm --filter @dommaker/studio-api exec vitest run src/modules/requirements/__tests__ src/modules/ops/__tests__/current-wu-context.test.ts src/core/__tests__
pnpm --filter @dommaker/studio-api exec vitest run src/modules/evolution/__tests__
pnpm --filter @dommaker/studio-api exec vitest run src/modules/agents/__tests__ src/modules/agent-loop/__tests__ src/modules/role-memory/__tests__ src/modules/triggers/__tests__ src/modules/channels/__tests__
pnpm --filter @dommaker/studio-api exec vitest run src/modules/channels/__tests__ src/modules/requirements/__tests__ src/modules/review-proposal/__tests__ src/modules/agent-auditor/__tests__ src/modules/knowledge/__tests__
pnpm --filter @dommaker/studio-shared exec vitest run src/__tests__
pnpm exec eslint apps/api/src/core apps/api/src/modules scripts/eslint-rules
pnpm lint:cycles
pnpm typecheck
git diff --exit-code -- scripts/module-cycle-exemptions.mjs docs/architecture/data-directory-contract.md
```

## 7. Phase 2：WorkUnit 整体归域

### 范围

- 迁移 21 个 WU 聚合/内部记录类型、`WorkUnitFilter`、事件/index/current projection、metadata repository、CAS、lease、replay/reconcile/recovery。
- 组合顺序为 `FileStoreCore → WorkUnitStore → WorkUnitArchiveAnchorReader → MessagesStore/其他域`，不得经 WorkUnit barrel 构造。
- WU 内部全部改用本域 store；AgentLoop、Ops、Requirements、PMO、Channels 及其余读取方改走 provider-owned reader/语义 port。
- metadata repository 的外部直接调用收口为语义命令；AgentLoop lease 改走 `WorkUnitLeasePort`。
- Messages 暂留 shared，只注入 structural 最小锚点 reader；WU reopen thaw port 本阶段接线，Phase 3 只换 adapter。
- 删除 shared WU 旧实现和公共面，不留 WU 兼容壳。

### 非目标

不迁 Messages，不改 contract/DTO/mapper/磁盘，不公开 WorkUnitStore、appendEvent、commit/mutate 或通用 metadata mutator，不顺带重构归约算法。

### AC 与验证

- CAS 冲突类型和失败零副作用不变；events → index → projection/head → manifest 写序及故障恢复不变。
- lease fencing/TTL/flush、replay/reconcile、撕裂尾行、tombstone、legacy 事件、Assignment/Step/Mandate/Effect 恢复不变。
- AgentLoop observation 的 version/single-flight/过滤/排序和 Ops committed offset/代际/半行/重建不变。
- archive 不依赖 WorkUnitStore/Snapshot；reopen 仅 closed→unassigned thaw，失败不阻断。
- bootstrap 在 consumer/warmup 前完成装配；shared 和 WorkUnit barrel 均无通用物理写口。

```bash
pnpm --filter @dommaker/studio-api exec vitest run src/modules/workunit/__tests__ src/core/__tests__ src/bootstrap/__tests__
pnpm --filter @dommaker/studio-api exec vitest run src/modules/agent-loop/__tests__ src/modules/ops/__tests__
pnpm --filter @dommaker/studio-api exec vitest run src/modules/requirements/__tests__ src/modules/pmo/__tests__ src/modules/channels/__tests__
pnpm --filter @dommaker/studio-api exec vitest run src/modules/knowledge/__tests__ src/modules/role-memory/__tests__ src/modules/agents/__tests__ src/modules/triggers/__tests__ src/modules/action-center/__tests__ src/modules/skills/__tests__ src/modules/agent-auditor/__tests__ src/modules/triage/__tests__ src/modules/discord/__tests__
pnpm --filter @dommaker/studio-shared exec vitest run src/__tests__
pnpm exec eslint apps/api/src packages/studio-shared/src
pnpm lint:cycles
pnpm typecheck
git diff --exit-code -- scripts/module-cycle-exemptions.mjs docs/architecture/data-directory-contract.md
```

建议按 characterization/ports、WU 内部与组合根、AgentLoop/Ops、其余读取方、Messages 接缝、删旧面分批提交；独立回滚单位为 Phase 2 整体。

## 8. Phase 3：Messages 整体归 Channels

### 范围

- 迁移 `ChannelMessageData` 及 row/query/page/compaction/archive 类型，和 append/tombstone、压实、hot-scan、delta、page、archive/thaw 全部实现与测试。
- 同一 core 只存在一个 ChannelMessageStore；`messageAppendCounts`、archive 配置和缓存不得复制。
- Channels service 和 WorkUnit、AgentLoop、MCP、action-center、warmup 等消费方改走域 service/ports。
- archive 只使用 Phase 2 锚点 reader；WU 只替换 thaw adapter。
- Channels 提供只读 provider，Ops 用 source head + delta，不再读物理路径。
- shared 旧 Messages 壳本阶段暂留用于整阶段回滚，但不承接生产调用；Phase 4 删除。

### 非目标

不公开 message store 物理写口，不改 wire/mapper/文件格式/归档策略，不合并 channels 与 discussion schema，不重写查询算法。

### AC 与验证

- 同 id 追加、首现定序、tombstone 不复活、createdAt 不变；锁、缓存和压实语义不变。
- closed/legacy/ghost/live/invalid-date 归档与 thaw 顺序、去重和崩溃残留语义不变。
- hot-scan、delta 半行/水位、page 锚点/冷热穿透/total 语义不变；归档消息只读不可见行为不变。
- per-core 单实例有直接测试；archive 不需 WU store；reopen 经 thaw port。
- Ops 无消息路径拼接，provider 不含写方法/路径；REST/SSE、AgentLoop、MCP、action-center、warmup 回归通过。

```bash
pnpm --filter @dommaker/studio-api exec vitest run src/modules/channels/__tests__ src/modules/workunit/__tests__ src/modules/agent-loop/__tests__ src/modules/ops/__tests__ src/modules/mcp/__tests__ src/modules/action-center/__tests__ src/bootstrap/__tests__/warmup.test.ts src/__tests__/module-barrels.test.ts
pnpm --filter @dommaker/studio-shared exec vitest run src/__tests__
pnpm exec eslint apps/api/src/modules/channels apps/api/src/modules/workunit apps/api/src/modules/agent-loop apps/api/src/modules/ops apps/api/src/modules/action-center apps/api/src/modules/mcp apps/api/src/bootstrap
pnpm lint:cycles
pnpm typecheck
git diff --exit-code -- docs/architecture/data-directory-contract.md packages/studio-contract/src scripts/module-cycle-exemptions.mjs
```

建议按新 persistence、消费方/ports、Ops provider 三批提交；独立回滚单位为 Phase 3 整体。

## 9. Phase 4：删除 shared 旧业务面与迁移壳

### 前置闸门

Phase 0–3 的 ownership 检查必须证明旧 shared 业务 import、FileStore 业务方法调用和临时 adapter 全部归零。若仍有调用方，回到对应阶段补迁，不在本阶段新增兼容层。

### 范围与最终面

- 删除旧 entities/workunit/messages 实现、`file-store-types.ts`、channels codec、metadata repository、迁移期 re-export/工厂/默认实例适配及只服务旧实现的测试。
- 清掉 shared 根、file-store facade、`/types` 中全部业务 persistence 类型、formatter、parser/error 和业务方法。
- 最终 FileStore 只保留通用 JSON/JSONL/readdir/lock 与 Docs 方法；`/types` 只保留 Resolution/Knowledge/harness 通用类型且运行时零导出；`/web` 不引入 Node/API。
- 保留通用 FileStore/file-io、锁、缓存、Docs、frontmatter 和通用 JSONL helper；eventBus/provider/config 等非 FileStore 能力不属于本票删除范围。
- 清理 API 组合根的 God-store 过渡适配，但不得换成 API 总 FileStore。

### AC 与验证

- 全仓调用清单、AST/type-aware ownership、文件不存在断言、编译期 `@ts-expect-error` 负例和全 workspace typecheck 共同证明旧面删除；不能只用 `rg` 或运行时 `Object.keys`。
- 最终 facade value export 白名单精确相等，通用 IO/Docs 安全测试、各域行为测试继续通过。
- shared 无业务实体/store/facade/API 依赖；无第二份 canonical 类型或重复有状态 store。
- `build:npm` 验证 CLI bundle；wire、数据契约、cycle 豁免零变化。

```bash
pnpm --filter @dommaker/studio-shared exec vitest run src/__tests__
pnpm --filter @dommaker/studio-api exec vitest run src/__tests__/module-barrels.test.ts src/modules/workunit/__tests__/dependency-direction.test.ts
pnpm typecheck
pnpm lint
pnpm --filter @dommaker/studio-shared build
pnpm build:npm
git diff --exit-code -- docs/architecture/data-directory-contract.md packages/studio-contract/src scripts/module-cycle-exemptions.mjs
```

**BREAKING CHANGE（`@dommaker/studio-shared`）**：本阶段有意删除 shared 根、file-store facade 和 `/types` 的业务 persistence 类型、业务 FileStore 方法及相关 runtime exports，不提供兼容 re-export。仓内零引用不证明仓外零消费者；升级后仓外直接引用会编译失败。业务类型归私有 API 域，不应指导消费者改 import 私有 API；需要旧公共类型的仓外消费者须保留旧版或自行维护类型。release note 按破坏性变更处理，本票不自行 bump、publish 或 deploy。

建议按最终面测试、删除实现/壳、breaking-change 文档三批提交；独立回滚单位为 Phase 4 全部提交，已发布 npm 不属于可回滚单位。

## 10. 完成定义

五张实施票均须为 `enhancement` + `ready-for-agent`，链接 #697，并用 GitHub native dependency 表达上述串行关系。#697 在计划链接和票间依赖核对后关闭；实际根因修复、行为验证和公共面删除分别由各阶段票跟踪，不以本规划票关闭冒充迁移完成。
