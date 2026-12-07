## Purpose

定义 `agent-harness` 插件在创建与打开 Agent 会话时的领域角色识别（Domain Role Detection）、动态能力容器环境变量注入（Capability Harness Injection）以及 Antigravity 冷备豁免的核心规范。

## Requirements

### Requirement: 领域角色识别与标签优先策略 (Domain Role Resolution)

系统 SHALL 支持根据 Agent 的 `labels.role`（或 `labels.profile`）以及任务标题/提示词文本识别所属领域角色（`ui` | `backend` | `pm` | `architect` | `qa` | `review` | `scout` | `general`）。显式标签优先级高于文本启发式匹配。

#### Scenario: 显式指定 role 标签时优先命中

- **WHEN** `labels` 包含 `{ role: "ui" }`（或 `"ui-specialist"`）
- **AND** 标题文本包含后端关键词如 `"修复 RPC 协议"`
- **THEN** `detectDomainRole` 返回角色为 `"ui"`，匹配规则为 `"label:role"`

#### Scenario: 无标签时根据 UI 与主题关键词自动识别前端专家

- **WHEN** `labels` 为空
- **AND** 提示词或标题包含 `"重构 QuickPrompts 弹窗组件的 Unistyles 样式与 hover 交互"` 或 `"检查本项目的 dark mode 存在的问题，以及优化方案"`
- **THEN** `detectDomainRole` 返回角色为 `"ui"`

#### Scenario: 无标签时根据后端/协议关键词自动识别系统专家

- **WHEN** `labels` 为空
- **AND** 提示词或标题包含 `"修复 daemon WebSocket RPC 协议兼容性与 sqlite 存储"`
- **THEN** `detectDomainRole` 返回角色为 `"backend"`

### Requirement: 会话打开阶段动态注入 Harness 环境变量 (Session Open Harness Env Injection)

系统 SHALL 在 `agent.open.before` 生命周期钩子中，根据识别出的领域角色向 `request.env` 注入 `PASEO_HARNESS_ROLE`、`PASEO_HARNESS_PROFILE` 以及对应的 `LAZY_TOOL_CONFIG` 切片路径，且不得修改 `request` 中除 `env`、`tools`、`mcpServers` 以外的任何字段。

#### Scenario: UI 专家会话打开时自动注入 UI 切片与画像路径

- **WHEN** `agent.open.before` 触发，且角色被识别为 `"ui"`
- **AND** `request.env` 中未预设 `LAZY_TOOL_CONFIG`
- **THEN** 返回的 `env.PASEO_HARNESS_ROLE` 为 `"ui"`
- **AND** `env.PASEO_HARNESS_PROFILE` 指向 `~/.agents/profiles/ui-specialist.json`
- **AND** `env.LAZY_TOOL_CONFIG` 指向 `~/.config/lazy-tool/profiles/ui.yaml`

#### Scenario: 保留调用方显式传入的 LAZY_TOOL_CONFIG

- **WHEN** `agent.open.before` 触发，且 `request.env.LAZY_TOOL_CONFIG` 已设置为 `"/custom/lazy.yaml"`
- **THEN** 返回的 `env.LAZY_TOOL_CONFIG` 保持为 `"/custom/lazy.yaml"` 不被覆盖

### Requirement: 显式角色标签在创建与打开阶段的消费隔离 (One-Shot Context Label Isolation)

系统 SHALL 在 `agent.create.before` 中根据显式 `labels.role` 同步路由对应模型档位，并在 `agent.open.before` 消费一次后立即清除同目录缓存，防止后续无标签 Agent 继承残留角色。

#### Scenario: 连续在同一目录创建带标签与无标签 Agent 时互不污染

- **WHEN** 第一个 Agent 携带 `labels: { role: "review" }` 创建并打开
- **AND** 第二个 Agent 在同一 `cwd` 下无标签创建（标题为 `"修复 daemon WebSocket RPC 协议兼容性"`）并打开
- **THEN** 第一个 Agent 挂载 `PASEO_HARNESS_ROLE="review"` 且模型路由至 `"pro"`（`deep` 档 + `thinking: "high"`）
- **AND** 第二个 Agent 挂载 `PASEO_HARNESS_ROLE="backend"`，不会残留第一个 Agent 的 `"review"` 角色

### Requirement: 单维度四档复杂度与预算阶梯 (`fast · standard · deep · max`) (4-Tier Complexity & Budget Ladder)

系统 SHALL 将模型路由收敛为单一复杂度/成本维度四档阶梯（`fast` · `standard` · `deep` · `max`），同时通过 `providerThinkingMappings` 为每档独立配置目标推理深度（`thinkingOptionId`）：

- `fast`（`0.2x`）：轻量检索、调度（`orchestrator`）、探针（`scout`）与 `chore:`/`docs:`/`style:` 类微调，默认配置 `lite` / `gemini-4-hydrogen` 等轻量模型；
- `standard`（`1x`）：日常主力开发档位（`ui`、`backend`、`qa`、`general` 及常规迭代默认档），默认配置 `flash` / `gemini-4-argon`；
- `deep`（`3x`）：自动意图路由最高上限，用于架构设计、产品规划（`pm`、`architect`）与代码审查（`review`）及手动重度编码；
- `max`（手动峰值）：保留给极难疑难故障与核心算法的手工峰值推理（如 `gemini-4-neon` / `plan` + `xhigh`）。

#### Scenario: 缺失 max 模型配置时自动回退至 deep + xhigh

- **WHEN** 自定义或三模型 Provider 仅配置 `fast`、`standard`、`deep` 而未显式配置 `max`
- **THEN** `resolveTierTarget(config, provider, "max")` 返回 `deep` 档模型并将 `thinkingOptionId` 提升为 `"xhigh"`

### Requirement: 复杂度档位与执行阶段的正交解耦 (`MatrixTier` vs `HarnessPhase`) (Orthogonal Tier/Phase Decoupling)

系统 MUST 将复杂度档位（`fast | standard | plan | review | max`）与执行阶段（`phase`: `design | exec | review`）正交解耦：原生只读 `plan` 模式仅由 `phase === "design"` 或只读角色且目标 Provider 启用原生 `plan` 模式决定（Antigravity 经实测不阻塞只读调研与 `ask_question` 时可启用）；`agent.create.before` 未锁定自定义模型时 MUST 同步对齐目标档位 `thinkingOptionId`；阶段切换通过三态账本保持 `desired` 与 `activeTurn` 隔离，手动切档由控制面同步刷新横幅并由 `HarnessPopover` 呈现锁定控制。

#### Scenario: Deep/Max 处于可写 exec 阶段时修改源码不触发自动降档

- **WHEN** 会话处于 `currentTier: "deep"`（或 `"max"`）且 `phase: "exec"`，并在同一回合内修改 `.ts` / `.tsx` 业务源码
- **THEN** `shouldEnforceNativePlanMode` 返回 `false`
- **AND** `evaluateTurnAfterTransition` 返回 `shouldDowngrade: false`，保持当前档位与 `exec` 阶段不变

#### Scenario: Turn 1 默认进入 standard 档时同步应用配置的 high 思考深度

- **WHEN** 新建 Antigravity 会话默认携带 `model: "gemini-4-hydrogen"`、`thinkingOptionId: "medium"`（未锁定自定义模型）
- **AND** 零延迟引擎判定本轮路由至 `standard` 档（配置映射为 `gemini-4-hydrogen` + `thinkingOptionId: "high"`）
- **THEN** `agent.create.before` 将会话 `thinkingOptionId` 对齐更新为 `"high"`，不再保留默认 `"medium"`

