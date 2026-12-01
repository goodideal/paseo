# Quick Tools

Quick Tools 为 Paseo 提供一键快捷提示词、斜杠快捷指令、工作区信息与快捷操作浮窗，以及 `Local` / `WT` 工作区自动标签管理。

## 核心机制

### 1. 输入框快捷浮窗与草稿选择器

- 通过 `addComposerPill` 与 `client.paseo.agents.list({ subscribe: {} })` 为运行中的 Agent 会话挂载 `quick-tools` 浮窗按钮。
- 浮窗顶部展示工作区信息卡片，包括类型徽章（`Local` 或 `WT`，按亮/暗表面自适应 WCAG AA 对比度配色）、Git 分支名与目录路径，并提供路径复制、分支复制与手动同步标签按钮。
- 通过 `addComposerItem` 为草稿与新建工作区输入框注册 `quick-prompts-draft` 控件，基于 `Combobox` 与 `useComposer()` 搜索提示词、按需切换目标模型并填充输入框内容。

### 2. 全局、项目与上下文提示词解析

- 在 `<PASEO_HOME>/plugin-data/quick-tools/` 下使用原子 `0600` 写入持久化全局提示词（`quick-prompts.json`）与项目覆盖配置（`project-quick-prompts.json`），并自动兼容迁移历史 `quick-prompts` 路径数据。
- 按优先级解析生效提示词：当 Agent 空闲时从最近一条助手回复提取临时选项（严格二选一 `[y/n]` 与带明确提问锚点的编号/字母选项，自动排除代码块与总结报告），随后依次合并项目级与全局提示词。
- 支持 `fixed`、`rule`（关键词、正则、Agent 状态与 Profile 匹配）与 `ephemeral` 触发模式，支持在发送前切换 `targetModelId`（标准版优先使用 `useComposers` 的 `composer.setModel`，兼容修改版 Agent Handle 的 `setModel`），并将配置了 `shortcut` 的启用项注册为客户端斜杠指令（`addSlashCommand`）。

### 3. 工作区自动标签同步

- 监听 `workspace.create.after` 并提供 `quick_tools.workspace_labels.sync.request` RPC，为本地目录工作区自动打上 `Local` 标签、为 Git Worktree 工作区打上 `WT` 标签，并在类型变化时清理互斥标签。
- 从宿主机作用域设置（`defineSettings`，`id: "quick-tools"`）读取 `autoLabelWorkspaces`、`localLabelColor` 与 `worktreeLabelColor`。
- 在支持 `setLabel(..., { assigned, color })` 的修改版 Paseo 上同步自定义标签颜色；在标准版 Paseo 上自动忽略扩展参数，使用宿主默认色完成标签创建与绑定。

## 已知限制

- 携带 `targetModelId` 的提示词依赖标准版 `useComposers` 返回的 Composer 实例或修改版 Agent Handle `setModel`；若当前宿主环境二者均不可用，插件会弹出错误提示并中止发送，避免误用当前模型发送指令。
- 宿主侧工作区标签目录配色同步依赖支持 `color` 选项的 Paseo 宿主；标准版 Paseo 仍会在 Quick Tools 浮窗内渲染自定义颜色徽章，并在宿主侧以默认目录色创建和分配 `Local` / `WT` 标签。
