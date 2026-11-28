# Design

## Context

详见 `proposal.md` 动机说明。当前 `plugin-custom/team-collab` 具备单实例主侧边栏选举（`placeTeamCollabSidebar`）、跨节点工作区与 Agent 实时聚合（`client/remote-workspaces.ts`）、多人分诊引擎（`server/triage-monitor.ts`）与宿主机配置同步（`shared/settings.ts`）。Paseo 守护进程的 `workspaces.list` 流（`WorkspaceDescriptorPayloadSchema`）已原生携带跨平台 Forge 运行时字段（`githubRuntime.pullRequest`、`forge`、`forgeWeb`）、`diffStat`、`scripts`、`setupStatus`，`PluginWorkspaceSnapshot` 携带 `diffStat` 与 `statusEnteredAt`，`PluginAgentSnapshot` 携带 `backgroundWork.count` 与 `currentModeId`。本设计在不触碰 `packages/*` 核心包、不新增任何后台 CLI 轮询子进程的前提下，将工作区组织、检索、双轨配色与安全批量收尾能力按深模块边界合入 `team-collab`。

## Goals / Non-Goals

**Goals:**

- 保持零额外子进程开销，100% 复用 Paseo WebSocket 流与轻量宿主机文件存储（`projects/workspace-labels.json` 只读缓存 + `plugin-data/team-collab/saved-views.json` 原子存储）。
- 严格遵守插件三层物理隔离与既有静态单测约束（`shared/contracts.ts` 纯 Zod 结构无 `.transform()/.catch()/.preprocess()`、`sidebar-view.tsx` 禁写 `flexWrap: "wrap"` 与 `RNScrollView`、客户端零嵌套三元、新增 `client/` 文件全部纳入 `sidebar-ui-i18n.test.ts` 检查）。
- 消除多节点异步分页、断线水合窗口、只读 `PluginSettings` 服务端限制与 `workspaces.archive()` 错误码吞没等运行时边界风险。

**Non-Goals:**

- 不维护跨节点自定义嵌套文件夹树与手动拖拽排序（保持 `Owner` 视图下拖拽 = 成员交接的单一语义）。
- 不扫描项目目录图标，不渲染全屏 Canvas 撒花覆盖层。

## Decisions

### 1. 零子进程多平台 Forge 解析与无拦截跨端打开（`shared/forge-links.ts` + `client/pr-links-screen.tsx`）

