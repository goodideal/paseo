# Tasks

## 1. Phase 1A — 共享协议、纯规则分类器与凭据脱敏引擎 (`plugin-custom/team-collab/shared/`)

- [x] 1.1 在 `shared/settings.ts` 与 `shared/contracts.ts` 新增 `dailyMemberBudgetUsd`、`dailyWorkspaceBudgetUsd` 策略项，以及 `team_collab.triage.snapshot.request`、`team_collab.triage.mark_read.request` 契约与扩展后的 `RecentTurnRecord` / `WorkspaceHandoffBrief` / `CacheWarmthEntry` / `BudgetStatusEntry` Schema，运行 `npm run typecheck:custom-plugins` 验证类型与边界通过
- [x] 1.2 实现 `shared/turn-classifier.ts`（含 `redactSecrets` 敏感凭据掩码、`classifyTurnStop` 停因与重置时间解析、剔除礼貌客套结语的 `replyAsksUser` / `detectReplyNudge`、本轮改动文件与 PR/MR 链接提取），编写并运行 `npx vitest run plugin-custom/team-collab/tests/turn-classifier.test.ts --bail=1` 验证通过
- [x] 1.3 实现 `shared/live-issue.ts` 与 `shared/permission-view.ts`（含末尾工具链 `looping` 重复/乒乓/契约报错检测、`stuck` `10m`/`45m` 卡死检测、轮询命令豁免、以及 `tool`/`mode` 权限动作解析与 `Always Allow` 持久授权判定），编写并运行 `npx vitest run plugin-custom/team-collab/tests/live-issue.test.ts --bail=1` 验证通过

## 2. Phase 1B — 服务端 `SQLite` 升级、在线分诊巡检与轻量缓存时钟 (`plugin-custom/team-collab/server/`)

- [x] 2.1 升级 `server/usage-ledger.ts`：实现 `usage.sqlite` 幂等迁移（`turn_events` 增量列、`member_read_receipts`、`workspace_handoffs`、`budget_alert_events` 表）、按 `(readerKey, agentId)` 隔离的已读/Snooze/`ack_issue` 存取、工作区交接记录写入及扩展查询，编写并运行 `npx vitest run plugin-custom/team-collab/tests/usage-ledger.test.ts --bail=1` 验证旧库升级与多成员回执零串扰
- [x] 2.2 实现 `server/cache-warmth.ts`（对近 `6h` 活跃 Claude 系会话执行 `O_RDONLY | O_NOFOLLOW` `<= 1MB` 阶梯尾读解析 `5m`/`1h` TTL 与 `compact_boundary` 冷却态，对其他 `cachedInputTokens > 0` 会话提供 `lastTurnEndedAt` 估算），编写并运行 `npx vitest run plugin-custom/team-collab/tests/cache-warmth.test.ts --bail=1` 验证通过
- [x] 2.3 实现 `server/triage-monitor.ts` 并接入 `index.server.ts`：维护 `liveAgentIds` 集合确保绝不唤醒 `status === "closed"` 会话、复用 `agent.turn.after` 单次 `wholeTurns: true` 尾页拉取、监听 `agent.permission.after` 追踪拒绝中断宽限态、实现 `30s` 节流在线巡检与 `10m` 无读者自动休眠、落实父子代理完成未读压制规则、处理 `team_collab.triage.*` RPC 并在日预算 `100%` 超限时异步触发去重 `server.notifications.send`，编写并运行 `npx vitest run plugin-custom/team-collab/tests/triage-monitor.test.ts --bail=1` 验证通过

## 3. Phase 2 — 跨节点联邦聚合与「团队态势与台账中心」双视图 (`plugin-custom/team-collab/client/`)

- [x] 3.1 扩展 `client/host-registry.ts` 与新增 `client/federated-observability.ts`：支持并发拉取并合并全部在线 Host 的分诊快照与用量台账（支持单 Host 过滤，并对未升级 RPC 的旧版远端节点自动回退至基础状态快照），编写并运行 `npx vitest run plugin-custom/team-collab/tests/host-registry.test.ts --bail=1` 验证多节点合并与混合版本降级通过
- [x] 3.2 实现 `client/in-place-actions.tsx` 与 `client/handoff-card.tsx`：封装基于 `getPaseoClient(hostId).agents.ref(agentId)` 的 `tool/mode` 原地审批面板（持久授权二次确认、`plan/question` 跳转原会话）、带 `refresh()` 轮次前置校验的快捷续推与单行回复、跨成员写操作二次确认（支持可选同步接管归属权）及一键复制工作区交接简报，编写并运行 `npx vitest run plugin-custom/team-collab/tests/in-place-actions.test.ts --bail=1` 验证通过
- [x] 3.3 升级 `client/usage-screen.tsx` 为双视图中枢（`实时分诊 Triage` + `用量台账 Ledger`）：实现桌面双栏与移动端 `layout.compact` 自适应分诊流、本地读秒 Cache 倒计时胶囊、升级含脱敏产出摘要与改动文件标签的 `RecentTurnRow`，运行 `npm run typecheck:custom-plugins` 验证通过

## 4. Phase 3 — 侧边栏增强、预算设置、双语词条与文档同步 (`plugin-custom/team-collab/`)

- [x] 4.1 升级 `client/sidebar-view.tsx`、`client/sidebar-row.tsx`、`client/owner-popover.tsx` 与 `shared/sidebar-model.ts`：接入当前视角成员待办/未读计数筛选、分组头日预算 `80%`/`100%` 预警色标、行内高优状态与 Cache 倒计时标记，以及顶栏归属弹层与 `0.5s` 悬停卡中的交接简报展示，更新并运行 `npx vitest run plugin-custom/team-collab/tests/sidebar-model.test.ts --bail=1` 验证通过
- [x] 4.2 在 `client/settings-screen.tsx` 新增 `dailyMemberBudgetUsd` 与 `dailyWorkspaceBudgetUsd` 配置项，补齐 `client/locales/zh-CN.json` 与 `client/locales/en.json` 全部新增双语词条，同步更新 `plugin-custom/team-collab/OVERVIEW.md` 与 `plugin-custom/README.md`，运行 `npx vitest run plugin-custom/team-collab/tests/sidebar-ui-i18n.test.ts --bail=1` 验证键值对称通过

## 5. 跨模块集成校验与双重质量门禁

- [x] 5.1 执行 `npm run typecheck:custom-plugins`、`npm run typecheck`、`npm run lint -- plugin-custom/team-collab` 与 `npm run format:check`，确认类型、SDK 导入物理边界、代码规范与格式全部零告警通过
- [x] 5.2 执行 `paseo plugin reload team-collab` 验证插件热重载无异常（严禁重启 `:6767` 主守护进程），并通过 `code-reviewer` 双轴独立审查与 `agy + ocr delegate` 规则门禁获得 `APPROVE`

## Workflow follow-up

- 待实施与双重质量门禁通过后，运行 `/openspec-archive-change` 将 `team-collab-observability-hub` 归档至 `openspec/specs/team-collab/observability-hub/spec.md`。
