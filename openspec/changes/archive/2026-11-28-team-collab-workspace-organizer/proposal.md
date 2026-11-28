# Proposal

## Why

当前 `plugin-custom/team-collab` 的侧边栏虽然具备跨节点工作区聚合、归属绑定与实时会话分诊状态，但在工作区规模增长至数十上百个（如跨 `m4`、`nuc1`、`nuc2` 同时堆积 `80+` 个活跃工作区）时仍存在四类效率瓶颈：一是缺少多平台（Gitea / GitHub / GitLab）PR/MR 状态、CI 检查、代码冲突、Issue 编号关联及活跃服务端口/残留后台进程等关键信号，且移动端多行换行存在前置孤立分隔符与信息密度不可调问题；二是筛选仅支持单维单选且缺少 `Host` / `PR 状态` 自动分组、分组吸顶、工作区备注与常用筛选视图保存；三是节点徽章、成员 `@handle`、工作区彩色 Label 与已合并 PR 缺少双轨视觉区分，大量条目呈现灰白同质化；四是缺少 PR 合并后的归档引导与存量已合并干净工作区的安全批量归档机制。直接启用外部 `paseo-workspace-organizer` 会因 `SidebarView` 单实例互斥而丢失全部团队协同与分诊能力，且其硬编码 `github.com` 与 `gh` CLI 无法支持 Gitea / GitLab。

## Goals & Success Metrics

### Goals

1. **零子进程打通多平台 Forge（Gitea / GitHub / GitLab）与运行时高价值信号**：直接消费 Paseo 协议流已推送的 `githubRuntime.pullRequest`、`forge`、`forgeWeb`、`diffStat`、`scripts`、`setupStatus`、`agent.backgroundWork` 及 `team-collab` 已计算的 `todoProgress`，实现 PR/MR 状态（含冲突预警）、CI/Review、分支/标题 `#Issue` 自动解析、`#编号` 搜索与安全跨端打开。
2. **构建可扩展的跨节点组织、多维分面筛选与三档密度视图**：新增按 `Host` 与 `PR/MR 状态` 分组、无偏移分组吸顶（Sticky Headers）与一键全部展开/折叠、工作区级跨端同步备注（`team-collab.note`）、带实时命中计数的多维组合筛选与跨端保存视图（Saved Views），以及通过 `scope: "device"` 原生持久化的 `Compact / Standard / Custom` 视图密度与字段开关。
3. **落地遵循 Paseo 设计规范的双轨克制色彩体系**：严格区分「状态语义色」（对齐 Paseo 官方 `statusMerged` 紫罗兰专色 `#7347af` / `#a890d5` 与红绿 `+add/-del`）与「等明度身份识别色」（10 色暗/亮双适配调色盘用于节点徽章、宿主机原生彩色 Label 与成员 `@handle`），保持静态元数据灰阶留白并消除移动端弹性换行前置孤立 `·`。
4. **补齐工作区生命周期收尾与存量堆积批量清理**：在监测到权威 PR/MR 状态由 `open / draft` 跃迁为 `merged` 时给出克制的一键打开/归档提示（不做全屏撒花噪音），并提供带严格防误删护栏与归档返回值核验（`error === null && archivedAt !== null`）的批量归档模式。

### Success Metrics

| 指标 (Metric)                                    | 当前基线 (Baseline)                                                    | 目标值 (Target)                                                                                         | 验证方式                                  |
| :----------------------------------------------- | :--------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ | :---------------------------------------- |
| 多平台 PR/MR 与 Issue 状态查询额外 CLI 子进程数  | `workspace-organizer` 周期调用 `gh pr/issue/api` 且不支持 Gitea/GitLab | `0` 个新增 `gh` / `tea` / `glab` 轮询子进程，同时原生覆盖 Gitea / GitHub / GitLab（含 HTTP 与自建端口） | 代码静态审计与单测覆盖三类 Forge URL 解析 |
| 存量已合并干净工作区清理操作步数（以 20 个为例） | 逐行打开菜单确认归档需 `40+` 次点击                                    | 一键预选 `@mine` 已合并干净项 + 汇总确认共 `3` 步完成，且 `running`、未水合 Git 状态与未认领项零误选    | 批量归档护栏单测与返回值错误核验单测      |
| 双轨色彩亮/暗模式可读对比度与彩虹背景污染        | 节点/成员全灰难辨，或外部插件整组铺底色抢夺告警注意力                  | 身份前景在暗/亮底均达可读对比度，`0` 处整组彩色背景染色，徽章统一 `400` 字重                            | 调色盘对比度单测与暗/亮主题视觉走查       |
| 移动端紧凑布局换行孤立分隔符出现次数             | 元素折行至下一行行首时出现孤立 `·`（如 `· Running`）                   | `0` 次（采用结构化间距与内聚胶囊替代裸前缀文本点）                                                      | 窄屏布局与组件渲染检查                    |

