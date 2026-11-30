# Spec

## Purpose

为 `team-collab` 插件定义 Git 工作区跨主机 Workspace Handoff 的行为契约，包括 Git 与非空提交硬准入、目标主机已有项目双指纹匹配与新建、五层防冲突落地与未归档 `lineageId` 往返复用、异步 `<= 2 MiB` 分片搬运、双通道编排与未知结果对账、防脑裂迁出锁定以及人工解锁逃生。

## ADDED Requirements

### Requirement: Git 仓库与非空提交硬准入校验 (Git & Non-Empty Commit Eligibility)

系统 SHALL 仅允许属于有效 Git 项目（`projectKind === "git"`）、目录内可解析有效非裸 Git 工作树且至少存在一次提交（非 unborn HEAD）的工作区发起跨主机 Workspace Handoff；对于非 Git 工作区或尚无任何提交的空仓库，客户端 MUST 隐藏或禁用跨主机目标选择，服务端任何跨主机导出与转移入口 MUST 返回结构化错误码（`not_git_repository` 或 `empty_repository_without_commits`）。

#### Scenario: 非 Git 或无提交空 Git 工作区尝试发起跨主机交接时被阻断

- **WHEN** 某工作区所属项目为 `non_git`、目录非有效 Git 工作树，或为刚 `git init` 尚未产生任何 commit 的空仓库，用户打开 Handoff 面板或调用 `team_collab.handoff.cross_host_probe.request` / `team_collab.handoff.cross_host_export_start.request`
- **THEN** 面板禁止选择其他主机作为交接目标，服务端返回 `{ ok: false, errorCode: "not_git_repository" }` 或 `{ ok: false, errorCode: "empty_repository_without_commits" }`

### Requirement: 目标主机项目双指纹匹配、防错库门禁与按需新建 (Target Project Fingerprint Matching & Creation)

在跨主机 Handoff 时，系统 SHALL 支持优先选择目标主机已有项目或按需在目标主机新建项目。目标主机已有项目 MUST 通过规范化 Remote URL 与 Git Root Commit SHA 双指纹进行血缘匹配推荐与校验；对于与源仓库无任何血缘交集的既有项目，系统 MUST 拒绝导入并返回 `{ ok: false, errorCode: "repo_mismatch" }`。当用户选择新建项目时，目标端 SHALL 基于已有 Git 项目的公共父目录推荐默认目标路径并支持文本微调，先校验目标目录空闲再执行克隆与 `git checkout --detach HEAD` 释放默认分支占用，随后预置目标分支并调用 `workspaces.create` 建出 Worktree（无 remote 的纯本地仓库回退使用全量 `git bundle` 克隆初始化）。

#### Scenario: 目标主机已有同源项目时自动预选并阻止误导错库

- **WHEN** 主机 A 上的仓库 `paseo` 发起跨主机 Handoff 至主机 B，且主机 B 已注册相同 `rootCommitSha` 或相同规范化 Remote URL 的 `paseo` 项目
- **THEN** Preflight 自动将该既有项目标记为推荐复用目标；若用户强行指定另一个不同仓库 `other-repo`，目标端校验指纹不匹配后拒绝导入并返回 `{ ok: false, errorCode: "repo_mismatch" }`

#### Scenario: 目标主机新建项目时避开默认分支占用与未推送分支缺失

- **WHEN** 主机 B 尚未注册源仓库，用户在 Handoff 面板选择“在目标主机新建项目”并确认目录 `/home/dev/projects/foo`，且源工作区位于未推送分支 `feat/new-wip` 或默认分支 `main`
- **THEN** 主机 B 克隆后先在主克隆目录执行 `git checkout --detach HEAD` 释放默认分支占用、将传输的增量 bundle 引用写入 `refs/heads/<targetBranch>`，再调用 `workspaces.create({ source: { kind: "worktree", ... } })` 建出精确分支名的 Worktree 并触发 `.worktreeinclude`

### Requirement: 五层防冲突落地、锁偏序与安全往返复用 (Five-Layer Conflict-Free Landing, Lock Ordering & Safe Reuse)

