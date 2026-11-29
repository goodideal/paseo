# Proposal

## Why

当前 `plugin-custom/team-collab` 仅支持扁平个人名录下的静默工作区归属切换（`team_collab.workspace.assign.request`），`usage.sqlite` 中的 `workspace_handoffs` 按 `workspace_id` 单行覆盖且 `HandoffBriefCard` 仅为只读纯文本复制卡片：既无法向成员或下游职能开发团队（如前端组、后端组、测试组、产品组）发起携带交接说明与待办项的正式移交，也无法在交接文档上针对具体区块或改动文件添加结构化批注并打回/转交下一开发团队（更无法让工作区内的 Coding Agent 直接读取批注文件返工）；同时现有「团队态势与台账中心」仅有单会话分诊列表与事后费用报表，缺乏能够全局洞察各职能团队待领池积压、批注打回阻塞及仓内 `agent-harness` 角色接力进度的实时流转看板。

## Goals & Success Metrics

### Goals

1. **建立多成员与跨职能团队（`@team:<slug>`）安全接力机制**：为成员引入多团队标签（如 `fe`、`be`、`qa`、`pm`），在同一 Git Worktree 上支持移交具体个人或团队待领池；处于团队待领池时自动清退前任个人 Git 凭据并拦截提交防串号，审阅人无需认领 Git 权限即可直接批注并打回/转交，开发者点击「认领」即刻注入个人 Git 身份与密钥。
2. **落地人机共读的结构化交接文档与锚定批注体系**：以 `usage.sqlite` 为权威存储维护追加式多跳交接链与区块/文件级批注（`Open / Resolved`），并通过宿主机本地 `$GIT_COMMON_DIR/info/exclude` 忽略规则同步生成 `<worktree>/.paseo/HANDOFF.md` 镜像——既不污染 `git status` 与业务 PR，又使工作区内的 Coding Agent 可直接读取交接单与未解决批注返工。
3. **构建零手工维护的跨节点「流转看板（Flow Board）」**：将 `TeamUsageScreen` 升级为 `实时分诊 | 流转看板 | 用量台账` 三栏中枢，以工作区为卡片自动推导流转阶段列与职能团队负载列，并在卡片内松耦合内嵌 `agent-harness` 角色流转轨与原地操作按钮。

### Success Metrics

| 指标 (Metric)                        | 当前基线 (Baseline)                                                    | 目标值 (Target)                                                                                 | 验证方式                                      |
| :----------------------------------- | :--------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------- | :-------------------------------------------- |
| 团队待领池态跨人误提交率             | 无团队待领池，仅能挂在前任名下或完全未认领无交接上下文                 | `0%`（`@team:<slug>` 待领态清退个人 Git 凭据并由 `AttributionGuard` 拦截 `commit/push`）        | `attribution-guard.test.ts` 自动化单测验证    |
| 交接镜像文件对干净 Worktree 的污染率 | 若直接写入工作树未忽略文件会导致 `isDirty = true`（100% 污染）         | `0%`（自动维护 `$GIT_COMMON_DIR/info/exclude`，`git status --porcelain` 保持空输出）            | Git Worktree 集成单测校验 `isDirty === false` |
| 多跳交接历史丢失率                   | `workspace_handoffs` 按 `workspace_id` 覆盖，历史流转 100% 丢失        | `0%`（追加式交接事件表完整保留 `BE -> QA -> 批注打回 -> FE` 全链路）                            | `usage-ledger.test.ts` 多跳流转与回退查询单测 |
| 运行态会话交接凭据与计费错位次数     | `running` 期间直接切换 `agentOwnerById` 导致在途轮次账单与环境变量错位 | `0` 次（存在 `running` 会话时默认拦截交接，仅在空闲或显式确认中断当前轮次后移交）               | 服务端 RPC 守卫单测与客户端确认交互单测       |
| 流转看板额外插件进程与手工维护状态数 | 无流转看板视图                                                         | `0` 新增守护子进程、`0` 独立手工列字段（100% 由工作区交接态、批注态、Agent 与 PR 状态实时投影） | 架构审查与看板状态投影纯函数单测              |

### Non-Goals

