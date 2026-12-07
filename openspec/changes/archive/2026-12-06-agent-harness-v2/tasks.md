# Tasks

## 1. 契约、配置 Schema v13 与 Antigravity 原生 Plan 实测

- [x] 1.1 在独立只读探针中验证本机 Antigravity CLI（`agy`）的原生 `modeId: "plan"` 行为（读文件/只读搜索是否放行、`ask_question` 是否正常、写源码是否受控、切回 `full-access` 是否无异常），并将实测结论写入 `plugin-custom/agent-harness/GUIDANCE.md`（验证：保留可复现命令与结果记录）
- [x] 1.2 在 `plugin-custom/agent-harness/shared/types.ts`、`shared/contracts.ts` 与 `shared/presets.ts` 中扩展纯 Zod 向后兼容契约：为 `HarnessAgentMetadata` 新增可选的 `authority`（`auto | user_epoch | pinned_session | label_lock`）、`epochId`、`epochStartTurn`、`epochCompletedTurns`、`activeTurn` 字段；为 `harnessSwitchTierRpc` 扩展 `pinMode` 入参及 `applyAction`（`applied_idle | restarted_and_replayed | interrupted_awaiting_user | applied_next_turn_fallback`）出参；在 `BUILTIN_SLASH_COMMAND_ROUTES` 补齐 `/to-spec`、`/opsx:*` 并依据 1.1 实测结果对齐 `BUILTIN_PROVIDER_MODES.antigravity.supportsNativePlanMode`（验证：`npm run typecheck:custom-plugins` 通过且 `AssertMetadataParity` 类型守卫绿灯）
- [x] 1.3 在 `plugin-custom/agent-harness/shared/settings.ts` 与 `shared/config-resolver.ts` 中实现 `SETTINGS_SCHEMA_VERSION = 13` 无损迁移（新增 `autoStepUpPlanOnDiscussion`、`immediateSwitchOnManualTier`，安全容错并剥离/忽略热路径 `router*` 遗留字段，保留所有自定义模型映射、专家配置、门禁等级与确认词），并在 `tests/settings.test.ts` 中补充 v12 -> v13 迁移回归测试（验证：`npx vitest run plugin-custom/agent-harness/tests/settings.test.ts --bail=1` 通过）

## 2. 深模块一：零延迟双向意图决策引擎 (`TurnPolicyEngine`)

- [x] 2.1 新建 `plugin-custom/agent-harness/shared/turn-policy-engine.ts`，实现 `< 0.5ms` 纯函数 `evaluateTurn(input) -> TurnPolicyDecision`：包含 Layer 1（bypass / label / workflow / 斜杠命令 / 显式切档口令 / `AuthorityLease` 保护）、Layer 2（`exec -> design` 双向竞争评分与迟滞门限、`design -> exec` 周期隔离 + `CLARIFYING`/`PROPOSAL_READY` 上下文感知 + 多条编号审批识别如 `"一、...二、同意。三、同意"`、收敛 `fast` 档仅限明确轻量意图），输出结构化 `scores`、`signals`、`matchedRule` 与 `skipReason`（验证：纯函数零 IO 依赖且单次评估耗时 < 1ms）
- [x] 2.2 新建 `plugin-custom/agent-harness/tests/turn-policy-engine.test.ts`，覆盖真实生产日志全部回归场景（`0520525e` T1/T2/T5/T6/T15、`8f957764` T1/T2/T3/T4、`aa758ed2` T2/T3/T4/T5、手切 `plan` 首轮发 `"继续"` 保护、`pinned_session` 锁定、排查报错含 `"你怎么看"` 不误升档、澄清态 `"yes, go"` 不早降档），确认所有用例绿灯（验证：`npx vitest run plugin-custom/agent-harness/tests/turn-policy-engine.test.ts --bail=1` 通过）

## 3. 深模块二：三态分离账本 (`SessionStateLedger`)