### Requirement: max 档严格手动触发边界 (Strict Manual-Only Governance for Max Tier)

系统 MUST 保证 `max` 档位仅由用户通过 `HarnessPopover` 手动点击切换或在创建会话时显式选用对应模型，严禁以下行为：

- 自动意图检测（`detectIntentRoute` / `detectMatrixTier`）与 L2 LLM 分类器（`classifyIntentWithLlm`）输出 `max` 档位（出现 `"max"` 时由 `coerceAutoRoutingTier` 钳位至 `"deep"`）；
- 任何内置专家默认绑定 `preferredTier: "max"`；
- 当用户主动选择 `max` 模型（如 `"gemini-4-neon"` 或 `"custom/plan"`）且启用 `overrideIfDefaultOnly` 时，`resolveMatrixModel` 判定为 `preserve_user_choice` 并保留用户选定模型。

#### Scenario: Popover 在 Max 档 active 时展示高配额消耗提示徽章

- **WHEN** `HarnessPopover` 展示 `currentTier === "max"` 的非旁路会话
- **THEN** Next Turn 状态卡片显示 `"Manual Max · High quota usage"` 提示标签

### Requirement: Antigravity 按模型粒度豁免与 Gemini 4 路由 (Antigravity Model-Level Bypass & Gemini 4 Routing)

系统 SHALL 支持按模型正则规则（`bypassModels`，默认 `["^gemini-pro-orchestrator"]`）对 Antigravity 原生 Orchestrator 会话进行全链路豁免，而对 Antigravity 其余单阶模型启用 `agent-harness` 编排路由与能力容器注入，并将 `antigravity` 默认映射至原生 Gemini 4 模型 ID 与配套 `thinkingOptionId`（`fast: "gemini-4-hydrogen"` + `"medium"`、`standard: "gemini-4-argon"` + `"high"`、`deep: "gemini-4-carbon"` + `"high"`、`max: "gemini-4-neon"` + `"xhigh"`，严禁路由至 `gemini-3*`）。

#### Scenario: Antigravity 使用 Orchestrator 模型时全链路跳过 Harness

- **WHEN** `provider` 为 `"antigravity"` 且 `currentModel` 匹配 `bypassModels`（如 `"gemini-pro-orchestrator"` 或 `"gemini-pro-orchestrator-neon"`）
- **THEN** `resolveMatrixModel` 返回原 `currentModel` 不变，`matchedRule` 为 `"bypass_orchestrator_model"`
- **AND** `agent.create.before` 写入旁路标记，后续 `agent.open.before` 与 `agent.turn.*` 跳过注入 `LAZY_TOOL_CONFIG`、不重写 `mcpServers` 且不执行跨轮模型降级

#### Scenario: Antigravity 使用非 Orchestrator 单阶模型时启用 Gemini 4 路由、Thinking 同步与切片

- **WHEN** `provider` 为 `"antigravity"` 且 `currentModel` 为 `"gemini-4-hydrogen"`（即使预填 `thinkingOptionId: "medium"`）或未显式指定
- **AND** 提示词为 `"你作为 CTO 设计一套完整架构方案"`（或携带 `labels: { role: "ui" }`）
- **THEN** `resolveMatrixModel` 与 `agent.create.before` 在规划意图下路由至 `"gemini-4-carbon"`（`tier: "deep"`, `thinkingOptionId: "high"`；或在 `labels.role="ui"` 时路由至 `standard` 档 `"gemini-4-argon"`、`thinkingOptionId: "high"` 并注入 `ui.yaml` 切片）
- **AND** 当 `currentModel` 为用户显式锁定的非默认或手动 `max` 模型（如 `"gemini-4-neon"`）且 `overrideIfDefaultOnly` 为 `true` 时，保留原模型不被改写

#### Scenario: 确认执行短语（含 ok, continue）与服务启停指令自动步降至 standard

- **WHEN** 非只读会话处于 `phase: "design"` 且 `planTurnCount >= 1`，用户发送 `"ok, continue"`、`"go"` 或 `"启动服务"`
- **AND** 本轮未触发 `harness_handoff` / `mcp_paseo_create_agent`（`paseo.create_agent`）派发子代理
- **THEN** `agent.turn.before` 自动步降至 `standard` 档（`phase: "exec"`）并追加 `harness-transition` 卡片

#### Scenario: Antigravity 经 mcp_paseo_create_agent 派生专家子代理时记录父会话交接卡片

- **WHEN** 父会话通过 `mcp_paseo_create_agent`（携带 `labels.role` 或 `paseo.harness-leaf: "1"`）创建子代理
- **THEN** `agent.create.after` 向父会话追加 `transitionKind: "specialist_handoff"` 时间线卡片，且 `inspectTurnTimeline` 将 `paseo.create_agent` / `mcp_paseo_create_agent` 识别为 `handoffInvoked: true`

### Requirement: 敏捷探针 (Scout) 角色与 Pi Canonical 模型 ID 路由 (Scout & Pi Routing)

系统 SHALL 支持将 `pi` Provider 映射至带 `headroom/` 前缀的四档规范模型 ID（`fast: "headroom/lite"`、`standard: "headroom/flash"`、`deep: "headroom/pro"`、`max: "headroom/plan"`），并识别 `scout` 角色加载对应探针画像（默认 `preferredTier: "fast"`）。

#### Scenario: 敏捷探针 (Scout) 角色与 Pi Canonical 模型 ID 路由

- **WHEN** `provider` 为 `"pi"` 且提示词包含 `"设计一套深模块架构方案"`
- **THEN** `resolveMatrixModel` 返回 `tier: "deep"`、`targetModel: "headroom/pro"`、`targetThinking: "high"`（自动附带 Pi Required 的 `headroom/` 前缀）
- **AND** 当标题或 `labels.role` 命中 `"scout"` 时，`detectDomainRole` 返回 `role: "scout"`，指向 `~/.agents/profiles/scout-specialist.json`

### Requirement: 专家角色与 Provider 模型映射可视化配置与 v5 迁移 (Streamlined Settings Matrix UI & v5 Migration)

系统 SHALL 在插件设置界面为四档（`Fast / Standard / Deep / Max`）提供简洁的单下拉模型选择（仅选择 `Custom Model ID...` 时按需展开自定义输入框）+ 推理深度（`Thinking`）下拉与 `Reset Provider Mappings` 一键恢复推荐配置操作、模型旁路正则配置、以及各专家角色（`specialists`）的 `preferredProvider`、`preferredTier`、`modelOverride`、`lazyToolSlice` 控件；在配置版本 `SETTINGS_SCHEMA_VERSION = 5` 下自动执行 `v1–v4 -> v5` 迁移，通过 `normalizeTierAlias`（`lite->fast`, `flash->standard`, `plan|review->deep`）升级未改动的内置映射同时保留用户自定义模型与自定义档位，并在 Composer Popover 单行展示 `Fast | Standard | Deep | Max` 切换按钮、活跃交接专家与原生 Orchestrator 状态。

#### Scenario: 设置界面修改 Antigravity 档位模型与 Thinking、按需展示 Custom 输入并支持重置默认值

- **WHEN** 用户在 `HarnessSettingsScreen` 修改 `Standard Model` 为 `"gemini-4-neon"`、修改 `Standard Thinking` 为 `"xhigh"`，或在 `Fast Model` 选择 `"Custom Model ID..."` 并最终点击 `Reset Provider Mappings`
- **THEN** `Standard Model`/`Standard Thinking` 即时持久化至 `providerMappings` 与 `providerThinkingMappings`
- **AND** `Fast Custom Model ID` 输入框仅在选定 `"__custom__"` 或存在目录外自定义模型时显示；点击 `Reset defaults` 恢复对应客户端推荐的四档模型与 Thinking 映射