系统 MUST 始终通过目标项目下的独立 Git Worktree 落地跨主机工作区，严禁修改目标项目主检出目录或其他无关 Worktree；目标端 MUST 严格按「项目锁（规范化 `gitCommonDir` 或克隆目标路径）→ 工作区锁（`workspaceId`）」的固定偏序串行执行导入并支持 `transferId` 幂等。当目标同名分支已被占用或存在分叉提交时，系统 MUST 派生带后缀的新分支创建独立 Worktree 且绝不覆盖目标本地提交；仅当占用同名分支的恰好是同一 `lineageId` 留下的未归档、磁盘目录完好、处于 `migrated-to` 锁定态、无活跃 Agent 与终端 PTY 且工作树干净（排除 `.paseo/HANDOFF.md`）的往返旧工作区时，系统 SHALL 解除其迁出锁并快进复用该工作区。任一落地步骤失败时，目标端 MUST 自动回滚清理临时 Worktree 与本次新建分支。

#### Scenario: 目标分支被陌生 Worktree 占用或分叉时自动派生安全新分支

- **WHEN** 主机 A 的 `feat/pay` 分支向主机 B 导入，而主机 B 已有项目中的另一个活跃 Worktree 已检出 `feat/pay` 或本地 `feat/pay` 存在未合并分叉提交
- **THEN** 主机 B 不修改已有工作区与原 `feat/pay` 分支，而是自动创建后缀新分支（如 `feat/pay-handoff-a1b2`）及独立 Worktree 完成落地

#### Scenario: 同一交接链 A -> B -> A 往返时安全复用干净未归档旧工作区，已归档则新建

- **WHEN** 工作区从主机 A（`lineageId = lin_123`）迁出至主机 B 且未勾选自动归档（保留未归档且无活跃 Terminal/Agent 的干净 `migrated-to` 源工作区），随后从主机 B 交接回主机 A 同分支
- **THEN** 主机 A 命中 `lin_123` 复用条件，解除 `migrated-to` 锁定、快进更新并恢复可写工作状态；若当初已归档删除物理目录，则在主机 A 直接按新 Worktree 建立并继承 `lin_123`

#### Scenario: 目标端导入中途失败时自动清理回滚

- **WHEN** 目标主机已完成增量 `git bundle` 解包与 Worktree 创建，但在应用脏改动补丁或写入 `usage.sqlite` 时失败
- **THEN** 目标端自动移除本次新建的 Worktree 目录与临时创建的分支引用，并向源端返回失败原因，源工作区保持原状未进入已迁出态

### Requirement: 增量代码与未提交脏状态异步分片搬运及排除边界 (Chunked Hybrid Transfer & Exclusion Boundary)

当源分支已存在且干净时，系统 SHALL 走免包快路径；当源工作区包含目标端缺失的提交或未提交/未跟踪改动时，系统 SHALL 以 `gitTopLevel` 为基准生成增量 `git bundle`、`--binary --full-index` staged/unstaged 补丁与 untracked 归档包（严格排除 `.gitignore` 文件、嵌套 `.git` 目录与越界未跟踪符号链接，默认上限 `20 MiB`；存在阻断性脏子模块或未解析 Git LFS 对象时返回明确结构化提示），并通过异步 Job 与 `<= 2 MiB` 应用层分片跨主机传输（支持顶层 `Uint8Array` 与受限端小块 Base64 回退），规避 30s/60s 超时与 `5.33 MiB` 路由单帧限制。临时分片文件 MUST 存放在宿主机 `<PASEO_HOME>/plugin-data/team-collab/tmp/`（`0700`）并自动清理超期残留。

#### Scenario: 携带未推送提交、二进制权限修改与未提交源码改动分片还原且不外传忽略文件

- **WHEN** 源工作区存在 `2` 个未推送提交、`1` 个可执行权限/二进制改动、`1` 个未跟踪源码文件以及被 `.gitignore` 忽略的 `.env.local`、`node_modules/` 与嵌套 `.git` 目录
- **THEN** 导出的归档包仅包含缺失提交对象、精确二进制/权限 diff 与非忽略未跟踪源码文件，完全不含 `.env.local`、`node_modules/` 与嵌套 `.git`
- **AND** 归档按 `<= 2 MiB` 分片传输至目标端后，目标 Worktree 原样还原所有提交及 staged/unstaged/untracked 状态，并由目标项目 `.worktreeinclude` 补充环境文件

