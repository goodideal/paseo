# Proposal

## Why

当前 `plugin-custom/team-collab` 已具备工作区成员归属绑定、Git Worktree 凭据隔离、未认领提交拦截与基础单节点 `SQLite` 用量账单能力，但在多人共享守护进程及 4 节点同构集群（本机 macOS + 远端 Linux 算力节点）下，仍缺乏结果导向（Results-First）的实时会话态势分诊与跨成员交接上下文：成员必须在多个工作区与节点间逐一切换才能发现待审批请求、追问阻塞、死循环卡死或已完成未读结果；跨成员拖拽交接工作区时仅有前 100 字提问摘要而无产出结论与改动文件明细；且直接启用外部 `agent-observatory` 插件会引入双份全量事件监听、18 类 CLI 历史目录重度扫盘及单人全局已读状态互相覆盖的问题，违背本仓库“仅保留 4 个正交本地定制插件”的工程约束。

## Goals & Success Metrics

### Goals

1. **单插件收敛团队可观测与协同调度**：在不启用外部 `agent-observatory` 子进程、不新增模型调用（零额外 Token 开销）的前提下，于 `team-collab` 内建按成员隔离的待办分诊与未读队列（Team Triage & Unread Queue）。
2. **缩短跨工作区与跨节点阻塞响应路径**：支持在升级后的「团队态势与台账中心（Team Center）」及侧边栏悬浮卡中直接完成工具/模式权限审批、一键快捷续推与单行回复，并打通客户端跨节点（Multi-Host）联邦数据聚合。
3. **补齐跨成员工作区交接与成本防线**：确定性提取并脱敏持久化每轮最终结论、改动文件与停因分类以生成工作区交接简报（Handoff Brief），同时提供轻量化 Prompt Cache 冷却倒计时与日预算阈值预警。

### Success Metrics

| 指标 (Metric)                                   | 当前基线 (Baseline)                                                   | 目标值 (Target)                                                    | 验证方式                                             |
| :---------------------------------------------- | :-------------------------------------------------------------------- | :----------------------------------------------------------------- | :--------------------------------------------------- |
| 活跃可观测子进程与全盘日志扫描器数量            | 若开启 `agent-observatory` 需额外 1 个常驻子进程 + 18 类 CLI 目录扫描 | `0` 新增插件进程、`0` 全量历史目录扫描（全部收敛于 `team-collab`） | `paseo plugin ls` 与代码静态边界检查                 |
| 已卸载会话（`status === "closed"`）被动唤醒次数 | 误调 `timeline.refetch` 或原生清提醒会重拉起底层进程                  | `0` 次（分诊读取、标已读与摘要展示全程不唤醒已卸载会话）           | 集成单测断言 `closed` 会话 `timeline.refetch` 零调用 |
| 多人已读回执串扰率                              | 单人全局回执下队友标已读会清除归属人待办（100% 串扰）                 | `0%`（按 `(memberId, agentId)` 独立持久化回执水位）                | 多成员并发标已读与 Snooze 单测                       |
| 观测与摘要附加 LLM Token 消耗                   | 后台 Digest/Review 方案每轮额外消耗模型算力                           | `0` Token（100% 纯规则确定性解析）                                 | 服务端无 `agents.create` / 模型请求调用              |
| 跨工作区工具审批交互步数                        | 需切换节点 -> 打开工作区 -> 切入 Agent Tab -> 审批（4 步）            | 在分诊视图或侧边栏悬浮卡内 1 步直达（跨成员或持久授权为 2 步确认） | 客户端交互单测与实机走查                             |

### Non-Goals

- **不引入后台 LLM 自动总结或 AI 代码审查**：摘要与停因均通过确定性规则提取；代码质量门禁继续由 `agent-harness`（`agy + ocr delegate`）与 `gitea-workflow` 负责。
- **不重复实现定时任务与延时发送账本**：周期性运行与唤醒完全复用 Paseo 原生 `Schedule` 与 `Heartbeat`，不移植 `agent-observatory` 的额度耗尽自动建心跳续跑状态机。
- **不改写 Paseo 原生工作区标签与原生置顶列表**：状态标记直接在 `TeamCollabSidebar` 与 `Team Center` 渲染，避免污染宿主机用户自定义标签。
- **不新增顶层侧边栏导航入口或右栏常驻面板**：升级现有 `TeamCollabSidebar` 与 `TeamUsageScreen`，保持界面克制。

## User Stories

