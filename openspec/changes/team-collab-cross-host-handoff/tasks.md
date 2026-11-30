# Tasks

## 1. 共享契约、元数据与跨主机分片/Job 协议定义 (`plugin-custom/team-collab/shared/`)

- [x] 1.1 在 `shared/settings.ts` 新增 `TEAM_COLLAB_LINEAGE_ID_META_KEY = "team-collab.lineage-id"`、`TEAM_COLLAB_MIGRATED_TO_META_KEY = "team-collab.migrated-to"`、`MigratedToMetadataSchema` 及 `parseWorkspaceMigratedToMetadata` / `parseWorkspaceLineageId`；在 `shared/contracts.ts` 定义统一结构化错误码 `CrossHostErrorCodeSchema`、Git 双指纹与 Preflight 解析结果、异步 Job 与 `<= 2 MiB` 分片点分 RPC 契约（`cross_host_probe`、`cross_host_preflight`、`cross_host_export_start`、`cross_host_archive_chunk_pull`、`cross_host_archive_chunk_stage`、`cross_host_import_start`、`cross_host_job_status`、`cross_host_status`、`cross_host_commit_source`、`cross_host_unlock`、`cross_host_transfer_start`，均带 `.request` 后缀），并扩展 `WorkspaceHandoffBriefSchema` 与 `shared/sidebar-model.ts` 中的 `lineageId` / `migratedTo` 字段；运行 `npm run typecheck:custom-plugins`

## 2. 服务端深模块分离、Git 原语、锁偏序与台账升级 (`plugin-custom/team-collab/server/`)

- [x] 2.1 新增纯 Git/FS 原语深模块 `server/cross-host-git.ts`（零 `PaseoApi` / `UsageLedger` 依赖）：实现 Git 与非空提交（非 unborn HEAD）准入校验、双指纹提取与血缘匹配、`gitTopLevel` 对齐（适配 Monorepo 子目录）、脏子模块/Git LFS 拦截、增量 `git bundle` + `--binary --full-index` staged/unstaged 补丁 + 排除 `.gitignore`/嵌套 `.git`/越界符号链接的 untracked 归档打包（`20 MiB` 上限，纯本地无 remote 克隆包放宽至配置上限）、目标新建项目 `git clone` → `--detach` → bundle pre-fetch 时序、精确工作树还原与失败回滚清理；新增并运行 `npx vitest run plugin-custom/team-collab/tests/cross-host-git.test.ts --bail=1`
- [x] 2.2 升级 `server/usage-ledger.ts`：幂等扩展 `handoff_events` 的 `lineage_id` / `source_host_id` / `target_host_id` / `target_workspace_id` 字段与 `cross_host_transfers` 幂等表，实现冲突安全的跨机 `seq` 顺延合并（规避 `(workspace_id, seq)` 唯一索引冲突）及跨机建议打回目标提示；扩展并运行 `npx vitest run plugin-custom/team-collab/tests/usage-ledger.test.ts --bail=1`
- [x] 2.3 新增事务协调层 `server/cross-host-handoff.ts` 并升级 `server/attribution-guard.ts` 与 `index.server.ts`：实现 `<PASEO_HOME>/plugin-data/team-collab/tmp/`（`0700`）分片暂存与启动/TTL 清理、全局固定锁偏序（项目锁 → `workspaceMutationLanes`）、异步 Job 引擎与 `<= 2 MiB` 分片读写（`PCH1` 顶层 `Uint8Array` + Base64 降级）、未归档 `lineageId` 安全往返复用（含终端 PTY / 非 idle Agent 检查）、阶段二 TOCTOU 快照校验、`cross_host_status` 未知结果对账、`migrated-to` 拦截与 `cross_host_unlock` 人工解锁、以及 `context.paseo.hosts.client` 直连驱动；新增并运行 `npx vitest run plugin-custom/team-collab/tests/cross-host-handoff.test.ts --bail=1`

## 3. 客户端双通道异步编排与渐进增强 UI (`plugin-custom/team-collab/client/`)

- [x] 3.1 新增 `client/cross-host-handoff.ts` 并扩展 `client/host-registry.ts`：接入懒加载版本能力探测缓存（静默忽略未升级旧节点）、Daemon 直连异步 Job 驱动、非直连场景 App 客户端 `<= 2 MiB` 分片中转及 `DAEMON_CONNECTION_LOST` 自动对账，更新并运行 `npx vitest run plugin-custom/team-collab/tests/host-registry.test.ts --bail=1`
- [x] 3.2 渐进增强 `client/handoff-panel.tsx`、`client/sidebar-row.tsx`、`client/flow-board-view.tsx` 与双语词条（`client/locales/{zh-CN,en}.json`）：对有效非空 Git 工作区且 `>= 2` 在线兼容节点展示「目标主机 / 目标项目（推荐复用或新建可编辑路径） / 目标机成员与团队 / 迁出归档与拉起 Agent 可选项」，接入已迁出只读横幅（含 `navigation.openWorkspace` 一键跳转与「强制本地解锁」动作）及跨机建议打回预填；更新并运行 `npx vitest run plugin-custom/team-collab/tests/handoff-panel.test.tsx --bail=1` 与 `npx vitest run plugin-custom/team-collab/tests/sidebar-ui-i18n.test.ts --bail=1`

## 4. 全链路集成校验与质量门禁

- [x] 4.1 同步更新 `plugin-custom/team-collab/OVERVIEW.md`，运行 `npm run typecheck:custom-plugins`、`npm run typecheck`、`npm run lint -- plugin-custom/team-collab` 与 `npm run format:check`，确认全部静态检查零错误
- [x] 4.2 执行 `code-reviewer`（`Model: "pro"`）双轴独立审查与 `agy + ocr delegate` 规则门禁取得 `APPROVE`（`paseo plugin reload team-collab` 热加载待用户按需触发，严禁重启 `:6767` 主守护进程）