### Non-Goals

- **不启用或分叉维护 `paseo-workspace-organizer` 独立插件**：保持本仓库 4 个正交定制插件架构，`paseo-workspace-organizer` 维持禁用。
- **不实现无限层级自定义嵌套文件夹树与手动拖拽排序**：拖拽手势在 `Owner` 分组下继续专用于跨成员归属交接；通过自动分组（`Owner / Host / Project / PR / Status / None`）+ 多维筛选 + 保存视图解决分类检索需求。
- **不实现服务端递归扫盘提取项目 `favicon/logo` 图标与全屏撒花动效**：避免多节点磁盘 I/O 开销与界面视觉干扰。
- **不伪造 Paseo 插件接口未暴露的实时上下文占用率（`contextUsage %`）**：仅展示协议与台账真实提供的 Token、缓存倒计时、进度与耗时数据。

## User Stories

| ID   | 用户故事 (User Story)                                                                                                                                                                                                                             | 优先级 |
| :--- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----- |
| US-1 | 作为同时使用自建 Gitea 与 GitHub 的研发成员，我希望在侧边栏行、悬停卡与 PR/Issue 检索页直接看到工作区关联的 PR/MR 编号、Open/Draft/Merged 状态、CI 成败、代码冲突预警及从分支/标题提取的 `#Issue` 链接，并支持搜 `#123` 快速定位与一键打开。      | P0     |
| US-2 | 作为连接 `m4`、`nuc1`、`nuc2` 多台节点的开发者，我希望通过节点色标、成员 `@handle` 色标与原生彩色 Label 一眼区分工作区归属与分类，并能按 `Host` 或 `PR 状态` 分组、吸顶滚动、一键折叠全部分组或给工作区添加跨端同步备注。                         | P0     |
| US-3 | 作为同时在手机与桌面端使用 Paseo 的用户，我希望手机端持久化保存精简 `Compact` 密度（重启不丢、不拥挤、无折行孤立 `·`），桌面端在 `Standard / Custom` 下查看 `Running · 3/5 · 4m` 进度耗时、`:port` 活跃服务健康度、`+add/-del` 与残留后台进程数。 | P0     |
| US-4 | 作为积压了数十个历史工作区的成员，我希望组合多维筛选条件（带实时命中数）并保存常用视图，在 PR/MR 合并时收到简洁归档提醒，或一键勾选名下所有“PR 已合并 + 工作树已水合且干净 + 无未推送提交 + 非运行中”的工作区安全批量归档。                       | P0     |

## What Changes

- **新增高内聚共享深模块（`plugin-custom/team-collab/shared/`）**：
  - `shared/forge-links.ts`：零子进程解析 Gitea / Forgejo / GitHub / GitLab（含 HTTP 与非标准端口自建实例）的 PR/MR 状态（大小写归一化、URL 编号兜底、`checksStatus`、`reviewDecision`、`mergeable === "CONFLICTING"`），从标题/分支提取 `#123`、`issue-123`、`!45` 并与当前 PR 编号去重，生成 `#编号` 检索词；
  - `shared/identity-palette.ts`：对齐 Paseo 官方 `statusMerged`（亮 `#7347af` / 暗 `#a890d5`）与 10 色等明度调色盘（`${hex}1a` 淡底 + 亮/暗前景，安全表面亮度解析 `isDarkSurface`），确定性哈希映射 `hostId` 与成员 `@id`；
  - `shared/faceted-filters.ts` 与 `shared/batch-archive.ts`：独立承载二级标签聚合（`prefix:val` 与前置 Emoji）、多维分面筛选与 `computeFacetCounts`、`SavedSidebarView` 纯协议结构、`Compact / Standard / Custom` 字段可见性矩阵，以及含 `unknown_git_state / unclaimed_workspace` 护栏的 `classifyBatchArchiveCandidate` 风控纯函数（避免 `shared/sidebar-model.ts` 膨胀耦合）；
  - 扩展 `shared/settings.ts` 与 `shared/contracts.ts`：新增 `defineSettings({ id: "sidebar-device-prefs", scope: "device", version: 1, ... })` 原生持久化设备级视图密度/吸顶/折叠偏好；新增纯 Zod 契约 `team_collab.sidebar.saved_views.set.request`，并在 `team_collab.sidebar.snapshot.request` 追加可选 `labelColors` 与 `savedViews`，在 `TriageItemSchema` 追加可选 `activeTurnStartedAt`。