- **不重造手工拖拽维护状态的通用项目管理工具（如 Jira / Trello）**：看板无独立虚构状态，不支持脱离真实 RPC 语义的跨列自由二维拖拽。
- **不自建跨端富文本字符选区划线评论引擎**：批注严格锚定在结构化区块（交接说明/检查项、产出摘要）或单个改动文件路径上，确保桌面端与移动端 React Native 交互稳定且不随文本重排漂移。
- **不跨独立代码仓库或跨物理主机复制 Worktree 文件**：跨团队流转作用于同一宿主机上的目标工作区（客户端通过跨节点联邦在统一看板聚合多节点态势）；跨独立仓库协作仍走标准 Forge PR/Issue。
- **不在 `team-collab` 与 `agent-harness` 之间引入编译期或运行时包依赖**：看板中的 Agent 角色流转轨仅通过公开 `agent.metadata.agentHarness`（兼容回退 `agent-harness`）与 `parentAgentId` 做只读可选解析，未安装 `agent-harness` 时平滑降级。

## User Stories

| ID   | 用户故事 (User Story)                                                                                                                                                                                                                             | 优先级 |
| :--- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----- |
| US-1 | 作为后端开发者（`@alice`，`be` 组），我希望在完成接口开发后填写交接说明并发起 Handoff 至 `@team:qa` 或 `@bob`，使接收方在实时分诊台置顶收到提醒并看到完整改动摘要，同时防止未认领前误用我的 Git 凭据提交代码。                                    | P0     |
| US-2 | 作为测试或架构审阅成员（`@carol`，`qa` 组），我希望在不切换个人 Git 写入凭据的前提下打开工作区 `Handoff` 面板，针对具体改动文件或验收项添加 `需修改` / `疑问` 批注，并一键「带批注打回上一棒（`@alice` 或 `@team:be`）」或「转交 `@team:fe`」。   | P0     |
| US-3 | 作为收到批注打回或下游接力的开发者，我希望点击「认领接手」自动绑定我的个人 Git 凭据，并在 Handoff 面板一键将未解决批注下发给当前主会话（或新建会话），让 Coding Agent 直接读取工作区 `.paseo/HANDOFF.md` 完成返工并逐条标记 `Resolved`。          | P0     |
| US-4 | 作为技术负责人或多角色协作成员，我希望在「团队中枢 → 流转看板」中按交接阶段或按职能团队查看所有在线节点的工作区分布、未解决批注数与仓内 Agent 角色接力进度（如 `Architect ✓ -> Backend (Running) -> Gate`），并直接在卡片上完成认领、审阅或跳转。 | P1     |

## Scope

### In Scope

- `TeamMemberProfileSchema` 扩展 `teams: string[]`（规范化小写团队标识，如 `fe`、`be`、`qa`、`pm`）及设置页成员团队标签编辑。
- 工作区团队待领池元数据（`team-collab.pending-team`）与 `@team:<slug>` 标签同步、待领态 Git 凭据清退及提交拦截、`running` 会话交接前置守卫（含可选中断当前轮次并交接）。
- `usage.sqlite` 幂等迁移：新增追加式多跳交接记录表与结构化锚定批注表，保留旧版 `WorkspaceHandoffBrief` 快照字段向后兼容。
- 宿主机工作区 `.paseo/HANDOFF.md` 自动渲染同步与本地 `$GIT_COMMON_DIR/info/exclude` 幂等写入（零 `git status` 污染）。
- 工作区 `Handoff` 面板（`addWorkspacePanel`）与 `HANDOFF.md` 文件面板（`addFilePanel`）、顶栏 `WorkspaceOwnerPopover` 正式交接/认领联动、`/handoff` 工作区斜杠命令，以及「复用原会话 / 新建会话处理批注」双模式 Agent 下发。
- `TeamUsageScreen` 三栏升级（`实时分诊 | 流转看板 | 用量台账`）、命令中心看板直达入口、双维度列投影（交接阶段 / 职能团队）、卡内 `agent-harness` 角色流转轨及桌面多列/移动端顶部分段单列自适应布局。

### Out of Scope

- 跨列二维手势拖拽卡片排序与自定义看板列名配置。
- 将 `.paseo/HANDOFF.md` 自动提交至远端 Git 分支或自动同步为 GitHub/Gitea PR Review Inline Comments。
- 跨不同物理节点自动迁移未推送的本地 Worktree 文件差异。

### Future Considerations

- 可选的单向导出能力：在工作区关联 PR 后，支持手动点击将已解决的交接链路摘要导出为 PR 评论留档。

## What Changes

