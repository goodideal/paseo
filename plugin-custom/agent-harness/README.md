# Agent Harness

`agent-harness` 是 Paseo 的本地能力容器与模型编排插件：在会话创建、打开、发送前与跨轮流转阶段，按任务领域识别角色并注入对应 `LAZY_TOOL_CONFIG` 切片与角色提示词，同时以五档复杂度阶梯（`Fast · Standard · Plan · Review · Max`）与配套推理深度（`Thinking`）管理模型路由、阶段护栏与专家子代理交接。

- 日常操作与图解教程见 [GUIDANCE.md](GUIDANCE.md)。
- 规范基线见 [capability-harness/spec.md](../../openspec/specs/agent-harness/capability-harness/spec.md)。

---

## 核心能力与架构

```mermaid
flowchart TD
  U["用户输入 / 会话创建"] --> D1["Layer 1 确定性护栏 (labels.role > AuthorityLease > 斜杠命令 > 前缀)"]
  D1 -->|"未命中硬阻断/斜杠路由"| D2["Layer 2 零延迟双向竞争评分 (< 0.5ms TurnPolicyEngine)"]
  D1 --> L["SessionStateLedger 三态账本 (desired | activeTurn | lastBilled)"]
  D2 --> L
  L -->|"Bypass 命中 (^gemini-pro-orchestrator)"| BP["原生 Orchestrator 豁免 (不改模型/不改切片)"]
  L -->|"常规会话"| TIER["Fast (0.2x) / Standard (1x) / Plan·Review (3x 自动上限)"]
  TIER --> OPEN["agent.open.before / RuntimeActuator: 注入 PASEO_HARNESS_*、LAZY_TOOL_CONFIG 与实时模式热重载"]
  OPEN --> TURN["agent.prompt.before / turn.before / turn.after: 周期隔离 (epochId) 与阶段状态机"]
  TURN -->|"讨论方案自动升档 / Plan 批准步降"| DOWN["动态切换 Plan (design) <-> Standard (exec) + 写入 Transition 卡片"]
  TURN -->|"harness_handoff / Popover"| SUB["派生专职子 Agent (PASEO_HARNESS_LEAF=1 防递归)"]
```

### 1. 五档复杂度阶梯与 `Thinking` 映射

设置版本 `SETTINGS_SCHEMA_VERSION = 17` 采用五档复杂度阶梯（`fast | standard | plan | review | max`），并由 `providerThinkingMappings` 为每档独立配置推理深度（`thinkingOptionId`）；历史别名 `deep` 自动按阶段归一化至 `plan` 或 `review`。支持两级 `reviewGateMode`（`off | pr-only | risk-based | strict`，项目级 > 全局级，默认 `risk-based`），并在运行态横幅仅注入当前生效的模式与存在文档指针。首轮未锁定模型（含 Turn 1 默认 `standard` 对齐）及跨档位切换时，`thinkingOptionId` 随目标档位同步下发：

| 档位         | 倍率 | 默认阶段 | 自动路由 | Antigravity (`Thinking`)       | Claude (`Thinking`) | Codex (`Thinking`) | OpenCode (`Thinking`)     | Pi (`Thinking`)             |
| :----------- | :--- | :------- | :------- | :----------------------------- | :------------------ | :----------------- | :------------------------ | :-------------------------- |
| **Fast**     | 0.2x | `exec`   | 允许     | `gemini-4-hydrogen` (`medium`) | `lite` (`low`)      | `lite` (`low`)     | `custom/lite` (`low`)     | `headroom/lite` (`low`)     |
| **Standard** | 1x   | `exec`   | 默认主力 | `gemini-4-hydrogen` (`high`)   | `flash` (`medium`)  | `flash` (`medium`) | `custom/flash` (`medium`) | `headroom/flash` (`medium`) |
| **Plan**     | 3x   | `design` | 自动上限 | `gemini-4-neon` (`xhigh`)      | `pro` (`high`)      | `pro` (`high`)     | `custom/pro` (`high`)     | `headroom/pro` (`high`)     |
| **Review**   | 3x   | `review` | 自动上限 | `gemini-4-neon` (`high`)       | `pro` (`high`)      | `pro` (`high`)     | `custom/pro` (`high`)     | `headroom/pro` (`high`)     |
| **Max**      | 峰值 | `exec`   | 仅手动   | `gemini-4-neon` (`xhigh`)      | `plan` (`high`)     | `plan` (`xhigh`)   | `custom/plan` (`xhigh`)   | `headroom/plan` (`xhigh`)   |

