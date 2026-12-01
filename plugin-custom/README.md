# Paseo Custom Plugins 兼容性与运行指南

本目录仅保留 2 个正交的本地定制插件，避免功能重叠与后台子进程开销（`team-collab` 已拆分为独立仓库 `git:CoDevAI-cc/paseo-team-collab`，`quick-tools` 已拆分为独立仓库 `git:CoDevAI-cc/paseo-quick-tools`）。将下列插件拆分为独立仓库时，遵循 [extract-custom-plugin](../.agents/skills/extract-custom-plugin/SKILL.md)。

## 插件清单与扩展点 (Active Custom Plugins)

| 插件目录 (`id`)      | 核心职责                                                | 核心扩展点 (Extension Points)                                                                                                                                                              | 说明                                                                                                                                                                 |
| :------------------- | :------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`agent-harness`**  | 复杂度阶梯模型路由、能力切片、工作区团队编排与阶段护栏  | `addWorkspacePanel`<br>`addFilePanel`<br>`addTimelineRenderer`<br>`addComposerPill`<br>`addSettingsScreen`<br>`addCommandCenterItem`<br>`addHook` (`workspace.*`, `worktree.*`, `agent.*`) | 按任务领域与复杂度路由模型和 `LAZY_TOOL_CONFIG` 切片，支持可视化团队编排与专家交接。详见 [README](agent-harness/README.md) · [使用指南](agent-harness/GUIDANCE.md)。 |
| **`gitea-workflow`** | Gitea Issue 自动接单、进程内 DAG 编排与双阶段审批工作台 | `addWorkspacePanel`<br>`addCommandCenterItem`<br>`addSettingsScreen`<br>内嵌 `workflow-engine` 运行时                                                                                      | 集成 DAG 调度与状态机至单进程内，提供统一工作台面板切换「DAG 工作流」与「审查卡片」。                                                                                |

## 开发与维护规则 (Development Rules)

1. **组件传递函数化包装 (Component Wrapping)**：插件导出给 Paseo 扩展槽的组件（`Component`）统一使用函数包裹（如 `(props) => <MyComponent {...props} />`），避免标准版客户端将 `React.memo` / `React.forwardRef` 误判为非组件。
2. **SDK 导入边界 (Compiler Whitelist)**：禁止在 `plugin-custom/*` 中直接导入 `@getpaseo/client`（编译器白名单不含该包，独立安装会失败）；服务端类型统一从 `@getpaseo/plugin/server` 推导（`PluginHookContext["paseo"]`）。
3. **移动端与运行时边界**：客户端代码仅使用 React Native 原语与 `theme.colors.*`，严禁导入 `server/`、Node 内置模块或依赖 `DOM` lib；服务端与共享契约保持纯正边界。
4. **热重载生效**：修改本地插件后运行 `npm run typecheck:custom-plugins` 与定向 `npm run lint`，再执行 `paseo plugin reload <id>`，禁止直接重启 `6767` 端口主 Daemon。