- **方案**：
  1. **PR/MR 事实归一化**：
     - 读取 `liveRemote?.githubRuntime?.pullRequest` 与 `liveRemote?.forge` / `liveRemote?.forgeWeb` / `liveRemote?.gitRuntime?.remoteUrl`，输出 `WorkspaceChangeRequestSummary`：
       - `forgeKind`: `"github" | "gitea" | "gitlab" | "other"`（优先读 `workspace.forge` 小写值，缺省从 `forgeWeb.host` / `remoteUrl` 识别 `gitlab`、`gitea`/`forgejo`/`codeberg`、`github`）；
       - `number`: `pullRequest.number ?? extractPrNumberFromUrl(pullRequest.url)`（兼容协议层 `number` 可选情况，匹配 `/\/(?:pull|pulls|merge_requests)\/(\d+)\b/i`）；
       - `state`: 对 `pullRequest.state` 大小写无关归一化，`isMerged === true || state === "MERGED"` -> `"merged"`，`state === "CLOSED"` -> `"closed"`，`isDraft === true` -> `"draft"`，`state === "OPEN"` -> `"open"`，其余 -> `"unknown"`；
       - `checksStatus`: `"success" | "failure" | "pending" | "none"`；`reviewDecision`: `"approved" | "changes_requested" | "pending" | null`；`hasConflict`: `pullRequest.mergeable === "CONFLICTING"`；`isAuthoritative: true`。
     - 当 `liveRemote` 处于重连/分页水合前窗口为空，但 `triage.handoff?.prUrl` 或 `usage?.lastPrUrl` 非空时，解析兜底展示条目（标记 `isAuthoritative: false`、`state: "unknown"`，仅用于链接展示与搜索，绝不参与合并提醒跃迁判定）。
  2. **保留协议与端口的仓库 Web 基址及 `#Issue` 提取**：
     - 从 `gitRuntime?.remoteUrl` 提取原始 scheme（`http` 或 `https`，SSH 远端默认 `https`）与非标准端口（如 `http://gitea.local:3000`），结合 `forgeWeb?.host` 与 `forgeWeb?.referenceRepository ?? parsedRepoPath` 组装基址，避免硬编码 `https://` 破坏内网自建 Gitea/GitLab；当 `forgeWeb` 与 `remoteUrl` 均缺失时仅生成本地 `#编号` 检索词而不抛错。
     - 跳过共享主干分支（`main/master/dev/develop/trunk`），从分支名与标题提取引用：分支名匹配 `(?:^|[/_-])(?:issue|bug|feat|fix|task|hotfix|chore)[/_-]#?([1-9]\d{0,6})\b` 或 `#([1-9]\d{0,6})\b`，标题匹配 `(?:^|\s)#([1-9]\d{0,6})\b`（排除 `"Retry #1"` / `"Step #2"` 等常见序号噪音前缀），GitLab 额外识别 `(?:^|\s)!([1-9]\d{0,6})\b`；若编号与当前 PR/MR `number` 相同则自动去重。
  3. **安全的跨平台链接打开与静态命令中心检索页**：
     - **侧边栏行内与悬停卡点击**：直接在用户点击事件内同步调用 `@getpaseo/plugin/client` 的 `openExternalUrl(url)`，杜绝普通 Web 浏览器被 `router.push` 困在无法关闭的过渡 Screen 或触发异步弹窗拦截。
     - **命令中心 `#编号` 检索**：由于 `addCommandCenterItem` 仅支持静态注册且 `PluginGlobalCommandContext` 无 `navigation.openWorkspace`，注册**单个静态命令中心入口** `id: "team-collab-find-links"`（打开 `team-collab-links` Screen，组件 `client/pr-links-screen.tsx`）。该 Screen 支持实时输入 `#45`、分支、仓库名过滤全部在线节点工作区，直接调用 `PluginScreenProps.navigation?.openWorkspace({ workspaceId, serverId })` 跳转工作区；当 `Boolean(navigation?.openBrowser)` 为真（Electron 桌面端）时额外提供「在工作区浏览器打开」按钮（并对 `openBrowser` 未加载抛错捕获回退 `openExternalUrl`）。

### 2. 双轨克制色彩体系与宿主机 Label 颜色缓存（`shared/identity-palette.ts` + `server/label-colors.ts`）

