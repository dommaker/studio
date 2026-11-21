# Scripts 使用指南

## 开发环境

```bash
pnpm dev:start     # 启动 API（13001）与 Web（13000），数据根为 ~/.studio-dev
pnpm dev:stop      # 停止开发环境
pnpm dev:status    # 查看开发进程状态
pnpm dev:logs      # 查看开发日志
```

也可分别运行：

```bash
pnpm dev:api       # 只启动 API（tsx watch）
pnpm dev:web       # 只启动前端（vite）
pnpm dev           # 并行启动 workspace 开发命令
```

## 构建、测试与性能门

```bash
pnpm build         # 构建全部 workspace
pnpm build:npm     # 构建 npm 单包产物
pnpm typecheck     # 运行 tsc-gate
pnpm test          # 运行 Vitest
pnpm perf:gate     # 运行现行性能门
```

`scripts/perf/` 是性能基准与门禁的现行实现；`baseline.json` 和 `gate-thresholds.json` 由这些命令实际读取，不应作为旧文件清理。

## 其他入口

- `scripts/build-npm.mjs`：构建 `dist-npm/`。
- `scripts/gen-agents-md.mjs`：重建模块索引。
- `scripts/gen-required-dirs.mjs`：生成必需目录占位文件。
- `bin/tsc-gate.js`：源码开发回退与类型检查基础设施，保留。