- **Max 严格手动边界**：Layer 1/2 本地策略引擎均由 `coerceAutoRoutingTier` 钳位在 `plan` / `review`，严禁自动路由到 `max`；手动切入 `max` 后，Popover 状态卡展示 `Manual Max · High quota usage`。若某 Provider 未显式配置 `max` 模型，`resolveTierTarget` 自动回退至 `plan` 模型并将 `thinkingOptionId` 提升为 `xhigh`。
- **模型级旁路豁免**：默认 `bypassModels: ["^gemini-pro-orchestrator"]`。匹配旁路正则的会话（如 Antigravity 原生 Orchestrator）全链路跳过切片注入、MCP 过滤与跨轮降档，Popover 顶部显示 `NATIVE ORCHESTRATOR` 并锁定切档按钮。

### 2. 零延迟双向引擎、三态账本与立即生效控制面（v2 核心架构）

- **档位与阶段正交解耦**：档位（`fast | standard | plan | review | max`）与阶段（`design | exec | review`）相互独立。原生只读 `plan` 模式仅由 `phase === "design"` 或 `specialist.readonly === true` 决定，目前已对 `claude`、`opencode` 与 `antigravity`（实测验证见 [GUIDANCE.md](GUIDANCE.md)）默认开启 `supportsNativePlanMode: true`。
- **0ms 双向策略引擎（[shared/turn-policy-engine.ts](shared/turn-policy-engine.ts)）**：
  - 彻底移除同步热路径上的外部 HTTP LLM 分类器调用，首轮与后续每轮（Turn 1+）均在 `< 0.5ms` 内通过 `evaluateTurn` 完成双向评估。
  - 支持 **`exec -> design` 自动升档**：在 `autoStepUpPlanOnDiscussion` 开启且未受权限租约约束时，Turn 2+ 讨论产品需求、架构方案或长文技术分析时自动升至 `plan`（只读规划）；同时引入故障排查负向防误触发词（如排查异常报错时携带“怎么回事/你怎么看”不误升档）。
  - 支持 **`design -> exec` 精确步降与周期保护**：收到 `ExitPlanMode` 批准、非澄清态强执行指令或编号多条批准（如 `一、... 二、同意。三、同意`）后步降至 `standard`（`exec`）；在多轮澄清追问态（`assistantAwaitingClarification === true`）或用户显式要求停留在规划模式（如 `保持在 Plan 继续`）时阻止过早降档。
- **三态账本与权限租约（[shared/session-state-ledger.ts](shared/session-state-ledger.ts)）**：
  - 严格分离 `desired`（`currentTier/Model/Thinking/phase`）、`activeTurn`（当前正在执行的不可变运行快照）与 `lastBilled`（仅取自对应 `epochId` 的 `activeTurn` 结算，绝不因运行中手动切档发生计费归因串台）。
  - 四级权威租约：`auto < user_epoch < pinned_session < label_lock`。手动切至 `plan` 会开启新 `epochId` 与 `user_epoch` 租约，使首轮回复 `"继续"` / `"go"` 不触发默认自动步降；Popover 的 `Pin Tier` 按钮可启用 `pinned_session` 会话锁，阻断后续自动升/降档直到手动解锁。
- **立即生效控制面（[server/runtime-actuator.ts](server/runtime-actuator.ts)）**：
  - `RuntimeActuator.applyManualSwitch` 响应前端与 RPC 手动切档：若会话空闲则立即 `handle.reload()` 应用新模型/模式/推理深度（返回 `applied_idle`）；若会话运行中且未发生写操作，中断当前回合并重载新模型后自动 `handle.send(latestUserText)` 重放当前提问（返回 `restarted_and_replayed`）；若本轮已执行非豁免写操作，则仅中断重载并暂停等待用户输入（返回 `interrupted_awaiting_user`），防止重复写入副作用。
  - 在 `design` 阶段执行 `agent.permission.before` 检查时，对 `openspec/`、`docs/`、`plans/` 及 `.md` 规划文档写入自动豁免放行（`exempt_doc_write_in_design`），避免方案文档落盘触发误降档或阻断弹窗。

### 3. 内置 9 角色专家矩阵（`BUILTIN_SPECIALISTS`）

