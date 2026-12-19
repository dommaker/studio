# apps/api/src/cli — Studio CLI 入口与命令域

## 职责

`studio` 命令的入口/分发（studio-cli.ts）与各命令域实现。两类服务启动路径：

- `studio run web`（run-web.ts，#571）：npm 本地形态一体起服务总入口——API + 托管已构建 web dist + 首启检测块 + 端口动态顺延，前台进程 Ctrl-C 即停。
- `studio up`（server.ts）：服务器形态启动（systemd 托管场景），原样保留。

## 核心导出

- `studio-cli.ts`：入口/分发/帮助文本；`run web [--port <n>]` 与 `migrate` 动词；#613 隐藏 `knowledge-eval-worker` 仅作隔离子进程入口，不进入帮助文本。
- `migrate.ts`：M6 显式数据区升级入口；调用 `runMigrationsExplicitly()` 放开旧版本（v11/v12）→ 当前版本（v13），正常启动不自动解释旧版本；成功输出完成，MigrationError 保留备份/回滚指引并非零退出。
- `run-web.ts`：`studioRunWeb()`——启动链：ensureDataDirs/ensureDaemonSecrets → 端口解析 → 首启面板 → preflight（存储探针 + frontend dist）→ ensureDefaults → `await import('../index.js')`。数据区迁移钩子接入点（#572）在其 preflight 之前。
- `bootstrap.ts`：ensureDataDirs / ensureDaemonSecrets（env > .daemon/ 文件 > 生成落盘）/ probeStorageWritable；run web 与 up 共用。SEC-07 起 `.daemon` 恒 0700、密钥文件恒 0600，写后 `fchmod` 并修历史权限。
- `port-probe.ts`：probePortFree（net 模块探测，跨平台不走 lsof）/ resolvePort（默认 3001 起顺延上限 +100；显式 --port/PORT 占用即拒启）/ parsePortFlag / explicitPortFromEnv。
- `listen-host.ts`：resolveListenHost / isLoopbackHost（只解析监听地址，默认 127.0.0.1；组合安全判定归 `bootstrap/exposure-policy.ts`，消费方 server.ts/run-web.ts + bootstrap/config.ts）。
- `first-run-panel.ts`：buildFirstRunPanel()——Node 版本对 engines>=20、cli-scanner 全 provider 探测结果、数据根、实际监听地址；零 provider 只提示不阻断。
- `mcp-install.ts`（#566 P3）：`studio mcp install <agent> [--url] [--print] [--uninstall]`——把对外只读 MCP 入口（/api/v1/mcp/external/sse）幂等合入 agent 用户级配置（claude `~/.claude.json` / kimi `~/.kimi-code/mcp.json` / opencode `~/.config/opencode/opencode.json`，均只动 `studio` key、写前 .bak 备份、JSON 损坏拒写）；URL 缺省探测 3001 /mcp/health，不通报错提示 --url；codex 不支持 SSE 报错（Q2 不架 mcp-remote 桥）。
- `data.ts`：`studioHarnessCli` 是任意 harness 参数透传 shim；#658 起经 createRequire 解析本仓安装的 harness bin，再用 `spawn(process.execPath, [bin, ...args], { stdio: 'inherit' })` 异步等待，不经 npx/shell，也不用 execSync 冻结事件循环。#613 `studio knowledge eval [--force]` 只解析参数、调用离线 runner 并打印 JSON，失败成绩退出码为 1，不依赖 HTTP 服务；#775 `studio knowledge eval-candidates [--max-candidates N] [--token-budget N]` 严格校验正整数预算，调用独立候选生成入口，失败记录退出码为 1。
- `skill.ts` + `skill-validate.ts`（#568）：`studio skill validate/export/install` 流动三件套——纯本地文件操作（daemon 离线可用，与走 HTTP 的 `studio skill list` 分流于 studio-cli.ts `case 'skill'`）；validate 规则 = 布局 + frontmatter（name≠目录名为 error，description/triggers 缺为 warning）；export = 目录拷贝 + `PROVENANCE.json` 边车（contentHash 复用 `hashSkillDir`，脱敏不写绝对路径）；install 与内置正本同名硬拒绝（保护 seed hash 升级通道），冲突/no-op/--force 三态，不碰 `.builtin-hashes.json` 与 `skills-index.json`。

