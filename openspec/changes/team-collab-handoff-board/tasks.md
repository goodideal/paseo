# Tasks

## 1. 共享契约、团队模型与流转看板投影引擎 (`plugin-custom/team-collab/shared/`)

- [x] 1.1 在 `shared/settings.ts` 与 `shared/contracts.ts` 新增 `TeamMemberProfileSchema.teams`、`TEAM_COLLAB_PENDING_TEAM_META_KEY`（`PendingTeamMetadataSchema`），以及 `team_collab.handoff.{create,claim,detail,annotate,resolve_annotation}.request` 五个点分 RPC 契约与快照汇总字段，运行 `npm run typecheck:custom-plugins` 验证纯协议类型无跨层依赖通过
- [x] 1.2 实现 `shared/flow-board-model.ts`：编写五阶段列推导（`pool / active / in_review / changes_requested / pr_ready`）、按职能团队泳道分组、以及从公开会话元数据松耦合解析 `agent-harness` 角色接力轨与活跃子代理计数的纯函数，新增并运行 `npx vitest run plugin-custom/team-collab/tests/flow-board-model.test.ts --bail=1` 验证全部投影分支与未安装 `agent-harness` 降级场景通过
- [x] 1.3 升级 `shared/sidebar-model.ts` 以支持 `@team:<slug>` 待领池分组、团队成员 `@mine` 命中及行内交接批注信号计算，更新并运行 `npx vitest run plugin-custom/team-collab/tests/sidebar-model.test.ts --bail=1` 验证通过

## 2. 服务端多跳台账、`.paseo/HANDOFF.md` 镜像器与凭据守卫 (`plugin-custom/team-collab/server/`)

- [x] 2.1 升级 `server/usage-ledger.ts`：幂等创建 `handoff_events` 与 `handoff_annotations` 表（同步兼容更新旧 `workspace_handoffs` 表），实现多跳交接记录写入、上一棒打回目标推导、区块/改动文件锚定批注新增与 `open / resolved` 状态切换（含 `redactSecrets` 脱敏），扩展并运行 `npx vitest run plugin-custom/team-collab/tests/usage-ledger.test.ts --bail=1` 验证旧库升级、多跳流转与批注读写通过
- [x] 2.2 实现 `server/handoff-file-mirror.ts`：完成符号链接 `lstat` 防护、`<worktree>/.paseo/HANDOFF.md` 原子写入（`0600`）与 `git rev-parse --git-common-dir` 下的本地 `info/exclude` 幂等忽略规则注册，新增并运行 `npx vitest run plugin-custom/team-collab/tests/handoff-file-mirror.test.ts --bail=1` 验证真实临时 Git Worktree 下 `git status --porcelain` 保持为空且拒绝符号链接逃逸
- [x] 2.3 升级 `server/attribution-guard.ts`、`server/triage-monitor.ts` 与 `index.server.ts`：接入按 `workspaceId` 串行的归属变更互斥通道、`@team:<slug>` 待领池 Git 凭据清退与标签同步、`running` 会话前置拦截与可选中断移交、并发认领乐观校验、分诊队列待接手/被打回置顶及按成员/团队去重通知，新增并运行 `npx vitest run plugin-custom/team-collab/tests/handoff-workflow.test.ts --bail=1` 与 `npx vitest run plugin-custom/team-collab/tests/triage-monitor.test.ts --bail=1` 验证通过

## 3. 客户端工作区 Handoff 批注面板与入口联动 (`plugin-custom/team-collab/client/`)

- [x] 3.1 扩展 `client/host-registry.ts` 与 `client/federated-observability.ts`：接入 `team_collab.handoff.*` 跨节点调用及对未升级远端旧节点的能力探测与只读回退，更新并运行 `npx vitest run plugin-custom/team-collab/tests/host-registry.test.ts --bail=1` 验证多节点聚合与旧版本回退通过
- [x] 3.2 实现 `client/handoff-panel.tsx` 并在 `index.client.tsx` 注册 `addWorkspacePanel`（`team-collab-handoff`）、`HANDOFF.md` `addFilePanel` 及 `/handoff` 斜杠命令：完成结构化区块与改动文件锚定批注列表、「带批注打回上一棒 / 转交任意团队或成员」双动作、待领池一键认领，以及「复用当前主会话 / 新建会话处理批注」双模式 Agent 下发，新增并运行 `npx vitest run plugin-custom/team-collab/tests/handoff-panel.test.tsx --bail=1` 验证交互逻辑通过
- [x] 3.3 升级 `client/owner-popover.tsx`、`client/handoff-card.tsx`、`client/sidebar-view.tsx` 与 `client/sidebar-row.tsx`：接入 `@team:<slug>` 待领池状态展示、快速认领与打开正式 Handoff 面板入口，运行 `npm run typecheck:custom-plugins` 验证客户端类型与导入边界通过

## 4. 三视图「流转看板」、成员团队设置、双语词条与插件文档 (`plugin-custom/team-collab/`)

- [x] 4.1 实现 `client/flow-board-view.tsx` 并升级 `client/usage-screen.tsx` 为 `实时分诊 | 流转看板 | 用量台账` 三视图中枢（含命令中心 `team-collab-open-board` 直达项）：实现「按交接阶段 / 按职能团队」列切换、卡内 `Agent 流转轨`、原地认领/批注/打回/跳转操作，以及宽屏多列与 `layout.compact` 窄屏顶部分段单列布局，新增并运行 `npx vitest run plugin-custom/team-collab/tests/flow-board-view.test.tsx --bail=1` 验证响应式渲染与原地动作通过
- [x] 4.2 升级 `client/settings-screen.tsx` 支持成员多团队标签配置，补齐 `client/locales/zh-CN.json` 与 `client/locales/en.json` 全部新增词条，并同步更新 `plugin-custom/team-collab/OVERVIEW.md` 与 `plugin-custom/README.md` 中的职责与扩展点说明，运行 `npx vitest run plugin-custom/team-collab/tests/sidebar-ui-i18n.test.ts --bail=1` 验证双语词条键值完全对称

## 5. 全链路集成校验与质量门禁

- [x] 5.1 运行 `npm run typecheck:custom-plugins`、`npm run typecheck`、`npm run lint -- plugin-custom/team-collab` 与 `npm run format:check`，确认类型检查、SDK 运行时边界、代码规范与格式全部零错误通过
- [x] 5.2 执行 `paseo plugin reload team-collab` 验证插件子进程热重载正常（禁止重启 `:6767` 主守护进程），并通过 `code-reviewer` 双轴独立审查与 `agy + ocr delegate` 规则门禁取得 `APPROVE`

## Workflow follow-up

- 在实现完成并通过 `code-reviewer` 与 `agy + ocr delegate` 双重门禁审查后，运行 `/openspec-archive-change` 将 `team-collab-handoff-board` 归档合入 `openspec/specs/team-collab/`。
