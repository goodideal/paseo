# Design

## Context

`plugin-custom/team-collab` 目前以单子进程形态运行在单机与 4 节点同构集群（本机 macOS + 远端 Linux 节点）上，通过工作区元数据 `team-collab.owner`、`<PASEO_HOME>/plugin-data/team-collab/secrets.json` 与 `usage.sqlite`（权限均为 `0600`）管理个人 Git Worktree 凭据隔离、实时分诊与费用台账（问题背景与目标详见 `proposal.md`；行为契约详见 `specs/`）。

本设计在不修改 Paseo 核心包（`packages/*`）、不跨目录导入 `plugin-custom/agent-harness` 源码的前提下，给出跨成员/跨团队原地交接、`.paseo/HANDOFF.md` 无污染镜像、结构化锚定批注面板以及三视图「流转看板」的技术落地方案。

## Goals / Non-Goals

**Goals:**

- **跨版本协议与元数据零破坏**：使未升级的新旧节点混合连接时，处于 `@team:<slug>` 待领池的工作区在旧节点自动安全退化为未认领态（触发既有 `AttributionGuard` 提交拦截），绝不产生越权串号提交或 Zod 解析崩溃。
- **幂等 SQLite 多跳建模与毫秒级快照组装**：在 `usage.sqlite` 内维护追加式流转链与锚定批注表，同时向后兼容维护单行 `workspace_handoffs` 快照表。
- **工作树零污染与防符号链接逃逸**：通过本地 Git `info/exclude` 排除 `.paseo/HANDOFF.md`，使 Coding Agent 可直接读取交接单与待处理批注，同时保证 `git status --porcelain` 恒定干净且杜绝符号链接越界写入。
- **单数据源投影流转看板**：复用并扩展客户端跨节点聚合层，由纯函数实时推导看板列归属与仓内 `agent-harness` 角色接力轨，兼容桌面多列与移动端紧凑单列交互。

**Non-Goals:**

- 不引入后台定时轮询磁盘 `.paseo/HANDOFF.md` 反写数据库的双向文件同步守护器（`usage.sqlite` 为唯一写入口，`.paseo/HANDOFF.md` 为确定性单向镜像产出）。
- 不为看板引入脱离 RPC 事务的客户端本地列排序持久化或跨列二维拖拽引擎。
- 不唤醒 `status === "closed"` 的已卸载会话读取历史时间线。

## Decisions

### 1. 元数据双键解耦：`team-collab.owner` 与 `team-collab.pending-team`

- **决策**：保持既有 `TEAM_COLLAB_OWNER_META_KEY = "team-collab.owner"` 的 `WorkspaceOwnerMetadataSchema`（`kind: "member" | "bot"`）不变，新增独立工作区元数据键 `TEAM_COLLAB_PENDING_TEAM_META_KEY = "team-collab.pending-team"`：

  ```ts
  // shared/settings.ts
  export const TEAM_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
  export const PendingTeamMetadataSchema = z.object({
    teamId: z.string().regex(TEAM_SLUG_PATTERN),
    handoffId: z.string().min(1),
    status: z.enum(["handed_off", "changes_requested"]),
    fromOwnerId: z.string().nullable(),
    fromOwnerName: z.string().nullable(),
    fromTeamId: z.string().nullable(),
    assignedAt: z.string().min(1),
  });
  ```

  - 当工作区移交至 `@team:<slug>` 时：服务端原子设置 `team-collab.owner = null`、`team-collab.pending-team = {...}`，同步工作区标签为 `@team:<slug>`（清理旧 `@member` 与旧 `@team:*` 标签），并调用 `gitConfigurator.clearOwnerFromWorktree(workspaceCwd)` 清退前任个人 Git 凭据；
  - 当工作区移交至具体个人 `@bob` 时：设置 `team-collab.owner = bobOwnerMeta`、`team-collab.pending-team = null`，写入 `@bob` 的 Git Worktree 凭据，同时在 `handoff_events` 记录一条待 `@bob` 查阅/确认的交接事件（含 `status: "handed_off" | "changes_requested"`）；
  - 当 `@team:<slug>` 成员 `@carol` 点击「认领」时：校验可选 `expectedHandoffId` 未发生并发漂移后，设置 `team-collab.owner = carolOwnerMeta`、`team-collab.pending-team = null`，注入 `@carol` 的 Git 凭据并重载空闲会话。

