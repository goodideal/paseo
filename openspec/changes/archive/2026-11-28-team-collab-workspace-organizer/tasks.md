# Tasks

## 1. Phase 1 — 共享协议、多平台 Forge 解析、双轨调色盘、分面筛选与批量归档纯函数 (`plugin-custom/team-collab/shared/`)

- [x] 1.1 实现 `shared/forge-links.ts`（零子进程解析 Gitea / Forgejo / GitHub / GitLab 的 PR/MR 状态、大小写归一化、URL 编号兜底、CI/Review、`mergeable === "CONFLICTING"` 冲突态、保留 HTTP/自定义端口的仓库基址推导、分支/标题 `#编号` 与 `!编号` 去重提取及 `#编号` 搜索词生成，区分权威 `isAuthoritative` 与兜底链接），编写并运行 `npx vitest run plugin-custom/team-collab/tests/forge-links.test.ts --bail=1` 验证通过
- [x] 1.2 实现 `shared/identity-palette.ts`（对齐 Paseo 官方 `statusMerged` 亮 `#7347af` / 暗 `#a890d5` 与 10 色等明度调色盘 `${hex}1a` 淡底 + 亮/暗前景、容错 `isDarkSurface` 判定、以及 `hostId` 与成员 `@id` 确定性哈希映射），编写并运行 `npx vitest run plugin-custom/team-collab/tests/identity-palette.test.ts --bail=1` 验证通过
- [x] 1.3 实现 `shared/faceted-filters.ts` 与 `shared/batch-archive.ts`，并扩展 `shared/settings.ts`、`shared/contracts.ts`、`shared/sidebar-model.ts`：新增 `defineSettings({ id: "sidebar-device-prefs", scope: "device", version: 1, ... })`、`TEAM_COLLAB_NOTE_META_KEY` 解析、纯 Zod 结构 `team_collab.sidebar.saved_views.set.request`、扩展 `team_collab.sidebar.snapshot.request`（可选 `labelColors`、`savedViews`）与 `TriageItemSchema`（可选 `activeTurnStartedAt`）；实现 `host / pr` 分组、二级标签聚合、五维 `computeFacetCounts`、三档密度字段矩阵、惰性权威基线 PR 合并跃迁判定与含 `unknown_git_state / unclaimed_workspace` 护栏的 `classifyBatchArchiveCandidate`，编写并运行 `npx vitest run plugin-custom/team-collab/tests/faceted-filters.test.ts plugin-custom/team-collab/tests/batch-archive.test.ts --bail=1` 验证通过

## 2. Phase 2 — 服务端宿主机 Label 颜色缓存与 Saved Views 独立原子存储 (`plugin-custom/team-collab/server/`)

- [x] 2.1 实现 `server/label-colors.ts`（支持注入 `paseoHome` 并默认从 `secretStore.dataDir` 上溯两级目录读取 `projects/workspace-labels.json`，带 `mtimeMs + size` 缓存与缺失容错）与 `server/saved-views-store.ts`（在 `<dataDir>/saved-views.json` 以 `0600` 权限原子持久化命名视图与删除墓碑），在 `server/triage-monitor.ts` 补齐 `activeTurnStartedAt` 并在 `index.server.ts` 接入快照返回与 `team_collab.sidebar.saved_views.set.request` 处理，编写单测并运行 `npx vitest run plugin-custom/team-collab/tests/identity-palette.test.ts plugin-custom/team-collab/tests/faceted-filters.test.ts --bail=1` 验证通过

## 3. Phase 3 — 跨节点水合信号投影、三档密度行视图与无孤立 `·` 布局 (`plugin-custom/team-collab/client/`)