- **方案**：
  1. **状态语义轨（Status Track）**：复用 `theme.colors.{accent, statusSuccess, statusWarning, statusDanger}`，新增 `resolveMergedStatusColor(isDark)` 严格对齐 Paseo 官方 `packages/app/src/styles/theme.ts` 的 `statusMerged` Token（亮色 `#7347af`、暗色 `#a890d5`）。`isDarkSurface(surface0)` 兼容 `#rgb`、`#rrggbb`、`rgb(...)`、`rgba(...)` 解析，异常输入安全回退 `true`。
  2. **等明度身份识别轨（Identity Track）**：对齐 Paseo 官方 `identity-colors.ts` 10 色表（`violet, sky, emerald, orange, pink, indigo, teal, red, amber, blue`），胶囊淡底统一取 `${baseHex}1a`（10% alpha），前景按亮/暗表面取校准色值，所有新增胶囊文本统一采用 `fontWeight: "400"`（严守 `docs/design.md §14`）：
     - **节点徽章（Host）**：`hashIdentityColor("host:" + hostId)` 确定性映射固定前景识别色；
     - **成员标识（`@owner`）**：`system-bot` 维持 `accent`，普通成员通过 `hashIdentityColor("member:" + memberId)` 映射固定前景识别色；
     - **宿主机彩色 Label**：`server/label-colors.ts` 接受显式构造参数 `paseoHome`（默认从 `path.resolve(secretStore.dataDir, "../..")` 推导宿主机根目录，兼容 `--paseo-home` CLI 启动而无 `PASEO_HOME` 环境变量的场景），按 `mtimeMs + size` 缓存读取 `<paseoHome>/projects/workspace-labels.json`。`index.server.ts` 在返回 `team_collab.sidebar.snapshot.request` 时始终附带最新 `labelColors`（即使命中 5s 快照缓存也可轻量校验文件 `stat`），且 `client/host-registry.ts` 的 `mergePartialSnapshot` 显式保留 `labelColors` 与 `savedViews` 防止局部认领刷新将其抹空。
  3. **留白铁律**：项目名、分支名、路径、时间、工作区备注保持 `foregroundMuted`，绝不给分组或整行刷彩色背景底。

### 3. 设备级持久化三档密度、水合字段补齐与无孤立 `·` 布局

- **方案**：
  1. **设备级偏好原生持久化（`shared/settings.ts` + `client/web.ts`）**：
     - 使用 `@getpaseo/plugin` 官方 `defineSettings({ id: "sidebar-device-prefs", scope: "device", version: 1, schema: SidebarDevicePreferencesSchema })` 配合 `useSettings(...)` 存储每台设备独立的 `densityMode`（`"compact" | "standard" | "custom"`）、`customFields`、`labelLimit`（`1 | 2 | 3 | "all"`，默认 `2`）、`stickyHeaders`（默认 `true`）、`collapsedGroups`、`pinnedKeys`、`groupBy`、`sortBy`（首次挂载若 Web `localStorage` 存在旧键值则一次性迁入，确保 iOS / Android 重启后偏好不丢失；注意 `scope: "device"` 仅由客户端 `useSettings` 消费，不在 `index.server.ts` 调用 `server.registerSettings`）。
  2. **水合窗口数据源补齐（`client/remote-workspaces.ts` + `server/triage-monitor.ts`）**：
     - 补齐 `ProjectedWorkspaceMeta` 投影 `diffStat` 与 `statusEnteredAt`，补齐 `ProjectedAgentMeta` 投影 `backgroundWorkCount: ag.backgroundWork?.count ?? 0` 与 `currentModeId: ag.currentModeId ?? null`，使 `liveRemote` 尚未水合完成时仍能即时展示增删行数、后台残留进程与运行耗时；
     - 在 `TriageItemSchema` 增加可选纯字段 `activeTurnStartedAt: z.string().nullable().optional()`（由 `triage-monitor.ts` 读取 `ag.activeTurn?.startedAt ?? null` 填入），客户端计时器优先取最新的 `activeTurnStartedAt`，缺省回退 `workspace.statusEnteredAt`；
     - 服务端口提取严格过滤 `scripts`：仅保留 `s.port !== null && (s.type ?? "service") === "service" && (s.lifecycle === "running" || s.health === "unhealthy" || (s.exitCode !== null && s.exitCode !== 0))`，彻底排除 `exitCode === 0` 的已结束普通脚本；点击代理链接按 `localProxyUrl ?? publicProxyUrl ?? proxyUrl` 优先级取值。
  3. **消除窄屏折行行首孤立 `·`**：
     - 移除 `sidebar-row.tsx` 各独立徽章段前硬编码的 `<Text>·</Text>`，改为 `columnGap: 6, rowGap: 4` 结构化段间距：独立胶囊（状态、PR、端口、彩色 Label、守护标记）靠胶囊边框自成视觉单元；纯文本 `host` 与 `project › branch` 合并在同一内联容器内连接，折行行首永远不会出现孤立点号。

