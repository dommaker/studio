# Studio 现行文档索引

> 最后更新：2026-11-22
> 本索引只列当前有效的公共文档与模块入口。失效文档不作现行能力展示。

## 产品与架构

- [根 README](../README.md)：Node >= 20、npm 单包、FileStore、本机执行与开发入口。
- [vision-2026](vision-2026.md)：产品定位与架构宪法。
- [目标架构](architecture/target-architecture.md)：模块边界与契约正本。
- [数据目录契约](architecture/data-directory-contract.md)：`~/.studio` 布局与迁移纪律。
- [ADR 索引](adr/decisions.md)：历史决策记录；ADR 是永久导航件，不因运行面清理而删除。

## 使用与开发

- [CLI 参考](cli-reference.md)：当前真实可用的命令。
- [脚本说明](../scripts/README.md)：开发、构建、测试与现行性能门。
- [活跃计划](plans/README.md)：带 `status: active` 的计划；历史计划仅作历史参考。
- [能力清单](../CAPABILITIES.md)：自动维护的能力面。
- [AGENTS.md](../AGENTS.md)：治理约定与模块索引。
- 各源码目录的 `CONTEXT.md`：模块职责、导出与注意事项的权威入口。

## 规格与界面

- 现行冻结需求规格位于业务仓 `.studio/specs/`。
- `docs/sdd/` 仅保留仍有现行对应关系的 SDD；遗产 SDD 位于 `.studio/legacy-sdd/`，默认检索排除，可显式只读查阅。
- [UI 样式规范](specs/ui/style-guide.md)：当前唯一公共 UI 样式正本。

## 失效与废弃文档

失效文档统一移入 `docs/_archive/`。归档只供显式历史查阅，不进入本索引的能力清单、默认文档检索或 Agent 当前决策依据；引用时必须标明“历史参考”。归档规则见 `docs/_archive/README.md`。