#### Scenario: 归档超限、含越界符号链接或脏子模块时提前结构化阻断

- **WHEN** 源工作区未跟踪源码或补丁体积超过配置上限，或包含指向仓库外的未跟踪符号链接或未提交子模块变更
- **THEN** 源端在导出阶段立即中止并返回对应结构化错误码（`archive_size_exceeded`、`symlink_rejected` 或 `submodule_dirty_unsupported`）

### Requirement: 完整协作上下文迁移与跨主机零凭据隔离 (Collaboration Context Migration & Credential Isolation)

跨主机 Handoff MUST 将源工作区的多跳 `handoff_events`（含 `lineageId`）、全部结构化 `handoff_annotations`、`note` / `icon` / `color` 工作区元数据完整迁移并幂等合并至目标主机 `usage.sqlite`，同步渲染目标 Worktree 下的 `.paseo/HANDOFF.md`。目标主机接收人选择 MUST 以目标主机自身的 Roster 成员及 `@team:<slug>` 团队池为权威（目标机存在同 `memberId` 时自动预选），系统 MUST NOT 跨主机传输任何明文 Git Token、HTTP 密码或 SSH 私钥，亦 MUST NOT 迁移底层 Agent CLI 私有会话目录。

#### Scenario: 跨主机移交保留全部审阅批注且目标机使用自身凭据认领

- **WHEN** 主机 A 的 `@alice` 携带 `3` 条多跳记录与 `2` 条未解决批注将工作区跨主机移交至主机 B 的 `@team:qa`，随后主机 B 的 `@carol` 在目标工作区认领
- **THEN** 主机 B 的 Handoff 面板与 `.paseo/HANDOFF.md` 完整呈现原有 `3` 跳记录与 `2` 条 `open` 批注
- **AND** 全程未传输 `@alice` 或任何人的 Git Token/SSH 密钥；`@carol` 认领后目标 Worktree 绑定主机 B 本地存储的 `@carol` 凭据

### Requirement: 双通道异步编排、未知结果对账、防脑裂锁定与人工解锁 (Dual-Channel Async Orchestration, Reconciliation & Unlock)

若源与目标 Daemon 之间存在在线的 `connectedHosts` 互连关系，系统 SHALL 优先通过源 Daemon 调用 `paseo.hosts.client(targetServerId)` 驱动异步编排；否则自动降级由 App 客户端中转调用同一套无状态分片与异步导入 RPC。在阶段一导出时记录源工作区快照指纹，阶段二确认目标落地后 MUST 重新核验源工作区未被并发修改再进入 Move 锁定（写入完整 `team-collab.migrated-to` 元数据、清退个人凭据并拦截后续提交）；若编排期间遭遇超时或 `DAEMON_CONNECTION_LOST`（`outcome: "unknown"`），系统 MUST 凭 `transferId` 调用 `team_collab.handoff.cross_host_status.request` 对账收敛状态；源工作区已迁出时 SHALL 提供「强制本地解锁」动作作为远端离线逃生口。

#### Scenario: 窗口期源码改动拦截误锁，未知连接状态通过 `transferId` 对账恢复

- **WHEN** 跨主机传输正在目标端异步导入期间，用户在源工作区终端新写入并修改了代码，随后目标端返回成功进入 `commit_source`；或者跨主机网络在确认回包瞬间断开（`outcome: "unknown"`）
- **THEN** 若源端工作树指纹与导出时不一致，阶段二拒绝锁定或自动归档源工作区并提示 `source_modified_during_transfer`
- **AND** 若发生连接未知中断，协调器通过 `cross_host_status` 查询 `transferId` 确认目标端已落地后安全补齐源端锁定态；若用户因目标机永久离线点击「强制本地解锁」，系统清除 `team-collab.migrated-to` 恢复本地可写开发