- **扩展共享契约与看板投影纯函数（`plugin-custom/team-collab/shared/`）**：
  - 在 `shared/settings.ts` 为 `TeamMemberProfileSchema` 新增 `teams: z.array(TeamSlugSchema).default([])`，新增 `TEAM_COLLAB_PENDING_TEAM_META_KEY = "team-collab.pending-team"` 及其元数据解析函数；
  - 在 `shared/contracts.ts` 新增点分命名 RPC：`team_collab.handoff.create.request`（支持移交 `@member` 或 `@team:<slug>`、填写交接说明/检查项、运行态会话检查及可选先中断在途轮次）、`team_collab.handoff.claim.request`（团队池或待接手工作区实名认领并注入 Git 凭据）、`team_collab.handoff.detail.request`（拉取多跳流转链与批注列表）、`team_collab.handoff.annotate.request`（新增区块/文件锚定批注）、`team_collab.handoff.resolve_annotation.request`（切换批注 `open / resolved` 状态或补充回复）；
  - 新增 `shared/flow-board-model.ts`：实现零副作用的工作区流转阶段推导（`pool` / `active` / `in_review` / `changes_requested` / `pr_ready`）、按职能团队泳道归组，以及从公开会话快照提取 `agent-harness` 角色流转轨（`role`、`phase`、`currentTier`、活跃子代理数）的纯函数。
- **升级服务端多跳台账、`.paseo/HANDOFF.md` 镜像器与分诊提醒（`plugin-custom/team-collab/server/`）**：
  - 在 `server/usage-ledger.ts` 幂等新增 `handoff_events`（追加式多跳记录，含 `handoff_id`、`from_owner`、`to_target_kind`、`to_member_id`、`to_team_id`、`status: 'handed_off' | 'changes_requested' | 'claimed'`、`note`、`checklist_json`、`git_branch`、`dirty_file_count`、`created_at`）与 `handoff_annotations`（锚定目标 `section | file`、`anchor_key`、`kind: 'action_required' | 'question' | 'note'`、`status: 'open' | 'resolved'`、作者与解决人信息），同时同步维护既有 `workspace_handoffs` 最新快照表确保旧版客户端零破坏；
  - 新增 `server/handoff-file-mirror.ts`：将当前活跃交接单、多跳轨迹摘要与 `open` 批注确定性序列化至 `<worktree>/.paseo/HANDOFF.md`（经敏感凭据掩码脱敏），并通过 `git rev-parse --git-common-dir` 幂等向本地 `info/exclude` 登记 `.paseo/HANDOFF.md`（非 Git 目录跳过 exclude 仅写文件，符号链接路径拒绝写入）；
  - 升级 `server/attribution-guard.ts` 与 `server/triage-monitor.ts`：处理 `@team:<slug>` 待领池凭据清退与 `@team:<slug>` 标签同步、拦截 `running` 会话未确认移交、在 `TriageItemSchema` 与分诊排序中置顶目标个人或所属 `@team` 的待接手/被打回交接项，并触发去重插件通知。
- **新增客户端工作区 Handoff 批注面板与三栏流转看板（`plugin-custom/team-collab/client/`）**：
  - 新增 `client/handoff-panel.tsx`：注册 `addWorkspacePanel`（`id: "team-collab-handoff"`，支持 `workspace` 与 `explorer` 位置）及针对 `HANDOFF.md` 的 `addFilePanel`，提供发起交接、团队池认领、按区块/改动文件添加与解决批注、「带批注打回上一棒 / 转交任意团队或成员」双动作，以及「在当前主会话发送批注 / 新建会话处理批注」执行器；
  - 新增 `client/flow-board-view.tsx` 并升级 `client/usage-screen.tsx` 为 `实时分诊 | 流转看板 | 用量台账` 三栏中枢（注册命令中心 `team-collab-open-board` 直达项）：支持「交接阶段 / 职能团队」列模式切换、卡内 `Agent 流转轨` 展示与原地快捷操作，宽屏多列纵向滚动、窄屏（`layout.compact`）顶部列胶囊分段切换；
  - 升级 `client/owner-popover.tsx`、`client/sidebar-view.tsx`、`client/sidebar-row.tsx`、`client/settings-screen.tsx`、`index.client.tsx`（新增 `/handoff` 斜杠命令）及中英双语词条（`zh-CN.json` / `en.json`）。

