# Design

## Context

动机与 12 天实测数据详见 [proposal.md](./proposal.md)（Why / What Changes）。当前 `plugin-custom/agent-harness/` 共 26,041 行代码，核心状态与路由逻辑分散在 4,567 行的 `index.server.ts`、1,695 行的 `shared/lifecycle-state.ts`、1,025 行的 `shared/intent-detector.ts`、1,256 行的 `server/agent-intent-router.ts` 与 1,052 行的 `server/rpc-handlers.ts` 中，并通过 6 个进程内 `Map`/`Set` 协调并发与幂等。

已核实的关键宿主约束：

1. **底层 Provider 协议约束**：`agy acp`（`packages/plugin/src/server/acp-internal/connection.ts`）的 `setSessionConfigOption` 在 `session/prompt` 进行中可立即返回成功，但 `agy` 仅在下一个 `session/prompt` 回合生效新模型与思考深度；Codex / OpenCode 同理。
2. **Paseo 宿主重载能力**：`AgentManager.reopenAgentSession`（`packages/server/src/server/agent/agent-manager.ts:3221`）在被 `handle.reload()` 调用时，若存在运行中回合会先执行 `cancelAgentRunBefore(agentId, "reload")`，随后保留 `existing.config` / `existing.metadata` / `existing.labels` 与时间线，携带 `reason: "refresh"` 重新触发 `agent.open.before`（从而刷新 `appendSystemPrompt` 横幅与 `LAZY_TOOL_CONFIG`），并以原持久化句柄恢复完整对话上下文。
3. **Antigravity 原生模式能力**：经 `mcp_paseo_inspect_provider("antigravity")` 核实，当前本机 `agy` 已原生暴露 `modes: [default, accept-edits, auto, plan, full-access]`。
4. **跨插件契约边界**：`paseo-gitea-workflow/server/harness-bridge.ts` 消费 `agent_harness.config.effective.request`；`HarnessAgentMetadata` 持久化于 Paseo Agent metadata 中，须遵守纯 Zod Wire Schema（无 `.transform()` / `.catch()` / `.preprocess()`）与可选字段向后兼容规则。

## Goals / Non-Goals

**Goals:**

- **严格零网络延迟（< 0.5ms）**：同步热路径（`agent.create.before`、`agent.prompt.before`、`agent.turn.before`）彻底脱离外部 HTTP 请求，双向路由（`exec <-> design <-> review`）在任意轮次瞬时完成。
- **人机控制权清晰可预测**：通过 `AuthorityLease` 与 `epochId` 隔离，杜绝自动启发式反杀用户手动切换，同时在完成规划后支持自然步降。
- **运行中手动切档真正立即生效**：无写副作用回合自动中断重载并重放本轮原提示词；有写副作用回合安全中断并刷新阶段横幅，等待用户确认。
- **深模块高内聚重构**：收敛为 3 个接口精简、边界清晰的深模块（`TurnPolicyEngine`、`SessionStateLedger`、`RuntimeActuator`），`index.server.ts` 退化为薄 Hook 绑定层。

**Non-Goals:**

- 不改造 Paseo 核心 WebSocket 协议（`packages/protocol`）或 `agy` 二进制本身。
- 不引入本地小模型推理进程或异步外部 LLM 补判（保持零额外常驻算力开销）。
- 不改动 `agent-team` 团队编辑器与两级 `reviewGateMode` 声明模型。

## Decisions

### Decision 1: 架构分层 — 收敛为三个深模块 + 薄 Hook 胶水层

参考 `codebase-design` 的深模块与 Seam 原则，将所有核心决策与控制面从 `index.server.ts` 抽离至 3 个职责单一的深模块：