未配置工作区 `.agents/agent-team.json` 时启用以下内置专家（默认 `preferredProvider` 均留空以继承调用方，可在全局设置按角色覆盖）：

| 角色 ID        | 默认 Provider | 默认档位   | Lazy-Tool 切片   | Popover Handoff | 定位说明                                                         |
| :------------- | :------------ | :--------- | :--------------- | :-------------- | :--------------------------------------------------------------- |
| `orchestrator` | 继承调用方    | `fast`     | `pm.yaml`        | 否              | 薄调度中枢，负责意图分流与派发专家子代理，不直接编写业务源码     |
| `ui`           | 继承调用方    | `standard` | `ui.yaml`        | 是（优先级 10） | 前端界面、设计系统与交互实现（`ui-ux-pro-max` / `unslop`）       |
| `backend`      | 继承调用方    | `standard` | `backend.yaml`   | 是（优先级 20） | 服务端、WebSocket/RPC 协议、存储与并发架构                       |
| `pm`           | 继承调用方    | `plan`     | `pm.yaml`        | 否              | 痛点挖掘、用户故事与 OpenSpec `proposal.md` 产出                 |
| `architect`    | 继承调用方    | `plan`     | `architect.yaml` | 否              | 深模块架构设计与领域建模，产出 OpenSpec `design.md`              |
| `qa`           | 继承调用方    | `standard` | `qa.yaml`        | 是（优先级 50） | 回归测试、边界用例与测试资产体检（`test-gardener`）              |
| `review`       | 继承调用方    | `review`   | `review.yaml`    | 是（优先级 60） | 双轴代码审查（Standards + Spec）与 `agy + ocr delegate` 规则门禁 |
| `scout`        | 继承调用方    | `fast`     | `scout.yaml`     | 否              | 轻量探针与快速 Spike 原型验证                                    |
| `general`      | 继承调用方    | `standard` | `general.yaml`   | 否              | 通用工程兜底角色（独立磁盘画像 `general.json`）                  |

- **角色独立切片与统一技能根目录**：内置 `LAZY_TOOL_CONFIG` 切片列表已拆分为 8 个角色切片（`general.yaml`、`ui.yaml`、`backend.yaml`、`architect.yaml`、`pm.yaml`、`qa.yaml`、`review.yaml`、`scout.yaml`），彻底移除原共享 `codex.yaml`；内置专家技能根目录统一为 `~/.agents/skills/`。

### 4. 两级声明式定义（项目 > 全局）与 Paseo 托管

- **两级覆盖**：全局设置（`~/.paseo/plugin-settings/agent-harness/agent-harness-settings.json`）提供默认 `reviewGateMode` 与 9 角色；仓库 `.paseo/agent-harness.json` 与 `.agents/agent-team.json`（含 `review_gate_mode`）支持项目级优先覆写（`.paseo/agent-harness.json` > `.agents/agent-team.json` > 全局）。
- **Paseo 托管优先**：在 Team Editor 点击 `Save manifest` / `Materialize in worktree` 时，默认仅持久化 `.agents/agent-team.json` 并由 Paseo 运行态统一托管（不自动调用 `synthesizer.py` 生成冲突的静态 `team-<slug>` 插件）；仅在需要导出给无 Paseo 裸 CLI 使用时，显式点击 `Export static plugins`（`compileTargets: true`）。
- 若 `checkoutRoot` 物理存在静态多端编译产物且命中当前 `provider`，自动兼容启用 Federation Mode（保留本地 MCP 切片并注入 `[Agent Harness — Federation Bridge]`），并在 `exec` 阶段注入当前生效的 `Review Gate Mode` 状态行。

### 5. Debug Trace 持久化追踪与诊断控制

- **快捷与面板双入口**：`HarnessPopover` 底部提供 `Debug: ON` / `Debug: OFF` 实时开关，设置页提供 `Debug Trace & Diagnostics` 区块（开关切换、日志路径与大小/行数/轮转状态展示、最近追踪条目浏览、`Refresh Logs` 与 `Clear Trace`）。开关切换优先经客户端 `useSettings().save()` 持久化 `debugLogs`，再调用 `agent_harness.debug.toggle.request` 同步服务端运行时并写入 `debug.toggled` 留痕。
- **零 I/O 短路与安全持久化**：开启后将路由、权限拦截、阶段步降与交接事件以 JSONL 写入 `~/.paseo/plugin-data/agent-harness/debug-trace.jsonl`（受 `PASEO_HOME` 环境变量约束）；关闭期间不执行任何磁盘读写。日志目录权限为 `0o700`、文件权限为 `0o600`，单文件达到 `5 MiB` 自动轮转为 `debug-trace.1.jsonl`，并对 Token、Secret、Bearer 与 API Key 字段递归脱敏。

