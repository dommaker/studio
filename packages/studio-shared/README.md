# @dommaker/studio-shared

跨 apps/packages 的共享层：FileStore（文件存储）、eventBus（事件总线）、provider 注册表（agent CLI 定义与 spawn 模板）、共享类型与工具。

## 入口

- `@dommaker/studio-shared`：通用入口（前端可引，无 fs/path/yaml 依赖）
- `@dommaker/studio-shared/web`：前端专用入口（纯逻辑/类型）
- `@dommaker/studio-shared/node`：Node-only 能力（loadConfigEnv 等运行时配置）
- `@dommaker/studio-shared/file-io`：Node-only 通用 JSON/JSONL/readdir/lock/Docs 与共享 `FileStoreCore`
- `@dommaker/studio-shared/types`：Resolution/Knowledge/harness 通用类型，运行时零导出

`FileStore` 只保留通用 JSON/JSONL/readdir/lock 与 Docs 方法。Agent、Channel、WorkUnit、Requirement、Evolution 的业务 persistence 类型和 store 均归 API 私有域，不在 shared 提供重复正本。

## BREAKING CHANGE

`@dommaker/studio-shared` 根入口、file-store facade 和 `/types` 已删除全部业务 persistence 类型、业务 FileStore 方法、channels codec、formatter 及旧默认实例适配，不提供兼容 re-export。仓外直接引用这些旧公共面的消费者升级后会编译失败；需要旧公共类型时应保留旧版或自行维护类型，不要改 import API 私有域。本次变更不自行 bump、publish 或 deploy。

模块细节见 `CONTEXT.md` 与 `src/CONTEXT.md`。

## 开发

```bash
# 运行测试
pnpm test

# 构建
pnpm build
```