- **扩展服务端宿主机 Label 颜色与 Saved Views 独立文件存储（`plugin-custom/team-collab/server/`）**：
  - 新增 `server/label-colors.ts`（基于 `dataDir` 推导宿主机根目录或显式注入路径读取 `projects/workspace-labels.json`，带 `mtimeMs + size` 缓存）与 `server/saved-views-store.ts`（在 `<PASEO_HOME>/plugin-data/team-collab/saved-views.json` 原子持久化命名筛选视图，与 `TeamCollabSettingsSchema` 解耦避免连坐失效），并在 `triage-monitor.ts` 下发 `activeTurnStartedAt`。
- **升级客户端投影、拆分子组件与命令中心检索页（`plugin-custom/team-collab/client/`、`index.client.tsx`）**：
  - 扩展 `client/remote-workspaces.ts` 与 `client/host-registry.ts`：补齐 `ProjectedWorkspaceMeta`（`diffStat`、`statusEnteredAt`）与 `ProjectedAgentMeta`（`backgroundWorkCount`、`currentModeId`），追踪 `gitStateKnown = Boolean(liveRemote?.gitRuntime)`，在 `mergePartialSnapshot` 保留 `labelColors` 与 `savedViews`，跨在线节点按 `id + updatedAt` 合并 `savedViews`，并为 `team-collab.note` 提供乐观更新与老节点 `setMetadata` 失败回滚提示；
  - 新增 `client/sidebar-filter-sheet.tsx`、`client/batch-archive-bar.tsx`、`client/pr-links-screen.tsx`（将折行芯片布局独立出 `sidebar-view.tsx` 以满足既有静态测试约束，并同步登记进 `sidebar-ui-i18n.test.ts`）；
  - 升级 `client/sidebar-row.tsx`、`client/sidebar-view.tsx` 与 `index.client.tsx`：落地三档密度、双轨配色、`Running · 3/5 · 4m`、活跃 `service` 端口 `:port`、消除折行行首孤立 `·`、修复并加固 `<ScrollView>` 外部横幅/遮罩与内部扁平列表对齐的 `stickyHeaderIndices`、基于权威 `pullRequest` 惰性基线的 PR 合并提醒条、校验 `archive()` 返回 `{ error, archivedAt }` 的单行与批量归档执行器，以及单个静态命令中心入口打开 `team-collab-links` 检索页（在 Electron 支持 `navigation.openBrowser` 内嵌打开，侧边栏徽章点击同步调用 `openExternalUrl` 杜绝弹窗拦截与空白过渡页）。

## Capabilities

### New Capabilities

- `team-collab/workspace-organizer`: 为 `team-collab` 侧边栏与命令中心提供零子进程多平台（Gitea / GitHub / GitLab）PR/MR/CI/冲突与 `#Issue` 关联、运行时端口/进度/后台进程信号、双轨克制色彩体系（等明度身份色 + `Merged` 语义色）、多维分面筛选与跨端保存视图、`Host / PR` 分组与无偏移吸顶折叠、跨端工作区备注、设备级持久化的 `Compact / Standard / Custom` 视图密度，以及防误报 PR 合并提示与校验返回值的安全批量归档清理能力。

### Modified Capabilities

<!-- 不修改既有 team-collab/observability-hub 已确立的需求条款，本次作为正交子能力域扩展 -->

## Agent Execution Contract

### Authoritative Sources

| 来源 (Source)             | 路径 (Path)                                                                                                  | 权威裁决范围                                                                                                                       |
| :------------------------ | :----------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| OpenSpec 规格与设计文档   | `openspec/changes/team-collab-workspace-organizer/{specs/team-collab/workspace-organizer/spec.md,design.md}` | 多平台 Forge 解析、分面筛选计数、密度字段矩阵、双轨配色、持久化契约与批量归档安全护栏                                              |
| Paseo 协议与插件 SDK 契约 | `packages/protocol/src/messages.ts`、`packages/plugin/src/`                                                  | `githubRuntime`、`forgeWeb`、`scripts`、`setupStatus`、`backgroundWork`、`defineSettings(scope: "device")`、`archive()` 返回值契约 |
| Paseo 视觉与跨端规范      | `docs/design.md`、`docs/hover.md`、`docs/platform-gating.md`                                                 | 状态色（含 `statusMerged`）与 10 色身份色职责分离、`400` 徽章字重、桌面悬停与移动端适配                                            |
| 本地定制插件与单测不变量  | `plugin-custom/README.md`、`plugin-custom/team-collab/tests/`                                                | 4 插件正交边界、`sidebar-view.tsx` 禁 `flexWrap` / `RNScrollView`、零嵌套三元、纯协议 Zod Schema                                   |