```mermaid
flowchart LR
    HOOKS["index.server.ts / rpc-handlers.ts<br/>(薄 Hook 与 RPC 绑定层)"]
    HOOKS --> TPE["TurnPolicyEngine (pure, <0.5ms)<br/>evaluateTurn(ledger, input) -> PolicyDecision"]
    HOOKS --> SSL["SessionStateLedger (pure state machine)<br/>onCreate / onPromptBefore / onTurnStart / onTurnAfter / onManualSwitch"]
    HOOKS --> RA["RuntimeActuator (single IO seam)<br/>applyTransition / applyManualSwitch"]
    RA --> PASEO["PaseoApi / AgentHandle<br/>(setModel / setThinking / setMode / reload / send)"]
```

- **`shared/turn-policy-engine.ts`（纯策略引擎，无 IO）**
  - 单一入口：`evaluateTurn(input: TurnPolicyInput): TurnPolicyDecision`
  - 返回结构包含 `{ action: "keep" | "transition", targetTier, targetPhase, targetRole, matchedRule, scores: { plan, exec, review, fast }, signals: string[], skipReason?: string }`。
  - 所有单测直接覆盖该纯函数 Seam，无需搭起整套 Mock Daemon。
- **`shared/session-state-ledger.ts`（纯状态机账本，无 IO）**
  - 单一状态模型：将 `desired`、`activeTurn`、`lastBilled` 与 `authority` / `epochId` / `epochStartTurn` / `epochCompletedTurns` 封装为不可变转移函数（`initLedger`、`applyPreTurnDecision`、`freezeActiveTurn`、`settleTurnAfter`、`applyManualSwitch`、`reconcileExternalSnapshot`）。
  - 向后兼容投影：`toPersistedMetadata(ledger)` 与 `fromPersistedMetadata(raw)` 无缝读写 `metadata.agentHarness`（所有新增字段可选，旧会话自动平滑升格为 `epochId = 1, authority = userModelLocked ? "pinned_session" : "auto"`）。
  - 彻底取代原有的 `switchedFirstTurnAgents`、`manualFastSwitchAgents`、`preRoutedPromptStateByAgent` 等分散内存缓存（仅保留一个按 `agentId` 索引的轻量内存态 `inFlightPromptStamp` 用于 `agent.prompt.before -> agent.turn.before` 幂等去重）。
- **`server/runtime-actuator.ts`（唯一 IO 控制面）**
  - 统一封装对 `PaseoAgentHandle` 的所有写操作：`setModel`、`setThinkingOption`、`setMode`、`setMetadata`、`reload`、`send`、时间线卡片写入与副作用探测（`inspectActiveTurnSideEffects`）。
  - 保证操作顺序不变式（如手动切档时：**先探测副作用与原始提示词 -> 再更新 `model`/`thinking`/`mode` 与持久化账本 -> 再执行 `reload()` -> 最后按需 `send()`**）。

**替代方案评估**：保留 `index.server.ts` 并在原分支补写逻辑。放弃原因：`index.server.ts` 已达 4,567 行，多处 Hook 隐式共享 6 个内存表，局部修补已多次引发跨 Hook 竞态回归。

---

### Decision 2: 0ms 双向意图决策算法（竞争评分 + 迟滞 + 上下文感知）

彻底下线同步热路径上的 `agent-intent-router.ts`，用确定性三层算法取代：

1. **Layer 1 · 硬规则与租约门控（最高优先级，短路后续评分）**
   - `bypassed` / `labels.role` 锁定 / `workflow` 标签 / `modeId === "plan"` -> 直接按声明目标执行。
   - **显式指令解析**：
     - 扩展斜杠表 `BUILTIN_SLASH_COMMAND_ROUTES`：补齐 `/to-spec`、`/opsx:*`、`/openspec-*` 等规划命令。
     - 显式自然语言切档口令（如 `保持在 Plan` / `切到 Plan` / `进入规划模式` / `先别写代码` -> 强制 `plan/design`；`切回 Standard` / `退出 Plan` / `直接开始写代码` -> 强制 `standard/exec`；`做一次代码审查` / `审计改动` -> `review/review`）。
   - **租约检查（`AuthorityLease`）**：
     - `pinned_session`：仅显式手动切换或解锁可变更，自动路由直接返回 `keep (skipReason: "authority_pinned")`。
     - `user_epoch` 且 `epochCompletedTurns < 1`：禁止反向自动切换（例如手切 `plan` 后发 `"继续"` 返回 `keep (skipReason: "user_epoch_protected")`），仅允许显式指令覆盖。