### 4. 解耦的跨节点 Saved Views、分面筛选与无偏移吸顶分组

- **方案**：
  1. **模块化拆分（`shared/faceted-filters.ts` + `client/sidebar-filter-sheet.tsx`）**：
     - 将二级标签分组（`prefix:val` 与前置 Emoji）、五维分面过滤（`statuses / hostIds / projectKeys / labels / prStates`）与增量计数 `computeFacetCounts` 独立封装在 `shared/faceted-filters.ts`；将带折行筛选项芯片的筛选与保存视图 UI 独立封装在 `client/sidebar-filter-sheet.tsx`（保持 `sidebar-view.tsx` 零 `flexWrap: "wrap"`）。
  2. **独立文件存储 Saved Views（`server/saved-views-store.ts`）**：
     - 鉴于服务端 `server.registerSettings` 返回只读句柄无 `write()` 且塞入 `TeamCollabSettingsSchema` 有校验连坐风险，Saved Views 独立存储于 `<dataDir>/saved-views.json`（权限 `0600`，写临时文件后 `rename` 原子替换，支持软删除墓碑 `{ id, deletedAt, updatedAt }` 以便跨节点同步删除操作）；
     - 随 `team_collab.sidebar.snapshot.request` 返回 `savedViews`（纯 Zod 结构，可选默认 `[]`），通过 `team_collab.sidebar.saved_views.set.request` 写入；客户端跨所有在线 `teamHosts` 按 `id` 取 `updatedAt` 最新版本归并（并缓存一份在设备本地供离线兜底），保存/删除时并发广播至当前在线 `teamHosts`，彻底规避 `primaryHostEntry` 漂移导致视图消失的问题。
  3. **工作区备注容错回滚（`team-collab.note`）**：
     - 读写 `workspace.metadata["team-collab.note"]`（`<= 280` 字纯文本）；客户端保存前记录旧值并写入乐观缓存，调用 `getPaseoClient(hostId).workspaces.ref(workspaceId).setMetadata(...)`，若因旧守护进程不支持 `entityMetadata` 或断线 reject，则立即回滚乐观缓存并 `toast.error` 提示，权威 `liveRemote` 水合到达且时间戳更新后自动清理乐观项。
  4. **修复并加固 `<ScrollView>` `stickyHeaderIndices`（`client/sidebar-view.tsx`）**：
     - 将搜索栏、Saved Views 快捷条、PR 合并提醒横幅、批量归档工具栏及原生行菜单遮罩层**全部移至 `<ScrollView>` 外部**；`<ScrollView>` 直接子元素仅由单一扁平数组 `scrollEntries` 渲染（每个分组头与每条工作区行各占严格 1 个 `<View key={...}>` 直接子节点），`stickyHeaderIndices` 直接由 `scrollEntries` 中 `kind === "header"` 的精确下标生成（`stickyHeaders === false` 时传 `undefined`），吸顶分组头使用实色 `theme.colors.surface0` 背景加底边细线，同时修复原有原生遮罩插入第 0 位导致的 `+1` 错位 Bug。

### 5. 惰性权威基线 PR 合并提醒与校验返回值的批量归档（`shared/batch-archive.ts` + `client/batch-archive-bar.tsx`）

