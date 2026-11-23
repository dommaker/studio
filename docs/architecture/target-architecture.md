# 目标架构：前后端分离 + 契约驱动

> 本文是 studio 代码结构的目标架构正本（怎么分层、边界在哪、硬规则是什么）。
> 来源：历史计划 `docs/plans/_archive/2026-09-arch-refactor.md`（2026-09-30 批准）。
> 数据区布局契约见 data-directory-contract.md；价值分层宪法见 docs/vision-2026.md——本文管代码结构，不管这两层。

## 分层总览

```
apps/web（React 19 + zustand）
    │  import 类型（编译期保证），禁手抄 API 响应类型
    ▼
packages/studio-contract  ← 契约唯一正本（zod schema）
    │  ├─ 推 TS 类型 → 前后端共用
    │  ├─ 后端 defineRoute 做运行时校验
    │  └─ OpenAPI 文档是它的派生物，不是正本
    ▼
apps/api（Express 5）
    bootstrap/      启动编排（按域一个文件，index.ts 只做装配）
    core/http.ts    defineRoute：契约校验 → handler → 统一 envelope → 统一错误映射
    core/store.ts   FileStore 唯一获取口
    modules/<域>/   每域三段式：index.ts（公共出口）/ routes.ts（HTTP 翻译）/ service.ts（业务）
```

## 契约（R1/R2：同一事实只写一份）

- 请求/响应/错误/分页的 schema 全部住在 `packages/studio-contract`，按域一个文件。
- 统一响应壳：成功 `{ data }`（分页 `{ data, pagination }`），失败 `{ error: { code, message } }`。禁止第三种形状。
- 后端路由一律走 `core/http.ts` 的 `defineRoute(schema, handler)`：入参 zod 校验、响应 envelope、错误码映射（消灭手写 `if (!x) return 400` 和 `msg.includes('not found')` 嗅探）。
- 前端 `api/*.ts` 的返回类型一律 `import type` 自 contract，禁止本地重新声明同形 interface。

## 模块边界（R3）

- 跨模块只允许 import 对方模块根 `index.ts` 导出的公共面；深路径 import 由 lint 拦截。
- routes.ts 只做 HTTP 翻译（校验 → service → envelope），业务逻辑在 service 层。
- 循环依赖显形、新增环即 CI 红：模块级依赖门 `pnpm lint:cycles`（scripts/check-module-cycles.mjs，prod 边上 SCC + 互耦对双层判定）接入 CI；存量环列豁免清单 scripts/module-cycle-exemptions.mjs（逐条带原因），清单外新增 / 清单腐化（stale）均 fail。跨模块深路径另由 barrel 边界（no-deep-module-import）约束。

## 存储边界（R4）

- `new FileStore()` 只允许出现在 `core/store.ts`；消费方经注入获取，禁止模块级单例。
- 模块不得绕过 FileStore 直接用 fs 读写数据区；数据区新子树先过 data-directory-contract.md 的变更纪律。

## 鉴权

- 鉴权姿态只在 route-registry 声明（open / auth / authNotGuest / admin / localhost 五档；读开放的 GET 走 open 无 middleware entry，生产 Lurk Wall 兜底），路由文件内不再自行挂 `requireAuth()`。粒度过细无法声明的单条例外（channels 附件 GET 的 `?token=` 前置、auth/mcp/executions 的混合面）在对应 entry 注释注明（P2-e 落地）。

## 性能预算

- 目标值与基线见 `docs/architecture/performance-baseline.md`；ship 前对比，回归 > 20% 需说明。
- 对比已脚本化（#673）：`pnpm perf:gate` 一条命令复现 baseline 同口径测量并对 `scripts/perf/baseline.json` 判定，回归 > 20%（含 5ms 绝对噪声地板）exit 1；CI 侧 `.github/workflows/perf-gate.yml` 每周定时 + 手动触发（不进日常 CI）。用法与基线重锚流程见 `scripts/perf/README.md`。

## 落地状态（2026-10-02，重构收官）

本文描述的目标架构已全部落地（历史计划 `docs/plans/_archive/2026-09-arch-refactor.md` §7 落地摘要）：

- **已固化 lint**：`local/no-deep-module-import`（跨模块深路径，error）、无参 `new FileStore()` 封禁（error）、`local/no-hand-copied-api-types`（前端手抄类型，error）。
- **已固化测试/探针**：route-registry 启动顺序断言 + 鉴权姿态探针（`apps/api/src/__tests__/route-registry-auth.probe.ts`）、模块 barrel 测试、contract 编译期类型互锚（`packages/studio-contract/src/type-assert.ts`，#685）与各域 schema 测试、OpenAPI 覆盖探针（下条）。迁移期曾以手写 interface + parity 测试互验 wire 漂移；该 parity 测试层（#685）已退役，不再是现行机制。
- **已固化脚本门**：模块级循环依赖门 `pnpm lint:cycles`（#666，scripts/check-module-cycles.mjs + 豁免清单 module-cycle-exemptions.mjs，CI fail-fast 步）。
- **OpenAPI 已复活**：`GET /api/docs` 由 contract zod schema 实时派生（转换层 `apps/api/src/openapi/convert.ts`，装配 `apps/api/src/openapi/`：路由栈发现 + defineRoute meta.response；ARCH-01 起手工 response-map 已删除），`GET /api/docs/ui` 为 Swagger CDN 页；协议面（discord/deploy 回调、SSE、MCP 消息面）不进文档，列 `x-studio-undocumented`。
- **性能**：重构前后对比见 performance-baseline.md §6（读 p95 全绿、零回归；冷启动改善 34%–78%，「端口可服务 < 10s」贴线未达——listen 仍在初始化链尾，两口径分离留作后续优化项。

## 深化状态（2026-10-07，Phase 1：strict 类型根基）

历史计划 `docs/plans/_archive/2026-10-arch-deepening.md`：

- **全仓 strict:true 落地**（根 + apps/api + apps/web + 7 包，含修复全部 ~60 个存量 strict 错误）——z.infer 退化根治，契约类型推导恢复完整效力（判别联合 narrowing、必填字段检测）。
- **typecheck 门禁扩到全部 9 个目标**（bin/tsc-gate.js PKGS + 根 typecheck script 补 studio-contract 等 5 个）。
- **根依赖收敛**：express 对齐 ^5.2.1（原 ^4 与 apps/api 漂移，npm 包形态会装错大版本）；补 zod 声明（原漏声明会被 esbuild 静默内嵌并触发 build-npm metafile 校验失败）。
