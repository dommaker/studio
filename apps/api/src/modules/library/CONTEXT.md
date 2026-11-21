# apps/api/src/modules/library

### 职责

阅览室（#155 T5）：跨项目 `.studio/` 文档面的聚合只读层。缺省遍历全部有 `gitRepo` 的 PMO 项目，读各仓 `.studio/` 下的 `specs/`、`research/`、`CONTEXT.md` + 仓根 `docs/adr/`（ADR 例外：2026-08-21 落点模型裁决，原 `.studio/adr/` 废止，#305 适配；`?project=` 收窄单项目）；`legacy-sdd/<slug>/` 三层遗产 SDD 默认排除，只有 `includeArchived=true` 才进入列表/搜索，详情始终可按 id 只读直达。无写路径——文档随各仓演进，变更历史 = git 历史。

### 核心导出

| 导出 | 文件 | 说明 |
| --- | --- | --- |
| `libraryRoutes` | `library.routes.ts` | Express 路由，注册 `/api/v1/library` 下的 GET 列表（query: project/search/includeArchived）、GET /:id 详情端点（只读，无 PUT/POST/DELETE）。契约驱动迁移（2026-10 批次 4/7）：defineRoute 化——`{ success, data }` 壳的 success 标志退役 → `{ data }` 壳；错误统一 `{ error: { code, message } }`；契约正本 = `packages/studio-contract/src/library.ts` |
| `listLibraryDocs` | `library.service.ts` | 跨仓聚合文档列表（`{ projectId?, search?, includeArchived? }`），返回 `LibraryListItem[]`（id = `projectId:relPath`，projectId 为 PMO 项目真值）；legacy 默认排除 |
| `getLibraryDoc` | `library.service.ts` | 按 `projectId:relPath` 取详情；防路径穿越（resolve 后必须落在对应文档面根内：`.studio/` 根或仓根 `docs/adr/`）；legacy 文档带 requirement/design/task 三段 |

### 依赖关系

上游：
- `@dommaker/studio-shared`（`FileStore`（读穿 seam）、`logger`、`listLegacySddDocs`、`readLegacySddDoc`）
- `@dommaker/studio-shared/studio-dir`（`legacySddDir`）
- `apps/api/src/modules/pmo/project.service.ts`（PMO 项目清单，只取 `gitRepo` 非空）
- `express`（Router）

下游：
- `apps/api/src/route-registry.ts`（引入 `libraryRoutes` 并挂载至 `/api/v1/library` 路径）

### 注意事项

- 只读层：无任何写端点；文档变更走各仓 git，不走 API
- **#321 读路径已收进 FileStore 读穿 seam**：markdown 读走 `FileStore.readDocWithMtime`、目录列举走 `FileStore.readdir`（均为 mtime 校验的读穿缓存，ADR 2026-08-24-cache-seam-decision-rules 决策树第 1 问）；命中仅 stat 不重读内容，外部进程写入经 mtime 变化触发重读。模块内不得再引入裸 `fs` 读文档内容；对外部项目仓零写入（不落 `_index.md` 等索引文件）
- **SEC-04 symlink/TOCTOU 边界（2026-10-26）**：普通与 legacy 文档读取均由 FileStore 校验真实父目录并以最终文件 `O_NOFOLLOW` + 固定 fd 读取；缓存命中前也重新安全打开/fstat，已存在文件被替换为 symlink 或文档目录为 symlink 时按缺文档跳过，不返回越界内容。legacy 经 `readLegacyMarkdownDoc` 逐文档捕获 no-follow/权限异常：详情返回 null（路由 404），列表只跳过该 legacy，不再整仓跳过。合法 specs/research/ADR/CONTEXT/legacy 读取与零写入语义不变。
- benchmark（2026-08-25，dev 规模 P×D ≈ 2×114）：温缓存 list 无 search ≈ 7-10ms，温 search ≈ 13ms，远 < 100ms 阈值 → 聚合 memo 层判定 YAGNI；上量后复查流程挂 #334
- #334 生产复测（2026-09-07，生产真实数据 P×D = 2×134）：温缓存 list 无 search p50 ≈ 9ms / p95 ≈ 13ms（n=30）、温 search p50 ≈ 12ms、进程冷启动首次 ≈ 511ms，library 面文档字节 3.9MB（mdCache 驻留上界 ≈ 2x）→ 仍远 < 100ms 阈值，memo YAGNI 维持，#334 已关闭；下次复测触发 = 项目数/文档面上量。复测方法：生产 read-gate 挡匿名与 guest token（HTTP 直连 401），走 in-process 等价测量——studio-prod checkout 内 tsx 直调 `listLibraryDocs`（同代码同数据目录）
- title 兜底链：frontmatter title → 首个 H1 → 文件名；updatedAt 兜底链：frontmatter updatedAt → 文件 mtime
- 单仓读失败（目录不存在/权限）不炸整体，跳过并 `logger.warn`
- 前端 id 整段 `encodeURIComponent` 传入（含 `:` 与 `/`），路由侧 decode 后按首个冒号切分 projectId/relPath
- **2026-09-10：详情路由是通配（不是 `/:id`）**——生产/开发 nginx `proxy_pass` 带 URI（`/api/`）会先解码 `%2F`→`/` 再转发，id 以多段路径原形到达，单段 `/:id` 恒 404（症状 = 前端「文档未找到」）。通配后编码/解码两种到达形态都命中。Express 5（path-to-regexp v8）起通配写作 `GET /*splat`，`req.params.splat` 为已解码的段数组，`join('/')` 还原多段 id；**禁止再手动 `decodeURIComponent`**（双重解码 bug，已修）。契约驱动迁移（批次 4/7）保持该形态：splat 段数组不进 zod params 校验（zod params 是对象形状），query 照常
- adr 面 relPath = `docs/adr/<name>.md`（相对仓根），其余面相对 `.studio/`；KIND_DIRS 的 `root` 字段区分两类基座