- [x] 3.1 新建 `plugin-custom/agent-harness/shared/session-state-ledger.ts`，实现不可变三态账本转移函数（`initLedger`、`applyPreTurnDecision`、`freezeActiveTurn`、`settleTurnAfter`、`applyManualSwitch`、`setPinAuthority`、`reconcileExternalSnapshot`）及与 `HarnessAgentMetadata` 的双向无损投影，确保运行中切档不污染 `activeTurn`、`lastBilled` 严格取自 `activeTurn`、`epochCompletedTurns` 仅在同 `epochId` 时累加（验证：`npm run typecheck:custom-plugins` 通过）
- [x] 3.2 新建 `plugin-custom/agent-harness/tests/session-state-ledger.test.ts`，验证旧版 v1 元数据平滑升格、运行中手动切档后旧回合结束/取消不污染新周期计费与计数、原生模型选择器切换授予 `user_epoch` 租约与角色恢复边界（验证：`npx vitest run plugin-custom/agent-harness/tests/session-state-ledger.test.ts --bail=1` 通过）

## 4. 深模块三：立即生效控制面 (`RuntimeActuator`) 与服务端瘦身集成

- [x] 4.1 新建 `plugin-custom/agent-harness/server/runtime-actuator.ts`，集中封装 `applyTransition` 与 `applyManualSwitch`：实现空闲态切档（含跨阶段 `handle.reload()` 刷新横幅）、运行中无写副作用切档（`handle.reload()` 中断重载 + 自动 `handle.send(latestUserText)` 重放原问题）、运行中已有写副作用切档（安全中断并等待用户）以及无 `reload` 宿主时的 `applied_next_turn_fallback` 降级，并补充 `tests/runtime-actuator.test.ts`（验证：`npx vitest run plugin-custom/agent-harness/tests/runtime-actuator.test.ts --bail=1` 通过）
- [x] 4.2 重构 `plugin-custom/agent-harness/index.server.ts` 与 `server/rpc-handlers.ts`：接入 `TurnPolicyEngine`、`SessionStateLedger` 与 `RuntimeActuator`；彻底移除同步热路径上的 `agent-intent-router.ts` 调用及 6 个零散内存 `Map/Set` 副作用缓存；修复 Turn 1 未锁定自定义模型时同步下发目标档位 `thinkingOptionId`（`standard -> high`）；完善所有 `step_up_skipped` / `step_down_skipped` / `manual_switch` 的 `debug-trace` 结构化分值审计；删除或归档不再被引用的 `server/agent-intent-router.ts`（验证：更新并运行 `npx vitest run plugin-custom/agent-harness/tests/server.test.ts --bail=1` 与 `tests/intent-detector.test.ts` 全部通过）

## 5. 前端设置页精简、Popover 立即生效反馈与文档同步

- [x] 5.1 更新 `plugin-custom/agent-harness/client/harness-popover.tsx` 与 `client/metadata-utils.ts`：依据 `applyAction` 展示准确的中英文状态提示（`已立即切换并重新执行` / `已中断当前回合并切换就绪` / `已切换`）；新增当前会话「锁定/解锁档位」（`pinned_session`）快捷切换按钮并对齐 `authority` 徽章展示；清理已下线的外部 Router UI 逻辑并精简 `client/settings-screen.tsx` 为本地零延迟双向策略配置面板（验证：更新并运行 `npx vitest run plugin-custom/agent-harness/tests/client.test.ts --bail=1` 通过）
- [x] 5.2 同步更新 `plugin-custom/agent-harness/README.md` 与 `plugin-custom/agent-harness/GUIDANCE.md`，反映 Agent Harness v2 的 0ms 双向策略引擎、三态账本与手动切档立即生效机制（验证：文档无过时 HTTP Router 说明且链接有效）

## 6. 跨插件兼容与全局质量门禁验证

- [x] 6.1 运行 `npm run typecheck:custom-plugins`、`npm run lint -- plugin-custom/agent-harness/` 与 `npm run format:check`，确认零类型/Lint/格式告警，并验证 `agent_harness.config.effective.request` 输出仍满足 `paseo-gitea-workflow` 契约字段要求
- [x] 6.2 按 Track L 门禁要求，执行变更分片与独立 `role=review`（`antigravity/gemini-4-neon` + `review.yaml`）双轴审查（Standards + Spec + `ocr delegate`），修复全部高置信度问题后在真实 Paseo 会话上用 `agent-harness-audit` 复验 3 个核心场景（Turn 2+ 讨论方案 0ms 升 `plan`、运行中手切 `plan` 立即重跑、手切 `plan` 后发 `"继续"` 保持 `plan`）

## Workflow follow-up

- 全部实现任务与 Track L 审查门禁通过后，运行 `/openspec-archive-change` 归档 `agent-harness-v2` 并将增量规格同步回主规格 `openspec/specs/agent-harness/capability-harness/spec.md`。
