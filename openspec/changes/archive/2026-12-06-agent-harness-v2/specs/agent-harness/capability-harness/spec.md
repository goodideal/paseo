## ADDED Requirements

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

---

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

---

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

---

### Requirement: 外部热路径语义路由下线与 v13 设置无损迁移 (Hot-Path External Router Removal & v13 Settings Migration)

系统 MUST 在 `SETTINGS_SCHEMA_VERSION = 13` 中下线同步热路径上的外部 HTTP 语义路由器：会话创建与轮次前钩子 MUST NOT 发起外部模型分类请求；设置页移除外部 Router 鉴权与模型选择区块并改为展示本地零延迟双向策略开关；加载 `fromVersion < 13` 持久化配置时 MUST 无损保留用户自定义映射、专家与门禁并安全兼容遗留 `router*` 字段；跨插件 RPC 契约与持久化元数据 MUST 保持纯 Zod 向后兼容。

#### Scenario: 加载 v12 持久化配置无损升级至 v13 并彻底停止外部 HTTP 路由调用

- **WHEN** 插件启动并读取包含 `routerEnabled: true`、`routerEndpoint`、`routerModel: "nano"` 及用户自定义 `providerMappings` 的 v12 配置文件
- **THEN** 配置迁移无报错完成至 v13，用户自定义的模型映射、专家配置与审查门禁全部保留
- **AND** 后续创建会话与多轮对话期间，不产生任何外部 HTTP 路由请求或超时阻塞

## MODIFIED Requirements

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
