# Spec Delta

## Purpose

扩展 `team-collab/handoff-workflow` 能力规范，纳入跨主机交接链路追踪（`lineageId`）、已迁出源工作区的提交拦截锁与人工解锁逃生口，以及冲突安全的跨机历史合并与跨机建议打回推导。

## ADDED Requirements

### Requirement: 已迁出工作区的只读交接态、防脑裂守卫与人工解锁 (Migrated-Out Workspace Lock, Guard & Manual Unlock)

当工作区通过跨主机 Handoff 成功迁出且尚未归档时，系统 MUST 为其记录目标主机与目标工作区完整指向元数据（`team-collab.migrated-to`，含 `targetHostId`、`targetHostLabel`、`targetWorkspaceId`、`targetBranch`、`targetCommitSha`、`lineageId`、`transferId`、`migratedAt`），强制清除源工作区个人 Git 凭据并将状态视为不可继续提交（`AttributionGuard` 拦截 `git commit`、`git push` 与 PR/MR 创建），同时保留既有交接记录与只读批注视图；在未发生同 `lineageId` 回流复用前，系统 MUST 禁止在同一已迁出源工作区再次发起交接，但 SHALL 提供显式“强制本地解锁”动作供目标节点失联时解除锁定并恢复可写。

#### Scenario: 已迁出工作区阻断本地误提交并支持人工强制解锁

- **WHEN** 某工作区已标记为 `migrated-to` 目标主机 B 的新工作区
- **THEN** 源工作区内部任何试图执行 `git commit` 或 `git push` 的工具请求均被拦截并提示前往目标主机工作区操作，交接面板仅展示目标工作区跳转与“强制本地解锁”按钮
- **AND** 当用户确认执行“强制本地解锁”后，系统清除 `team-collab.migrated-to` 元数据并恢复常规归属认领与提交能力

### Requirement: 多跳流转链的 `lineageId` 关联与冲突安全跨机合并 (Lineage-Linked Multi-Hop Events & Seq-Safe Merge)

`usage.sqlite` 中的 `handoff_events` SHALL 维护可选跨机流转链标识 `lineage_id` 及跨机起止主机/工作区字段；当通过跨主机导入历史事件与批注时，系统 MUST 以 `handoff_id` 与 `annotation_id` 幂等去重，并在目标工作区既有 `MAX(seq)` 之后按源事件序顺延分配新 `seq`（避免命中 `(workspace_id, seq)` 唯一索引冲突）；当上一棒来自另一台主机且本地无对应成员配置时，建议打回目标 SHALL 透出跨机来源提示（`fromHostId`、`fromMemberId`、`fromTeamId`）以便面板预填跨主机打回目标。

#### Scenario: 往返跨机合并多跳记录保持 `seq` 唯一且正确预填跨机打回目标

- **WHEN** 工作区经过 `A (seq 1,2) -> B (seq 3,4) -> A` 往返合并回主机 A 原工作区，且审阅人在主机 B 查看来自主机 A 成员的建议打回目标
- **THEN** 主机 A 导入来自 B 的新事件时自动去重原 `seq 1,2` 并将新事件顺延编号为 `seq 3,4`，不触发唯一索引冲突
- **AND** 在跨机节点上查看“打回上一棒”时，面板识别上一棒来自源主机并预填对应的跨主机与原成员/团队目标