## Capabilities

### New Capabilities

- `team-collab/handoff-workflow`: 提供多成员与跨职能开发团队（`@team:<slug>`）的工作区原地交接、团队待领池 Git 凭据防串号隔离、追加式多跳交接历史、本地 Git `info/exclude` 忽略的 `.paseo/HANDOFF.md` 同步镜像、工作区面板结构化区块/改动文件锚定批注（`Open / Resolved`）、打回/转交双路径流转以及驱动 Agent 按批注返工能力。

### Modified Capabilities

- `team-collab/observability-hub`: 扩展按成员与所属职能团队隔离的实时分诊队列以置顶呈现待接手与批注打回交接项并发送通知；将跨节点「团队态势与台账中心」由双视图升级为包含「流转看板（Flow Board）」的三视图中枢，支持按交接阶段与职能团队双维度投影工作区卡片并内嵌展示仓内 Agent 角色流转轨。
- `team-collab/workspace-organizer`: 扩展侧边栏分组、筛选与工作区行状态胶囊以展示成员多团队归属、`@team:<slug>` 待领池标识及未解决交接批注信号。

## Agent Execution Contract

### Authoritative Sources

| 来源 (Source)               | 路径 (Path)                                                                      | 权威裁决范围                                                                         |
| :-------------------------- | :------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------- |
| 本变更规格与架构设计        | `openspec/changes/team-collab-handoff-board/{design.md,specs/**/*.md}`           | 交接状态机、RPC 契约、`SQLite` 表结构、`.paseo/HANDOFF.md` 镜像与看板投影规则        |
| 既有 `team-collab` 规范基线 | `openspec/specs/team-collab/{observability-hub,workspace-organizer}/spec.md`     | 已卸载会话零唤醒保护、双轨语义色体系、跨节点混合版本降级契约                         |
| Paseo 插件与跨端 UI 规范    | `docs/plugins.md`、`docs/design.md`、`docs/mobile-panels.md`、`docs/glossary.md` | 客户端/服务端导入边界、桌面/移动端响应式布局与标准术语                               |
| 本地定制插件维护规范        | `plugin-custom/README.md`                                                        | 导出组件函数化包裹、`npm run typecheck:custom-plugins` 与 `paseo plugin reload` 规则 |

### Do Not Touch

| 路径或系统 (Path / System)                                       | 禁止修改原因                                                                                                                                 |
| :--------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------- |
| 主守护进程 `:6767` 进程生命周期                                  | 严禁重启 `:6767` 端口主 Paseo 守护进程；插件变更仅允许通过 `paseo plugin reload team-collab` 生效                                            |
| `packages/protocol/`、`packages/server/`、`packages/app/` 核心包 | 全部能力须基于现有 `@getpaseo/plugin` 扩展点在 `plugin-custom/team-collab/` 内完成，不侵入上游核心包                                         |
| 业务仓库受 Git 跟踪的 `.gitignore` 文件                          | `.paseo/HANDOFF.md` 仅允许写入宿主机本地 `$GIT_COMMON_DIR/info/exclude`，严禁修改工作树内受版本控制的 `.gitignore`                           |
| `plugin-custom/agent-harness/` 源码导出边界                      | `team-collab` 严禁跨目录 `import` `agent-harness` 模块，仅按公开元数据契约只读解析 `agent.metadata.agentHarness`（兼容回退 `agent-harness`） |

### Requirement Verification Map