2. **Layer 2 · 双向竞争打分（`< 0.5ms`）**
   - **`exec -> design (plan)` 升档评分**：
     - 规划强信号（`+3.0`/类，封顶累加）：明确需求/产品/技术/架构方案讨论（`讨论.*(?:需求|方案|产品|架构|设计|算法)`、`(?:做|出|给|制定|整理|梳理).{0,8}(?:计划|方案|规划|PRD|spec|设计)`、`(?:技术方案|产品方案|架构方案|设计方案|重构方案|最佳实践)`、`重新设计|顶层设计|架构选型|先讨论|先对齐|先规划`）。
     - 研讨辅信号（`+1.5`/类）：方案优化/开放咨询（`应该如何.*优化|怎么设计|如何重构|最佳实践是什么|你觉得呢|你认为呢|你怎么看`；裸 `"你怎么看"` 仅 `+1.5`，不足以单独升档）。
     - 执行反向分（`S_exec +2.5 ~ +3.0`）：排查日志/最近一次请求、报错堆栈、直接改代码/加字段/跑测试/发版等明确执行动词。
     - 迟滞切换条件：**`S_plan >= 3.0` 且 `S_plan - S_exec >= 2.0`**（且未包含否定规划词如 `"不要讨论直接改"`）。
   - **`design -> exec (standard)` 降档评分**：
     - 必须满足当前周期 `epochCompletedTurns >= 1`（绝不借用切入 `design` 之前的历史轮次！）。
     - 解析当前周期内最近一条助手回复的结束态 `prevAssistantState`：
       - `CLARIFYING`：调用了未结束/刚结束的 `ask_question` 或末尾在追问开放式设计问题；
       - `PROPOSAL_READY`：已给出明确方案/步骤/编号选项或明确请求确认切入执行。
     - 强显式执行指令（如 `"按方案开始实现"`、`"直接改代码"`、`/implement`、Conventional Commit 前缀）可直接穿透 `CLARIFYING` 步降；
     - 决策审批答复（短确认词 + `OPTION_SELECTION_EXEC_PATTERN` 如 `"1,then go"` + **新增多条编号审批模式** 如 `"一、...二、同意。三、同意"`：全句由编号条目/结论组成、至少含确认词或明确选项决策、无问号且无讨论否定词）在 `prevAssistantState !== "CLARIFYING"` 且 `epochCompletedTurns >= 1` 时触发 0ms 步降。
   - **客观测评兜底（`agent.turn.after`）**：保留对 `ExitPlanMode` / `exit_plan_mode`、非白名单写代码、可写子代理派发的事后步降与审计，作为非原生 Plan 场景的最后防线。
   - **`fast` 档收敛**：仅在 `chore:/docs:/style:`、`/commit`、`/changelog`、`/docs`、`/prototype`、`scout`/`orchestrator` 标签或手动点击时使用，交互式自然语言不再自动掉入 `fast`。

**替代方案评估**：保留外部 HTTP 语义路由器并用更快的模型（如 `gemini-lite`）替代 `nano`。放弃原因：用户明确要求触发零延迟，且任何外呼网络模型都受代理抖动、鉴权变更与 1s–3s 网络往返影响，无法保证 0ms 体验。

---

### Decision 3: 手动切档“立即生效”控制流与竞态消除

在 `RuntimeActuator.applyManualSwitch` 中统一处理空闲与运行中两种状态：