| ID   | 用户故事 (User Story)                                                                                                                                                                                               | 优先级 |
| :--- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----- |
| US-1 | 作为多节点并行开发的成员，我希望在单一分诊视图看到所有在线节点上归属 `@me` 的待审批、待回答提问、异常停下、运行中打转/卡死及已完成未读会话，以便按紧急度集中处理而不必逐个点开工作区。                              | P0     |
| US-2 | 作为团队成员，我希望直接在分诊卡片上查看待批工具的完整命令与参数并原地批准/拒绝，或对征求继续的会话一键回复“继续执行”，同时在误触队友运行中会话或选择 `Always Allow` 时受到二次确认保护。                           | P0     |
| US-3 | 作为接收队友交接工作区的成员，我希望在顶栏归属人弹层与侧边栏详情卡直接看到上一棒成员最近一轮的产出摘要、修改文件清单、关联 PR/MR 链接与当前阻塞原因，以便快速接手上下文。                                           | P0     |
| US-4 | 作为高频使用 Claude Code / Codex 的开发者与团队负责人，我希望直观看到活跃会话的 Prompt Cache 剩余有效时间倒计时，并在成员或工作区单日费用达到 `80%` / `100%` 预算阈值时收到去重提醒，避免缓存冷启动与异常账单失控。 | P1     |

## What Changes

- **扩展共享协议与设置契约（`plugin-custom/team-collab/shared/`）**：
  - 在 `TeamCollabSettings` 新增可选预算策略字段 `dailyMemberBudgetUsd` 与 `dailyWorkspaceBudgetUsd`（默认关闭/`0`）；
  - 新增确定性规则纯函数模块（停因分类 `quota / asks_user / unfinished / silent`、快捷续推句式识别 `go-ahead / keep-going`、运行中末尾工具链 `looping / stuck` 判定、敏感凭据脱敏 `redactSecrets`）；
  - 在 `shared/contracts.ts` 新增点分命名 RPC：`team_collab.triage.snapshot.request`（支持 `revision` 增量摘要、分诊列表、运行中异常、Cache 倒计时与工作区交接简报）、`team_collab.triage.mark_read.request`（按成员记录已读/知道了/Snooze `1h`，不依赖私有宿主 IPC 清除原生提醒）、扩展 `team_collab.usage.query.request` 与 `team_collab.sidebar.snapshot.request` 返回脱敏结果摘要、改动文件概况与预算状态。
- **升级服务端台账、在线巡检与轻量缓存时钟（`plugin-custom/team-collab/server/`）**：
  - 升级 `usage.sqlite`（保持 `0600` 权限，幂等 `ALTER TABLE` 迁移 `turn_events` 新增 `result_summary`、`changed_files_json`、`tool_call_count`、`pr_url`、`stop_kind`、`asks_user`、`nudge_kind`、`nudge_quote`、`quota_reset_at`，新增 `member_read_receipts`、`workspace_handoffs` 与 `budget_alert_events` 表）；
  - 新增在线分诊协调器 `server/triage-monitor.ts`：严格跟踪本进程已见证存活的会话集合（`liveAgentIds`），在 `agent.turn.after` 复用单次 `wholeTurns: true` 尾页拉取提取产出摘要并异步触发日预算阈值去重通知，监听 `agent.permission.after` 追踪“拒绝并中断”宽限态，对在线 `running` 会话按 `30s` 节流抽样末尾时间线检测 `looping / stuck` 与待办进度，并落实父子代理完成提醒联动规则；
  - 新增轻量缓存时钟 `server/cache-warmth.ts`：仅对近 `6h` 活跃的 Claude 系会话按 `sessionId` 定向尾读末尾 `<= 1MB`（`O_NOFOLLOW`）日志解析精确 `5m` / `1h` 过期时刻与压缩冷却态，对其他含 `cachedInputTokens > 0` 的 Provider 提供基于 `lastTurnEndedAt` 的估算热度参考。
- **升级客户端跨节点「团队态势与台账中心」与侧边栏（`plugin-custom/team-collab/client/`）**：
  - 扩展 `host-registry.ts` 与客户端跨节点聚合层，使全屏页与侧边栏统一支持并发汇总全部已连接在线 Host 的分诊态势与用量台账（含单 Host 过滤器）；
  - 将 `TeamUsageScreen` 升级为双视图中枢（`实时分诊 Triage` + `用量台账 Ledger`）：落地 `tool / mode` 原地审批组件（`Always Allow` 二次确认、`plan / question` 跳转原会话）、带轮次前置校验的快捷回复/单行内联输入、跨成员写操作二次确认（可选同步交接归属权）以及工作区交接简报卡片；
  - 增强 `TeamCollabSidebar`、`SidebarWorkspaceRow`、`WorkspaceOwnerPopover` 与 `TeamCollabSettingsScreen`：透出按当前视角成员计算的待办/未读计数、行内 Cache 倒计时与停因/死循环徽标、交接简报复制入口及日预算阈值设置项，双语词条（`zh-CN.json` / `en.json`）完整对齐。

## Capabilities

### New Capabilities

- `team-collab/observability-hub`: 为多人共享与多节点联邦 Paseo 环境提供按成员隔离的实时会话分诊与未读队列、安全分级原地审批与快捷回复、确定性脱敏产出摘要与工作区交接简报、轻量化 Prompt Cache 热度倒计时及日预算阈值告警。

### Modified Capabilities

<!-- 无既有 openspec/specs 能力域变更 -->

## Agent Execution Contract

### Authoritative Sources