- **备选方案对比**：若直接在 `WorkspaceOwnerKindSchema` 中扩充 `"team"` 枚举值，未升级的远端客户端或旧节点在 `safeParse` 失败时会丢失待领上下文，或需要修改所有假设 `owner.email` 必存在的既有调用点；双键分离天然让旧版代码将 `owner === null` 识别为未认领并自动触发 `blockUnclaimedGitCommitPush` 提交防线。

### 2. 运行态会话前置守卫与串行化归属变更通道

- **决策**：在 `AttributionGuard` 中维护按 `workspaceId` 键控的内存异步互斥锁（`workspaceMutationLanes: Map<string, Promise<unknown>>`），串行执行同一工作区的 `assign`、`handoff.create` 与 `handoff.claim`：
  - 在 `team_collab.handoff.create.request` 中，先扫描该工作区关联的所有非背景会话：若存在 `status === "running" || Boolean(activeTurn)` 的会话且请求未携带 `interruptRunning: true`，立即返回结构化冲突结果 `{ blockedByRunningAgents: [{ agentId, title }] }`，不修改归属与环境变量；
  - 当用户显式传入 `interruptRunning: true` 时，服务端先调用各运行中会话句柄的终止方法（`stop()` / `cancel()`）并等待状态收敛离开 `running`（设 `5s` 超时保护，超时则报错中止交接），确保前任轮次的 `agent.turn.after` 在原归属人名下完成记账后，再执行归属切换与空闲会话 `reload()`。
- **备选方案对比**：若延续旧 `assignWorkspaceOwner` 在 `running` 期间直接改写 `agentOwnerById` 并延迟 `reload()`，会导致前任发起的长耗时轮次计入接收方预算，甚至在切往 `@team:<slug>` 时丢失实名计费主体。

### 3. `usage.sqlite` 追加式交接链与结构化批注表设计

- **决策**：在 `UsageLedger` 初始化阶段通过 `CREATE TABLE IF NOT EXISTS` 新增两张表，同时继续同步更新既有 `workspace_handoffs` 表以兼容旧 RPC 消费者：
  1. `handoff_events`（追加式多跳流转表，按 `(workspace_id, created_at DESC)` 建索引）：
     - 字段：`handoff_id TEXT PRIMARY KEY`、`workspace_id TEXT NOT NULL`、`seq INTEGER NOT NULL`、`action_kind TEXT NOT NULL`（`'handoff' | 'return_changes' | 'claim'`）、`status TEXT NOT NULL`（`'handed_off' | 'changes_requested' | 'claimed'`）、`from_owner_id TEXT`、`from_owner_name TEXT`、`from_team_id TEXT`、`to_target_kind TEXT NOT NULL`（`'member' | 'team'`）、`to_member_id TEXT`、`to_member_name TEXT`、`to_team_id TEXT`、`note TEXT`（脱敏后上限 `2000` 字符）、`checklist_json TEXT`、`git_branch TEXT`、`is_dirty INTEGER`、`dirty_file_count INTEGER`、`pr_url TEXT`、`result_summary_snapshot TEXT`、`changed_files_json TEXT`、`created_at TEXT NOT NULL`。
     - 「打回上一棒」目标推导规则：从当前工作区 `handoff_events` 逆序查找最近一条发起人不同于当前操作人的流转记录，优先定位其 `from_owner_id`（若成员仍在启用名录中）或回退定位其 `from_team_id`。
  2. `handoff_annotations`（结构化锚定批注表，按 `(workspace_id, status, created_at ASC)` 建索引）：
     - 字段：`annotation_id TEXT PRIMARY KEY`、`workspace_id TEXT NOT NULL`、`handoff_id TEXT`、`anchor_type TEXT NOT NULL`（`'section' | 'file' | 'general'`）、`anchor_key TEXT NOT NULL`（如 `'note'`、`'summary'`、`'blocker'` 或相对文件路径 `'src/api/refund.ts'`）、`kind TEXT NOT NULL`（`'action_required' | 'question' | 'note'`）、`status TEXT NOT NULL DEFAULT 'open'`（`'open' | 'resolved'`）、`author_id TEXT NOT NULL`、`author_name TEXT NOT NULL`、`author_team_id TEXT`、`body TEXT NOT NULL`（经 `redactSecrets()` 脱敏，上限 `1500` 字符）、`resolution_note TEXT`、`resolved_by_id TEXT`、`resolved_by_name TEXT`、`created_at TEXT NOT NULL`、`resolved_at TEXT`。
