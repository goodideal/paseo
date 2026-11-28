# Design

## Context

`plugin-custom/team-collab` 当前已运行在单机与 4 节点同构集群（macOS 本机 + Linux 远端节点）之上，提供基于 `team-collab.owner` 的工作区成员绑定、Worktree Git 凭据隔离、未认领提交拦截、`TeamCollabSidebar` 跨节点工作区列表以及单节点 `usage.sqlite` 账单统计（动机与范围详见 `proposal.md`）。

本设计在不启动外部 `agent-observatory` 插件进程、不改动 Paseo 核心包（`packages/*`）的前提下，将多人隔离分诊、原地处置、确定性结果与交接简报、轻量缓存倒计时与日预算预警内化至 `plugin-custom/team-collab`。

## Goals / Non-Goals

**Goals:**

- 保持单一 `team-collab` 插件子进程与单一 `usage.sqlite`（`0600` 权限）存储，通过幂等增量迁移向后兼容既有历史账单数据。
- 严格遵守 Paseo 0.14+ 会话卸载契约：绝不对 `status === "closed"` 的已卸载会话调用 `timeline.refetch()` 或唤醒底层进程的操作。
- 实现多成员与多设备无串扰的已读/稍后处理（Snooze）状态机，并通过客户端 `host-registry` 实现跨节点（Multi-Host）实时分诊与用量台账联邦聚合。
- 在桌面端宽屏与移动端紧凑布局（`layout.compact`）下复用现有双入口（`TeamCollabSidebar` + 升级后的 `TeamUsageScreen`），不增加顶层导航噪音。

**Non-Goals:**

- 不实现全盘扫描 18 种外部 CLI 本地会话目录的离线日志解析器。
- 不实现自动创建一次性 `Heartbeat` 的额度耗尽自动续跑账本，也不修改宿主机原生工作区标签或置顶列表。
- 不在生命周期前置钩子（`agent.create.before` / `agent.open.before`）内 `await` 对同一会话的写操作或通知下发，杜绝生命周期通道死锁。

## Decisions

### 1. 已卸载会话零唤醒保护与按需休眠巡检（Live-Only Timeline Inspection）

- **决策**：服务端维护内存态 `liveAgentIds: Set<string>`，仅在收到 `agent.create.after`、`agent.open.before`、`agent.turn.before`、`agent.turn.after`、`agent.permission.before`、`agent.permission.after` 时标记存活，在 `agent.close.after` 与 `agent.archive.after` 时立即移除；同时在 `agent.permission.after` 中记录 `resolution.behavior === "deny" && resolution.interrupt === true` 的 `10s` 宽限窗口，避免用户主动拒绝中断导致的回合失败被误判为异常报错。时间线读取仅允许在两处触发：
  1. `agent.turn.after` 钩子触发瞬间（此时会话必然在线），复用 `index.server.ts` 既有的单次 `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })` 调用，一次性提取单轮提问摘要、最终助手回复摘要、工具与改动文件统计、PR/MR 链接、停因分类与续推句式引用（当 `turnId` 为空时回退取最后一条 `user_message` 之后的尾段记录）；
  2. 在线运行态巡检器（`TriageMonitor`）：仅当过去 `10m` 内有客户端读取分诊快照时激活，每 `30s` 对满足 `status === "running" && liveAgentIds.has(id)` 的会话（单轮最多抽样 `8` 个）读取末尾 `80` 条时间线，计算待办进度与 `looping / stuck` 异常；超过 `10m` 无客户端读取自动休眠释放订阅。
- **备选方案对比**：若模仿桌面单机脚本定时全量拉取所有会话时间线，会导致 Paseo 守护进程不断重拉起已闲置卸载的 Claude / Codex 子进程，并在不支持二次恢复的 ACP 会话上持续报错。

### 2. `SQLite` 无损扩展架构与敏感凭据脱敏（Idempotent SQLite Schema & Redaction）

