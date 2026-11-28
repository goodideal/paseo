# team-collab/observability-hub Specification

## Purpose

为多人共享守护进程与跨节点同构集群下的 `team-collab` 插件提供按成员隔离的实时会话待办分诊与未读队列、分级安全的原地权限审批与快捷回复、经脱敏的工作区产出摘要与交接简报，以及轻量化 Prompt Cache 热度倒计时与单日预算阈值预警能力。

## Requirements

### Requirement: 按成员隔离的会话分诊、未读回执与已卸载会话保护 (Member-Scoped Triage, Read Receipts & Unloaded Session Guard)

系统 SHALL 基于会话实时状态、生命周期观测与按成员隔离的回执记录，将工作区活跃 Agent 与 Subagent 划分为待审批（`permission`）、待回答提问（`asks_user`）、异常停下（`error` / `quota` / `unfinished` / `silent`）、运行中异常（`looping` / `stuck`）与已完成未读（`unread`）分诊队列；系统 MUST 按 `(readerKey, agentId)` 独立持久化已读回执、异常确认指纹与 `1h` 稍后处理（Snooze）状态，且在执行分诊计算、摘要读取与标已读操作时 MUST NOT 唤醒或重新加载 `status === "closed"` 的已卸载会话。

#### Scenario: 归属人标已读与队友旁观标已读互不串扰

- **WHEN** 工作区归属成员为 `@alice`，队友 `@bob` 在自己的客户端将该工作区已完成未读会话标记为“已读”或“稍后处理”
- **THEN** 系统在 `SQLite` 中仅写入 `member:bob` 对该会话的回执水位，`@bob` 视图中该会话移出未读队列
- **AND** `member:alice` 的未读队列与宿主机原生 `requiresAttention` 状态保持未读不变，且不依赖未公开的宿主私有 IPC 接口

#### Scenario: 已卸载会话标已读时不拉起底层进程

- **WHEN** 某已完成但未读的 Agent 因闲置已被宿主机卸载（`status === "closed"`），且归属成员点击“标记已读”或“知道了”
- **THEN** 系统仅通过只读 `refresh()` 校验会话元数据并在插件 `SQLite` 中记录回执，使分诊视图与侧边栏计数立即消除未读状态
- **AND** 系统不调用 `timeline.refetch()` 或任何会触发底层 Provider 子进程重拉起的原生接口

#### Scenario: 父会话结束后等待活跃子代理全部停下再计入完成未读

- **WHEN** 顶层父 Agent 当前轮次已结束（`status === "idle"`），但其派生的同一工作区子代理仍处于运行中或待审批状态
- **THEN** 父会话在分诊与侧边栏中呈现为后台子代理运行态，暂不计入“已完成未读”队列
- **AND** 若任一子代理触发待审批、提问或报错，该子代理立即作为独立待处理项出现在分诊队列中；待全部子代理结束后父会话再进入未读队列

### Requirement: 纯规则结束停因细分与在线运行态死循环及卡死检测 (Deterministic Stop Classification & Live Loop/Stuck Detection)

系统 SHALL 在不发起任何额外模型请求的前提下，于轮次结束时识别正常完成、向用户提问（剔除通用礼貌客套结语）、配额/限流耗尽（含恢复时间解析）、工具调用后未收尾及空轮停因；对当前插件进程已见证存活的 `running` 会话，系统 SHALL 按节流周期抽样末尾时间线工具调用序列，检测连续重复调用、双工具乒乓切换、连续参数契约报错（`looping`）以及长时间无进展（`stuck`，排除等待子代理与已知轮询命令），并在无客户端读取超过空闲窗口后自动停止后台抽样。

#### Scenario: 识别工具连续参数契约错误并支持单次指纹确认

- **WHEN** 在线运行中的 Agent 在短间隔内对同一编辑工具连续 `3` 次返回参数契约错误（如目标替换字符串不存在或匹配多处）
- **THEN** 分诊引擎将该会话标记为 `looping` 并在行内展示工具名与重复次数摘要
- **AND** 若用户点击“知道了”，系统记录当前异常 `key` 不再重复计入待办角标，直到该会话进入新轮次或触发不同模式的异常指纹

#### Scenario: 区分额度限流停因与讨论限流代码的正常回复

- **WHEN** 轮次结束且错误信息或助手简短收尾提示明确指出当前账号达到用量/速率上限并给出重置时间（如 `resets 3pm` 或 `2 hours` 后重试）
- **THEN** 系统将该轮次 `stop_kind` 记为 `quota` 并保存解析后的 UTC `quota_reset_at`
- **AND** 当助手回复是在总结业务代码中新增的限流处理逻辑（如“已新增 429 重试单测”）时，系统将其判定为普通 `completed` 而非 `quota`

### Requirement: 分级安全的原地权限审批、快捷回复与跨成员防误触确认 (Safe In-Place Approval, Quick Reply & Cross-Member Guard)

系统 SHALL 支持在分诊中心与侧边栏详情弹层中对 `tool` 请求及带显式选项的 `mode` 请求执行原地批准、拒绝或拒绝并中断；对于跨轮持久生效的授权选项（如 `Always Allow`）以及操作非当前视角成员归属的会话，系统 MUST 要求显式二次确认；对于 `plan` 计划审批与结构化多选 `question` 提问，系统 SHALL 引导跳转至原 Agent 会话页处理；原地快捷回复与内联指令发送前 MUST 核验目标会话的最新轮次标识，拦截过期回复。

#### Scenario: 持久权限选项与跨成员原地操作触发防误触二次确认

