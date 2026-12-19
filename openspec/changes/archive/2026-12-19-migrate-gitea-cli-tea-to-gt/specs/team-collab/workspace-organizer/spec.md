## MODIFIED Requirements

### Requirement: 零子进程多平台变更请求、CI、冲突与 Issue 关联及跨端打开 (Multi-Forge PR/MR, CI, Conflict & Issue Linking)

系统 SHALL 在不启动任何外部 Forge CLI 轮询子进程的前提下，直接基于宿主机推送的工作区运行时数据呈现 GitHub、Gitea（含 Forgejo）与 GitLab（含 HTTP 与自定义端口自建实例）的 PR/MR 编号、归一化状态（`open` / `draft` / `merged` / `closed`）、CI 检查结论、评审结论与合并冲突状态；系统 SHALL 自动从工作区标题与非主干分支名解析 `#编号`、`issue-编号` 与 GitLab `!编号` 生成对应仓库 Web 链接（与同号 PR 自动去重），支持在侧边栏搜索框与命令中心检索页按编号定位工作区；侧边栏行内点击链接 SHALL 在用户手势内直接通过外部打开器打开以防拦截，而在检索页当宿主支持工作区内嵌浏览器时 SHALL 支持在目标工作区内嵌标签页打开（失败或不支持时回退系统浏览器）。

#### Scenario: 自建 Gitea 工作区展示冲突态 PR 与自动提取的 Issue 链接

- **WHEN** 某连接节点的自建 Gitea（如 `http://gitea.local:3000`）工作区分支为 `fix/issue-128-auth`，且运行时上报关联 PR `#45` 处于 `OPEN` 状态、CI 检查失败且合并状态为冲突
- **THEN** 工作区行与悬停详情展示 PR `#45`、CI 失败标记与红色冲突预警，并自动关联同仓库 `http://gitea.local:3000/<owner>/<repo>/issues/128` 链接
- **AND** 用户在侧边栏搜索框或通过命令中心打开 PR/Issue 检索页输入 `#45` 或 `#128` 均可直接命中并跳转该工作区，宿主机不执行额外 `gh` 或 `gt` 轮询进程

#### Scenario: 侧边栏直接点击与桌面端检索页内嵌浏览器打开路由

- **WHEN** 用户在任意客户端侧边栏行直接点击 PR `#45` 徽章，或在 Electron 桌面端 PR/Issue 检索页选择“在工作区浏览器打开”
- **THEN** 侧边栏徽章点击在当前手势内直接调用外部打开器打开链接，不跳转空白过渡页、不触发浏览器弹窗拦截
- **AND** Electron 桌面端检索页优先在目标工作区内嵌浏览器标签页打开该链接，若工作区未加载或宿主不支持内嵌浏览器则自动回退外部浏览器打开
