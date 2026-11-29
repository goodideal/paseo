# Spec Delta

## Purpose

为多人与多职能开发团队共享的 Paseo 环境提供工作区原地交接、团队待领池 Git 凭据防串号隔离、不污染版本控制的工作区交接文档镜像、结构化区块与改动文件锚定批注，以及批注打回/转交与驱动 Agent 返工的行为契约。

## ADDED Requirements

### Requirement: 成员多团队归属与工作区团队待领池隔离 (Multi-Team Roster & Pending Team Pool Isolation)

系统 SHALL 支持为每位成员配置零个或多个规范化职能团队标识（如 `fe`、`be`、`qa`、`pm`），并允许将工作区在同一 Worktree 上移交至指定个人（`@member`）或指定职能团队待领池（`@team:<slug>`）。当工作区进入团队待领池时，系统 MUST 清除前任个人的 Git 写入凭据并启用未实名提交拦截；团队成员在未认领前 SHALL 可阅读环境与添加批注，点击认领后系统 MUST 立即绑定该成员的个人 Git 身份与凭据。

#### Scenario: 移交至团队待领池时清退前任凭据并允许免认领批注打回

- **WHEN** 归属成员 `@alice` 将工作区移交至 `@team:qa` 待领池
- **THEN** 系统清除该 Worktree 上的 `@alice` 个人 Git 作者与密钥配置，并在实名认领前拦截 `git commit`、`git push` 与创建 PR/MR 命令
- **AND** 属于 `qa` 团队的成员 `@carol` 无需认领个人 Git 凭据即可在交接面板添加批注并将工作区打回或转交

#### Scenario: 团队成员实名认领待领池工作区后注入个人凭据

- **WHEN** 工作区处于 `@team:fe` 待领池，且属于 `fe` 团队的成员 `@bob` 执行认领操作
- **THEN** 系统清除待领池挂起状态，将工作区实名归属切换为 `@bob`，向该 Worktree 写入 `@bob` 的 Git 身份与凭据并重载空闲会话

#### Scenario: 多成员并发认领同一团队待领工作区时保证归属唯一

- **WHEN** 同一团队的 `@bob` 与 `@dave` 针对同一待领交接版本几乎同时发起认领请求
- **THEN** 系统按到达顺序完成首个认领并将归属绑定至首个成功成员，对落后请求返回冲突提示与最新实名归属状态

### Requirement: 交接时的运行态会话保护与凭据记账边界 (Running Session Guard During Handoff)

系统 SHALL 允许携带未提交的 Git 工作树改动发起交接（并在交接记录中快照当前分支与脏文件数量），但当目标工作区内存在正在运行的会话轮次时，系统 MUST 默认拒绝静默移交，仅在会话空闲或发起人显式确认中断当前运行轮次后才执行归属与凭据切换。

#### Scenario: 存在运行中会话时发起交接触发前置拦截与中断确认

- **WHEN** 工作区内某 Agent 会话正处于运行状态，且成员请求将该工作区交接给另一成员或团队
- **THEN** 系统拒绝直接完成移交，提示等待当前轮次结束或显式选择中断当前轮次后再执行交接
- **AND** 若用户确认中断并交接，系统先终止运行中轮次确保前任轮次费用记账完毕，再切换工作区归属与环境变量

### Requirement: 多跳交接历史持久化与本地忽略的工作区交接文档镜像 (Multi-Hop Handoff History & Git-Excluded Workspace Mirror)

系统 SHALL 以追加方式完整记录工作区的历次交接、认领与批注打回轨迹，并在每次流转或批注变更时，经敏感凭据掩码脱敏后自动将最新交接说明、产出与阻塞摘要、改动文件清单及未解决批注同步写入工作区 `.paseo/HANDOFF.md`；对于 Git 工作区，系统 MUST 通过仓库本地忽略配置排除该文件，禁止修改受版本控制的 `.gitignore` 且不得使干净工作树变为未提交脏状态；遇到符号链接目录或符号链接文件时系统 MUST 拒绝写入。

#### Scenario: 在干净 Git Worktree 生成交接文档与批注后保持工作树干净

- **WHEN** 某 Git Worktree 当前无未提交改动，成员发起交接并在交接单上新增一条包含敏感 Token 文本的批注
- **THEN** 系统脱敏敏感凭据后更新 `.paseo/HANDOFF.md` 并在仓库本地忽略规则中登记该路径，工作区内的 Coding Agent 可直接读取该文件全文
- **AND** 该 Worktree 的 Git 状态仍保持干净且受跟踪的 `.gitignore` 无任何改动

#### Scenario: 目标镜像路径包含符号链接时拒绝越界写入

- **WHEN** 工作区下的 `.paseo` 目录或 `.paseo/HANDOFF.md` 被替换为指向外部路径的符号链接，且触发交接镜像同步
- **THEN** 系统检测到符号链接后立即中止镜像文件写入并记录告警，仍正常保存服务端结构化交接与批注数据

### Requirement: 工作区交接面板的结构化锚定批注与解决状态流转 (Section & File-Anchored Handoff Annotations)

系统 SHALL 在工作区交接面板以及打开 `HANDOFF.md` 时的专属文件视图中，将交接单划分为交接说明与检查项、自动产出与阻塞摘要、改动文件清单等结构化区块，支持成员针对任意区块或具体改动文件路径添加带分类（`action_required`、`question`、`note`）的批注，并支持将批注在未解决（`open`）与已解决（`resolved`）状态间切换。

#### Scenario: 针对单个改动文件添加需修改批注并同步至未解决清单

- **WHEN** 审阅成员在交接面板中选中改动文件 `src/api/refund.ts`，提交一条分类为 `action_required` 的批注
- **THEN** 面板在该文件条目下展示处于 `open` 状态的批注及作者与所属团队标识，并将该批注同步写入 `.paseo/HANDOFF.md` 的待处理批注段落
- **AND** 后续接手成员完成代码修复并点击标记解决后，该批注状态更新为 `resolved` 并从待处理批注段落移出

### Requirement: 批注打回与跨团队转交双路径及 Agent 返工衔接 (Return/Forward Routing & Agent Rework Dispatch)

系统 SHALL 在交接面板同时提供“打回上一棒（自动定位上一任成员或原开发团队）”与“转交指定开发团队或成员”两种流转动作（当存在未解决的 `action_required` 批注时自动标记流转状态为需修改打回）；接手成员实名认领后，系统 SHALL 支持一键将未解决批注与交接文档指引发送至当前主会话继续处理，并同时提供新建独立会话处理批注的次级选项。

#### Scenario: 审阅人添加需修改批注后打回上一开发团队并由成员驱动 Agent 返工

- **WHEN** 后端成员 `@alice`（`be` 组）移交工作区给 `@team:qa`，`@carol` 添加 `2` 条 `action_required` 批注后点击打回给 `@team:be`，随后 `@dave`（`be` 组）认领并点击在当前会话处理批注
- **THEN** 打回时工作区流转状态记为需修改打回并完整保留 `be -> qa -> be` 多跳记录；`@dave` 认领后会话完成凭据重载并将 `2` 条未解决批注与 `.paseo/HANDOFF.md` 路径下发给主会话执行修改
- **AND** 若 `@dave` 选择“新建会话处理批注”，系统在同一工作区创建归属 `@dave` 的新会话并将交接上下文与未解决批注作为首轮提示词发送