---

## 插件扩展点、钩子与 RPC 契约

### 客户端扩展点（[index.client.tsx](index.client.tsx)）

| 扩展点                 | 注册 ID / 目标                                               | 作用                                                                                                       |
| :--------------------- | :----------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------- |
| `addComposerPill`      | `agent-harness`                                              | 输入框上方双态胶囊（`Standard · UI` / `Next: X · Billed: Y`）与控制面板（含立即切档、Pin 锁与 Debug 开关） |
| `addTimelineRenderer`  | `harness-transition` (v1)                                    | 渲染换挡、Plan 批准与子代理交接时间线卡片                                                                  |
| `addWorkspacePanel`    | `agent-team-panel`                                           | 工作区 Agent Team 双栏可视化编辑器                                                                         |
| `addFilePanel`         | `agent-team-file-panel` (`agent-team.json`)                  | 打开 `.agents/agent-team.json` 时提供表单与原始 JSON 双视图                                                |
| `addSettingsScreen`    | `agent-harness-settings`                                     | 五档 Model + Thinking、零延迟双向策略开关、旁路规则、专家矩阵、环境体检与 Debug Trace 诊断页               |
| `addCommandCenterItem` | `Configure Agent Harness` / `Configure workspace agent team` | Command Center 快速入口                                                                                    |

### 服务端生命周期钩子与工具（[index.server.ts](index.server.ts)）

- **Hooks**：`workspace.create.before`、`worktree.create.before`、`agent.create.before`、`agent.create.after`、`agent.open.before`、`agent.prompt.before`（阻塞式发送前路由/降档与角色恢复）、`agent.permission.before`（只读 Shell/Git、单层只读 `$(...)` 与只读 MCP/Serena 工具自动放行，并对已旁路会话的原生 `plan` 模式同样生效）、`agent.permission.after`（捕获 `ExitPlanMode` 自动步降）、`agent.turn.before`、`agent.turn.after`、`agent.close.after`、`agent.archive.after`。
- **Host Tools & 跨端交接**：
  - `harness_handoff`（支持 `targetRole`、`title`、`specPrompt`、`waitForCompletion`，派生子会话注入 `PASEO_HARNESS_LEAF=1` 阻止递归套娃）；针对 `supportsNativePaseoTools=false` 的 Antigravity 非叶子会话，系统提示词注入基于 `mcp_paseo_create_agent` 派生专家子代理的规范指引。
  - `harness_enter_plan`（挂载于托管交互式 `exec` 根会话，含 Antigravity；当讨论转向架构/产品方案设计时由模型主动触发升档至 `plan`/`design`，无写入副作用时自动重载并重放最新用户提问）。

### RPC 列表（[shared/contracts.ts](shared/contracts.ts)）

- 会话与配置：`agent_harness.tier.switch.request`、`agent_harness.session.bypass.request`（切换单会话 Direct Mode 旁路）、`agent_harness.specialist.handoff.request`（父会话 `status === "running"` 时互斥拦截可写专家、放行只读 `review`，并在缺省 `summaryOverride` 时自动注入 `[Parent Session Context]`）、`agent_harness.environment.inspect.request`、`agent_harness.profiles.sync.request`、`agent_harness.config.effective.request`
- 工作区团队编排（按已注册 `workspaceId` 鉴权并按 `checkoutRoot` 互斥串行）：`agent_harness.team.inspect.request`、`agent_harness.team.detect.request`、`agent_harness.team.save.request`、`agent_harness.team.doctor.request`、`agent_harness.team.clean.request`
- 调试追踪与诊断：`agent_harness.debug.status.request`、`agent_harness.debug.toggle.request`、`agent_harness.debug.clear.request`

---

## 配置迁移（v1–v16 -> v17）

`agentHarnessSettings.migrate` 在加载旧版持久化配置时自动执行无损迁移：

