# Spec Delta

## Purpose

扩展 `team-collab/observability-hub` 与 `team-collab/workspace-organizer` 在多节点协作视图中的展示与数据模型契约，支持已迁出工作区标识、一键跨主机跳转与目标主机快照即时同步。

## ADDED Requirements

### Requirement: 跨主机迁出态投影字段、视觉标识与跳转联动 (Migrated-Out Projection, Indicator & Cross-Host Jump)

`WorkspaceHandoffBriefSchema` 与 `SidebarWorkspaceItem` SHALL 扩展可选 `lineageId` 与 `migratedTo` 字段；在工作区行及流转看板中，当工作区携带有效 `team-collab.migrated-to` 元数据时，看板卡片保留其既有阶段列归属并呈现清晰的只读「已迁出至 `<targetHostLabel>`」状态胶囊（禁用重复交接入口），并在用户点击跳转动作时通过 `navigation.openWorkspace({ workspaceId, serverId, focusHost: true })` 聚焦目标主机并打开落地的工作区；若工作区设置了归档源工作区且已确认归档，则从活跃列表与看板移除。

#### Scenario: 源工作区在侧边栏与看板呈现已迁出状态并一键跳转

- **WHEN** 工作区从 `m4` 迁出至 `nuc1` 且保留源工作区指针
- **THEN** `m4` 上该工作区在侧边栏与看板卡片展示只读已迁出状态标记，点击跳转可直接切换焦点至 `nuc1` 落地的新工作区
- **AND** 跨主机转移完成后，客户端立即刷新源主机与目标主机的 `team-collab` 快照，使新旧工作区状态在看板与侧边栏同步收敛