| 来源 (Source)                | 路径 (Path)                                                                                              | 权威裁决范围                                                                |
| :--------------------------- | :------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| OpenSpec 增量规格与设计文档  | `openspec/changes/team-collab-observability-hub/{specs/team-collab/observability-hub/spec.md,design.md}` | 功能需求边界、RPC 协议结构、`SQLite` 表结构与状态转换规则                   |
| Paseo 插件边界与生命周期规范 | `docs/plugins.md`、`packages/plugin/src/`                                                                | 客户端/服务端导入物理隔离、RPC 点分命名、生命周期 Hook 死锁规避约束         |
| Paseo 视觉与跨端交互规范     | `docs/design.md`、`docs/hover.md`、`docs/platform-gating.md`                                             | 语义颜色 Token、桌面悬停与移动端紧凑布局适配                                |
| 本地定制插件维护准则         | `plugin-custom/README.md`                                                                                | 组件函数化包装、零跨层导入、`npm run typecheck:custom-plugins` 与热重载流程 |

### Do Not Touch

| 路径或系统 (Path / System)                                         | 禁止修改原因                                                                                       |
| :----------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| `~/.paseo/plugins/agent-observatory` 及主守护进程 `:6767` 启停状态 | 外部插件仅作只读机制参考，保持停用；严禁重启 `:6767` 主 Paseo 守护进程                             |
| `packages/protocol/`、`packages/server/`、`packages/app/` 核心源码 | 本次能力完全通过 `@getpaseo/plugin` 标准扩展点在 `plugin-custom/team-collab/` 内实现，不侵入核心包 |
| 宿主机原生工作区标签与原生置顶状态                                 | 禁止自动向 Paseo 原生标签系统刷入临时分诊标签，避免污染用户自有分类                                |

### Requirement Verification Map

| 需求域                                                | 验证手段                                                                                                                                 | 验证执行方                        |
| :---------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------- |
| FR-1 多人隔离分诊、停因细分与 `closed` 会话零唤醒保护 | `plugin-custom/team-collab/tests/triage-monitor.test.ts` 与 `read-receipts.test.ts`（Vitest 自动化断言）                                 | `impl-worker` / `qa-verifier`     |
| FR-2 运行中 `looping / stuck` 检测与父子代理联动      | `plugin-custom/team-collab/tests/live-issue.test.ts`（覆盖重复调用、乒乓、参数契约错误及子代理挂起豁免）                                 | `impl-worker` / `qa-verifier`     |
| FR-3 原地审批分级、跨成员防误触与轮次校验快捷回复     | `plugin-custom/team-collab/tests/in-place-actions.test.ts`（校验 `Always Allow` 二次确认、`plan/question` 跳转、跨成员确认及旧轮次拦截） | `ui-specialist` / `qa-verifier`   |
| FR-4 脱敏结果摘要、`SQLite` 幂等迁移与工作区交接简报  | `plugin-custom/team-collab/tests/usage-ledger.test.ts` 与 `handoff-brief.test.ts`（含密钥脱敏与旧库升级测试）                            | `impl-worker` / `qa-verifier`     |
| FR-5 轻量 Claude Cache 尾读倒计时与日预算去重告警     | `plugin-custom/team-collab/tests/cache-warmth.test.ts` 与 `budget-alerts.test.ts`（含 `O_NOFOLLOW` 尾读边界与单日单次通知断言）          | `impl-worker` / `qa-verifier`     |
| FR-6 跨节点联邦聚合双视图 UI、侧边栏联动与双语对齐    | `npm run typecheck:custom-plugins`、`npm run lint`、`sidebar-ui-i18n.test.ts` 及 `code-reviewer` + `ocr delegate` 双重门禁               | `ui-specialist` / `code-reviewer` |

### Stop and Escalate

| 触发条件 (Condition)                                                                                                     | 升级汇报对象 (Escalate To)                 |
| :----------------------------------------------------------------------------------------------------------------------- | :----------------------------------------- |
| 发现任何功能点无法通过现有 `@getpaseo/plugin` SDK 完成、似乎需要改动 `packages/server` 或 `packages/protocol` 核心代码时 | 暂停修改并向用户（项目维护者）汇报方案取舍 |
| `SQLite` 迁移涉及破坏已有 `turn_events` 或 `daily_rollups` 历史统计数据时                                                | 立即停止并上报用户确认无损迁移路径         |
| 门禁审查或测试修复循环超过 5 轮仍未收敛时                                                                                | 暂停自动修复并向用户提交根因诊断报告       |

## Impact

- **影响目录**：全部变更收敛于 `plugin-custom/team-collab/`（`shared/`、`server/`、`client/`、`tests/`、`OVERVIEW.md`）及 `plugin-custom/README.md` 说明同步。
- **数据与协议兼容性**：`usage.sqlite` 采用向后兼容的列追加（`ALTER TABLE ... ADD COLUMN`）与新表创建，保留全部历史账单；新增 RPC 全部采用点分命名（`team_collab.triage.*`），现有 RPC 仅追加可选响应字段，旧客户端缓存与跨节点混合版本连接可平滑降级。