1. **步骤 1（只读采集）**：读取实时快照（确认 `wasRunning = snapshot.status === "running"`）；若 `wasRunning`，拉取当前回合时间线（`tail(limit=20, wholeTurns=true)`），调用 `inspectTurnTimeline` 提取 `latestUserText` 与 `hadWriteSideEffects = detectedCodeWrite || writableSubagentInvoked`。
2. **步骤 2（账本与配置落盘）**：
   - 调用 `SessionStateLedger.applyManualSwitch`：更新 `desired`（新 `tier`/`phase`/`model`/`thinking`/`authority`/`epochId++`/`epochCompletedTurns = 0`），**保持 `activeTurn` 原样不变**；
   - 若用户通过面板点击“锁定/解锁”按钮，只更新 `desired.authority`（`pinned_session` <-> `user_epoch`）不触发重载。
   - 按顺序下发 `handle.setModel(targetModel)`、`applyAgentThinkingOption`、`applyAgentModeOption` 与 `updateAgentMetadata`。
3. **步骤 3（重载刷新与安全重放）**：
   - 若 `wasRunning` 或 `phaseChanged`（跨 `design`/`exec`/`review` 边界），且 `typeof handle.reload === "function"`：
     - 调用 `await handle.reload()`。该调用在 Paseo 服务端原子中断运行中回合（若有），保留对话历史并重跑 `agent.open.before(reason="refresh")` 刷新 `appendSystemPrompt` 横幅与模式；
     - 期间因中断触发的 `agent.turn.after(outcome="canceled")` 命中旧 `activeTurn.epochId !== desired.epochId`，因此只用旧 `activeTurn` 结算 `lastBilled`，绝不污染新 `desired` 与新 `epochCompletedTurns`。
   - 若 `wasRunning && !hadWriteSideEffects && latestUserText.trim()`：
     - 自动调用 `await handle.send(latestUserText)` 重放本轮原提示词，返回 `applyAction: "restarted_and_replayed"`；
   - 若 `wasRunning && hadWriteSideEffects`：
     - 不重放，返回 `applyAction: "interrupted_awaiting_user"`，前端 Toast 提示“已中断当前回合并切换至 {Tier}，请发送下一步指令”。
   - 若 `!wasRunning`：返回 `applyAction: "applied_idle"`。
   - 若运行时无 `handle.reload`（兼容旧测试/旧宿主）：降级返回 `applyAction: "applied_next_turn_fallback"`。

**边界保护**：为防止极端情况下 `handle.send(latestUserText)` 触发 `agent.prompt.before` 时再次误改写刚切换的档位，`desired` 的 `authority: "user_epoch"` + `epochCompletedTurns === 0` 在 Layer 1 自然放行该重放消息，无需额外魔数标志位。

---

### Decision 4: Antigravity 原生 `modeId: "plan"` 实测门控与 Turn 1 Thinking 对齐

1. **Antigravity 原生 `plan` 模式**：实现阶段首步执行一次隔离实测验证（针对 `agy` `modeId: "plan"` 核验：① 只读工具读代码/跑只读命令是否顺畅；② `ask_question` 交互是否正常；③ 写业务文件是否被有效约束；④ `setMode("full-access")` 恢复是否无异常）。
   - 验证通过：在 `presets.ts` 将 `BUILTIN_PROVIDER_MODES.antigravity.supportsNativePlanMode` 升级为 `true`（并在 v13 迁移中对未自定义修改过 `providerModes.antigravity` 的配置同步升级）。
   - 若发现 `agy` 原生 `plan` 模式存在不可接受的阻塞缺陷：保持 `supportsNativePlanMode: false`，依靠 Decision 3 的阶段切换 `handle.reload()` 刷新 `[Phase: Design & Planning]` 横幅 + 事后检测兜底，并将实测结论记录于 `GUIDANCE.md`。
2. **Turn 1 Thinking 对齐**：在 `agent.create.before` 中，当 `!userModelLocked && decision.targetThinking` 时，即使 `decision.targetModel === config.model`（例如新建会话默认 `gemini-4-hydrogen` + `medium`，而目标 `standard` 配置为 `gemini-4-hydrogen` + `high`），只要 `existingThinking` 属于目标 Provider 的默认/低档值（或非显式锁定）且与目标档位映射不同，统一对齐为 `decision.targetThinking`（`high`）。

---

### Decision 5: `SETTINGS_SCHEMA_VERSION = 13` 与设置页精简

