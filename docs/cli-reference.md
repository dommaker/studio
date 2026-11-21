# Studio CLI Reference

> 命令分发正本：`apps/api/src/cli/studio-cli.ts`。本页只列当前可用命令。

## 安装与启动

```bash
npm install -g @dommaker/studio
studio run web             # API + Web，默认 http://127.0.0.1:3001
studio run web --port 3010 # 显式端口；占用时拒绝启动
```

源码开发使用根目录的 `pnpm dev` 或 `pnpm dev:start`；`studio dev` 不再是命令。开发脚本使用 13001/13000 与独立的 `~/.studio-dev` 数据根。

## 服务管理

| 命令 | 说明 |
|------|------|
| `studio run web [--port <n>]` | 前台启动 API 与已构建 Web，npm 本地形态总入口 |
| `studio up [--config <path>]` | 启动服务器形态，执行存储与前端产物预检 |
| `studio stop` | 停止当前端口上的服务 |
| `studio restart` | 重启服务 |
| `studio status` | 检查服务健康、频道与本地 trajectory 事件 |
| `studio logs` | 查看服务日志 |

## 数据与通用 API

| 命令 | 说明 |
|------|------|
| `studio knowledge upsert --scope <scope> --title <title> (--content <text> \| --file <path>)` | 写入知识条目 |
| `studio knowledge sync-status` | 查看知识同步状态 |
| `studio channel list` | 通过通用 API helper 查询频道 |
| `studio env` | 查看环境缺口快照 |
| `studio mcp <tools\|health>` | 查询 MCP 工具或健康状态 |
| `studio mcp install <agent> [--url] [--print] [--uninstall]` | 安装或移除只读 MCP 配置 |
| `studio skill list` | 查询 skills |
| `studio skill validate <dir>` | 本地校验 skill 目录 |
| `studio skill export <name> [outDir] [--force]` | 本地导出 skill |
| `studio skill install <dir> [--force]` | 本地安装 skill |
| `studio harness <args>` | 调用 harness CLI |

旧 `knowledge list/show/search`、`task` 与 `agent` 命令已移除；知识检索的现行入口是 Web/API，CLI 仅保留有真实内部路由的 upsert 与 sync-status。

## 配置与工程

| 命令 | 说明 |
|------|------|
| `studio config list` | 查看配置（敏感值掩码） |
| `studio config set K=V` | 写入配置 |
| `studio config check` | 检查配置完整性 |
| `studio config path` | 显示配置文件路径 |
| `studio project add <path>` | 注册本地工程 |
| `studio project list` | 列出已注册工程 |
| `studio workon <name>` | 设置当前工程 |

## 开发辅助

| 命令 | 说明 |
|------|------|
| `studio build` | 执行 `pnpm build` |
| `studio test` | 运行快速 API 检查 |

## 常用环境变量

| 变量 | 缺省值 | 说明 |
|------|--------|------|
| `PORT` | `3001` | API/Web 监听端口 |
| `STUDIO_HOME` | `~/.studio` | Studio 数据根 |
| `STUDIO_DATA_DIR` | `~/.studio/data` | FileStore 数据目录 |
| `STUDIO_EVENTS_FILE` | `~/.studio/logs/studio-events.jsonl` | 统一事件文件 |
| `STUDIO_CONFIG_DIR` | — | 可选 `.env` 所在目录或文件路径 |

完整示例见根目录 `.env.example`。CLI 不再读取 `.daemon/session-token`；管理员工具使用的 token 获取链保持不变。