- **方案**：
  1. **防误报 PR 合并提醒（Shipped Banner）**：
     - 客户端维护会话级 `Map<workspaceKey, { url: string; state: string }>`，**仅当 `changeRequest.isAuthoritative === true`**（来自真实 `liveRemote.githubRuntime.pullRequest`）时更新，断线期间绝不清空该字典，分页第 2..20 页首次到达的权威状态仅建基线不触发提醒；
     - 仅当前一次权威记录与本次权威记录 `url` 相同、前态属于 `"open" | "draft"` 且新态为 `"merged"`，且未在 `dismissedMergedPrKeys`（`${workspaceKey}#${url}`）中忽略时入队提醒；渲染期若目标 `workspaceKey` 已不在当前活跃 `itemsByKey` 中（已被自动或他端归档），立即自动移除该提醒。
  2. **批量归档严格风控与 `archive()` 错误码核验**：
     - `SidebarWorkspaceItem` 显式携带 `gitStateKnown: boolean`（`Boolean(liveRemote?.gitRuntime)`）与 `projectKind: "git" | "non_git" | "directory"`；
     - `shared/batch-archive.ts` 纯函数 `classifyBatchArchiveCandidate(item, actingMemberId)`：
       - `forbidden`：`resolveWorkspaceRunningState(item).isRunning === true`（UI 禁选，提交时二次硬过滤）；
       - `safe_clean_merged`：必须同时满足 `Boolean(actingMemberId) && item.owner?.id === actingMemberId`、`item.changeRequest?.isAuthoritative === true && item.changeRequest.state === "merged"`、`item.gitStateKnown === true`、`!item.gitDirty`、`(item.gitAhead ?? 0) === 0` 且非运行中；
       - `risky_manual`：其余非运行项允许手动勾选，精确标记风险原因：`unknown_git_state`（`!item.gitStateKnown`）、`dirty_worktree`（`item.gitDirty`）、`unpushed_commits`（`gitAhead > 0`）、`unclaimed_workspace`（`teamCollabEnabledOnHost && item.owner === null`）、`teammate_owned`（归属其他成员或未设当前成员）、`unmerged_or_no_pr`、`shared_git_checkout`（`projectKind === "git" && !isWorktree`）。
     - **执行阶段双重校验（同步修复单行归档）**：点击确认执行瞬间，再次对照最新 `itemsByKey` 剔除确认期间刚变为 `running` 或节点离线的条目；按 `hostId` 分桶（每节点并发上限 `3`），每次调用动态现取 `const client = getPaseoClient(hostId)` 并执行 `const res = await client.workspaces.archive(workspaceId)`，**必须校验 `!res.error && Boolean(res.archivedAt)`** 才计入成功（同样同步修复 `sidebar-row.tsx` 单行归档对 `res.error` 的漏检），返回 `res.error` 的条目保留在列表并在汇总 Toast 中报错。

## Risks / Trade-offs

- **[多节点 Saved Views 并发编辑冲突]** → 采用按视图 `id` + ISO `updatedAt` 的 Last-Write-Wins 归并加软删除墓碑（保留最近 50 条），足够覆盖团队几十个筛选视图的低频编辑场景，避免引入分布式锁复杂度。
- **[超大列表（80–200 工作区）分面计数计算耗时]** → `computeFacetCounts` 采用单遍位集/集合预计算（O(N × 维度数)），200 个工作区耗时 `< 2ms`，并通过 `useMemo` 仅在列表或筛选条件变化时重算。
- **[旧版 Paseo 守护进程不支持 `entityMetadata` 或未安装 `team-collab`]** → 备注保存捕获异常自动回滚乐观状态并提示；未安装 `team-collab` 的外部节点仍可基于原生 `workspaces.list` 流享受 PR/CI 徽章、节点色标、密度切换与批量归档。

## Migration Plan

1. 新增文件与扩展契约全部落在 `plugin-custom/team-collab/` 内，`saved-views.json` 按需惰性创建，现有 `usage.sqlite`、`secrets.json` 与 `team-collab` 宿主机设置无需迁移。
2. 通过单测、类型检查与双轴审查门禁后，在本机 `m4` 与在线 Linux 节点（`nuc1-ezpro`、`nuc2-ezpro`）同步文件并执行 `paseo plugin reload team-collab` 零停机热重载（严禁重启 `:6767` 主守护进程）。
3. 回滚策略：`git revert` 提交后执行 `paseo plugin reload team-collab` 即可无损恢复。