- **备选方案对比**：若将全部批注作为大 JSON 字段塞入工作区 `metadata`，高频增改批注会不断放大守护进程向所有客户端广播的 `WorkspaceDescriptorPayload` 体积，并受限于元数据大小边界；放进 `usage.sqlite` 仅在看板/侧边栏快照中透出轻量聚合计数（`openAnnotationCount`、`openActionRequiredCount`、`handoffStage`），完整明细按需由 `team_collab.handoff.detail.request` 拉取。

### 4. `.paseo/HANDOFF.md` 安全镜像器与本地 Git `info/exclude` 维护

- **决策**：新增独立服务端模块 `server/handoff-file-mirror.ts`：
  1. **符号链接与边界校验**：先通过 `fs.lstat` 校验工作区根目录、`<worktree>/.paseo`（不存在则以 `0700` 创建，若为 symlink 则拒绝）及 `<worktree>/.paseo/HANDOFF.md`（若已存在且为 symlink 则拒绝）；通过同目录临时文件 `0600` 写入后 `rename` 原子替换。
  2. **本地 Git 忽略注入**：对 Git 工作区调用 `git -C <worktree> rev-parse --path-format=absolute --git-common-dir` 解析共享 Git 元数据目录，读取 `<gitCommonDir>/info/exclude`（目录不存在则创建），幂等检查是否存在精确行 `/.paseo/HANDOFF.md`（或 `.paseo/HANDOFF.md`），缺失时追加一行。该操作完全在 `.git` 内部完成，工作树 `.gitignore` 零修改、`git status --porcelain` 零输出。
  3. **确定性 Markdown 结构**：生成的 `.paseo/HANDOFF.md` 按固定标题输出：`# Workspace Handoff`、当前归属/待领团队与状态、待处理批注清单（`## Open Annotations`，逐条列出 `[ACTION_REQUIRED] [file: src/...] (@carol · qa): ...`）、最新交接说明与检查项、自动采集改动摘要与最近 `5` 跳流转轨迹，方便 Coding Agent 一目了然定位修改点。
- **备选方案对比**：若把交接文件写到 `<PASEO_HOME>/plugin-data/` 外部目录，开启工作区目录沙盒约束的 Coding Agent（如受限沙盒下的 Codex / Claude）无法跨出 `<worktree>` 读取该文件；放入 `<worktree>/.paseo/HANDOFF.md` 并配合 `info/exclude` 同时满足沙盒内可读与 Git 零污染。

### 5. 松耦合 `agent-harness` 角色流转轨提取与双维度看板投影

- **决策**：在 `shared/flow-board-model.ts` 中定义轻量鸭子类型提取器（不引用 `plugin-custom/agent-harness` 任何文件），读取公开会话列表的 `agent.metadata?.agentHarness`（兼容回退 `agent.metadata?.["agent-harness"]`，提取 `role`、`phase`、`currentTier`）以及 `agent.parentAgentId` / `labels?.["paseo.parent-agent-id"]`：

  ```mermaid
  flowchart LR
    Snap["跨节点聚合快照 (Workspaces + Agents + HandoffSummaries)"] --> Proj["flow-board-model.ts 纯函数投影"]
    Proj --> StageMode["阶段维度: pool | active | in_review | changes_requested | pr_ready"]
    Proj --> TeamMode["团队维度: unclaimed | @team:pm | @team:be | @team:fe | @team:qa | ..."]
    Proj --> RoleStrip["卡内 Agent 流转轨: 按会话创建/活跃序聚合 Role 节点 + 运行态/子代理徽标"]
  ```

  - **阶段列自动判定优先级**：
    1. `changes_requested`：最新交接状态为 `changes_requested` 或存在未认领的打回记录（当已被接手人认领且会话进入 `running` 时转入 `active`，但保留醒目未解决批注徽标）；
    2. `pool`：存在活跃 `team-collab.pending-team` 且状态为 `handed_off`（待团队认领）；
    3. `in_review`：实名移交后尚未由接收人发起新开发轮次、且处于待审阅/正在添加批注阶段；
    4. `pr_ready`：无未解决 `action_required` 批注、无 `running` 会话，且关联权威 PR/MR 处于 `open`（CI 未挂）或 `merged`；
    5. `active`：其余已认领正在开发、返工或会话运行中的工作区。