- **决策**：继续复用 `<PASEO_HOME>/plugin-data/team-collab/usage.sqlite`（WAL 模式、`0600` 权限），启动时通过 `PRAGMA table_info(turn_events)` 检查并执行幂等迁移，在写入前统一经 `redactSecrets()` 掩码 Bearer Token、`sk-*`、`ghp_*`、`glpat-*`、URL 内嵌口令及 PEM 私钥片段：
  1. **`turn_events` 增量列**：
     - `result_summary TEXT`：最终助手回复去 Markdown 后的纯文本摘要（上限 `240` 字符）；
     - `changed_files_json TEXT`：JSON 结构 `{"files": string[], "totalFiles": number, "editCount": number, "shellCount": number}`（最多保留 `8` 个相对路径）；
     - `tool_call_count INTEGER NOT NULL DEFAULT 0`；
     - `pr_url TEXT`：本轮回复识别出的首个 GitHub/Gitea/GitLab PR/MR 链接；
     - `stop_kind TEXT NOT NULL DEFAULT 'completed'`：取值 `'completed' | 'asks_user' | 'quota' | 'unfinished' | 'silent' | 'failed' | 'canceled'`；
     - `asks_user INTEGER NOT NULL DEFAULT 0`；
     - `nudge_kind TEXT`：取值 `'go-ahead' | 'keep-going' | NULL`；
     - `nudge_quote TEXT`：触发快捷续推的原句脱敏摘录（上限 `120` 字符）；
     - `quota_reset_at TEXT`：解析出的额度恢复 ISO-8601 UTC 时间戳。
  2. **`member_read_receipts` 表**（主键 `(reader_key, agent_id)`）：
     - `reader_key` 格式为 `member:<memberId>`；当终端未选择成员身份时，由客户端生成并持久化稳定标识 `deviceReaderId`（Web 存 `localStorage`，移动端使用会话级 UUID）并传入作为 `device:<deviceReaderId>`；
     - 存储 `workspace_id`、`completion_at`、`read_at`、`snooze_until`（延后 `1h`）与 `ack_issue_key`（已确认的 `looping / stuck / stop` 指纹），最多保留最新 `4000` 条记录并随 `retentionDays` 清理。
  3. **`workspace_handoffs` 表**（主键 `workspace_id`）：
     - 在 `teamCollabWorkspaceAssignRpc` 发生归属变更时记录 `previous_owner_id`、`previous_owner_name`、`current_owner_id`、`current_owner_name`、`assigned_at`；查询时与该工作区最新一条 `turn_events`、实时 Git 分支/脏状态及活跃阻塞项动态拼装为 `WorkspaceHandoffBrief`。
  4. **`budget_alert_events` 表**（主键 `(date, scope_kind, scope_id, level)`）：
     - 记录成员（`member`）或工作区（`workspace`）在本地自然日达到 `'warn_80'`（`80%`）或 `'limit_100'`（`100%`）阈值的触发时刻，保证同一自然日同一级别最多异步触发一次 `server.notifications.send` 通知（不阻塞生命周期回调）：工作区超限通知携带 `open: { type: "workspace", workspaceId }` 以复用设备级成员过滤规则，成员超限通知携带 `open: { type: "screen", screenId: "team-usage", params: { memberId, tab: "ledger" } }`。

### 3. 多人分诊规则、父子代理联动与已读同步机制

