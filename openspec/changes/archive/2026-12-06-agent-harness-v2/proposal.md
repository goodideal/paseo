# Proposal

## Why

基于 2026-11-25 至 2026-12-06 共 4,305 条追踪日志、557 个 Agent 与 26,041 行源码的全盘复盘，现有 `agent-harness` 存在五项结构性缺陷：外部 HTTP 语义路由在同步热路径上失效率高达 87%（524 次回退 vs 约 80 次命中，最大阻塞 8.5s）；Turn 2+ 处于 `standard` 时完全无法根据自然语言讨论需求/技术方案自动升档至 `plan`（最近 11 次手动切换中 10 次被迫人工切 `plan`）；`desired` / `activeTurn` / `lastBilled` 三态混写导致运行中手切既不立即生效又污染计费账目与 `planTurnCount`；手动切 `plan` 缺乏租约保护导致下一句 `"继续"` 被历史轮次反杀降回 `standard`；Antigravity 已支持原生 `plan` 模式却仍被硬编码关闭且中途切换不刷新 System Prompt。继续在 4,567 行的 `index.server.ts` 上逐点打补丁只会加剧复杂度与回归风险，需要对 `agent-harness` 的路由算法、状态机与运行时控制面进行一次架构级重构（Agent Harness v2）。

## What Changes

- **BREAKING · 移除同步热路径上的外部 HTTP 语义路由器**：下线 `agent-intent-router.ts` 在 `agent.create.before` / `agent.prompt.before` / `agent.turn.before` 热路径中的外呼逻辑，改为纯本地 **0ms（< 0.5ms）双向意图决策引擎**；设置页移除外部 Router 模型与鉴权配置面板（保留配置 Schema 向后兼容迁移至 `v13`）。
- **新增 0ms 双向意图决策引擎 (`TurnPolicyEngine`)**：
  - 支持任意轮次（Turn 0 及 Turn 2+）在 `exec` <-> `design` <-> `review` 之间以 0ms 延迟双向流转；
  - 采用“Layer 1 硬权限/斜杠与显式口令/人机租约 + Layer 2 竞争评分器与迟滞门限 + 上轮助手状态感知（`CLARIFYING` vs `PROPOSAL_READY`）”三层纯函数架构；
  - 补全 `/to-spec`、显式切档口令、多条编号审批答复（如 `"一、...二、同意。三、同意"`），并收紧 `fast` 档自动降级仅限明确轻量任务。
- **重构三态分离账本与人机控制权租约 (`SessionStateLedger`)**：
  - 将会话状态显式拆分为 `desired`（期望配置与 Epoch）、`activeTurn`（回合启动时冻结快照）与 `lastBilled`（回合结束后仅由 `activeTurn` 结算）；
  - 引入 `authority`（`auto | user_epoch | pinned_session | label_lock`）与 `epochId` / `epochStartTurn` / `epochCompletedTurns` 隔离计数，确保手动切换 `plan` 后首轮绝对受保护（`"继续"` 绝不反杀），且弹窗新增可选“锁定档位”控制。
- **升级手动切换为“真正立即生效” (`RuntimeActuator`)**：
  - 空闲态切换：立即同步 `model` / `thinking` / `mode`，跨阶段时通过 `handle.reload()` 刷新 `appendSystemPrompt` 横幅，授予 `user_epoch` 租约；
  - 运行中切换（无非白名单写副作用）：自动 `handle.reload()` 中断旧回合、切换新档位并刷新阶段横幅，随后自动重放本轮原始用户提示词；
  - 运行中切换（已产生文件修改/写工具调用）：自动 `handle.reload()` 中断旧回合、切换新档位并刷新横幅，停止等待用户输入而不盲目重放写操作。
- **Antigravity 原生 `plan` 模式探测与 Turn 1 Thinking 对齐**：
  - 先经实测验证 `antigravity` 原生 `modeId: "plan"` 对只读调研与 `ask_question` 的兼容性，验证通过后默认开启 `supportsNativePlanMode: true`（不兼容则自动回退至 `reload()` 横幅刷新 + 事后检测）；
  - 修正 Turn 1 默认 `standard` 保留旧 `medium` thinking 的缺陷，未锁定用户自定义模型时统一对齐目标档位的 `providerThinkingMappings`。
- **深模块瘦身**：将 4,567 行的 `index.server.ts` 拆分为薄 Hook 绑定层 + 3 个高内聚深模块（`TurnPolicyEngine`、`SessionStateLedger`、`RuntimeActuator`），消除 6 个分散内存 `Map/Set` 副作用缓存。

## Capabilities

### New Capabilities

<!-- 本次所有能力均为对既有 agent-harness/capability-harness 规格的演进与重构，不新增碎片化孤立 capability。 -->

### Modified Capabilities

- `agent-harness/capability-harness`: 将同步外部 HTTP 语义路由替换为 0ms 本地双向决策引擎（`TurnPolicyEngine`）；引入三态分离账本与 `AuthorityLease` 租约隔离（`SessionStateLedger`）；将手动切档升级为基于安全副作用检测的立即生效控制面（`RuntimeActuator`）；更新 `SETTINGS_SCHEMA_VERSION = 13` 迁移规则与设置页精简；对齐 Turn 1 Thinking 与 Antigravity 原生 `plan` 模式门控策略。

## Impact

- **核心代码影响**：
  - 新增深模块：`plugin-custom/agent-harness/shared/turn-policy-engine.ts`、`plugin-custom/agent-harness/shared/session-state-ledger.ts`、`plugin-custom/agent-harness/server/runtime-actuator.ts`；
  - 重构瘦身：`plugin-custom/agent-harness/index.server.ts`、`plugin-custom/agent-harness/server/rpc-handlers.ts`、`plugin-custom/agent-harness/shared/lifecycle-state.ts`、`plugin-custom/agent-harness/shared/intent-detector.ts`、`plugin-custom/agent-harness/shared/contracts.ts`、`plugin-custom/agent-harness/shared/types.ts`、`plugin-custom/agent-harness/shared/settings.ts`、`plugin-custom/agent-harness/shared/presets.ts`；
  - 下线清理：从热路径与设置页移除 `plugin-custom/agent-harness/server/agent-intent-router.ts` 及对应 Router 配置 UI（`client/settings-screen.tsx`、`client/harness-popover.tsx`、`client/metadata-utils.ts`）；
  - 兼容守护：保持跨插件 RPC 契约 `agent_harness.config.effective.request`（供 `paseo-gitea-workflow/server/harness-bridge.ts` 消费）与已有持久化元数据向后兼容（所有新增字段为可选字段，遵循纯 Zod Wire Schema 规则）。
- **测试与文档影响**：围绕 3 个深模块 Seam 重构单元测试与端到端回归测试（覆盖最近 3 次真实故障场景），同步更新 `plugin-custom/agent-harness/README.md` 与 `GUIDANCE.md`。
- **非目标（Non-goals）**：不修改 Paseo 核心 WebSocket 协议（`packages/protocol`）或 `agy` 二进制本身；不引入新的外部 LLM 依赖；不改动 `agent-team` 工作区团队声明模型与 `reviewGateMode` 两级审查门禁契约。
