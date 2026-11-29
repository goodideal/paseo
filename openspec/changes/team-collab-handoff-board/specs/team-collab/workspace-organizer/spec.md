# Spec Delta

## ADDED Requirements

### Requirement: 团队待领池归属分组、交接状态胶囊与成员团队筛选联动 (Team Pool Grouping, Handoff Badges & Team Filter Integration)

系统 SHALL 在工作区侧边栏的按归属分组（`Owner`）、快速筛选（`@mine`）与搜索中识别工作区的团队待领池状态（`@team:<slug>`）及成员所属职能团队：处于 `@team:<slug>` 待领池的工作区 SHALL 聚合在对应团队分组头下并采用身份识别色渲染 `@team:<slug>` 徽章（不渲染整组彩色底色）；当当前视角成员属于该团队时，`@mine` 快捷筛选 SHALL 一并命中该团队待领池中的工作区；存在待处理交接或未解决需修改批注的工作区 SHALL 在行内与悬停详情卡透出交接状态与未解决批注计数。

#### Scenario: 团队待领池工作区在侧边栏分组展示且命中组内成员我的筛选

- **WHEN** 成员 `@carol` 配置所属团队包含 `qa`，某工作区被移交至 `@team:qa` 待领池且包含 `2` 条未解决需修改批注，用户在侧边栏启用 `Owner` 分组并点击 `@mine` 筛选
- **THEN** 侧边栏将该工作区展示在 `@team:qa` 分组下并命中 `@carol` 的 `@mine` 筛选结果，行内呈现等明度身份色 `@team:qa` 徽章及琥珀色/红色批注待处理胶囊（无整组染色背景）
- **AND** 桌面端 `0.5s` 悬停详情卡与移动端长按详情面板展示最近交接轨迹、未解决批注数及快速认领或打开交接面板按钮
