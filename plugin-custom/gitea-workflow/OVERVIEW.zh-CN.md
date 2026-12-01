# Gitea Workflow

Gitea Workflow 在 Paseo 内提供 Gitea Issue 到 PR 的自动化研发流水线，集成进程内 DAG 引擎、多源 Gitea 凭据发现、自动测试与代码审查质量门禁以及工作区审批工作台。

## 核心机制

### 1. Gitea 项目发现与多身份凭据解析

- 通过解析 Git `origin` 远端（`server/git-remote.ts`、`server/resolver.ts`）识别自建 Gitea 实例与 `owner/repo`，支持 HTTP/HTTPS、SSH 与 SCP 形态远端及 `ssh -G` 别名解析，自动跳过 `github.com` 与 `gitlab.com`。
- 按优先级从可选 `team-collab` 插件（存在 `paseo.plugins.invoke` 时）、本机 `tea` CLI 登录配置（`config.yml` 与 `tea login list -o json`）以及 `GITEA_TOKEN_<HOST>` / `GITEA_TOKEN` 环境变量解析 API Token 与提交身份。
- 支持全局默认身份、单项目身份覆盖与 Issue 指派人匹配（`preferIssueAssignee`），并在创建 Worktree 时写入对应的 Git 提交作者与 SSH 密钥配置。

### 2. Issue 轮询与进程内 DAG 工作流运行时

- `MultiProjectPoller` 定时扫描已授权 Git 项目中带就绪标签（默认 `agent-ready`）的 Issue，依据 `agent-auto` / `agent:auto` 或 `agent-plan` / `agent:plan` 路由至 `gitea.issue-to-pr`（0 卡点 `direct_pr`）或 `gitea.issue-to-pr.plan`（1 卡点 `grill_plan`）预设流水线。
- 在插件进程内运行 DAG 调度、步骤尝试、人工交互问答、审批门禁与产物存储（`server/embedded-workflow-runtime.ts`），状态落盘于 `<PASEO_HOME>/workflows/` 与 `<PASEO_HOME>/plugins/gitea-workflow/`，并按配置周期自动清理过期产物（默认 90 天）。
- 通过客户端初始化调用（`gitea.poller.bootstrap`）、插件 RPC 处理器与被动生命周期 Hook（`workspace.create.after`、`agent.create.after`）捕获 `context.paseo` 并启动后台轮询，不建立独立的 Daemon WebSocket 连接。

### 3. 质量门禁、智能体启动路由与审批工作台

- 通过 `resolveWorkflowAgentLaunch` 解析编码与只读审查智能体配置：当宿主支持 `paseo.plugins.invoke` 且接入 `agent-harness` 时按阶段与专家角色路由；否则探测 `paseo.providers.listModels` 默认模型或回落至 `<provider>/default`，不强行拼接本地私有网关模型别名。
- `gitea.quality_gate` 执行工作区静态校验与独立代码审查，未通过时自动恢复编码会话返修（最多 `maxAutomaticRepairCycles` 轮），全部通过后由 `gitea.deliver_pr` 创建正式 PR，超限则创建 `[WIP]` PR。
- 注册 **Gitea Workflow** 工作区面板（切换「DAG 工作流」与「审查卡片」）、`Open Gitea Workflow` Command Center 入口及宿主/项目配置界面（`id: "config"`、`scope: "host"`）。

## 已知限制

- 由于严格依赖 Paseo 处理器与生命周期 Hook 注入的 `context.paseo`，Daemon 纯无头重启且无任何客户端连接或工作区/智能体事件触发前，后台 Issue 轮询器不会主动冷启动。
- 跨插件联动能力（`agent-harness` 专家路由、`team-collab` 实时 RPC 名录同步与远程 `workflow.step.dispatch` 步骤委托）依赖宿主提供 `paseo.plugins.invoke`；在标准版 Paseo 上将自动停用 `agent-harness` 路由并回落至本机 `tea` 或环境变量凭据。
- 宿主机需具备 `git`（以及可选的 `tea` 与 `ocr`）CLI，分别用于仓库远端解析、`tea` 登录态读取及审查规则委托解析。