1. **v3 -> v4**：内置 `review` 专家默认 Provider 升级为 `antigravity`，技能与门禁切换为 `open-code-review-delegate` 与 `open-code-review-delegate-gate`，同步更新未自定义的 `exec` / `review` 阶段规则。
2. **v4 -> v5**：
   - 未改动的旧 3 档映射自动升级至 4 档默认值并补全 `providerThinkingMappings`；
   - 通过 `normalizeTierAlias` 迁移内置与自定义映射，保留用户自定义模型与自定义档位（如 `ultra`），并清理废弃的 `gemini-3*` 条目。
3. **v5 -> v6**：
   - 升级未自定义的 `ui` 主题/暗黑模式正则与 MCP 列表（移除不存在的 `browser-tools`，对齐 `ui.yaml`）、补全 `general` 的 `sequential-thinking`；
   - 升级未自定义的 `affirmativeConfirmWords`（补齐 `ok, continue`、`go`），保留用户自定义项。
4. **v6 -> v7 -> v8**：
   - 规范化 `primarySkills`（去除遗留 `superpowers:` / `mattpocock-skills:` 前缀，映射遗留 `pm-*` 技能名）；
   - 将原共享 `codex.yaml` 拆分为 `general.yaml`、`architect.yaml`、`qa.yaml`、`scout.yaml` 角色独立切片，并统一 `skillsRoot` 至 `~/.agents/skills`。
5. **v8 -> v9**：
   - 将 4 档复杂度阶梯拆分为 5 档（`fast | standard | plan | review | max`），`pm`/`architect` 默认档位迁移至 `plan`，`review` 迁移至 `review`，并升级内置阶段规则与 `orchestrator` 默认模式（`full-access`）。
6. **v9 -> v10 -> v11 -> v12**：
   - `v12` 新增全局 `reviewGateMode`（默认 `"risk-based"`），将 `backend`/`qa`/`review` 默认改为按需技能激活（`mandatorySkillActivation: false`），并升级未自定义的 `exec` / `review` 阶段规则。
7. **v12 -> v13（v2 零延迟重构）**：
   - 启用本地零延迟双向策略默认项：`autoStepUpPlanOnDiscussion: true`、`immediateSwitchOnManualTier: true`；
   - 将未显式自定义的 `providerModes.antigravity.supportsNativePlanMode` 升级为 `true`；
   - 停用热路径外部 HTTP 分类器（将 `routerEnabled` 与 `routerFallbackEnabled` 置为 `false`，仅做 Schema 容错保留以兼容旧配置反序列化），完整保留用户自定义的模型映射、专家配置、门禁等级与确认词。
8. **v13 -> v14（`pm` / `architect` 图表技能按需接入）**：
   - 将 `diagram-design` 注入内置 `pm` 与 `architect` 的第 3 个按需 `primarySkills` 槽位（`optional on-demand`），新增 `/diagram-design` 确定性路由至 `pm`（`plan` / `design`）；
   - 将未自定义的 `docWhitelistPattern` 升级为放行 `docs/diagrams/*.html|svg`、`diagrams/*.html|svg` 及 `openspec/`，同步更新 `phaseRules.design` 提示词以说明 `openspec/**/*.html` 与 `docs/diagrams/*.html` 免降档，并在 `plan-shell-policy` 中放行已安装全局路径下的只读 `diagram-design` 校验与导入提取 Python 脚本。
9. **v14 -> v15（清理退役 `claude-mem` 默认依赖）**：
   - 从 `builtIn !== false` 内置专家的 `allowedMcpServers` 中无损剥离已退役的 `"claude-mem"`（大小写不敏感，如 `scout` 清空为 `[]`），完整保留用户自定义 MCP 与 `builtIn: false` 自定义角色。
10. **v15 -> v16（三级 Opt-In 旁路、`harness_enter_plan` 与 Plan 只读权限解耦）**：

- 新增 `managedProviders` 按 Provider 粒度显式开启/停用 Harness 接管（依据现有非空 `providerMappings` 与 `bypassProviders` 无损初始化），新增 `bypassUnmappedModels: true`、`zeroInjectBypassedModels: false` 与 `autoApproveReadOnlyInNativePlan: true`。
- 为托管交互式 `exec` 会话（含 Antigravity）提供模型主动升档工具 `harness_enter_plan`，并将原生 `plan` 模式只读 Shell/Git/MCP 自动放行与 Harness 旁路解耦。