- **备选方案对比**：相比让用户手动选择看板列，确定性规则投影保证了侧边栏、分诊台与流转看板在多设备间状态始终一致。

### 6. 客户端界面架构：工作区 Handoff 面板 + 三视图团队中枢

- **决策**：
  - **工作区与文件面板（`client/handoff-panel.tsx`）**：同时注册 `client.addWorkspacePanel({ id: "team-collab-handoff", locations: ["workspace", "explorer"], ... })` 与 `client.addFilePanel({ id: "team-collab-handoff-file", files: { extensions: [], filenames: ["HANDOFF.md"] }, ... })`（组件均采用箭头函数包裹导出）。面板底部操作器在触发「发给当前主会话处理批注」时，组装精炼提示词（引用 `.paseo/HANDOFF.md` 并内联所有 `open` 批注），调用当前工作区主会话 `send()`；选择「新建会话处理批注」时调用 `paseo.agents.create({ workspaceId, initialPrompt })`。
  - **三视图团队中枢（`client/usage-screen.tsx` + `client/flow-board-view.tsx`）**：将 `HubTabId` 扩展为 `"triage" | "board" | "ledger"`，支持 `params.tab === "board"` 路由参数与命令中心 `team-collab-open-board` 直达；`layout.compact === false` 时采用横向 `ScrollView` + 定宽列纵向列表，`layout.compact === true` 时渲染顶部带计数的水平分段胶囊条 + 单列卡片流，杜绝与移动端左右抽屉手势冲突。

## Risks / Trade-offs

- **[多节点新旧插件版本混跑]** → 远端旧节点未注册 `team_collab.handoff.*` RPC 且 `sidebar.snapshot` 不含新批注计数字段。**缓解措施**：`host-registry.ts` 与 `federated-observability.ts` 将新字段设为可选默认值，旧节点卡片回退使用旧 `WorkspaceHandoffBrief` 展示单跳交接信息，并在点击写批注时友好提示升级远端节点插件。
- **[只读文件系统或受限外部目录工作区无法写 `.paseo/HANDOFF.md`]** → 非标准挂载目录可能无写权限。**缓解措施**：文件镜像失败仅记录服务端告警并在 RPC 返回 `mirrorSynced: false` 诊断标记，不回滚 `usage.sqlite` 中的交接与批注事务，面板内的「发给 Agent 处理批注」按钮本身已内联全部 `open` 批注正文作为双保险。
- **[工作区内会话数量较多导致卡片流转轨拥挤]** → 长期工作区可能积累十余个历史会话与子代理。**缓解措施**：`flow-board-model.ts` 按角色归并连续同角色节点，最多展示最近 `4` 个角色跃迁节点（超出折叠为 `+N`），子代理仅聚合为父角色节点上的活跃/总计角标。

## Migration Plan

1. **数据库与配置自动平滑升级**：插件启动时 `UsageLedger` 自动建表 `handoff_events` 与 `handoff_annotations`；`TeamMemberProfileSchema.teams` 默认 `[]`，既有 `secrets.json` 与设置项无需手工迁移。
2. **在线热重载验证**：通过 `npm run typecheck:custom-plugins`、定向 Vitest 测试集与 `paseo plugin reload team-collab` 热加载生效（严禁重启 `:6767` 主守护进程）；回滚旧版代码时新增表与 `team-collab.pending-team` 元数据被安全忽略，系统自动退回未认领防护态。