- **WHEN** 当前视角成员为 `@alice`，在分诊卡片上对归属于 `@bob` 的待审批命令点击“批准”，或对任意会话点击包含持久效力的 `Always Allow` 选项
- **THEN** 界面不立即下发响应，而是展开内联二次确认提示（跨成员场景提供“仅代为审批”与“同时接管工作区归属并审批”选项）
- **AND** 用户确认后系统先通过 `refresh()` 核实该 `requestId` 仍处于挂起态，再调用 `respondToPermission` 下发决策

#### Scenario: 多设备并发回复同一轮次时拦截过期快捷回复

- **WHEN** 会话停在征求继续的句式（`go-ahead`），设备 A 已发送回复开启新一轮对话，随后设备 B 点击旧分诊卡片上的“继续执行”快捷按钮
- **THEN** 设备 B 发送前经 `refresh()` 检测到 `lastUserMessageAt` 或 `activeTurn` 已推进，拒绝重复下发消息并提示该轮次已更新

### Requirement: 脱敏单轮产出摘要持久化与工作区交接简报 (Redacted Turn Result Summary & Workspace Handoff Brief)

系统 SHALL 在 `agent.turn.after` 阶段提取最终助手回复纯文本摘要（上限 `240` 字符）、本轮编辑/写入的相对文件路径列表（上限 `8` 个）与工具调用统计、以及提及的 PR/MR 链接，经敏感凭据掩码脱敏后持久化至宿主机 `0600` 权限的 `usage.sqlite`；在发生工作区归属交接或查看工作区详情时，系统 SHALL 聚合最近交接记录、实时 Git 分支/脏状态、最近产出摘要与当前阻塞项生成工作区交接简报（Handoff Brief），并支持一键复制。

#### Scenario: 包含敏感令牌的回复在写入台账与交接简报前自动脱敏

- **WHEN** Agent 轮次结束时的回复或命令摘要中包含 `Bearer eyJ...`、`ghp_xxx`、URL 认证口令或私钥头片段，且编辑了 `3` 个源码文件并提及 PR 链接
- **THEN** 写入 `turn_events` 的 `result_summary` 与 `nudge_quote` 自动将敏感凭据替换为掩码占位符，同时完整保留 `3` 个相对文件路径与 PR 链接
- **AND** 后续成员接手工作区打开顶栏归属人弹层或侧边栏悬浮卡时，可直接查看上一任成员、分支状态、脱敏产出摘要与改动文件并一键复制交接文本

### Requirement: 轻量化 Prompt Cache 热度倒计时与单日预算去重告警 (Lightweight Cache Warmth Countdown & Daily Budget Alerts)

系统 SHALL 对近 `6h` 内活跃的 Claude 系会话通过按需尾读（`<= 1MB`，禁止跟随符号链接 `O_NOFOLLOW`）解析精确的 `5m` 或 `1h` Prompt Cache 过期时间与上下文压缩冷却状态，并对其他上报缓存命中 Token 的 Provider 提供轻量时间估算参考；当管理员配置了成员单日预算（`dailyMemberBudgetUsd`）或工作区单日预算（`dailyWorkspaceBudgetUsd`）时，系统 SHALL 在当日累计费用达到 `80%` 与 `100%` 时透出视觉预警，并在达到 `100%` 时触发每自然日每对象最多一次的插件通知。

#### Scenario: Claude 活跃会话缓存即将过期与上下文压缩冷却提示

- **WHEN** 某活跃 Claude Code 会话最近一次请求写入 `5m` 缓存且距过期不足 `60` 秒，随后用户执行上下文压缩（产生 `compact_boundary` 记录）
- **THEN** 过期前客户端本地倒计时胶囊切换为琥珀色预警，压缩完成后再次读取时状态更新为“缓存已冷”

#### Scenario: 成员单日费用突破预算上限时触发单次去重通知

- **WHEN** 设置中配置 `dailyMemberBudgetUsd = 20`，成员 `@alice` 当日累计轮次费用首次达到 `16.20` USD（超过 `80%`）并在后续轮次达到 `20.50` USD（超过 `100%`）
- **THEN** 达到 `80%` 时侧边栏 `@alice` 分组头与态势中心展示琥珀色预算预警但暂不发系统弹窗；达到 `100%` 时切换为红色超限标记并调用 `server.notifications.send` 发送一次超限通知
- **AND** 同一自然日 `@alice` 后续继续产生对话费用时不再重复发送 `100%` 超限通知

### Requirement: 跨节点联邦聚合「团队态势与台账中心」及侧边栏联动 (Cross-Host Federated Team Center & Sidebar Integration)

客户端 SHALL 通过跨节点注册表并发聚合全部已连接在线 Host 的分诊快照与用量台账（支持切换单节点过滤），在原团队用量路由内提供 `实时分诊 (Triage)` 与 `用量台账 (Ledger)` 双视图切换，并在 `TeamCollabSidebar` 同步呈现当前视角成员的待处理/未读计数、行内高优状态标记与中英双语（`zh-CN` / `en`）对齐文案；遇到未升级本扩展协议的远端节点时 SHALL 平滑降级展示基础工作区与会话状态。

#### Scenario: 多节点连接且其中一台远端节点运行旧版插件时平滑聚合

- **WHEN** 客户端同时连接本机与两台远端 Linux 节点，其中一台远端节点尚未升级支持 `team_collab.triage.snapshot.request`
- **THEN** `实时分诊` 与 `用量台账` 视图正常合并展示已升级节点的完整分诊项、产出摘要与汇总费用，并对旧版节点回退使用基础工作区与 Agent 状态快照且不中断页面渲染