#### Scenario: 从 v4 配置升级至 v5 时保留用户自定义模型与自定义档位

- **WHEN** `agentHarnessSettings.migrate` 接收到含自定义 `claude` 映射及自定义档位（如 `"ultra"`）和未改动 `codex` v4 默认映射的 v4 配置
- **THEN** `claude` 自定义模型被映射到对应规范档位且 `"ultra"` 档位保留，未改动的 `codex` 映射与内置专家 `preferredTier` 自动升级至四档默认值，同时补全 `providerThinkingMappings`

#### Scenario: Popover 动态展示交接专家与原生 Orchestrator 状态

- **WHEN** `HarnessPopover` 挂载于使用 `gemini-pro-orchestrator` 且无 `agentHarness` 元数据的会话时
- **THEN** 顶部徽章显示 `"NATIVE ORCHESTRATOR"`，单行展示 `Fast | Standard | Deep | Max` 四个锁定按钮
- **AND** Specialist Handoff 区域按 `handoffPriority` 动态渲染 `enabled && handoffEnabled` 的专家卡片

### Requirement: Daemon Agent Profiles 真实模型同步与磁盘隔离 (Accurate Profile Sync & Isolation)

系统 SHALL 在同步 Paseo 原生 `agentProfiles` 时经由 `modelOverride` 或 `providerMappings` 解析真实可执行模型 ID 与 `thinkingOptionId`，并将图标转换为 kebab-case、按角色去重就地更新既有配置；同时 `general` 专家 MUST 使用独立的 `general.json` 磁盘画像，不得覆盖 `architect.json`。

#### Scenario: 同步 Daemon Agent Profiles 时解析真实模型、Thinking 并避免重复

- **WHEN** 调用 `syncDaemonAgentProfiles` 同步包含 `pi`（`scout`, `fast`）、`antigravity`（`ui`, `standard`）与既有的 `profile_ui_specialist`（`notes` 含 `role: ui |`）在内的专家列表
- **THEN** `pi` 专家解析出 `"headroom/lite"`（`thinkingOptionId: "low"`），`antigravity` `ui` 专家解析出 `"gemini-4-argon"`（`thinkingOptionId: "high"`），`CheckCircle` 图标转为 `"check-circle"`
- **AND** 复用既有 `profile_ui_specialist` 的 `id` 就地更新，不生成额外的 `harness-ui` 重复条目

### Requirement: 工作区 agent-team.json 动态 N 角色装载与绑定保留 (Workspace Dynamic Team & Bindings)

系统 SHALL 从当前 `cwd`（或 Git Worktree 对应主检出目录）的 `.agents/agent-team.json` 动态装载当前仓库启用的 N 个角色作为生效专家列表（替换全局默认 8 角色），支持通过可选 `bindings` 指定各角色的 `provider`、`tier`、`model`、`modeId` 与 `lazyToolSlice`，且 `agent-team apply`/`set` SHALL 保留既有 `bindings`。

#### Scenario: 从工作区清单与 Worktree 主仓回溯加载动态角色

- **WHEN** `cwd` 位于包含 `.agents/agent-team.json`（含 5 个角色及 `bindings`）的仓库或其缺失本地清单的 Git Worktree
- **THEN** 生效配置 `specialists` 精确包含该 5 个角色，并标记 `agentTeam.projectSlug` 与 `agentTeam.roles`
- **AND** `be-developer` 继承 `bindings["be-developer"]` 指定的客户端与档位，未绑定角色默认继承调用方客户端并依据目录元数据分配默认档位

#### Scenario: 仓库不存在 agent-team.json 时回退至全局专家矩阵

- **WHEN** `cwd` 及其 Git 主检出目录均不存在 `.agents/agent-team.json`
- **THEN** 生效配置沿用插件设置中的内置/自定义全局 `specialists` 且 `agentTeam` 为空

### Requirement: Antigravity 协同模式环境变量避让与轻量桥接提示 (Federation Mode Avoidance & Bridge)

系统 MUST 仅在当前检出目录实际存在 `.agents/plugins/team-*/mcp_config.json` 且运行非 Orchestrator 的单阶 `antigravity` 会话时，跳过 `LAZY_TOOL_CONFIG` 注入与 `mcpServers` 过滤，并为根会话注入 3 行 `[Agent Harness — Federation Bridge]` 引导。

#### Scenario: 本地存在 team 插件时 Antigravity 单阶会话保留本地 MCP 切片

- **WHEN** `provider` 为 `"antigravity"`、非 `bypassModels`，且当前检出目录物理存在 `.agents/plugins/team-demo/mcp_config.json`
- **THEN** `agent.open.before` 不覆盖 `env.LAZY_TOOL_CONFIG` 且保留原 `mcpServers`
- **AND** 根会话 `systemPrompt` 注入精简 3 行 `[Agent Harness — Federation Bridge]` 而非完整 `[Capability Harness Active Profile]`

#### Scenario: 当前检出目录尚未编译对应客户端本地产物时保留 Paseo 切片

- **WHEN** 当前检出目录（含独立 Git Worktree）未生成当前会话 `provider` 对应的 `agent-team` 本地编译产物
- **THEN** `agent.open.before` 按专家配置正常注入 `env.LAZY_TOOL_CONFIG`

### Requirement: 跨客户端角色正文注入、只读锁定与叶子防套娃 (Role Prompt Injection, Read-Only & Leaf Guard)

系统 SHALL 在跨客户端派生 `agent-team` 专家时提取对应 `<role>.md` 正文（剥离 YAML Frontmatter 并展开模板占位符）注入 `systemPrompt`，对 `readonly: true` 角色强制施加只读护栏与兼容原生 `plan` 模式，并为 `harness_handoff` 派生的子会话注入 `PASEO_HARNESS_LEAF=1` 隐藏递归交接工具。

#### Scenario: 派生只读后端审查角色时锁定 plan 模式并隐藏 harness_handoff

- **WHEN** 父会话通过 `harness_handoff` 派发 `targetRole: "be-reviewer"`（`readonly: true`，绑定 `"claude"`）
- **THEN** 子会话创建时获注入 `be-reviewer.md` 正文与只读禁写约束，`modeId` 设为 `"plan"`，标签包含 `paseo.harness-leaf: "1"`
- **AND** 子会话执行 `agent.open.before` 时 `env.PASEO_HARNESS_LEAF` 为 `"1"` 且 `tools` 不包含 `harness_handoff`

### Requirement: HarnessPopover 动态 N 角色滚动呈现 (Workspace-Scoped Scrollable Popover)

`HarnessPopover` SHALL 通过 `harnessEffectiveConfigRpc` 按工作区 `cwd` 获取实时专家列表，在滚动网格中完整渲染启用的 N 个角色，并清晰标识只读（`RO`）与绑定目标（`provider · tier/model`）。

#### Scenario: Popover 动态渲染工作区 5 个专家及 RO 标记

- **WHEN** `HarnessPopover` 挂载于配置了 5 个 `agent-team` 角色的工作区会话
- **THEN** 面板渲染全部 5 个角色卡片，其中只读角色展示 `RO` 标记且副标题展示其绑定的客户端与档位

### Requirement: 多端本地联邦产物探测与通用避让桥接 (Multi-Target Local Federation Detection & Bridge)

