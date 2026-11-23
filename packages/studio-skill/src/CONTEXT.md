# packages/studio-skill/src

### 职责

本目录是 Studio Skill 的核心模块，负责 Skill 的定义类型、从磁盘加载 Skill 定义（支持 frontmatter 解析和缓存）。为 Agent prompt 注入可加载的能力单元。内置 skill 库正本随包分发（`../skills/`，#223 起正本从数据区翻回仓库，`~/.studio/skills/` 降级为实例化副本），`seed.ts` 负责首启播种与 hash 升级。

### 核心导出

| 导出 | 文件 | 说明 |
| --- | --- | --- |
| `SkillDefinition` | `types.ts` | Skill 类型定义，包含 id、name、description、agentTypes、requires、tools、tier（#361 起透传 frontmatter，缺省 standard）、prompt |
| `LoadOptions` | `loader.ts` | `load()` 的参数接口：agentType、exclude |
| `SkillLoader` | `loader.ts` | 技能加载器类，支持全量/按名磁盘加载与内存缓存；TTL 只在 `load()` 时同步检查，`refresh()` 同步强制全量刷新 |
| `skillLoader` | `loader.ts` | `SkillLoader` 的单例实例 |
| `seedBuiltinSkills` | `seed.ts` | 内置 skill 同步：缺→拷贝、未改→覆盖升级、无台账且与正本一致→收养写台账（#225）、用户改过/无台账不一致→不动；best-effort 不 throw |
| `hashSkillDir` | `seed.ts` | skill 目录树内容 hash（sha256，排序相对路径+逐文件内容） |
| `builtinSkillsDir` | `seed.ts` | 内置 skill 正本目录解析（monorepo=包根 `skills/`；npm bundle=`<bundle>/../skills`），#568 install 同名硬拒绝的清单来源 |

### 依赖关系

上游：`@dommaker/studio-shared`（frontmatter 解析复用其 `parseFrontmatter`、`studioPath`）、Node 内置模块（`fs`、`path`、`os`、`crypto`、`url`）及同目录 `types.ts`（提供类型 `SkillDefinition`）。

下游（#750 按生产 import 重核）：
- `apps/api` 模块：`mcp/skill.tools.ts`（`getFullPrompt`）、`skills/skill-loader.ts` 与 `workunit/merge-on-review-pass.ts`（`loadSingle`）、bootstrap seed 钩
- `packages/studio-agent` 无生产 import；个别遗留测试 mock 不构成消费者

### 注意事项

- `SkillLoader.load()` 为同步方法，首次调用时扫描 `~/.studio/skills/<skillName>/SKILL.md` 目录；5 分钟 TTL 只在下一次 `load()` 时同步检查，没有定时器，`get()` / `getFullPrompt()` 不触发刷新。
- **生产缓存现状（#750，2026-11-23）**：仓内生产未调用 `load()` / `refresh()`，冷启动没有全量正文预热；`loadSingle()` 每次直接读盘并成功才覆盖 Map，MCP 的 `getFullPrompt()` 命中则无读盘。另知：手改、强制 install 或改为非 published 后，已缓存 Map 可无限期返回旧正文（未修）；实测与收敛边界见 `.studio/research/2026-11-23-skillloader-cache-on-demand.md`。
- 技能目录路径可通过环境变量 `SKILLS_DIR` 覆盖，便于测试隔离。
- Frontmatter 解析统一委托 `@dommaker/studio-shared` 的 `parseFrontmatter`（简易行正则，不依赖 YAML 库），本包仅做 `SkillFrontmatter` 类型适配。
- **磁盘加载唯一属主（#361，2026-08-27）**：`loadSingle(skillName)` 是 apps/api 侧按名加载 skill 的唯一入口——api skill-loader.ts 已删除自有的第三份 frontmatter 解析器与 loadSkillFromDisk，只留会话级缓存与 skill_used 事件发射；新增解析口径变更只改本包。
- `SkillLoader` 实例 `skillLoader` 是全局单例；构造传入 custom skills 时 `customSkillsProvided=true`，`load()` 不执行 TTL 自动刷新。
- seed 升级台账 = `<SKILLS_DIR>/.builtin-hashes.json`（name→内容 hash 中央文件，skill 目录与仓库逐字节一致）；seed 时机 = API 启动（`apps/api/src/index.ts`，有变更才重生成 MANIFEST）；仓库移除的 skill 本地留置转用户自有，用户删除的内置 skill 下次启动重建。
- **数据区 skill 回馈内置正本流程（#568，docs/plans/2026-09-skill-export-import.md §3.3）**：`studio skill export <name> <repo>/packages/studio-skill/skills/`（产物直指本仓 checkout）→ 人工审查（删 `PROVENANCE.json`、按需补 `description`/`triggers`、`status: published`）→ `studio skill validate packages/studio-skill/skills/<name>` 过检 → 提 PR 合并后随 npm 包分发，各机 seed 播种。反向 install 与内置同名被硬拒绝（保护 seed hash 升级通道）。