- [x] 3.1 扩展 `client/host-registry.ts`、`client/remote-workspaces.ts` 与 `client/web.ts`：在 `mergePartialSnapshot` 保留 `labelColors` 与 `savedViews`，跨在线节点按 `id + updatedAt` 归并 `savedViews`；补齐 `ProjectedWorkspaceMeta`（`diffStat`、`statusEnteredAt`）与 `ProjectedAgentMeta`（`backgroundWorkCount`、`currentModeId`），追踪 `gitStateKnown` 与 `projectKind`，精确过滤 `type === "service"` 活跃/异常服务端口，接入 `useSettings` 设备级偏好（含旧 Web `localStorage` 一次性迁移）及 `team-collab.note` 乐观更新与 `setMetadata` 失败回滚，更新并运行 `npx vitest run plugin-custom/team-collab/tests/host-registry.test.ts plugin-custom/team-collab/tests/remote-workspaces.test.ts --bail=1` 验证通过
- [x] 3.2 升级 `client/sidebar-row.tsx` 与 `client/ui-primitives.tsx`：落地 `Compact / Standard / Custom` 密度字段渲染、双轨配色（节点色标、`@handle` 色标、原生彩色 Label 胶囊 + `+N`、紫罗兰 `Merged`、红绿 `+add/-del`，全部徽章保持 `400` 字重）、`Running · 3/5 · 4m` 进度计时器、同步手势 `openExternalUrl` 打开的 PR/CI/冲突与 `#Issue` 徽章、活跃服务端口 `:port`、Worktree `setupStatus` 异常、残留后台进程 `N bg`、内联备注编辑、单行归档 `res.error` 核验，并重构元数据段间距彻底消除窄屏折行行首孤立 `·`，运行 `npm run typecheck:custom-plugins` 验证通过

## 4. Phase 4 — 分面筛选弹层、无偏移吸顶分组、合并横幅、批量归档与命令中心检索页 (`plugin-custom/team-collab/`)

- [x] 4.1 新增 `client/sidebar-filter-sheet.tsx`、`client/batch-archive-bar.tsx`、`client/pr-links-screen.tsx`，并升级 `client/sidebar-view.tsx`、`client/settings-screen.tsx` 与 `index.client.tsx`：实现五维分面筛选与跨端 Saved Views 管理（保持 `sidebar-view.tsx` 零 `flexWrap`）、`Host / PR` 分组、外部横幅/遮罩与单一扁平列表严格对齐的无偏移实色 `stickyHeaderIndices` 与一键全部展开/折叠、防分页/重连误报的权威 PR 合并提醒条、禁选 `running` 且逐条校验 `archive()` 返回 `{ error, archivedAt }` 的安全批量归档执行器、以及单个静态命令中心入口打开 `team-collab-links` 检索页（Electron 支持 `navigation.openBrowser` 并带异常回退），运行 `npm run typecheck:custom-plugins` 验证通过
- [x] 4.2 补齐 `client/locales/zh-CN.json` 与 `client/locales/en.json` 全部新增双语词条，将新增 `client/*.tsx` 文件登记至 `tests/sidebar-ui-i18n.test.ts` 的 `checkedFiles`，同步更新 `plugin-custom/team-collab/OVERVIEW.md` 与 `plugin-custom/README.md`，运行 `npx vitest run plugin-custom/team-collab/tests/sidebar-ui-i18n.test.ts --bail=1` 验证双语键值、零嵌套三元与组件约束通过

## 5. 跨模块集成校验与双重质量门禁

- [x] 5.1 执行 `npx vitest run plugin-custom/team-collab/tests/ --bail=1`、`npm run typecheck:custom-plugins`、`npm run typecheck` 与 `npm run format:files` / `npx oxfmt --check`，确认全量单测、类型、插件导入物理边界与格式全部零告警通过
- [x] 5.2 通过 `code-reviewer`（`pro`）只读双轴审查与 `agy + ocr delegate` 规则门禁获 `APPROVE`，并在本机与在线节点执行 `paseo plugin reload team-collab` 验证零停机热重载通过（严禁重启 `:6767` 主守护进程）

## Workflow follow-up

- 待实施与双重质量门禁全部通过后，运行 `/openspec-archive-change` 将 `team-collab-workspace-organizer` 归档至 `openspec/specs/team-collab/workspace-organizer/spec.md`。
