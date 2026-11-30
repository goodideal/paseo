# Design

## Context

`plugin-custom/team-collab` 运行在每台 Paseo 宿主机对应的独立插件子进程中，并通过客户端 `host-registry.ts` 聚合多个在线节点的态势快照与协作操作（详见 [team-collab-handoff-board/design.md](file:///Users/jerry/projects/ai/paseo/openspec/changes/team-collab-handoff-board/design.md)）。Paseo Core 对外暴露 `context.paseo.hosts.client(serverId)` 一跳路由能力（[connected-hosts.md](file:///Users/jerry/projects/ai/paseo/docs/connected-hosts.md)）和客户端导航能力（`navigation.openWorkspace`），同时在传输与运行时边界存在以下硬约束：

- Daemon 插件宿主机对所有 `invoke` RPC 施加 **30s** 超时（`packages/server/src/server/plugins/runtime.ts`），客户端 `invokePluginRpc` 施加 **60s** 超时（`packages/client/src/daemon-client-core.ts`）；
- `connectedHosts` 通道单帧上限 `MAX_HOST_CHANNEL_FRAME_BYTES` 约为 **`5.33 MiB`**（`packages/protocol/src/binary-frames/host-route.ts`），且 React Native 原生 WebSocket 传输设置 `supportsDrain = false` 禁用协议层自动分片；
- 插件边界 `assertPluginWireValue` 仅允许**顶层 `Uint8Array`** 或纯 JSON，不允许 JSON 对象嵌套 `Uint8Array`；
- 插件 `PaseoWorkspaceActions` 不暴露 `unarchive`/`restore`，`workspaces.archive()` 会删除 Paseo 托管 Worktree 的磁盘目录。

本设计严格围绕上述核心边界构建纯异步 Job + 应用层分片 + 深模块分层架构，不修改 `packages/*` 核心代码。

## Goals / Non-Goals

**Goals:**

- **Git 与非空提交硬校验 + 双指纹识别**：拒绝非 Git、裸仓与 unborn HEAD 空仓库；目标已有项目自动匹配推荐并防错库。
- **既有项目五层防冲突 + 安全往返复用**：保护目标机主目录与其他活跃 Worktree，永不覆盖本地提交；仅复用未归档、无活跃进程且干净的同 `lineageId` 只读 Worktree。
- **异步 Job + `<= 2 MiB` 分片传输**：规避 30s/60s 超时、`5.33 MiB` 路由上限与移动端内存峰值；完整搬运代码、二进制/权限改动及协作上下文。
- **两阶段原子提交 + 未知结果对账**：防阶段间 TOCTOU 与 `DAEMON_CONNECTION_LOST` (`outcome: "unknown"`) 脑裂；提供人工解锁逃生口。

**Non-Goals:**

- 不做跨主机实时双向同步，不搬运 `.gitignore` 忽略文件与成员凭据，不迁移底层 Agent CLI 私有会话目录。

## Decisions

### 1. 深模块分层与统一结构化响应契约

- **决策**：将服务端跨主机逻辑拆分为两个职责单一的深模块，绝不在单文件混合 Git 命令与 Paseo/SQLite 状态：
  1. `server/cross-host-git.ts`（**纯 Git 与文件系统原语层**）：仅依赖 `node:fs`、`node:path` 与 `git` CLI，完全不依赖 `PaseoApi` 与 `UsageLedger`。对外提供窄接口：`inspectGitEligibilityAndFingerprint`、`inspectWorkingTreeDigest`、`planTargetBranchLanding`、`exportGitPackageToDir`、`cloneAndPrepareTargetRepo`、`importBundleRefsToRepo`、`applyGitPackageToWorktree`、`rollbackGitLanding`。
  2. `server/cross-host-handoff.ts`（**跨主机事务编排与状态机层**）：管理异步 Job 生命周期、`project/workspace` 固定偏序互斥锁、`<PASEO_HOME>/plugin-data/team-collab/tmp/`（`0700`）分片暂存与启动/TTL 清理、调用 `cross-host-git.ts` 与 `paseo.workspaces.create`、`UsageLedger` 幂等落库、`AttributionGuard` 锁定/解锁，以及通过 `context.paseo.hosts.client` 驱动直连远端。
- **统一业务错误契约**：由于插件 RPC 抛出异常跨 IPC 仅保留 `message` 字符串，所有可预期业务拒绝均通过 RPC output 的 `{ ok: false, errorCode, message, ... }` 结构化返回（`CrossHostErrorCodeSchema` 包含：`not_git_repository`、`empty_repository_without_commits`、`repo_mismatch`、`already_migrated`、`running_agents_blocked`、`active_terminals_blocked`、`archive_size_exceeded`、`symlink_rejected`、`target_path_conflict`、`source_modified_during_transfer`、`lfs_unsupported`、`submodule_dirty_unsupported`、`unsupported_remote_plugin`、`transfer_not_found`、`transfer_failed`）。

### 2. Git 准入（`projectKind` vs `workspaceKind`）与双指纹匹配

- **决策**：
  1. **准入门禁**：
     - 校验工作区快照 `projectKind === "git"`（注意 Paseo 中 `projectKind` 仅 `"git" | "non_git"`，`"directory"` 属 `workspaceKind`），并在目录内执行 `git rev-parse --is-inside-work-tree`、`--is-bare-repository` 与 `git rev-parse --verify HEAD`：
     - 若非 Git 目录 → `not_git_repository`；
     - 若为无任何 commit 的 unborn HEAD 空仓库 → `empty_repository_without_commits`（无法生成 bundle 也无法建立 Paseo Worktree）。
     - 若源工作区为项目主检出目录（`workspaceKind === "local_checkout"` 或 `directory`）而非独立 Worktree：允许跨主机导出并标记 `migrated-to`，但在前端提示“源工作区为项目主检出目录”，勾选「迁出后归档源工作区」时 `workspaces.archive()` 仅移除 Paseo 工作区记录而不删项目主目录。
  2. **双指纹提取与项目匹配**：
     - `normalizedRemoteUrls`：剥离协议头、凭据与 `.git` 后归一化为小写 `<host>/<owner>/<repo>`；
     - `rootCommitSha`：执行 `git rev-list --max-parents=0 HEAD` 首行 SHA。
     - 目标端 `cross_host_preflight` 扫描目标主机 `paseo.projects.list()` 中 `projectKind === "git"` 项目，按「双中（Exact）> 根/远端命中（Matched）」排序推荐。导入时若用户指定的既有目标项目与源指纹均非空却无一交集，直接返回 `repo_mismatch`。

### 3. 五层防冲突落地、全局锁偏序与未归档 `lineageId` 往返复用

- **决策**：

  ```mermaid
  flowchart TD
    Lock["Layer 1: 全局锁偏序: 先项目锁(commonDir / 规范化克隆目标路径) -> 后 workspaceId 锁"] --> Fingerprint["Layer 2: 双指纹血缘校验 + transferId 幂等"]
    Fingerprint --> BranchPlan{"Layer 3: 目标分支与 Worktree Preflight"}
    BranchPlan -->|"新项目"| CloneInit["git clone -> checkout --detach HEAD -> pre-fetch bundle 到目标分支 -> workspaces.create(checkout)"]
    BranchPlan -->|"既有项目: 分支不存在 / 未被检出且可 FF"| NewWt["pre-fetch bundle -> workspaces.create(worktree, checkout)"]
    BranchPlan -->|"既有项目: 分支被占用, 且命中同 lineageId 安全复用条件"| ReuseWt["解除 migrated-to 锁 -> 快进更新 -> 叠加补丁"]
    BranchPlan -->|"既有项目: 陌生占用 或 存在本地分叉"| SafeSuffix["派生 <branch>-handoff-<4位ID> 新分支 -> workspaces.create(worktree)"]
    CloneInit --> Apply["Layer 4: 还原工作树 + 写入 sqlite(seq重排) + HANDOFF.md"]
    NewWt --> Apply
    ReuseWt --> Apply
    SafeSuffix --> Apply
    Apply -->|"失败"| Rollback["Layer 5: 清理本次新建 Worktree 与临时分支 ref"]
  ```

  1. **全局固定锁偏序（防死锁）**：所有涉及某 Git 仓库归属/分支/Worktree 的跨主机操作与复用路径，统一强制遵循 **先获取项目级互斥锁（既有仓库以 `fs.realpathSync(gitCommonDir)` 为键，新建克隆以 `path.join(fs.realpathSync(parentDir), basename)` 为键）→ 再获取 `AttributionGuard` 的 `workspaceMutationLanes(workspaceId)`** 的严格偏序，禁止反向加锁。
  2. **新建项目预置分支时序（避开 Paseo 重命名陷阱）**：`git clone <remoteUrl> <targetDir>` 会默认检出主分支；若直接调用 `workspaces.create({ source: { kind: "worktree", action: "checkout", refName: branch } })`，Paseo 的 `isBranchCheckedOut` 会静默派生 `<branch>-1` 或对未推送新分支报 `UnknownBranchError`。因此目标机异步导入任务**必须**按以下序列执行：
     - `git clone` 完成后先在 `<targetDir>` 执行 `git checkout --detach HEAD` 释放所有本地分支占用；
     - 调用 `importBundleRefsToRepo` 将本次传输的增量 commits 与目标分支写入 `refs/heads/<resolvedBranch>`；
     - 最后调用 `paseo.workspaces.create({ source: { kind: "worktree", cwd: targetDir, action: "checkout", refName: resolvedBranch }, metadata: { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: lineageId, ... } })`，既保住精确分支名，又自动触发 `.worktreeinclude` 钩子。
  3. **同 `lineageId` 往返工作区安全复用守卫**：仅当目标主机上占用同名分支的恰好是满足以下**全部条件**的既有工作区时才复用：
     - 携带相同 `lineageId` 且处于未归档态、物理目录存在于磁盘；
     - 携带 `team-collab.migrated-to` 迁出锁定元数据；
     - 工作区无 `running` / `error` / 挂起权限的 Agent，且无活跃 Terminal PTY（`paseo.terminals.list({ workspaceId })` 为空）；
     - 工作树自身干净（校验前自动忽略插件托管的 `.paseo/HANDOFF.md`，防止镜像尚未进 exclude 导致误判）；
     - 目标工作区当前分支仍一致，且其 `HEAD` 是源端导入 `HEAD` 的祖先或相同提交。
     - 若源工作区迁出时已开启归档（物理目录已删），回流直接新建 Worktree 并继承 `lineageId` 即可，不尝试恢复已归档记录。

### 4. 混合 Git 打包规则（二进制/权限/Monorepo/排除边界）与应用层 `<= 2 MiB` 分片协议

- **决策**：
  1. **Monorepo 与完整改动还原**：
     - 所有打包与还原统一以 `gitTopLevel`（`git rev-parse --show-toplevel`）为路径基准，记录源工作区相对 `gitTopLevel` 的子目录偏移 `relativeSubdir`，确保 Monorepo 子目录工作区也能对齐路径还原。
     - 检测 Git 扩展边界：若仓库存在 `.gitmodules` 含脏/未提交子模块改动或存在未指针化的 Git LFS 大文件过滤标记，返回明确结构化提示（`submodule_dirty_unsupported` / `lfs_unsupported`）。
     - **Staged / Unstaged / Untracked 精确提取**：
       - 对 staged 改动：`git -C <topLevel> diff --cached --binary --full-index`；
       - 对 unstaged 改动：`git -C <topLevel> diff --binary --full-index`；
       - 对 untracked 文件：基于 `git status --porcelain -z -uall`（天然严格排除 `.gitignore`），递归遍历普通目录时过滤任何内嵌 `.git` 子目录（防止把嵌套独立 Git 仓塞进包）；仅拒绝对**工作区外的越界未跟踪符号链接**（仓库内部被 Git 跟踪的合法相对符号链接随 diff `--binary` 正常还原）；
       - 将 `bundle`（若有缺失提交）、`staged.patch`、`unstaged.patch`、`untracked.tar.gz` 与 `manifest.json` 打包为压缩归档文件，默认单包总大小上限 `20 MiB`（对于无任何 remote 的纯本地仓库新建项目，若整仓全量 bundle 超过 `20 MiB` 放宽至可选配置上限默认 `50 MiB`，超出同样明确拒绝）。
     - 还原时统一使用 `-c core.autocrlf=false`，先解压 `untracked` 文件，再依次应用 `git apply --index --binary`（staged）与 `git apply --binary`（unstaged），若某文件同时包含 staged 与 unstaged 修改出现上下文差异则自动提示冲突回滚。
  2. **异步 Job + `<= 2 MiB` 分片协议（绕开 30s/60s 超时与 5.33 MiB 路由帧天花板）**：
     - 暂存目录固定放在 `<PASEO_HOME>/plugin-data/team-collab/tmp/`（权限 `0700`），严禁写入 `os.tmpdir()`；插件启动时清理超过 `10 分钟` TTL 的残留临时文件。
     - 长耗时阶段均采用 `start -> jobId` 异步执行 + `cross_host_job_status` 轮询（每跳 RPC `< 1s`）：
       - 导出阶段：`cross_host_export_start.request` 立即返回 `{ jobId, exportId }`；完成后返回 `{ manifest, totalChunks, chunkSizeBytes: 2097152, archiveSizeBytes, archiveSha256 }`（若快路径无需归档则 `totalChunks = 0`）。
       - 分片拉取与暂存：每片固定 `<= 2 MiB`（`2 * 1024 * 1024` bytes），支持顶层 `Uint8Array`（魔数头 `PCH1` + headerLen + `{ transferId, chunkIndex, sha256 }` JSON + chunkBytes）与降级 `archiveChunkBase64`（`2 MiB` Base64 后 `~2.67 MiB`，远低于 `5.33 MiB` `MAX_HOST_CHANNEL_FRAME_BYTES` 亦兼容不支持 `pluginBinaryPayloads` 的通道）。
       - 导入阶段：`cross_host_import_start.request` 立即返回 `{ jobId, transferId }`，目标端后台完成克隆/Worktree/还原/入库后将状态置为 `succeeded` 或 `failed` 并记录至 `cross_host_transfers` 幂等表。

### 5. 双通道编排、阶段间快照锁验证、未知结果对账与人工解锁

- **决策**：
  1. **能力探测缓存**：`client/host-registry.ts` 懒调用 `team_collab.handoff.cross_host_probe.request` 并按 `hostId` 缓存能力支持结果，遇到老版插件静态标记 `unsupported` 不弹出干扰提示。
  2. **双通道编排**：
     - 若源 Daemon 的 `paseo.hosts.list()` 显示目标 `serverId` 在线：前端触发 `team_collab.handoff.cross_host_transfer_start.request`，由源服务端后台直接通过 `context.paseo.hosts.client(targetServerId)` 驱动目标端完成预检/分片推流/异步导入状态轮询与源端提交。
     - 否则由前端 `client/cross-host-handoff.ts` 作为中转编排器依次驱动源端与目标端异步 Job 与 `<= 2 MiB` 分片中转。
  3. **阶段间防 TOCTOU 与 `DAEMON_CONNECTION_LOST` 对账**：
     - 阶段一导出快照记录不可变指纹 `{ sourceHeadSha, sourceBranch, workingTreeDigest }`。
     - 阶段二 `team_collab.handoff.cross_host_commit_source.request` 执行前重新核验当前工作树 `HEAD` 与 `workingTreeDigest`：若窗口期内被终端或用户改动，立即中止锁定与自动归档并返回 `source_modified_during_transfer`（避免丢失用户新写的代码）。
     - 若 `cross_host_transfer_start` 或对目标端轮询遇到 `DAEMON_CONNECTION_LOST`（`outcome: "unknown"`），协调器凭 `transferId` 调用目标端 `team_collab.handoff.cross_host_status.request` 查询权威状态：若目标端已 `succeeded` 则立即补齐源端 `commit_source`，若 `failed` 则安全结束。
  4. **Move 锁定、可选自动归档与人工强制解锁**：
     - 源工作区锁定后写入元数据：`TEAM_COLLAB_MIGRATED_TO_META_KEY = "team-collab.migrated-to"`（`{ targetHostId, targetHostLabel, targetWorkspaceId, targetBranch, targetCommitSha, lineageId, transferId, migratedAt }`）与 `TEAM_COLLAB_LINEAGE_ID_META_KEY = "team-collab.lineage-id"`，并清退个人 Git 凭据使 `AttributionGuard` 拦截后续 `git commit`/`git push`/PR 创建。
     - 若目标主机离线或用户决定作废远端副本，支持在源工作区 Handoff 面板点击「强制本地解锁」（调用 `team_collab.handoff.cross_host_unlock.request`），清除 `team-collab.migrated-to` 并允许成员重新认领工作区。

### 6. 跨主机协作台账合并、看板投影与渐进增强 UI

- **决策**：
  - **`usage.sqlite` 跨机 `seq` 安全合并**：`handoff_events` 幂等扩展 `lineage_id`、`source_host_id`、`target_host_id`、`target_workspace_id` 列；导入时以 `handoff_id` 与 `annotation_id` 去重，先查询目标 `workspace_id` 在目标库中的当前 `MAX(seq)`，再按源事件原始 `seq` 升序为新增事件分配 `maxSeq + 1, maxSeq + 2, ...`，彻底避免命中 `idx_handoff_events_workspace_seq(workspace_id, seq)` 唯一索引冲突；本次跨机跃迁记为一条跨机 `handoff` 事件（保留来源主机与源成员/团队记录）。
  - **跨机“打回上一棒”**：当历史记录上一棒来自另一台主机（`source_host_id` 与当前主机不同）且当前主机无该成员 ID 时，`deriveSuggestedReturnTarget` 在目标主机返回跨机来源提示（`fromHostId` / `fromMemberId` / `fromTeamId`），UI 将其预填为「跨主机目标主机 + 原成员/团队」建议目标供用户一键确认。
  - **UI 与模型扩展**：
    - 在 `WorkspaceHandoffBriefSchema`（`shared/contracts.ts`）与 `SidebarWorkspaceItem`（`shared/sidebar-model.ts`）显式新增可选 `lineageId?: string | null` 与 `migratedTo?: MigratedToMetadata | null`。
    - 流转看板中已迁出但未归档的源工作区在原列保留卡片并显示醒目只读「已迁出至 `<targetHostLabel>`」徽章及一键直达按钮（`navigation.openWorkspace({ workspaceId, serverId, focusHost: true })`）；`client/handoff-panel.tsx` 底部交接表单仅在有效非空 Git 工作区且存在 `>= 2` 在线兼容节点时显示「目标主机 / 目标项目 / 目标归属」选择器。

## Risks / Trade-offs

- **[应用层分片与异步轮询增加编排状态数]** → 相比阻塞 RPC 略增 RPC 数量，但完全消除了 Paseo 30s/60s 超时撕裂、5.33 MiB 帧限制与移动端内存溢出风险，所有状态集中收敛在 `server/cross-host-handoff.ts` 与 `client/cross-host-handoff.ts` 两个清晰模块内。
- **[同一文件同时包含 staged 与 unstaged 冲突]** → 若用户对同一行先暂存又修改，还原时两段补丁均已基于各自精确基准输出（`--binary --full-index`），极少数复杂三方行变冲突若 `git apply` 失败则触发目标端回滚清理并返回清晰诊断，源工作区丝毫无损。

## Migration Plan

1. **数据库幂等升级**：`UsageLedger` 启动时自动为 `handoff_events` 添加 `lineage_id`、`source_host_id`、`target_host_id`、`target_workspace_id`（检查 `PRAGMA table_info` 幂等跳过）并创建 `cross_host_transfers` 表。
2. **临时目录自愈**：插件启动时建立 `<PASEO_HOME>/plugin-data/team-collab/tmp/`（`0700`）并自动清理超期文件。
3. **热重载部署**：各宿主机分别通过 `paseo plugin reload team-collab` 在线升级，不重启 `:6767` 主守护进程。