- **决策**：
  - **分诊阶段优先级（由高到低）**：`permission`（待批权限） -> `question` / `asks_user`（待回答提问） -> `error` / `quota` / `unfinished` / `silent`（异常停下且未点“知道了”） -> `looping` / `stuck`（运行中死循环或卡死且未确认当前指纹） -> `unread`（已完成未读且未处于 Snooze 窗口内）。
  - **父子代理联动**：当父会话 `status === "idle"` 但同一工作区下存在 `parentAgentId === parent.id` 的子代理仍处于 `running` 或等待审批/提问状态时，父会话在分诊模型中标记为 `delegated_running`（显示活跃子代理数），暂不计入 `unread`；子代理若触发 `permission`、`asks_user` 或 `error`，直接以独立分诊项透出。
  - **多成员已读隔离与 SDK 边界**：当前 Paseo 公开 `PaseoApi` / `PaseoAgentHandle` 未暴露原生 `clearAgentAttention` 方法（仅内部低层 `DaemonClient` 持有）。为严格遵守公开插件 SDK 边界且不入侵私有 IPC，`team_collab.triage.mark_read.request` 以插件 `SQLite` 中的 `(reader_key, agent_id)` 回执水位作为 `team-collab` 分诊中心与侧边栏的唯一真源：始终更新当前 `reader_key` 水位而不影响其他成员；对 `status === "closed"` 会话仅做只读 `refresh()` 元数据核验绝不唤醒进程；用户点击“打开会话”进入 Paseo 原生 Tab 时由宿主自然清除原生提醒（若未来宿主 SDK 公开 `clearAttention` 方法，则仅在归属人本人操作在线会话时按能力探测可选调用）。

### 4. 原地审批与快捷回复客户端直连架构

- **决策**：原地操作直接复用客户端已建立的目标节点 SDK（`getPaseoClient(hostId).agents.ref(agentId)`），不额外绕行服务端自定义代理账本：
  - **就地审批**：仅对 `kind === "tool"` 或带显式 `actions` 的 `kind === "mode"` 请求渲染就地审批卡片，执行前调用 `refresh()` 确认 `requestId` 仍在 `pendingPermissions` 中，再调用 `respondToPermission({ requestId, response })` 并二次 `refresh()` 核实落盘；`Always Allow` 等持久动作要求二次点击确认；`plan` 与 `question` 类型直接调用 `navigation.openAgent(ref)` 打开完整会话页。
  - **快捷回复与内联发送**：当 `nudge_kind` 非空时展示脱敏原句引用及 `继续执行` / `先暂停` 按钮，并支持展开单行文本输入；发送前通过 `refresh()` 校验会话 `lastUserMessageAt` 与 `activeTurn` 未发生跨轮漂移，再调用 `handle.send(text, { activeTurnBehavior })`。
  - **跨成员防误触**：当目标工作区归属于其他人类成员（`owner.kind === "member" && owner.id !== actingMemberId`）时，点击批准/拒绝或发送回复前弹出内联确认条，提供“仅代为执行本次操作”与“同时将工作区交接给我并执行”两个明确选项。

### 5. 轻量化 Prompt Cache 倒计时策略

- **决策**：
  - **Claude 系精确模式**：仅针对近 `6h` 有活动且未归档的 Claude Provider（含 `extends` 指向 `claude` 的自定义 Provider）会话，定位 `$CLAUDE_CONFIG_DIR/projects`（或 `~/.claude/projects`）下对应 `sessionId.jsonl`，以 `O_RDONLY | O_NOFOLLOW` 从文件末尾按 `256KB -> 512KB -> 1MB` 阶梯尾读，通过 `(dev, ino, size, mtimeMs)` 缓存解析结果，提取最近一次 `ephemeral_5m_input_tokens` 或 `ephemeral_1h_input_tokens` 写入的 `touchedAt + ttlMs` 及 `compact_boundary` 压缩冷却标记。服务端仅返回 `expiresAt` 与 `revision`，客户端本地计时并在剩余 `<= 60s`（`1h` 档为 `<= 5m`）切换琥珀色警示。
  - **其他缓存 Provider 估算模式**：对非 Claude 系但最近一轮 `lastUsage.cachedInputTokens > 0` 的活跃会话（如 Codex / OpenAI），基于最近一轮结束时间 `+ 5m` 计算带 `estimated: true` 标记的参考倒计时，零磁盘 I/O。

### 6. 客户端跨节点联邦聚合与双视图界面布局