系统 SHALL 在工作区活跃检出目录（`checkoutRoot`，不回溯 Worktree 主仓）物理探测已编译的 `agent-team` 多端原生目标（`localFederatedTargets`：`antigravity`、`.claude/agents/`、`opencode` `.opencode/agents/`、`codex` `.codex/agents/`），并在会话 `provider` 命中当前检出目录 `localFederatedTargets` 且非 `bypassModels` 时统一启用 Federation Mode（跳过 `LAZY_TOOL_CONFIG` 注入与 `mcpServers` 过滤，并为根会话注入精简 `[Agent Harness — Federation Bridge]` 引导）。

#### Scenario: Claude 或 Codex 会话命中本地多端编译产物时启用 Federation 避让

- **WHEN** 当前检出目录物理存在带有 `generated_by: agent-team:` 指纹的 `.claude/agents/*.md`（或 `.codex/agents/*.toml`）
- **AND** 会话 `provider` 为 `"claude"`（或 `"codex"`）且非 `isLeaf`
- **THEN** `loadWorkspaceAgentTeam` 在 `summary.localFederatedTargets` 中包含对应目标客户端
- **AND** `agent.open.before` 跳过覆盖 `env.LAZY_TOOL_CONFIG` 与 `mcpServers`，并向根会话注入精简 `[Agent Harness — Federation Bridge]`

#### Scenario: Worktree 尚未编译该客户端本地产物时保留 Paseo 全局切片

- **WHEN** 仅 Git 主仓存在 `.claude/agents/*.md` 而当前 Worktree 的 `.claude/agents/` 不存在，且会话运行在 `"claude"`
- **THEN** 当前 Worktree 的 `localFederatedTargets` 不包含 `"claude"`
- **AND** `agent.open.before` 按专家配置正常注入 `env.LAZY_TOOL_CONFIG` 与标准 `[Capability Harness Active Profile]`

### Requirement: 工作区 Agent Team 可视化编辑器与多端同步编译 (Workspace Team Visual Editor & Sync Synthesis)

系统 SHALL 在 `agent-harness` 插件注册工作区面板 `agent-team-panel`、`.agents/agent-team.json` 专属 `FilePanel` 及工作区 `Command Center` 入口（不在工作区顶栏新增常驻按钮），并在全局 `HarnessSettingsScreen` 提供工作区选择与跳转入口；保存变更时服务端 SHALL 通过 `agent_harness.team.*` RPC 对当前工作区 `checkoutRoot` 原子写入 `.agents/agent-team.json`（含逐角色 `bindings`）并同步调用 `synthesizer` 编译启用目标（无宿主机编译器时降级为纯 JSON 写入并提示告警），成功后即时刷新 `HarnessPopover` 专家列表且不中断运行中会话。

#### Scenario: Worktree 继承主仓清单时显式提示并仅在当前 Worktree 物化编译

- **WHEN** 关联 Git Worktree 的活跃 `checkoutRoot` 缺失 `.agents/agent-team.json` 而 `mainRepoRoot` 存在该清单
- **THEN** `agent_harness.team.inspect.request` 返回 `manifestState: "inherited_from_main"`
- **AND** 用户在面板修改 `bindings` 或点击保存编译后，仅写入 `<checkoutRoot>/.agents/agent-team.json` 与该 Worktree 本地目标产物，`mainRepoRoot` 保持未修改

#### Scenario: 编辑器按需启用角色自动勾选依赖并保留手动裁剪与未保存草稿

- **WHEN** 用户在编辑器新启用 `be-developer` 或 `data-pg-redis`
- **THEN** 界面自动勾选声明的 `requires_mcp` / `requires_guards` 并展示联动提示
- **AND** 若用户随后手动取消某项依赖，保存按表单最终勾选落盘；若编译返回错误，面板内联展示错误且保持 `tab.setModified(true)` 不清空草稿

### Requirement: 已注册工作区团队 RPC 隔离与互斥保护 (Registered-Workspace AuthZ & Per-Checkout Mutex)

所有工作区团队读写、探测、体检与清理 RPC MUST 仅操作根据已注册 `workspaceId` 解析得到的真实工作区路径（拒绝未知 `workspaceId`），并以 `checkoutRoot` 为粒度串行化并发变更操作；执行 `clean` 操作 MUST 经确认并在默认情况下仅清理受管生成产物而保留 `.agents/agent-team.json`。

#### Scenario: 拒绝未注册 workspaceId 并串行化同一检出目录并发保存

- **WHEN** 客户端传入未在 Paseo 注册的 `workspaceId` 请求 `team.save` 或 `team.clean`
- **THEN** RPC 拒绝请求并抛出明确错误，不访问或修改磁盘文件系统
- **AND** 对同一工作区的并发 `team.save` 请求按检出目录互斥串行执行，避免 `.agents/agent-team.json` 与生成目录竞争损坏

### Requirement: 内置审查专家默认绑定 Antigravity 与 ocr delegate 规则门禁 (Antigravity + OCR Delegate Review Gate & Schema Migration)

系统 SHALL 将内置 `review` 专家角色（`Reviewer & Security Audit Gate`）的默认 `preferredProvider` 设为 `"antigravity"`，`primarySkills` 注入 `["code-review", "open-code-review-delegate", "gitea"]`，`qualityGates` 设为 `["dual-axis-semantic-review", "open-code-review-delegate-gate"]`，并在 `phase=exec` 与 `phase=review` 阶段规则中指示采用宿主审查代理配合 LLM-Free `ocr delegate`（`ocr delegate preview` + `ocr delegate rule`）取代独立外部 LLM `ocr review`；同时当插件配置版本低于 `v4` 时，系统 SHALL 自动将内置 `review` 专家的遗留 `"claude"` / `"claude-code"` Provider、`"security-review"` 技能、`"open-code-review-cli-gate"` 门禁及遗留 `phaseRules` 平滑迁移至 `v4` 契约。

#### Scenario: 跨客户端交接 review 角色时默认路由至 Antigravity 审查模型并挂载委托门禁技能

- **WHEN** 父会话（如运行在 `"claude"`）调用 `harness_handoff` 且 `targetRole` 为 `"review"`（未覆盖内置 `review` 配置）
- **THEN** 新建子会话的 `provider/model` 路由至 `"antigravity/gemini-4-carbon"`（`targetTier: "deep"`, `thinkingOptionId: "high"`）
- **AND** 系统提示词中的 `Primary Skills` 包含 `"open-code-review-delegate"`，且 `phase=review` 规则明确使用 `ocr delegate preview` 与 `ocr delegate rule`

#### Scenario: 从 v3 旧版配置自动升级内置 review 专家与阶段规则至 v4

- **WHEN** 加载 `fromVersion < 4` 的持久化配置，其中内置 `review` 专家的 `preferredProvider` 为 `"claude"`（或 `"claude-code"`）、`primarySkills` 含 `"security-review"`、`qualityGates` 含 `"open-code-review-cli-gate"`
- **THEN** `agentHarnessSettings.migrate` 将 `review.preferredProvider` 升级为 `"antigravity"`，将技能与门禁替换为 `"open-code-review-delegate"` 与 `"open-code-review-delegate-gate"`，并将未自定义修改的 `phaseRules.exec` 与 `phaseRules.review` 同步更新为 `agy + ocr delegate` 规则

### Requirement: 运行时外部模型切换与遗留档位自动校准 (Runtime External Model Sync & Legacy Tier Reconciliation)

