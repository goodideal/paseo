[English](./README.md) | [简体中文](./README.zh-CN.md)

# Quick Tools (`@paseo-plugin/quick-tools`)

Quick Tools 是面向 Paseo 的快捷效率插件，提供一键快捷提示词、斜杠快捷指令、工作区信息与快捷复制浮窗，以及 `Local` / `WT` 工作区自动标签管理。

## 核心能力

1. **输入框 Quick Tools 浮窗**：在运行中的 Agent 输入框注册 `Sparkles` 按钮，展示工作区类型徽章（`Local` / `WT`）、Git 分支名、工作目录路径、快捷复制与标签同步按钮，以及双列快捷提示词卡片。
2. **草稿与新建工作区选择器**：在草稿与新建工作区输入框挂载 `Combobox` 控件，支持搜索提示词、按需切换目标模型并一键填入内容。
3. **动态选项提取与规则匹配**：当 Agent 空闲时从最近一条助手回复提取二选一确认（`[y/n]`）或带明确提问锚点的编号/字母选项（自动过滤代码块与总结报告），同时支持关键词、正则、Agent 状态与 Profile 规则触发。
4. **全局与项目提示词管理**：数据持久化在 `<PASEO_HOME>/plugin-data/quick-tools/`，支持启停、排序、自定义图标与配色徽章、斜杠快捷指令以及带二次确认的重置默认。
5. **工作区自动打标**：通过 `workspace.create.after` 与同步 RPC 自动为本地工作区打上 `Local` 标签、为 Git Worktree 打上 `WT` 标签。

## 标准版 Paseo vs 修改版 Paseo 兼容性对照

| 能力项                                 | 标准版 Paseo（`>=0.17.3`）                                    | 修改版 Paseo（`custom-features`）                                       |
| :------------------------------------- | :------------------------------------------------------------ | :---------------------------------------------------------------------- |
| 快捷浮窗、草稿选择器、斜杠指令与设置页 | 原生支持                                                      | 原生支持                                                                |
| 动态选项提取与全局/项目提示词持久化    | 原生支持                                                      | 原生支持                                                                |
| 发送前切换 `targetModelId`             | 优先通过 `useComposers({ agentId })` 调用 `composer.setModel` | 支持 `composer.setModel`，并保留 Agent Handle `setModel` 降级           |
| `Local` / `WT` 工作区标签绑定          | 原生支持打标与互斥清理（宿主侧使用默认目录色）                | 原生支持 + 同步写入 `localLabelColor` / `worktreeLabelColor` 宿主目录色 |

## 前置要求与宿主机数据

- **Paseo 版本**：`>= 0.17.3`（见 `paseo-plugin.json`）
- **宿主机数据目录**：`<PASEO_HOME>/plugin-data/quick-tools/`（`quick-prompts.json` 与 `project-quick-prompts.json`，以 `0600` 权限原子写入，首次加载时自动迁移历史 `quick-prompts` 目录数据）。
- **外部 CLI 依赖**：无。插件零第三方运行时依赖。

> **信任边界提示**：Paseo 插件以受信任非沙箱方式运行。服务端代码运行在宿主机 Paseo Daemon 用户权限下，客户端代码运行在 Paseo App 进程内。

## 安装方式

仓库地址：`https://github.com/CoDevAI-cc/paseo-quick-tools`

### 1. 从 GitHub 直接安装

```bash
paseo plugin install git:CoDevAI-cc/paseo-quick-tools
```

指定分支或版本标签安装：

```bash
paseo plugin install git:CoDevAI-cc/paseo-quick-tools --ref main
```

### 2. 本地克隆安装（开发模式）

```bash
git clone https://github.com/CoDevAI-cc/paseo-quick-tools.git
cd paseo-quick-tools
npm install
npm run typecheck && npm test && npm run lint && npm run format:check
paseo plugin install /absolute/path/to/paseo-quick-tools
```

修改本地源码后可执行热重载：

```bash
paseo plugin reload quick-tools
```

### 3. 检查运行状态

确认 `~/.paseo/config.json` 已开启 `"pluginsEnabled": true`，随后执行：

```bash
paseo plugin ls
```

## 入口说明

- **插件设置页**：`Settings → Plugins → Quick Tools` — 控制 AI 选项提取开关、打开提示词管理弹窗、配置工作区自动打标与徽章配色，并手动触发全量标签同步。
- **命令中心**：`Configure Quick Tools`（`quick-tools-settings`）可直达插件设置页。
- **斜杠指令**：配置了 `shortcut` 且已启用的提示词会在 Agent 输入框自动注册 `/<shortcut>`。

## 许可证

[Apache-2.0](./LICENSE)