- **决策**：扩展 `client/host-registry.ts` 中每个注册 Host 实例的能力接口，新增 `fetchTriageSnapshot`、`markTriageRead` 与 `fetchUsageLedger`。全屏页 `TeamUsageScreen` 演进为双视图中枢（保持路由 ID `team-usage` 兼容既有书签与底部入口）：
  - **顶部公共控制栏**：当前终端成员身份选择器 + Host 范围选择器（`全部在线节点` / 指定单节点）+ 顶部分段切换（`实时分诊 Triage` | `用量台账 Ledger`）。
  - **视图 1：`实时分诊 (Triage)`**：
    - 筛选胶囊：`@我的待办`（已选身份时默认选中） / `全部待处理` / `未认领阻塞` / `已完成未读` / `运行中（含后台子代理）`；
    - 宽屏采用“左分诊卡片流 + 右侧选中项交接简报与完整审批详情”双栏布局，移动端（`layout.compact`）采用单列卡片折叠展开与底部操作区；
    - 每张分诊卡片展示：`Host 徽标`、`项目 › 分支`、`@归属成员`、状态与停因/死循环原因一句话说明、Prompt Cache 倒计时胶囊、最新产出摘要，以及就地审批/快捷回复/标记已读/Snooze `1h`/打开会话按钮。
  - **视图 2：`用量台账 (Ledger)`**：
    - 支持汇总全部已连接在线节点的 `totals`、`byMember` 与 `recentTurns`（并发拉取合并，离线或旧版本节点优雅降级并在顶部提示部分节点未计入）；
    - `RecentTurnRow` 升级为同时展示提问摘要、最终结果摘要、改动文件标签、停因色点与关联 PR/MR 跳转入口。
  - **`TeamCollabSidebar` 与 `WorkspaceOwnerPopover` 联动**：
    - 侧边栏一级/二级筛选器整合当前成员视角的待办与未读计数，分组头展示成员今日费用及日预算 `80% / 100%` 预警色标，工作区行按优先级展示单个最紧急标签（待审批 / 追问 / 死循环或卡死 / 额度耗尽 / 未读 / Cache 倒计时）；
    - 顶栏 `WorkspaceOwnerPopover` 与侧边栏 `0.5s` 悬停详情卡新增「最近产出与交接简报」区块及“复制交接摘要”按钮。

## Risks / Trade-offs

- **[多节点版本漂移风险]** -> 本机升级新版 `team-collab` 后，某台远端 Linux 节点可能仍运行旧版插件、尚未注册 `team_collab.triage.snapshot.request`。**缓解措施**：客户端跨节点调用统一捕获未注册 RPC 错误并降级回退至旧版 `team_collab.sidebar.snapshot.request` 与 `useAgents` 基础状态，界面标注该节点为“基础观测模式”，绝不阻断整体视图渲染。
- **[Claude 会话日志路径差异或代理改写]** -> 自定义 `CLAUDE_CONFIG_DIR` 或网关代理剥离 `cache_creation` 字段时无法解析精确 TTL。**缓解措施**：找不到日志或无 `cache_creation` 字段时静默回退至 `lastUsage.cachedInputTokens` 估算或隐藏倒计时，不报错、不扫全盘。
- **[正则规则误判礼貌结语为追问]** -> 模型回复末尾常见“如有其他问题请随时告诉我”。**缓解措施**：复用经验证的礼貌结语黑名单（`SIGN_OFF` 过滤）与句尾锚定规则，仅对明确请求用户拍板、提供信息或确认下一步的句式标记 `asks_user` 与 `nudge_kind`。

## Migration Plan

1. **存储自动迁移**：新版插件服务端启动时自动对 `usage.sqlite` 执行列检查与 `ALTER TABLE` / `CREATE TABLE IF NOT EXISTS`，无需人工脚本干预；若回滚旧版插件，新增列与新表被旧版 SQL 查询自然忽略，历史账单不受影响。
2. **热重载部署**：开发验证完成后通过 `npm run typecheck:custom-plugins` 与 `paseo plugin reload team-collab` 在线平滑切换，不重启 `:6767` 主守护进程；远端 Linux 节点通过 `install-local` / `ai-env-deploy` 同步插件目录后重载即可。