系统 SHALL 在轮次前与回合结束钩子中读取会话运行时快照模型及 `thinkingOptionId`，当用户通过 Paseo 原生选择器切换模型、运行时思考深度漂移或恢复遗留档位名（`flash | deep | lite`）会话时，同步校准 `desired` 与 `lastBilled` 状态；快照模型不可用时 MUST 保持原账本不变；检测到外部原生模型切换时 SHALL 授予 `user_epoch` 租约并开启新周期防止首轮被误覆盖。

#### Scenario: 用户在原生选择器将模型从 gemini-4-neon 切换为 gemini-4-hydrogen 后自动校准为 fast 档

- **WHEN** 会话元数据记录 `currentModel: "gemini-4-neon"`、`currentTier: "flash"`、`userModelLocked: true`，且运行时快照模型变更为 `"gemini-4-hydrogen"`（`thinkingOptionId: "high"`）
- **THEN** `agent.turn.before` 与 `agent.turn.after` 将 `currentTier` 与 `lastBilledTier` 同步更新为 `"fast"`、`currentModel` 与 `lastBilledModel` 更新为 `"gemini-4-hydrogen"`、`currentThinking` 与 `lastBilledThinking` 更新为 `"high"`
- **AND** `userModelLocked` 重置为 `false`，`tierMatchedRule` 记录为 `"runtime_sync:external_model_change"`

#### Scenario: 用户通过 Paseo 原生选择器切换模型后同步校准并获得首轮租约保护

- **WHEN** 会话原处于 `standard`（`gemini-4-hydrogen`），用户通过 Paseo 原生选择器切换至 `gemini-4-neon`（`xhigh`）后立即发送 `"继续"`
- **THEN** 系统在轮次前校准 `desired` 为 `plan`/`design`，授予 `user_epoch` 租约并将周期已完成轮次归零
- **AND** `"继续"` 不会在首轮触发误降档

### Requirement: 专家提示词 Skills Root 回退、内置 MCP 保护与 v6 迁移 (Skills Root Fallback, Built-in MCP Preservation & v6 Migration)

系统 SHALL 在 `buildSystemPromptBanner` 中当 `specialist.skillsRoot` 与 `defaultSkillsRoot` 不一致时显式标注 fallback `defaultSkillsRoot` 路径；`resolveSessionMcpServers` SHALL 保留内置 `"paseo"` MCP 键不被 `allowedMcpServers` 误过滤（除非显式列入 `excludedMcpServers`）；在配置版本 `SETTINGS_SCHEMA_VERSION = 6` 下，`agentHarnessSettings.migrate` SHALL 对未自定义的 `ui`/`general` 内置切片、`fullstackUiPattern`、`execAction` 与 `affirmativeConfirmWords` 执行 `v5 -> v6` 无损升级并保留用户自定义配置。

#### Scenario: v5 配置升级至 v6 时刷新未自定义的 UI 暗黑模式正则与 MCP 列表并保留自定义项

- **WHEN** 加载 `fromVersion = 5` 的配置，其中 `ui` 专家保持 v5 默认 `matchPatterns` 与 `allowedMcpServers`、`general` 保持 v5 默认 `allowedMcpServers`，或存在自定义 `affirmativeConfirmWords`
- **THEN** `agentHarnessSettings.migrate` 升级未自定义的 `ui`/`general` 字段至 v6 默认值，同时完整保留用户自定义的 `affirmativeConfirmWords` 与专家覆写项

### Requirement: 共享工作树并发可写交接互斥与上下文注入 (Concurrent Writable Handoff Guard & Parent Context Injection)

系统 MUST 在父会话处于 `status === "running"` 时保护共享工作树：服务端 `harnessHandoffRpc` 与客户端 `HarnessPopover` SHALL 禁用并拒绝派发非只读可写专家，仅放行只读专家（`readonly: true` 或 `review`）；未提供 `summaryOverride` 时，服务端 SHALL 自动注入父会话任务标题与最近时间线摘要及共享工作区暂存约束（`[Parent Session Context]`）；同时在 `supportsNativePaseoTools=false` 的 Antigravity 非叶子会话中，系统 SHALL 注入使用 `mcp_paseo_create_agent` 派生专家子代理的规范指引。

#### Scenario: 父会话运行中时阻止可写专家派发并放行只读 review 专家与上下文注入

- **WHEN** 父会话处于 `status === "running"`，用户或客户端调用 `agent_harness.specialist.handoff.request`
- **THEN** 派发可写专家（如 `qa`、`ui`）被拒绝并抛出明确错误，且 `HarnessPopover` 将可写专家卡片置为禁用态
- **AND** 派发只读 `review` 专家正常放行；当未传入 `summaryOverride` 时，子会话提示词自动附带 `[Parent Session Context]`（含 `Parent Task`、最近时间线摘要及禁止盲目 `git add -A` 约束）

### Requirement: 无人值守工作流契约 (`paseo.workflow.unattended`) 与 `review` 阶段只读 Shell 自动放行 (Unattended Workflow Contract & Review Read-Only Shell Auto-Approval)

系统 SHALL 支持通过 `paseo.workflow.unattended: "1"`、`paseo.workflow.phase` 与 `paseo.workflow.tier` 标签识别无人值守工作流步骤会话：

- 在 `phase === "design"` 且非 `review` 阶段下，不将 `config.modeId` 强制覆写为原生只读 `"plan"` 模式（保留工作流引擎传入的无人值守执行模式以允许写入规格文档与提交 Git），注入非交互式 `[Phase: Unattended Workflow Design & Spec]` 阶段规则（禁止调用交互式 `ExitPlanMode` 与派生子代理），并在 Antigravity 会话中抑制 `mcp_paseo_create_agent` 交接提示；
- 支持识别 `agent-team` 角色后缀（`-reviewer` / `-auditor` 映射至 `phase: "review"`，`-pm` / `-architect` 映射至 `phase: "design"`）以及显式 `paseo.workflow.phase`（`design | exec | review`）与 `paseo.workflow.tier`（如 `chore:` 任务指定 `"fast"` 档优先于专家默认档位），并将 `initialMetadata.roleLockedByLabel` 置为 `true`；
- 在 `plan-shell-policy.ts` 中放行只读 `ocr` 命令（无参、`--version`/`-V`/`--help`/`-h`、`ocr delegate preview`、`ocr delegate rule`，拒绝 `ocr review`/`ocr init`），严禁未闭合引号、引号外换行符（`\n`/`\r`）、子壳/进程替换（`(` / `)`）及读写重定向（`<>`、`>`、`>>`、`&>`），并在 `agent.permission.before` 中将只读 Shell 自动审批守卫扩展覆盖至 `meta.phase === "review"` 与 `meta.currentTier === "review"`。

#### Scenario: 无人值守工作流 design 阶段保留可写 modeId 并注入非交互式规格规则

- **WHEN** 创建携带 `labels: { "paseo.workflow.unattended": "1" }` 且处于 `phase === "design"` 的会话（如 `spec` 或 `plan` 阶段，传入 `modeId: "bypassPermissions"`）
- **THEN** `agent.create.before` 保留 `config.modeId: "bypassPermissions"` 不强制改为 `"plan"`，且 `metadata.agentHarness.roleLockedByLabel` 为 `true`
- **AND** `systemPrompt` 注入 `[Phase: Unattended Workflow Design & Spec]` 规则且不包含 `mcp_paseo_create_agent` 递归派生提示

#### Scenario: review 阶段自动审批只读 ocr delegate preview/rule 命令并拦截 ocr review