## 注意事项

- **npm 单包形态 = esbuild bundle**（`scripts/build-npm.mjs` → `dist-npm/`，根 package.json files 白名单 `bin/studio.mjs` + `dist-npm`）：workspace 包代码全部内嵌，npm 依赖保持 external（= 根 dependencies，metafile 校验内嵌零 node_modules）。`bin/studio.mjs` 显式 ESM 薄入口：bundle 存在则 import，否则 monorepo fallback 到 tsx 跑源。
- **两个 bundle 相对路径约定**：frontend dist = `<bundle>/../frontend/dist`；内置 skill 正本 = `<bundle>/../skills`（seed.ts defaultSourceDir 上溯一级约定）。改 dist-npm 布局三处要一起动。`app.ts registerRoutes()` 在 API 路由后托管 frontend dist，仅非 API 的 GET/HEAD 页面请求回退 SPA index，API 404 与 errorHandler 顺序不变。
- **真实产物门禁**：`scripts/__tests__/npm-artifact.e2e.test.ts` 执行 pack → 隔离全局安装 → CLI → run web → 首页/SPA/API 404/health/readyz/错误响应。Release 在 Node 20 与 22 运行，Node 22 发布通过验收的同一份 tarball；Web live e2e 同由 Release 以 `STUDIO_E2E_LIVE=1` 实际执行。**坑**：`npm pack --silent` 的 stdout 仍可能带 lifecycle 构建日志，调用方只取末行作为 tarball 文件名。
- **坑（esbuild 提升）**：index.ts 顶部的 `import 'dotenv/config'` 被 esbuild 提升到 bundle 顶层 → 任何 CLI 动词都会加载 **cwd 的 .env**；其中 PORT 对 `run web` 是显式语义（占用即拒启）。在含 PORT 的仓库目录下跑 `studio run web` 不带 --port 会被 .env 的 PORT 卡住。
- **apps/api 的 tsc dist 不能被 node 直跑**（tsconfig module ESNext 而包无 `type: module`，产物含 ESM import + 裸 require/__dirname）——npm 形态不走 tsc dist，`pnpm start`/`dev` 走 tsx；不要再给 tsc dist 加 bin 指向（apps/api bin 与不可工作的 `start: node dist/index.js` 均已移除）。
- **公开命令面只保留真实路由/行为**：`task`、`agent`、旧 `knowledge list/show/search`、空 `db`、误导性 `dev` 与请求已删除消息 actions 路由的 `approve/reject` 均已移除；knowledge CLI 的 `upsert/sync-status` 走内部路由，#613 `eval` 为独立离线能力。通用 API helper、admin token 和服务管理不受影响。
- CJS 遗迹：部分模块仍有 `require(...)` 惰性调用——bundle 靠 banner 的 createRequire 兜底，dev 靠 tsx；改 ESM 化时逐文件处理，别指望 tsc 产物直接跑。
- **checkPrerequisites 测试口径（#577）**：scanAllProviders 真机全量扫描成本随 provider 探测增长（#573 注册表扫描、#574 模型探测后复审环境实测 43-55s），`__tests__/server.test.ts` 已用 importOriginal 部分 mock 隔离——该文件任何用例不得再打真扫描/留集成级超时窗口；要真扫描覆盖请放 e2e。
- `studio up` 语义不动，但端口口径已随 #573 收口：启动前经 port-probe 解析（PORT 显式占用即拒启，缺省 3001 动态顺延上限 +100），ops preflight 的 lsof abort 与 index.ts 的 EADDRINUSE 3s 无限重试均已删除（后者归 bootstrap/listen-error.ts，listen 竞态撞占用 = 拒启；批次 F 自 utils/ 归位）。checkPrerequisites 的 agent CLI 检查同票对齐 provider 注册表扫描（不再硬编码 claude），缺失只警告不阻断。
- getAdminToken 的 login 响应解包随契约驱动批次 6/7 同步：token 在 `{ data }` 壳内（body.data.token）。
