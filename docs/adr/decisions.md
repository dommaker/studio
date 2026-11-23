# 决策注册表

现行架构决策以 `docs/adr/` 内的独立 ADR 为准。本表只保留 2026-06 旧注册条的原始编号、首次入库回链与当前去向，不再把历史摘要标为 active/stable。

D-001 至 D-008 没有独立原始 ADR 文件；ID 链接指向首次入库的原始条目。已不存在的 `project_doc_freshness_design` 不再作为现行权威来源。

## 历史决策核对

| ID | 原始决策 | 日期 | 状态 | 当前正本与代码 | 核对结论 |
|---|----------|------|------|----------------|----------|
| [D-001](https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L18) | 内容归文件，聚合指标按需保留 Prisma | 2026-06-11 | superseded | [存储边界](../architecture/target-architecture.md#存储边界r4)、[getStore](../../apps/api/src/core/store.ts) | 文件化方向保留；Prisma 例外及其聚合理由均已失效。 |
| [D-002](https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L19) | SKILL.md 是 Skill 唯一真相源 | 2026-06-07 | historical | [SkillLoader](../../packages/studio-skill/src/loader.ts)、[SkillStore](../../apps/api/src/modules/skills/skill-store.ts) | 磁盘加载仍读 SKILL.md；元数据另由 SkillStore 管理，原“唯一真相源”仅作历史表述。 |
| [D-003](https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L20) | Agent 角色 10 个（含 DataAnalyst） | 2026-06-11 | superseded | [角色 preset ADR](2026-09-23-role-preset-surface.md)、[AgentProfileService](../../apps/api/src/modules/agents/agent-profile.service.ts) | 固定 10 角色与 DataAnalyst 配置已失效；角色由 profile/preset 动态创建。 |
| [D-004](https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L21) | Prisma KnowledgeEntry 删除，eval case 迁 KnowledgeStore | 2026-06-11 | historical | [EvalCaseStore](../../apps/api/src/modules/knowledge/producers/eval-case-store.ts) | 迁移已完成，eval case 由文件存储。 |
| [D-005](https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L22) | Prisma Skill 删除，内容迁 SKILL.md | 2026-06-11 | historical | [SkillStore](../../apps/api/src/modules/skills/skill-store.ts)、[SkillLoader](../../packages/studio-skill/src/loader.ts) | Prisma Skill/SkillProposal 已删除，文件存储与提案正本为现行实现。 |
| [D-006](https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L23) | Resolution 保留 Prisma（groupBy/_avg/count 聚合是刚需） | 2026-06-11 | superseded | [ResolutionService](../../apps/api/src/modules/knowledge/resolution.service.ts) | Resolution 当前经 FileStore 落 `resolution-*.md`，保留 Prisma 的决定已被取代。 |
| [D-007](https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L9) | 文档防腐烂：Skill + CLI + Agent event-driven | 2026-06-11 | superseded | [内容三分 ADR](2026-08-21-agent-docs-three-kinds.md)、[落点模型 ADR](2026-08-21-agent-docs-placement-model.md) | 文档归口由内容三分、落点模型与 sync-docs 机制替代，旧 event-driven 运行面已删除。 |
| [D-008](https://github.com/dommaker/studio/blob/1bd58635d4c1bbe4bece5869cec4b2118340289a/docs/adr/decisions.md#L10) | 文档防腐烂 V1：CI 检测 + Auditor 修复 + PR 需人 review | 2026-06-11 | superseded | [CI 漂移门](../../.github/workflows/ci.yml)、[内容三分 ADR](2026-08-21-agent-docs-three-kinds.md) | docs-freshness、Auditor 修复与 PR 人审链不再是现行机制；当前门禁为 CI sync/check 与能力清单 diff，原 V2 触发条件一并失效。 |

## 生命周期口径

- **historical**：迁移或旧机制已完成，条目只作历史导航；当前行为以链接的代码/模块文档为准。
- **superseded**：原决定已全部或部分被后续决策取代，必须在“当前正本与代码”列给出替代面。
- 新决策使用独立 ADR 文件并在文件头维护状态，不在本表另造 active/stable 第二正本。
