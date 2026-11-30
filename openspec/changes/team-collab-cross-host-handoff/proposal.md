# Proposal

## Why

当前 `plugin-custom/team-collab` 的正式交接机制（`team-collab/handoff-workflow`）仅支持在同一台宿主机上的目标工作区内变更归属与同步 `.paseo/HANDOFF.md`（详见 [proposal.md](file:///Users/jerry/projects/ai/paseo/openspec/changes/team-collab-handoff-board/proposal.md#L29)）。在实际多节点研发环境中，开发者既需要将正在进行的任务从本地工作站（如 macOS）卸载到远端 Linux 算力节点继续执行（同人跨机卸载），也需要将尚未推送或仍在草稿阶段的工作区直接移交给运行在另一台宿主机上的队友或职能团队（跨成员异地接力）。

受限于缺乏跨主机 Worktree 状态搬运与防冲突落地机制，用户目前只能手工 commit/push 临时 WIP 分支污染远端仓库、手动重配工作区、且丢失多跳交接历史、区块/文件批注与 `.paseo/HANDOFF.md` 协作上下文；如果直接允许跨主机任意覆盖或新建重复项目，又会导致目标主机项目冗余、同名分支碰撞、脏改动丢失或源/目标双端同时修改引发脑裂。

## Goals & Success Metrics

### Goals

1. **建立强约束的 Git 仓库跨主机 Workspace Handoff 管线**：强制限定仅有效且至少包含一次提交（非 unborn HEAD）的 Git 仓库工作区可跨主机移交，通过“已推送分支快路径 + 未推送提交与脏工作树增量包混合传输”将代码状态精确搬运至目标主机，并完整保留多跳交接轨迹与结构化批注上下文。
2. **实现目标主机项目复用优先与五层防冲突机制**：支持在 Handoff 时匹配并选择目标主机已有项目（基于规范化 Remote URL + Git Root Commit SHA 双指纹）或按需新建项目；通过 Worktree 隔离落地、分支 Preflight 分流（含未归档 `lineageId` 往返工作区安全复用）、对象协商、固定偏序的项目/工作区互斥锁、异步分片 Job 与两阶段提交/对账，杜绝重复建项目、分支覆盖与部分失败残留。
3. **兼顾双拓扑网络连通性与防脑裂安全边界**：在 Daemon `connectedHosts` 直连与 App 联邦客户端中转两种网络拓扑间自适应编排，严格受限于 Paseo 插件单次 RPC `30s/60s` 超时与路由帧 `~5.33 MiB` 上限（通过异步 Job + `<= 2 MiB` 应用层分片规避）；采用 Move 语义锁定已迁出源工作区并清退源端 Git 凭据（含窗口期快照一致性校验、未知结果对账与人工强制解锁逃生口）；严守零 Git 忽略文件外传与零明文成员凭据跨机同步红线。

### Success Metrics

| 指标 (Metric)                                                | 当前基线 (Baseline)              | 目标值 (Target)                                                                                                                                  | 验证方式                                          |
| :----------------------------------------------------------- | :------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------ |
| 非 Git 或空仓库（unborn HEAD）跨机拦截率                     | 无跨主机校验                     | `100%`（服务端前置校验 `projectKind === "git"`、非裸工作树且有有效 `HEAD` 提交，非合规工作区禁用并报错拒绝）                                     | `cross-host-git.test.ts` 准入门禁单测             |
| 目标主机既有项目复用与血缘错配拦截率                         | 无目标项目匹配机制，只能手工另建 | 已有同源项目自动匹配推荐；无血缘仓库强行导入拦截率 `100%`（返回结构化 `errorCode: "repo_mismatch"`）                                             | `cross-host-git.test.ts` 双指纹匹配与错库拦截单测 |
| 已有项目同名分支冲突导致本地提交丢失次数                     | N/A                              | `0` 次（目标分支被占用或分叉时自动派生后缀新分支；仅同 `lineageId` 未归档干净只读旧工作区允许快进复用）                                          | 真实临时 Git 仓库多 Worktree 分支冲突集成单测     |
| 增量包越界传输 `.gitignore` / 成员密钥次数                   | N/A                              | `0` 次（打包严格排除 gitignored 文件、嵌套 `.git` 与越界未跟踪符号链接，且拒绝迁移成员 Token/SSH 私钥）                                          | 归档打包内容断言单测与 `code-reviewer` 审计       |
| 超时/断连（`outcome: "unknown"`）与半途失败导致的错锁/残留数 | N/A                              | `0`（异步 Job + `<= 2 MiB` 分片不触发 30s/60s 超时；目标端失败自动回滚临时 Worktree 与 ref；断连后凭 `transferId` 对账收敛，窗口期改动拦截误锁） | 故障注入与并发互斥单测                            |

### Non-Goals

- **不支持非 Git 目录或无提交空 Git 仓库（unborn HEAD）的跨主机 Handoff**。
- **不跨主机迁移底层 Coding Agent 私有 CLI 会话文件**：不搬运 Claude / Codex / OpenCode / Antigravity 等底层 transcript 与状态文件；目标机按需以交接上下文与 `.paseo/HANDOFF.md` 新建会话接续。
- **不做跨主机实时双向文件同步**：Handoff 为一次性原子状态转移，而非两台机器之间的持续目录镜像。
- **不跨主机同步成员个人 Git Token 或 SSH 私钥**：两台主机各自维护本地 `secrets.json` 与成员名录。
- **不修改 Paseo 上游核心包（`packages/*`）**：全部能力基于现有 `@getpaseo/plugin`、`paseo.hosts.client` 与 App 客户端 SDK 能力在 `plugin-custom/team-collab/` 内完成。

## User Stories

| ID   | 用户故事 (User Story)                                                                                                                                                                                                                         | 优先级 |
| :--- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----- |
| US-1 | 作为在 macOS 笔记本开发的成员（`@jerry`），我希望把当前正在改但未推送（含未提交改动、二进制/权限修改或未跟踪源码）的 Git Worktree 一键 Handoff 到 Linux 算力节点继续执行，且不重复创建目标机已有项目，同时保留工作区的批注和交接记录。        | P0     |
| US-2 | 作为将任务移交到远端节点测试或后端队友的开发者，我希望在 Handoff 表单选择目标主机、匹配目标项目（或新建克隆目录）及目标机接收成员/`@team:<slug>`，系统自动检测冲突、完成分片搬运并防止我继续在已迁出的源工作区误提交代码。                    | P0     |
| US-3 | 作为在远端主机完成审阅或算力任务后需要将工作区流转回原主机的协作者（A → B → A 往返），我希望当原主机旧工作区仍保留且干净时系统能安全快进复用，避免每次往返都堆积碎片 Worktree；若远端机器永久离线，也能在原主机显式解除只读锁定恢复本地开发。 | P1     |
| US-4 | 作为使用 NAT 后多台未互配 `connectedHosts` 主机的用户，我希望只要我的 Paseo App 同时连接了这两台主机，依然能在 UI 正常完成分片跨主机 Handoff，而在已配直连的主机间优先走服务端直传。                                                          | P1     |

## Scope

### In Scope

- **共享契约扩展（`plugin-custom/team-collab/shared/`）**：
  - 在 `shared/settings.ts` 定义 `TEAM_COLLAB_LINEAGE_ID_META_KEY = "team-collab.lineage-id"`、`TEAM_COLLAB_MIGRATED_TO_META_KEY = "team-collab.migrated-to"`（含 `targetHostId`、`targetHostLabel`、`targetWorkspaceId`、`targetBranch`、`targetCommitSha`、`lineageId`、`transferId`、`migratedAt`）及解析器；
  - 在 `shared/contracts.ts` 定义结构化业务错误码（`CrossHostErrorCodeSchema`）、Git 双指纹、Preflight 分支解析结果、异步 Job 状态及全部点分命名 RPC（统一带 `.request` 后缀）：
    - `team_collab.handoff.cross_host_probe.request`
    - `team_collab.handoff.cross_host_preflight.request`
    - `team_collab.handoff.cross_host_export_start.request`
    - `team_collab.handoff.cross_host_archive_chunk_pull.request`
    - `team_collab.handoff.cross_host_archive_chunk_stage.request`
    - `team_collab.handoff.cross_host_import_start.request`
    - `team_collab.handoff.cross_host_job_status.request`
    - `team_collab.handoff.cross_host_status.request`
    - `team_collab.handoff.cross_host_commit_source.request`
    - `team_collab.handoff.cross_host_unlock.request`
    - `team_collab.handoff.cross_host_transfer_start.request`
- **服务端深模块分层与事务引擎（`plugin-custom/team-collab/server/`）**：
  - 新增纯 Git 原语深模块 `server/cross-host-git.ts`（仅依赖 `fs` 与 `git` CLI，零 `PaseoApi`/SQLite 依赖）：准入校验（含非 Git、裸仓、unborn HEAD 拦截及 Monorepo 子目录 `gitTopLevel` 对齐）、双指纹提取与血缘匹配、Preflight 四态分支规划、增量 `git bundle` + `--binary --full-index` 混合工作树打包（严格排除 `.gitignore`、嵌套 `.git` 与越界未跟踪符号链接，压缩体默认上限 `20 MiB`）、目标机新建项目 `git clone` + `--detach` + pre-fetch 时序、精确工作树还原与失败回滚清理；
  - 新增事务协调模块 `server/cross-host-handoff.ts`：异步 Job 注册表、按「项目 `commonDir`（或规范化目标克隆路径）→ 工作区 `workspaceId`」固定偏序的互斥锁、`<PASEO_HOME>/plugin-data/team-collab/tmp/`（`0700`）分片暂存与过期清理、源工作区快照指纹防 TOCTOU 校验、与 `paseo.hosts.client(targetServerId)` 服务端直连编排及 `transferId` 状态对账；
  - 扩展 `server/usage-ledger.ts`：为 `handoff_events` 增加 `lineage_id` / `source_host_id` / `target_host_id` / `target_workspace_id`，新增 `cross_host_transfers` 幂等表，并实现冲突安全的跨机 `seq` 追加合并；
  - 扩展 `server/attribution-guard.ts` 与 `index.server.ts`：已迁出工作区（`team-collab.migrated-to`）凭据清退与提交拦截、人工解锁逃生流程、终端 PTY/活跃会话守卫。
- **客户端双通道分片编排与渐进增强 UI（`plugin-custom/team-collab/client/`）**：
  - 新增 `client/cross-host-handoff.ts` 并扩展 `client/host-registry.ts`：静默版本能力探测缓存（`cross_host_probe`）、Daemon 直连异步 Job 驱动、非直连场景 App 客户端 `<= 2 MiB` 分片中转与 `DAEMON_CONNECTION_LOST` 自动对账；
  - 渐进增强 `client/handoff-panel.tsx`：对符合条件的 Git 工作区且存在 `>= 2` 个在线兼容节点时展示「目标主机 / 目标项目（推荐复用或新建路径编辑） / 目标机成员与团队 / 迁出后归档与落地后拉起 Agent 可选项」，接入已迁出只读引导横幅（含一键跳转 `navigation.openWorkspace` 与「强制本地解锁」动作）；
  - 扩展 `WorkspaceHandoffBriefSchema`、`SidebarWorkspaceItem`、`client/sidebar-row.tsx`、`client/flow-board-view.tsx` 与双语词条（`client/locales/{zh-CN,en}.json`）。

### Out of Scope

- 非 Git 工作区或无 commit 的空 Git 仓库跨主机传输。
- 目标主机可视化远程文件系统浏览器弹窗（新建项目采用目标机自动推断路径 + 文本微调 + 路径冲突拦截）。
- 跨主机携带 `.env`、构建产物或其他 `.gitignore` 忽略文件（交由目标机项目 `.worktreeinclude` 处理），以及跨主机自动拉取 Git LFS 远端大对象。
- 跨主机同步成员个人 Git 凭据或加密传输敏感密钥文件。
- 跨主机迁移已有 Agent 会话的底层 transcript / 上下文缓存。

### Future Considerations

- 支持将跨主机转移与 Git Forge Draft PR 联动，在目标主机直接绑定既有 PR 观察与评审状态。
- 支持通过 `paseo cli` 或 Agent 工具直接发起无头跨主机 Handoff。

## What Changes

- 在 `shared/settings.ts` 与 `shared/contracts.ts` 新增 `lineage-id` / `migrated-to` 元数据契约、统一结构化错误返回格式、分片传输与异步 Job 相关的点分 RPC 契约，并扩展 `WorkspaceHandoffBriefSchema` 透出 `migratedTo` 与 `lineageId`。
- 新增纯 Git/FS 原语层 `server/cross-host-git.ts` 与协调层 `server/cross-host-handoff.ts`，接入 `server/usage-ledger.ts`、`server/attribution-guard.ts` 与 `index.server.ts`。
- 新增 `client/cross-host-handoff.ts` 并在 `client/host-registry.ts` 接入双通道异步编排与故障对账；渐进增强 `client/handoff-panel.tsx`、`client/flow-board-view.tsx`、`client/sidebar-row.tsx` 及 `client/locales/{zh-CN,en}.json`。

## Capabilities

### New Capabilities

- `team-collab/cross-host-handoff`: 提供面向 Git 工作区的跨主机 Workspace Handoff 能力，涵盖 Git 与非空提交硬准入、目标主机已有项目双指纹匹配/按需新建、五层防冲突落地与未归档 `lineageId` 往返复用、异步 `<= 2 MiB` 分片代码搬运、双通道编排（含未知结果对账）与防脑裂 Move 锁定/解锁。

### Modified Capabilities

- `team-collab/handoff-workflow`: 扩展工作区交接状态以支持已迁出至目标主机的锁定态（`migratedTo`）及人工解锁逃生口、跨主机多跳历史与批注冲突安全追加合并，以及 `lineageId` 跨机继承。
- `team-collab/observability-hub`: 扩展流转看板卡片、侧边栏状态标记及 `WorkspaceHandoffBrief` / `SidebarWorkspaceItem` 投影字段，使已迁出源工作区呈现目标主机只读标识与一键直达跳转。

## Agent Execution Contract

### Authoritative Sources

| 来源 (Source)               | 路径 (Path)                                                                                                                                        | 权威裁决范围                                                                                                                |
| :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------- |
| 本变更规格与架构设计        | `openspec/changes/team-collab-cross-host-handoff/{design.md,specs/**/*.md}`                                                                        | 跨主机准入规则、双指纹匹配、五层防冲突、异步 Job 与 `<= 2 MiB` 分片协议、对账与锁偏序                                       |
| 既有 `team-collab` 交接基线 | `openspec/changes/team-collab-handoff-board/{design.md,specs/**/*.md}`                                                                             | 本地工作区交接、`.paseo/HANDOFF.md` 镜像、`usage.sqlite` 批注表与流转看板基础规则                                           |
| Paseo 插件与跨主机连接规范  | `docs/plugins.md`、`docs/connected-hosts.md`、`packages/server/src/server/plugins/runtime.ts`、`packages/protocol/src/binary-frames/host-route.ts` | 30s/60s RPC 超时约束、`~5.33 MiB` 路由帧上限、移动端 `supportsDrain=false`、`assertPluginWireValue` 与 `paseo.hosts.client` |
| 本地定制插件维护规范        | `plugin-custom/README.md`                                                                                                                          | 导出组件函数化包裹、`npm run typecheck:custom-plugins` 与 `paseo plugin reload team-collab`                                 |

### Do Not Touch

| 路径或系统 (Path / System)                                                                        | 禁止修改原因                                                                       |
| :------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------- |
| 主守护进程 `:6767` 进程生命周期                                                                   | 严禁重启 `:6767` 主守护进程；插件热更新通过 `paseo plugin reload team-collab` 完成 |
| `packages/protocol/`、`packages/server/`、`packages/app/`、`packages/client/`、`packages/plugin/` | 所有跨主机功能须基于现有 SDK 与主机互连能力在 `plugin-custom/team-collab/` 内实现  |
| 源/目标工作区的 `.gitignore` 文件与既有主检出目录                                                 | 严禁修改受版本控制的 `.gitignore`，严禁直接写入目标项目的 `projectRootPath` 主目录 |
| 成员个人 Git Token 与 SSH 私钥存储（`secrets.json`）                                              | 严禁通过任何跨主机 RPC 传输或导出成员凭据                                          |

### Requirement Verification Map

| 需求域                                                                                                                                  | 验证手段                                                                                                          | 验证执行方                      |
| :-------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- | :------------------------------ |
| FR-1 Git 仓库与非空提交硬准入、双指纹匹配与错库拦截                                                                                     | `plugin-custom/team-collab/tests/cross-host-git.test.ts`                                                          | `impl-worker` / `qa-verifier`   |
| FR-2 混合打包（`git bundle` + `--binary --full-index` + untracked 归档）、排除 `.gitignore`/嵌套 `.git`、体积上限与 Monorepo 子目录对齐 | `plugin-custom/team-collab/tests/cross-host-git.test.ts`                                                          | `impl-worker` / `qa-verifier`   |
| FR-3 五层防冲突落地（新建 clone `--detach` pre-fetch 时序、`lineageId` 未归档往返复用、锁偏序与失败自动回滚）                           | `plugin-custom/team-collab/tests/cross-host-handoff.test.ts`                                                      | `impl-worker` / `qa-verifier`   |
| FR-4 异步 Job + `<= 2 MiB` 分片编排、TOCTOU 校验、未知结果对账、源迁出锁与人工解锁                                                      | `plugin-custom/team-collab/tests/cross-host-handoff.test.ts`、`tests/host-registry.test.ts`                       | `impl-worker` / `qa-verifier`   |
| FR-5 渐进增强跨主机 `HandoffPanel`、已迁出跳转与解锁横幅、看板标记与双语词条对称                                                        | `plugin-custom/team-collab/tests/handoff-panel.test.tsx`、`tests/sidebar-ui-i18n.test.ts`                         | `ui-specialist` / `qa-verifier` |
| FR-6 全量静态检查、安全边界与双重质量门禁                                                                                               | `npm run typecheck:custom-plugins`、`npm run lint -- plugin-custom/team-collab`、`code-reviewer` + `ocr delegate` | `code-reviewer` / `qa-verifier` |

### Stop and Escalate

| 触发条件 (Condition)                                                          | 升级汇报对象 (Escalate To)                 |
| :---------------------------------------------------------------------------- | :----------------------------------------- |
| 发现 `paseo.hosts.client` 在真实环境中对插件新增 RPC 或异步轮询存在协议级阻断 | 暂停编码并向用户汇报受限情况与降级路由方案 |
| 发现目标主机 `workspaces.create` 无法基于已克隆仓库路径注册项目与 Worktree    | 立即停止并上报用户评估替代注册流程         |
| 门禁审查或测试修复循环达 5 轮仍未收敛                                         | 暂停自动修复并向用户提交根因报告           |

## Dependencies & Risks

### Dependencies

| 依赖项 (Dependency)                                                                              | 归属方 (Owner)                                     | 当前状态                                                                                                        | 延期影响                                                    |
| :----------------------------------------------------------------------------------------------- | :------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------- |
| `paseo.hosts.client(serverId)` 跨 Daemon 路由与 `remote.plugins.invoke`                          | Paseo Core (`packages/client` / `packages/server`) | 已就绪（[connected-hosts.md](file:///Users/jerry/projects/ai/paseo/docs/connected-hosts.md)）                   | 若双机未配置互连，自动走 App 客户端中转通道，不阻塞核心功能 |
| `PluginHostNavigationActions.openWorkspace({ serverId, workspaceId, focusHost: true })`          | Paseo Core (`packages/plugin`)                     | 已就绪（[contracts.ts](file:///Users/jerry/projects/ai/paseo/packages/plugin/src/client/contracts.ts#L57-L62)） | 无阻塞                                                      |
| Git CLI（`git bundle`、`git status --porcelain`、`git diff --binary`、`git apply`、`git clone`） | 源与目标宿主机运行时                               | 已就绪                                                                                                          | 无阻塞                                                      |

### Risks

| 风险项 (Risk)                                                                           | 概率                 | 影响 | 缓解措施                                                                                      |
| :-------------------------------------------------------------------------------------- | :------------------- | :--- | :-------------------------------------------------------------------------------------------- |
| 长耗时打包、`git clone` 或传输触发 Daemon `30s` / 客户端 `60s` RPC 硬超时               | 高（已通过设计规避） | 高   | 所有长耗时阶段改造成立即返回 `jobId` 的异步 Job，二进制传输强制切片 `<= 2 MiB` 分片发送       |
| `connectedHosts` 路由单帧 `~5.33 MiB` 上限与移动端 `supportsDrain = false` 导致大帧失败 | 高（已通过设计规避） | 高   | 应用层 `<= 2 MiB` 固定分片（Base64 降级亦仅 `~2.67 MiB`），流式读写临时目录不驻留内存         |
| 源工作区在导出到确认迁出窗口期内被终端或编辑器写入新改动                                | 中                   | 高   | 阶段二 `commit_source` 前重新比对 `HEAD` 与 `workingTreeDigest`，不匹配立即阻断并保留源工作区 |

## Impact

- **影响代码范围**：全部改动限定在 `plugin-custom/team-collab/`（`shared/`、`server/`、`client/`、`tests/`、`OVERVIEW.md`）内，不修改 `packages/*` 核心包。
- **协议与存储兼容性**：`usage.sqlite` 通过幂等 `ALTER TABLE` / `CREATE TABLE IF NOT EXISTS` 新增可选列与表；既有同主机交接与老版插件节点行为 100% 保持兼容。