### Do Not Touch

| 路径或系统 (Path / System)                                                          | 禁止修改原因                                                                                         |
| :---------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- |
| `~/.paseo/plugins/paseo-workspace-organizer` 及 `:6767` 主守护进程启停              | 外部插件仅作只读对照并保持禁用；严禁重启 `:6767` 主守护进程                                          |
| `packages/protocol/`、`packages/server/`、`packages/app/` 核心包源码                | 全部能力通过 `@getpaseo/plugin` 公共接口在 `plugin-custom/team-collab/` 内独立实现                   |
| 其他并发工作区未提交改动（如 `packages/server/*`、`plugin-custom/agent-harness/*`） | 工作树存在跨会话并行改动，提交与格式化检查必须严格限定在 `plugin-custom/team-collab/` 与 `openspec/` |

### Requirement Verification Map

| 需求域                                                                                                         | 验证手段                                                                                                                                           | 验证执行方                        |
| :------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------- |
| FR-1 多平台 PR/MR/CI/冲突与 `#Issue` 零子进程解析及检索                                                        | `plugin-custom/team-collab/tests/forge-links.test.ts`（覆盖 Gitea HTTP:端口 / GitHub / GitLab、大小写状态、URL 编号兜底、`#123` / `!45` 提取）     | `impl-worker` / `qa-verifier`     |
| FR-2 分面筛选实时计数、二级标签聚合、`Host/PR` 分组与 Saved Views 存储合并                                     | `plugin-custom/team-collab/tests/faceted-filters.test.ts`（校验跨维 `facetCounts`、`prefix:val` / Emoji 标签、分组与 `saved-views.json` 存取合并） | `impl-worker` / `qa-verifier`     |
| FR-3 双轨调色盘对比度与宿主机 `workspace-labels.json` 读取                                                     | `plugin-custom/team-collab/tests/identity-palette.test.ts`（校验 10 色暗/亮对比度、`statusMerged` 色值、稳定哈希与缓存读取）                       | `impl-worker` / `qa-verifier`     |
| FR-4 三档密度、新增信号、备注回滚、局部快照保留与无孤立 `·` 布局                                               | `plugin-custom/team-collab/tests/remote-workspaces.test.ts`、`host-registry.test.ts`、`sidebar-ui-i18n.test.ts`                                    | `ui-specialist` / `qa-verifier`   |
| FR-5 防误报 PR 合并横幅与批量归档安全护栏（禁选 `running`、拦截 `unknown_git_state`、核验 `archive()` 返回值） | `plugin-custom/team-collab/tests/batch-archive.test.ts`（校验惰性合并基线、`@mine` 干净已合并预选、风险分级与 `archive()` 错误码处理）             | `impl-worker` / `ui-specialist`   |
| FR-6 类型安全、双语词条对称与双重审查门禁                                                                      | `npm run typecheck:custom-plugins`、`sidebar-ui-i18n.test.ts`、`code-reviewer`（`pro`）+ `ocr delegate` 审查通过                                   | `ui-specialist` / `code-reviewer` |

### Stop and Escalate

| 触发条件 (Condition)                                                                                                       | 升级汇报对象 (Escalate To)             |
| :------------------------------------------------------------------------------------------------------------------------- | :------------------------------------- |
| 发现某项交互必须修改 `packages/*` 核心代码才能完成时                                                                       | 立即停止修改核心包并向用户汇报替代方案 |
| 批量归档逻辑在任何分支下可能绕过确认直接归档含 `dirty`、`ahead > 0`、`unknown_git_state`、`running` 或非本人归属的工作区时 | 阻断交付并修正安全门控                 |
| 审查或测试修复超过 5 轮未收敛时                                                                                            | 暂停修复并向用户提交根因诊断           |

## Impact

- **影响范围**：全部业务代码变更收敛于 `plugin-custom/team-collab/`（`shared/`、`server/`、`client/`、`index.client.tsx`、`index.server.ts`、`tests/`、`OVERVIEW.md`）与 `plugin-custom/README.md`。
- **向后兼容性**：`saved-views.json` 独立存储于插件数据目录，不污染 `TeamCollabSettingsSchema`；新增点分 RPC 与可选快照字段全部带默认值且保持纯 Zod 结构，连接未升级远端节点时自动平滑降级。