- **WHEN** 处于 `phase === "review"`（或 `currentTier === "review"`）的会话触发 `agent.permission.before` 请求执行 `ocr delegate preview --format json` 或 `/Users/jerry/.local/bin/ocr delegate rule --format json a.ts`
- **THEN** `isReadOnlyShellCommand` 判定为 `true` 并自动调用 `respondToPermission` 放行（`behavior: "allow"`）
- **AND** 当请求执行 `ocr review`、`ocr init` 或含写重定向命令时，`isReadOnlyShellCommand` 返回 `false`，不予自动放行

### Requirement: 全 Provider 无前缀技能归一化与 v7 配置迁移 (Prefix-Free Primary Skills Normalization & v7 Schema Migration)

系统 SHALL 将所有内置专家角色（`BUILTIN_SPECIALISTS`）的 `primarySkills` 统一为安装于 `~/.agents/skills` 的无前缀技能名（`codebase-design`、`domain-modeling`、`tdd`、`diagnosing-bugs`、`code-review`、`grilling`、`pr`、`prototype`、`scaffold-exercises`），并通过纯函数 `normalizePrimarySkills` 在所有 Provider（Claude、Codex、OpenCode、Pi、Antigravity）的系统提示词横幅、仓库覆写合并及磁盘画像（`~/.agents/profiles/*.json`）序列化中统一执行归一化：将遗留 `"superpowers:dispatching-parallel-agents"` 映射为 `"codebase-design"`、将 `"superpowers:verification-before-completion"` 映射为 `"tdd"` 与 `"diagnosing-bugs"`、剔除其余 `"superpowers:*"` 项并剥离 `"mattpocock-skills:"` 命名空间前缀；同时在配置版本 `SETTINGS_SCHEMA_VERSION = 7` 下，`agentHarnessSettings.migrate` SHALL 自动将未修改 `primarySkills` 的内置专家升级至 v7 技能列表，并对用户自定义技能列表执行无损归一化。

#### Scenario: 从 v6 配置升级至 v7 时升级未改动内置专家技能并归一化用户自定义技能

- **WHEN** `agentHarnessSettings.migrate` 加载 `fromVersion = 6` 的配置，其中部分内置专家保留 v6 默认 `primarySkills`，另一部分专家或自定义专家包含用户自定义技能与遗留 `"superpowers:*"` / `"mattpocock-skills:*"` 条目
- **THEN** 未改动内置专家的 `primarySkills` 升级至完整 v7 默认列表（如 `ui` 与 `backend` 获得 `"diagnosing-bugs"`、`"pr"`，`qa` 与 `general` 获得 `"tdd"`、`"diagnosing-bugs"`）
- **AND** 用户自定义专家保留自定义技能项，同时自动完成 `"superpowers:*"` 映射/剔除与 `"mattpocock-skills:"` 前缀剥离
- **AND** `buildSystemPromptBanner` 对 Claude、Codex、Antigravity 等所有 Provider 输出的 `Primary Skills` 均不包含任何 `"superpowers:"` 或 `"mattpocock-skills:"` 前缀

### Requirement: 角色独立切片拆分、统一技能根路径、路由纠偏与 v8 无损迁移 (Role Lazy-Slice Split, Unified Skills Root, Routing Refinements & v8 Migration)

系统 SHALL 彻底解除内置专家与 `agent-team-loader` 对共享 `codex.yaml` 的复用绑定，使 `general` -> `general.yaml`、`architect` -> `architect.yaml`、`qa` -> `qa.yaml`、`scout` -> `scout.yaml`（且 `scout.allowedMcpServers` 默认 `["claude-mem"]`）；统一 `ui` 与 `pm` 专家的 `skillsRoot` 为 `"/Users/jerry/.agents/skills"`，规范 `pm.primarySkills` 为 `["grilling", "deliver-prd", "deliver-user-stories", "deliver-edge-cases", "define-problem-statement"]` 并通过 `normalizePrimarySkills` 映射遗留 `pm-*` 技能名后去重保序；扩展 `ui.matchPatterns`（覆盖颜色、色板、主题色、按钮、卡片、字号、间距、图标、样式、组件、弹窗、`popover`/`modal`/`theme`/`color`/`palette`/`typography`）并从 `backend.matchPatterns` 移除误伤 UI 标签的裸词 `"worktree"` 与 `"provider"`；`buildSystemPromptBanner` SHALL 按实际目标模型动态渲染提示（禁止写死历史模型 ID），并在 `mandatorySkillActivation` 生效时要求先读取 `<skillsRoot>/<skill>/SKILL.md`；在配置版本 `SETTINGS_SCHEMA_VERSION = 8` 下，`agentHarnessSettings.migrate` SHALL 无损升级 `fromVersion < 8` 配置同时保留用户覆写。

#### Scenario: 视觉标签与颜色图标请求准确路由至 UI 专家并兼容 v8 迁移

- **WHEN** 用户提交提示词 `"配置 WorkTree 和 Local 这两个标签的颜色和图标"`（无显式标签）
- **THEN** `detectDomainRole` 返回角色 `ui`，不会因 `"WorkTree"` 被误路由至 `backend`
- **AND** 当 `agentHarnessSettings.migrate` 加载 `fromVersion = 7` 的配置（含 `codex.yaml`、旧 `ui`/`pm` vendor `skillsRoot`、`pm-*` 技能与用户自定义 `preferredProvider` / `preferredModel` / `debugLogs` / `tierRoutes`）时，全部角色切片与技能根路径无损迁移至 v8 默认值且用户覆写项保持不变

### Requirement: Antigravity 工具隔离、产物白名单豁免与复合确认降级 (Antigravity Tool Isolation, Brain Path Exemption & Downgrade Hardening)

系统 MUST 在 `agent.open.before` 对归一化 Provider 为 `"antigravity"` 的会话停止追加并剥离预置的 `harness_handoff` 自定义工具，并在 `buildSystemPromptBanner` 中针对 Antigravity `design` / `exec` 阶段规则使用 `exit_plan_mode`、`invoke_subagent` 与 `mcp_paseo_create_agent`（消除冲突的 `ExitPlanMode` 与 `harness_handoff` / `paseo-handoff` 引用，且支持传入 `homeDir` 展开 `~/` 技能路径，叶子与无人值守会话维持严格隔离）；同时 `shared/lifecycle-state.ts` SHALL：