- 从 `client/settings-screen.tsx` 中移除外部 Semantic Router 卡片、主/备模型搜索弹窗与 `harnessRouterModelsRpc` 调用；新增精简的 **Zero-Latency Policy** 卡片（展示本地 0ms 双向路由开关、运行中手切自动重放开关、规划轮次软上限）。
- `shared/settings.ts` 升级至 `SETTINGS_SCHEMA_VERSION = 13`：
  - 新增配置项 `autoStepUpPlanOnDiscussion: boolean`（默认 `true`）、`immediateSwitchOnManualTier: boolean`（默认 `true`）；
  - 保留对旧持久化 JSON 中遗留 `router*` 字段的容错剥离/兼容解析，避免用户现有 `~/.paseo/plugin-settings/agent-harness/agent-harness-settings.json` 加载报错；
  - `server/rpc-handlers.ts` 下线 `agent_harness.router.models.request` 外部拉取逻辑（或保留空壳返回已废弃提示，如确认无任何外部插件引用则直接移除）。

## Risks / Trade-offs

- **[Risk] 极隐晦的无关键词设计讨论（例如“你觉得这个方向靠谱吗？”不含“方案/架构/需求/设计/计划”任何信号）可能留在 `standard`** → **Mitigation**: 零延迟优先架构下的有意识取舍；用户在运行中一键点选 `Plan` 可在 1–2 秒内无副作用自动中断并用 `Plan` 重答，弥补极少数隐晦语义长尾，同时彻底消除 8.5s 阻塞与 87% 外呼失效率。
- **[Risk] `handle.reload()` 在空闲态跨阶段切换或运行中切换时会带来约 0.5s–1.5s 的会话重连开销** → **Mitigation**: 仅在**手动切档**（用户主动点击，预期明确）且**运行中或跨阶段**时调用 `reload()`；自动 `agent.prompt.before` 升/降档优先走零重载开销的 `setModel` + `setThinking` + `setMode`（启用原生 `plan` 模式后本身即具备模式级指令约束），避免每次自动切换都触发重连延迟。
- **[Risk] `handle.reload()` 中断旧回合后紧接 `handle.send(latestUserText)` 的并发时序可能遇到会话尚未回到 `idle`** → **Mitigation**: `reopenAgentSession` 在服务端持有 `runLifecycleMutation` 锁并在 `cancelAgentRunBefore` 完成后才返回 `reload()` Promise；Actuator 在 `reload()` 完成后增加轻量状态确认并在异常时安全降级为 `interrupted_awaiting_user` 而非静默吞错。
- **[Risk] 现存 9,000+ 行旧测试文件（`tests/server.test.ts`、`tests/client.test.ts`）包含大量针对旧 HTTP 路由器的用例** → **Mitigation**: 拆分新增 3 个高内聚深模块测试文件（`turn-policy-engine.test.ts`、`session-state-ledger.test.ts`、`runtime-actuator.test.ts`），删除已下线 HTTP 路由器专属用例，保留所有跨插件契约、权限、Team Editor 与回归用例。

## Migration Plan

1. **向后兼容迁移（无停机）**：`SETTINGS_SCHEMA_VERSION` 从 `12` 升级为 `13`，自动迁移 `~/.paseo/plugin-settings/agent-harness/agent-harness-settings.json`，保留所有用户自定义的模型映射、专家配置、门禁等级与确认词。
2. **元数据平滑演进**：`HarnessAgentMetadata` 新增的可选字段（`authority`、`epochId`、`epochStartTurn`、`epochCompletedTurns`、`activeTurn`）均允许缺省，存量活跃会话无需重启即可无缝读取。
3. **验证与回滚**：先运行定向单测（新 3 个深模块测试 + 既有 `server.test.ts` / `client.test.ts` / `settings.test.ts`）、`npm run typecheck:custom-plugins`、`npm run lint` 与 `agent-harness-audit` 核验；因全部改动局限在 `plugin-custom/agent-harness/` 目录（零改动 Paseo 核心协议），如出现异常可直接 `git revert` 单插件回滚。