| 需求域                                                                            | 验证手段                                                                                                                                  | 验证执行方                        |
| :-------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------- |
| FR-1 成员多团队配置、`@team:<slug>` 待领池凭据清退与 `running` 会话交接守卫       | `plugin-custom/team-collab/tests/attribution-guard.test.ts` 与 `handoff-workflow.test.ts`                                                 | `impl-worker` / `qa-verifier`     |
| FR-2 `usage.sqlite` 多跳交接链、结构化锚定批注存取与旧表兼容                      | `plugin-custom/team-collab/tests/usage-ledger.test.ts`（含旧库幂等升级、多跳打回/转交与批注状态流转）                                     | `impl-worker` / `qa-verifier`     |
| FR-3 `.paseo/HANDOFF.md` 脱敏镜像同步与 `$GIT_COMMON_DIR/info/exclude` 零污染校验 | `plugin-custom/team-collab/tests/handoff-file-mirror.test.ts`（真实临时 Git Worktree 下断言 `git status --porcelain` 为空及符号链接防护） | `impl-worker` / `qa-verifier`     |
| FR-4 分诊台待接手/被打回置顶、团队成员路由与通知去重                              | `plugin-custom/team-collab/tests/triage-monitor.test.ts`                                                                                  | `impl-worker` / `qa-verifier`     |
| FR-5 流转看板双维度列推导与 `agent-harness` 角色流转轨投影                        | `plugin-custom/team-collab/tests/flow-board-model.test.ts`（覆盖五阶段归列、团队泳道、子代理轨聚合及无 `agent-harness` 降级）             | `impl-worker` / `qa-verifier`     |
| FR-6 Handoff 批注面板、三栏中枢看板响应式 UI、双语词条与门禁审查                  | `npm run typecheck:custom-plugins`、`npm run lint`、`sidebar-ui-i18n.test.ts` 及 `code-reviewer` + `ocr delegate` 双重门禁                | `ui-specialist` / `code-reviewer` |

### Stop and Escalate

| 触发条件 (Condition)                                                                                                     | 升级汇报对象 (Escalate To)                 |
| :----------------------------------------------------------------------------------------------------------------------- | :----------------------------------------- |
| 发现现有 `@getpaseo/plugin` 的 `addWorkspacePanel` / `addFilePanel` 能力与需求冲突、似乎需要修改 `packages/*` 核心代码时 | 暂停编码并向用户汇报替代交互或核心扩展评估 |
| `usage.sqlite` 迁移影响现有 `turn_events`、`daily_rollups` 或旧版 `workspace_handoffs` 读取兼容性时                      | 立即停止并上报用户确认无损兼容方案         |
| 门禁审查或单测修复循环达到 5 轮仍存在未消解缺陷时                                                                        | 暂停自动修复并向用户输出完整根因报告       |

## Dependencies & Risks

### Dependencies

| 依赖项 (Dependency)                                                           | 归属方 (Owner) | 当前状态                            | 延期影响 |
| :---------------------------------------------------------------------------- | :------------- | :---------------------------------- | :------- |
| `@getpaseo/plugin` 客户端面板槽位（`addWorkspacePanel` / `addFilePanel`）     | Paseo Core     | 已就绪（已在 `agent-harness` 验证） | 无阻塞   |
| Node.js 内置 `node:sqlite` 与本地 Git CLI（`git rev-parse --git-common-dir`） | 宿主机运行时   | 已就绪（`team-collab` 现已使用）    | 无阻塞   |

### Risks

| 风险项 (Risk)                                              | 概率 | 影响 | 缓解措施                                                                                                                                                                      |
| :--------------------------------------------------------- | :--- | :--- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 多节点环境中部分远端节点尚未升级新版 `team-collab`         | 中   | 中   | 客户端 `host-registry` 对新增 `team_collab.handoff.*` RPC 做能力探测与错误捕获；旧节点看板卡片回退使用 `WorkspaceHandoffBrief` 与基础工作区快照渲染，禁用批注写按钮并给出提示 |
| 恶意或异常符号链接导致 `.paseo/HANDOFF.md` 越界写文件      | 低   | 高   | 镜像器写入前校验 `<worktree>` 位于已知工作区根内，逐级 `lstat` 拒绝符号链接目录与符号链接目标文件，并以 `0600` 权限原子替换写入                                               |
| 多成员并发认领同一 `@team:<slug>` 待领工作区或并发提交交接 | 中   | 低   | `claim` 与 `create` RPC 支持传入可选 `expectedHandoffId` 乐观并发校验，服务端串行化同一 `workspaceId` 的归属变更并在冲突时返回最新持有人状态                                  |

## Impact

- **影响代码范围**：全部实现收敛在 `plugin-custom/team-collab/`（`shared/`、`server/`、`client/`、`tests/`、`OVERVIEW.md`）及 `plugin-custom/README.md` 文档同步，不改动 `packages/*` 核心代码。
- **协议与存储兼容性**：`TeamCollabSettings` 与全部既有 RPC 保持向后兼容（仅追加带默认值的可选字段）；`usage.sqlite` 通过 `CREATE TABLE IF NOT EXISTS` 新增 `handoff_events` 与 `handoff_annotations`，同时继续同步更新旧 `workspace_handoffs` 表，支持随时无损回滚与跨节点新旧版本混跑。