- 在 `extractPathsFromTool` 中兼容大小写多键名（如 `Path`、`TargetFile`、`filePath`、`filepath`、`destination`、`TargetDir`）及数组路径参数；`isExemptDocPath` 统一将 `\` 转为 `/` 后拦截任何含 `".."` 分段的路径穿越，并将主目录 `.gemini/antigravity-cli/brain/`（`^(?:\/Users\/[^/]+|\/home\/[^/]+|~)\/\.gemini\/antigravity-cli\/brain\/.+`）下的产物/计划路径列入只读规划期文档安全豁免白名单；
- 在 `hasShortAffirmativeExecConfirmation` 中在保持排除疑问句、否定句及长指令的前提下支持常见英文/中文两词复合确认短语（如 `"yes, go"`、`"ok proceed"`、`"go ahead"`、`"好，开始"`、`"好的，继续"`、`"可以，动手"`）；
- 在 `inspectTurnTimeline` 中将 `exit_plan_mode` 识别为 `planExitInvoked = true`，并将携带写入职责的 `invoke_subagent`（如 `impl-worker`、`ui-specialist`、`ops-specialist`，排除 `research`、`spec-critic`、`code-reviewer`、`qa-verifier` 等只读角色）识别为 `writableSubagentInvoked = true`，以驱动 `agent.turn.after` 完成 `design -> exec` 自动步降。

#### Scenario: Antigravity 打开时不注入 harness_handoff 且在 exit_plan_mode 与可写 invoke_subagent 时步降

- **WHEN** `provider` 为 `"antigravity"` 的交互会话打开，且在 `design` 阶段将计划写入 `/Users/jerry/.gemini/antigravity-cli/brain/session-1/plan.md`（或调用只读 `invoke_subagent(TypeName="research")`）
- **THEN** `agent.open.before` 返回的 `tools` 不包含 `harness_handoff`，且 `evaluateTurnAfterTransition` 保持 `design` 阶段不降级
- **AND** 若工具路径含 `".."` 穿越（如 `openspec/../../src/app.ts`）或非主目录同名路径（如 `/tmp/.gemini/antigravity-cli/brain/evil.ts`），`isExemptDocPath` 拒绝豁免并识别为代码写入
- **AND** 当会话调用 `exit_plan_mode` 或可写 `invoke_subagent(TypeName="impl-worker")` 时，`agent.turn.after` 将其自动步降至 `standard` 档与 `exec` 阶段

### Requirement: 持久化 Debug Trace 调试引擎与测试磁盘隔离 (Persistent Debug Trace Engine & Test Isolation)

系统 SHALL 为 `contribute(server, options?: { dataDir?: string; disableAutoDiskSync?: boolean })` 提供可选数据目录与磁盘同步隔离开关（测试夹具默认隔离 `os.tmpdir()` 并跳过宿主 `~/.agents/profiles/*.json` 同步）；并在 `server/debug-logger.ts` 实现 `HarnessDebugLogger`（写入 `${dataDir}/debug-trace.jsonl`，目录权限 `0o700`、文件权限 `0o600` 并缓存目录就绪状态与 `ENOENT` 重试、单文件达 `5 MiB` 自动轮转为 `debug-trace.1.jsonl`，`!enabled && !force` 时零磁盘 I/O；通过词法分词与复合键名识别递归脱敏 camelCase/snake_case/kebab-case 敏感键以及环境变量、HTTP 头、URL Query 与引号包裹的秘密值并截断超长预览；对 `> 64 KiB` 日志采用分块字节计数 `totalLines` 与末尾窗口倒序读取）；在 `shared/contracts.ts` 注册纯 Zod 契约 `agent_harness.debug.status.request`、`agent_harness.debug.toggle.request` 与 `agent_harness.debug.clear.request`，同时为 `agent_harness.profiles.sync.request`（`import_from_disk`）返回 `specialists` 字段以供客户端通过 `useSettings().save()` 将设置持久化至 `agent-harness-settings.json`；服务端通过 `settings.subscribe` 与 `harnessDebugToggleRpc` 同步运行时调试状态（避免慢速初始 `settings.read()` 覆写已触发的运行时开关，并防止 `subscribe` 与 RPC 双重写入 `debug.toggled`），强制以 `{ force: true }` 记录 `debug.toggled`，并在生命周期各核心节点（`plugin.settings`、`harness.route`、`agent.create.after`、`env.inject` 含无 `mcpServers` 时对 `LAZY_TOOL_CONFIG` 隔离依赖标注、`permission.block`/`permission.allow`、`turn.transition`、`handoff.spawn`、`plugin.cleanup`）统一接入调试日志记录。

#### Scenario: Debug 模式开关控制零 I/O 短路、敏感字段脱敏与 RPC 读写清理

- **WHEN** `debugLogs` 为 `false` 时触发路由与打开钩子，随后在慢速初始 `read()` 完成前或就绪后通过 `agent_harness.debug.toggle.request` 切换为 `true` 并配合 `settings.subscribe` 推送，再执行生命周期与权限事件，最后调用 `status` 与 `clear`
- **THEN** 开关关闭期间不会创建或写入 `debug-trace.jsonl`；开启后保留运行时状态不被慢速初始 `read()` 回滚，且对同状态的 `subscribe` + RPC 不重复落盘 `debug.toggled`
- **AND** `status` 按倒序返回含 `harness.route`、`env.inject`（含 `isolationMode: "lazy_tool_config_only"`）、`permission.block`、`turn.transition` 与 `handoff.spawn` 的脱敏记录，`clear` 清空主文件与轮转文件并返还清理字节数

### Requirement: 两级审查门禁配置（项目 > 全局）与 Paseo 托管优先的团队声明 (Two-Level Review Gate Mode & Paseo-Managed Declarative Team)

系统 SHALL 在 `SETTINGS_SCHEMA_VERSION = 12` 中引入结构化 `reviewGateMode`（`off | pr-only | risk-based | strict`，全局默认 `risk-based`），支持项目级覆写（`.paseo/agent-harness.json` 优先于 `.agents/agent-team.json` 的 `review_gate_mode`，再优先于全局 `reviewGateMode`），并同步支持项目级 `phaseRules` 与 `mandatorySkillActivation` 覆写；系统提示词横幅 SHALL 根据生效的 `reviewGateMode` 动态生成精简门禁指引（`off` 零审查注入，叶子 Worker 仅运行自检严禁自审），并将 `backend`/`qa`/`review` 默认改为按需技能激活（`mandatorySkillActivation: false`）；同时工作区 Team Editor 保存（`agent_harness.team.save.request`）SHALL 默认以 Paseo 运行态托管纯声明方式持久化 `.agents/agent-team.json`（不自动调用 `synthesizer.py` 生成静态冲突插件），仅在显式传入 `compileTargets: true` 时执行静态插件导出，并在 `env.inject` 调试追踪中记录 `reviewGateMode`、`reviewGateSource`、`teamManagementMode` 与 `hasStaleFederatedArtifacts`。

#### Scenario: 项目级 reviewGateMode 覆盖全局设置且 Team 保存默认不编译静态插件

- **WHEN** 全局 `reviewGateMode` 为 `"strict"`，仓库 `.paseo/agent-harness.json` 设置 `reviewGateMode: "off"`，或 Team Editor 调用 `agent_harness.team.save.request`（未传 `compileTargets: true`）
- **THEN** `resolveEffectiveHarnessConfig` 返回 `reviewGateMode: "off"` 与 `reviewGateSource: "project"`，`buildSystemPromptBanner` 省略 `Review Gate` 横幅行
- **AND** `saveWorkspaceTeam` 原子写入 `.agents/agent-team.json` 并返回 `compiled: false` 与空 `warnings`，不触发静态 `synthesizer.py` 编译；仅当显式传入 `compileTargets: true` 时才执行静态多端导出

### Requirement: 零延迟双向意图决策引擎 (Zero-Latency Bidirectional Turn Policy Engine)

系统 MUST 在会话创建及任意后续轮次（Turn 0 与 Turn 2+）发送消息前，仅通过纯本地确定性计算完成 `fast | standard | plan | review` 档位与 `design | exec | review` 阶段的双向路由决策，严禁在同步热路径发起外部网络或 LLM HTTP 请求。决策遵循“硬权限/斜杠与显式切档口令/租约 -> 双向竞争评分与迟滞门限 -> 上轮助手状态感知（澄清 vs 方案就绪）”三层优先级；交互式会话 MUST NOT 因模糊自然语言自动降至 `fast`，且每次决策 MUST 记录结构化分值与跳过原因。

#### Scenario: Turn 2+ 处于 standard 时讨论产品需求与技术方案零延迟升档至 plan

- **WHEN** 一个交互式会话已完成 1 轮以上的 `standard`（`phase: "exec"`）排查或开发对话，未锁定模型
- **AND** 用户发送 `"目前来看需要提升本地图像分类能力，我需要好好讨论需求和技术方案"`、`"你要做一个计划和方案"` 或 `"/to-spec"`
- **THEN** 系统在发送给 Provider 前以零外部网络请求同步切换至 `plan` 档与 `design` 阶段
- **AND** 调试审计日志记录本次升档的命中规则与各维度分值

#### Scenario: 排查请求附带追问时保持 standard 不误升档

- **WHEN** 会话处于 `standard`（`phase: "exec"`），用户发送 `"检查最近一次请求，你怎么看？"` 或 `"排查接口 500 报错并修复"`
- **THEN** 系统保持 `standard` 档与 `exec` 阶段不变，不触发向 `plan` 的误升档
- **AND** 调试审计日志记录 `step_up_skipped` 及竞争分值依据

#### Scenario: design 周期完成方案输出后收到多条编号同意答复自动步降至 standard

- **WHEN** 非只读会话处于 `design` 阶段，当前设计周期已完成至少 1 轮助手方案输出且未处于澄清追问态
- **AND** 用户发送 `"一、保持底部没有 Tab。二、同意。三、同意"` 或 `"1,then go"`（无问号且无继续讨论信号）
- **THEN** 系统在本轮发送前同步步降至 `standard` 档与 `exec` 阶段，避免在 3x 规划模型上执行业务代码写入

#### Scenario: 澄清追问态下短确认词不早降档而强实现指令可穿透

- **WHEN** 会话处于 `design` 阶段且上一轮助手处于主动澄清追问态（如 `ask_question`）
- **AND** 用户发送 `"yes, go"` 或 `"继续"`
- **THEN** 系统保持 `plan` 档与 `design` 阶段不变
- **AND** 若用户发送强显式实现指令（如 `"按方案直接开始改代码"` 或 `"/implement"`），系统立即步降至 `standard` 与 `exec`

### Requirement: 三态分离账本与人机控制权租约 (Tri-State Session Ledger & Authority Lease)

系统 MUST 将会话运行时状态划分为互不污染的期望态（`desired`，含 `authority` 与 `epochId`）、运行中冻结态（`activeTurn`）与最近结算态（`lastBilled`）。切入新阶段周期时 MUST 递增 `epochId` 并将周期已完成轮次归零，禁止跨周期借用历史活动；用户手动切换授予 `user_epoch` 租约保护首轮不被反向覆写，手动 `max` 或显式锁定授予 `pinned_session` 租约；回合结束 MUST 仅按 `activeTurn` 结算 `lastBilled` 且仅同 `epochId` 累加周期计数。

#### Scenario: 手动切到 plan 后发送“继续”不被历史轮次误降回 standard

- **WHEN** 会话第 1 轮在 `standard` 下运行过（无论完成或取消），用户在空闲态通过面板手动切换至 `plan`
- **AND** 用户下一条消息发送 `"继续"` 或 `"go"`
- **THEN** 因当前 `plan` 周期处于 `user_epoch` 租约保护且周期已完成轮次为 `0`，系统保持 `plan` 档与 `design` 阶段执行本轮
- **AND** 调试日志记录租约保护跳过降档的原因

#### Scenario: 运行中旧回合结束时不污染新切入周期的计费账目与轮次计数

- **WHEN** 会话以 `standard` 档启动某回合（`epochId = 1`），回合运行中用户手动切换至 `plan`（`epochId = 2`），随后旧回合以完成或取消结束
- **THEN** `lastBilled` 准确记录该旧回合实际使用的 `standard` 档位与模型，而非 `plan`
- **AND** 新 `plan` 周期（`epochId = 2`）的已完成轮次计数保持为 `0`

#### Scenario: 用户在面板开启档位锁定后全程阻止自动升降档

- **WHEN** 用户在 Harness 弹窗中为当前会话开启「锁定档位」（`pinned_session`）
- **AND** 后续多轮输入包含规划讨论语句或执行确认语句
- **THEN** 自动路由保持当前锁定档位与阶段不变，直到用户手动关闭锁定或切换其他档位

### Requirement: 运行中手动切档立即生效与副作用安全重放 (Immediate Manual Tier Switching & Side-Effect-Safe Replay)

当用户通过 `agent_harness.tier.switch.request` 手动切换档位时，系统 MUST 即时同步目标 `model`、`thinkingOptionId`、`modeId` 与阶段提示词横幅：空闲态跨阶段切换时重载刷新横幅；运行中且当前回合尚无非白名单写副作用时，MUST 中断旧回合、重载刷新横幅并自动重放本轮原始用户提示词；运行中且已有写副作用时，MUST 安全中断并切换就绪且严禁盲目重放写操作；RPC MUST 返回精确的 `applyAction` 供前端反馈。

#### Scenario: 运行中未写文件时手动切 Plan 立即中断并用 Plan 重答当前问题

- **WHEN** 会话在 `standard` 下正在处理一条讨论技术方案的提问，且本轮仅执行了只读搜索/思考（无写文件副作用）
- **AND** 用户在弹窗点击切换至 `Plan`
- **THEN** 系统原子更新 `desired` 为 `plan`/`design`（`user_epoch`）、下发 `plan` 模型与思考深度、调用会话重载中断旧回合并刷新 `[Phase: Design & Planning]` 横幅
- **AND** 系统自动重发本轮原始用户提示词，返回 `applyAction: "restarted_and_replayed"`，新回合立即在 `plan` 档位下执行且旧回合取消事件不污染新周期计数

#### Scenario: 运行中已修改源码文件时手动切档安全中断且不重复执行写操作

- **WHEN** 会话在 `standard` 下正在运行且本轮已调用 `edit_file` 修改了业务源码
- **AND** 用户在弹窗点击切换至 `Plan`
- **THEN** 系统中断旧回合、切换模型与阶段横幅至 `plan`/`design`，但不重放原始提示词
- **AND** RPC 返回 `applyAction: "interrupted_awaiting_user"`，前端提示已中断并切换就绪

#### Scenario: 空闲态跨阶段手动切档刷新阶段横幅并返回即时应用状态

- **WHEN** 会话处于空闲态（`status !== "running"`）且处于 `exec` 阶段，用户在弹窗手动切换至 `Plan`
- **THEN** 系统同步模型、思考深度与阶段模式并重载刷新 `[Phase: Design & Planning]` 横幅
- **AND** RPC 返回 `applyAction: "applied_idle"` 且授予 `user_epoch` 首轮保护租约

### Requirement: 外部热路径语义路由下线与 v13 设置无损迁移 (Hot-Path External Router Removal & v13 Settings Migration)

系统 MUST 在 `SETTINGS_SCHEMA_VERSION = 13` 中下线同步热路径上的外部 HTTP 语义路由器：会话创建与轮次前钩子 MUST NOT 发起外部模型分类请求；设置页移除外部 Router 鉴权与模型选择区块并改为展示本地零延迟双向策略开关；加载 `fromVersion < 13` 持久化配置时 MUST 无损保留用户自定义映射、专家与门禁并安全兼容遗留 `router*` 字段；跨插件 RPC 契约与持久化元数据 MUST 保持纯 Zod 向后兼容。

#### Scenario: 加载 v12 持久化配置无损升级至 v13 并彻底停止外部 HTTP 路由调用

- **WHEN** 插件启动并读取包含 `routerEnabled: true`、`routerEndpoint`、`routerModel: "nano"` 及用户自定义 `providerMappings` 的 v12 配置文件
- **THEN** 配置迁移无报错完成至 v13，用户自定义的模型映射、专家配置与审查门禁全部保留
- **AND** 后续创建会话与多轮对话期间，不产生任何外部 HTTP 路由请求或超时阻塞