11. **v16 -> v17（横幅去重、按仓过滤文档与两阶段 Exec 校验约束）**：
    - 将未自定义的 `phaseRules.exec` 升级为两阶段正向约束（迭代期定向单测/快速检查 + 交付前按目标仓 `AGENTS.md` 执行完整检查套），移除 `NEVER full suite` 冲突措辞；
    - 运行态横幅仅保留会话动态状态（`Role`、`Matrix Tier`、`Lazy-Tool Slice`、当前生效 `reviewGateMode` 与 `cwd` 下真实存在的 `Focus Documents`）。

---

## 目录结构

```text
plugin-custom/agent-harness/
├── paseo-plugin.json          # 插件元信息与 Paseo 最低版本要求
├── package.json               # 包文件清单与开发依赖
├── README.md                  # 架构、契约与开发维护文档（本文件）
├── GUIDANCE.md                # 终端用户图解使用指南
├── screenshots/               # GUIDANCE.md 配套 5 张 UI 示意图
├── index.client.tsx           # 客户端扩展点注册入口
├── index.server.ts            # 服务端生命周期钩子与编排主逻辑
├── client/                    # Popover（立即切档 + Pin 锁）、Transition 卡片、Settings 与 Team 编辑器 UI
├── server/                    # RuntimeActuator、RPC 处理器、Team 编排服务、Profile 同步与 Handoff/Plan 工具
├── shared/                    # TurnPolicyEngine、SessionStateLedger、纯跨端类型、Zod 契约、预设与状态机
└── tests/                     # 覆盖策略引擎、账本、控制面、迁移、客户端与服务端单测
```

---

## 修改内置角色与阶段白名单联动清单

变更内置专家技能、斜杠路由或 `design` 阶段文档白名单时，按下列位置同步更新：

1. **[shared/presets.ts](shared/presets.ts)**：更新 `BUILTIN_SPECIALISTS`、`BUILTIN_SLASH_COMMAND_ROUTES`、`BUILTIN_PHASE_RULES`，并导出供迁移使用的 `LEGACY_V*_...` 基线常量。
2. **[shared/config-resolver.ts](shared/config-resolver.ts)**：`primarySkills.slice(0, 2)` 为强制激活技能，`slice(2)` 渲染为 `optional on-demand`；`pm` 与 `architect` 保持 `rolePromptTemplate: ""`，因为非空 `rolePromptTemplate` 会整体替换 `phaseRules.design`。
3. **[shared/settings.ts](shared/settings.ts)**：递增 `SETTINGS_SCHEMA_VERSION`，并在 `fromVersion < N` 分支为未自定义默认值补齐无损迁移，确保宿主机持久化配置（`~/.paseo/plugin-settings/agent-harness/agent-harness-settings.json`）自动升级。
4. **[shared/lifecycle-state.ts](shared/lifecycle-state.ts)**：新增 `design` 阶段产物路径时，同步对齐 `isExemptDocPath` 中的内置豁免正则与 `DEFAULT_DOC_WHITELIST_PATTERN`。
5. **[server/agent-team-loader.ts](server/agent-team-loader.ts)**：工作区角色（如 `fe-pm`、`fe-architect`、`be-architect`）自动继承对应内置专家的 `primarySkills`。
6. **联动单测**：同步更新 [tests/config-resolver.test.ts](tests/config-resolver.test.ts)（默认技能槽位数量与版本断言）、[tests/settings.test.ts](tests/settings.test.ts)（Schema 版本与迁移用例）、[tests/server.test.ts](tests/server.test.ts)（`phaseRules.design` 横幅文本），涉及命令白名单或策略路由时补充 [tests/plan-shell-policy.test.ts](tests/plan-shell-policy.test.ts) 与 [tests/turn-policy-engine.test.ts](tests/turn-policy-engine.test.ts)。

---

## 开发与验证

在仓库根目录按 fail-fast 顺序执行（根 `npm run typecheck` 会跳过 `plugin-custom/`，自定义插件统一使用 `typecheck:custom-plugins`）：

```bash
# 1. 格式化已修改文件（毫秒级）
npm run format:files -- plugin-custom/agent-harness/shared/presets.ts plugin-custom/agent-harness/README.md

# 2. 代码规范与类型边界检查
npm run lint -- plugin-custom/agent-harness/
npm run typecheck:custom-plugins -- --plugin agent-harness

# 3. 定向运行改动关联的 Vitest 单测文件（禁止在本地跑全仓测试）
npx vitest run plugin-custom/agent-harness/tests/<file>.test.ts --bail=1

# 4. 热重载插件生效（禁止重启 6767 端口主 Daemon）
paseo plugin reload agent-harness
```
