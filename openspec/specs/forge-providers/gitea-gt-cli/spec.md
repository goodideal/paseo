# forge-providers/gitea-gt-cli Specification

## Purpose

规范 Paseo 服务端 Gitea 系（`gitea`、`forgejo`、`codeberg`）集成对 `gt` CLI 的协议适配、孤立 `GITEA_TOKEN` 环境防护、多实例显式 `--host` 路由、`gt api -i` 非零退出错误解包、Fork PR 身份识别与 `ciStatus` 回填约束。

## Requirements

### Requirement: gt CLI 适配器与孤立 GITEA_TOKEN 环境防护

系统 SHALL 通过单一薄模块 `packages/server/src/services/gitea-gt-cli.ts` 封装 Gitea 系（`gitea`、`forgejo`、`codeberg`）的 `gt` CLI 协议与环境变量规则，不再保留 `tea` 命令调用或双轨回退；当宿主环境存在非空 `GITEA_TOKEN` 且 `GITEA_CLI_HOST`、`GITEA_INSTANCE_URL`、`GITEA_SERVER_URL` 均未设置（或仅含空白）时，系统 SHALL 通过 `envOverlay` 将 `GITEA_TOKEN` 设为 `undefined` 交由子进程环境构造器删除；当任一匹配 host 环境变量已设置时，系统 MUST 原样透传 `GITEA_TOKEN`。

#### Scenario: 宿主仅设裸 GITEA_TOKEN 时 keyring 账号正常工作

- **WHEN** 宿主进程环境变量含有非空 `GITEA_TOKEN` 但未设置 `GITEA_CLI_HOST`、`GITEA_INSTANCE_URL` 或 `GITEA_SERVER_URL`
- **THEN** `buildGtEnvOverlay` 返回 `GITEA_TOKEN: undefined`，子进程环境中 `Object.hasOwn(childEnv, "GITEA_TOKEN")` 为 `false`
- **AND** 调用 `gt` 不会因裸 `GITEA_TOKEN` 触发 exit 4，可正常使用 keyring 登录账号

#### Scenario: 合法 token 与 host 组合透传

- **WHEN** 环境同时设置了非空 `GITEA_TOKEN` 与 `GITEA_CLI_HOST`、`GITEA_INSTANCE_URL` 或 `GITEA_SERVER_URL` 中的任意一项
- **THEN** 子进程环境保留 `GITEA_TOKEN` 与对应 host 变量，CI/Docker 场景不受影响

#### Scenario: 协议清单与失败参数脱敏

- **WHEN** 协议层声明 Gitea、Forgejo 与 Codeberg 的登录提示，或某次 `gt` 命令执行失败上报错误
- **THEN** 登录清单统一指向 `gt auth login --host`
- **AND** 错误信息中的 `--title`、`--body` 与 `--description` 参数值替换为 `<redacted>`

### Requirement: gt auth status 解析、按需 ssh_host 匹配与显式 --host 路由

系统 SHALL 调用不带 `--host` 的 `gt auth status --json` 获取登录实例并过滤 `credential_available === true`（`active !== false` 优先），避免裸 IPv6 地址被 `gt --host` 拒绝；直接主机名未命中时，系统 SHALL 按需调用 `gt config get ssh_host --host <instanceUrl>` 匹配带端口或 IPv6 缩略/完整形式的 SSH 别名；在多实例场景下显式指定仓库或 API 路径时，系统 MUST 传入 `--host <instanceUrl>` 防止误路由到 `default_host`；仅当 `origin` remote 无法解析时省略 `--host` 与 `--repo`。

#### Scenario: SSH remote 通过按需 ssh_host 解析目标实例

- **WHEN** 仓库 `origin` 指向自建实例的 `ssh_host`（如 `ssh.subpath.internal:2222`）且未直接命中 `gt auth status` 的 `host` URL
- **THEN** 系统按需对去重后的实例调用 `gt config get ssh_host --host <instanceUrl>` 匹配到对应实例 URL 并缓存结果
- **AND** 后续 `gt pr list`、`gt pr view`、`gt api` 调用均显式携带 `--host <instanceUrl>`

#### Scenario: 无法解析 origin remote 时交由 gt 自动发现

- **WHEN** 仓库 `origin` remote URL 无法解析为仓库路径
- **THEN** 系统省略 `--host` 与 `--repo`，允许 `gt` 自动从其他 remote 发现目标仓库

### Requirement: gt api -i 非零 HTTP 错误解包、Fork PR 匹配与 ciStatus 回填

系统 SHALL 将 `gt api -i` 的 HTTP 响应头从 stdout 或 stderr（跳过 `HTTP/<ver> <status>` 之前的代理启动输出）解包，正文取自 stdout；在 `gt api -i` 返回非零退出码时，系统 SHALL 同样提取状态码与响应头，将 HTTP 429 交由主机退避、将 HTTP 401 或 `exitCode === 4` 认证失败映射为 `GtAuthenticationError`，并将可选端点 403/404/501 转为 `GtHttpStatusError` 供上层降级，MUST NOT 将普通 HTTP 403（exit 1，`permission denied by the Gitea instance: Forbidden`）误判为认证失败；系统 SHALL 基于 `head_repo` 与 `head_remote_deleted` 判定 Fork PR 跨仓身份，复用 `gt pr list` 的 `head_sha` 与 `draft`，并使用 `combined.state` 回填 `forgeSpecific.ciStatus`。

#### Scenario: 非零退出码的 HTTP 429 与 404 按状态处理

- **WHEN** `gt api -i` 返回 exit 1 且 stderr 含 `HTTP/2.0 429 Too Many Requests` 与 `Retry-After`，或含 `HTTP/1.1 404 Not Found`
- **THEN** 系统正确解包状态码、响应头与 stdout 正文，对 429 触发主机暂停退避，对可选接口 404 优雅降级

#### Scenario: 普通 HTTP 403 不误报为认证失效

- **WHEN** `gt api -i` 返回 exit 1 且 stderr 仅包含 `permission denied by the Gitea instance: Forbidden`
- **THEN** `isGtAuthFailureText` 与 `isGtAuthExitCode` 均返回 `false`，不错误切换为 `unauthenticated` 状态

#### Scenario: Fork PR 与 ciStatus 准确映射

- **WHEN** `gt pr list --json` 返回裸分支名 `head`、跨仓 `head_repo` 或 `head_remote_deleted: true`，且不包含 `ci` 字段
- **THEN** 系统据 `head_repo` / `head_remote_deleted` 区分同仓、Fork 与已删除 Fork，并从 `combined.state` 回填 `forgeSpecific.ciStatus`
