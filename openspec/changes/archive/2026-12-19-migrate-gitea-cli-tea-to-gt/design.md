# Design

## Approach

采用“纯切换 `gt` + 单一内部薄模块 `gitea-gt-cli.ts`”方案，把 `gt` v2.3.0 的协议与环境差异收口在一个文件里，尽量压缩后续 upstream 合并冲突面。

## Key Decisions

1. **孤立 `GITEA_TOKEN` 防护**：`forge-cli-command.ts` 将 `envOverlay` 放宽为 `Record<string, string | undefined>`；`buildGtEnvOverlay` 仅在 `GITEA_TOKEN` 非空且 `GITEA_CLI_HOST`、`GITEA_INSTANCE_URL`、`GITEA_SERVER_URL` 均为空时写入 `GITEA_TOKEN: undefined`，由 `buildExternalProcessEnv` 在子进程环境中执行 `delete`，合法 CI/Docker token+host 组合原样透传。
2. **多实例 `--host` 显式路由**：`resolveTargetHost` 对普通两段 HTTP(S) remote 走零子进程快速路径，其余场景结合 `gt auth status --json`（不传 `--host`，避免裸 IPv6 `::1` 被 `gt` 拒绝）与按需 `gt config get ssh_host --host <instanceUrl>` 解析实例 URL，并在 60s 缓存中保存（`invalidate(cwd)` 时清空）。仅当 `origin` 无法解析时省略 `--host` 与 `--repo`，交由 `gt` 自动从其他 remote 发现仓库。
3. **`gt api -i` 非 2xx 错误解包**：`parseGtHttpStreams` 先查 stdout，再从 stderr 的 `HTTP/<ver> <status>` 行起解析响应头（跳过代理启动输出），正文仍取 stdout；`bindGtApi` 在 catch 路径同样提取状态码与响应头，让 429 触发退避、401 转为 `GtAuthenticationError`、可选接口 403/404/501 按 `GtHttpStatusError` 降级。普通 HTTP 403（exit 1，`permission denied by the Gitea instance: Forbidden`）不被误判为认证失败。
4. **Fork PR 与 CI 字段适配**：PR 列表消费 `head_repo` 与 `head_remote_deleted` 识别跨仓与已删 Fork，直接复用 `gt pr list` 返回的 `head_sha` 与 `draft` 减少冗余 `gt pr view` 调用；`applyGiteaChecks` 用 `combined.state` 回填 `forgeSpecific.ciStatus`。
5. **创建与合并参数**：`createPullRequest` 使用 `--no-input --body ... --json number,url`；`mergePullRequest` 使用 `--method <m> --yes --no-input`；失败错误信息对 `--title`、`--body`、`--description` 做 `<redacted>` 脱敏。

## Verification

- 定向单测：`gitea-gt-cli.test.ts`、`gitea-service.test.ts`、`gitea-change-requests.test.ts`、`forge-resolver.test.ts`、`forge-registry.test.ts`、`workspace-git-service.primitive.test.ts`、`checkout-git.test.ts`（本机中文 locale 下需 `LC_ALL=C`）、app 端 `forge.test.ts` 与 `native-data.test.ts`。
- 静态校验：`build:client`、`build:server`、`typecheck`、`lint`、`format:check`。
- 真实环境只读冒烟：在保留裸 `GITEA_TOKEN` 的宿主环境下，通过 `dist/services/gitea-service.js` 调用 `git.ezcloud.cc` / `CoDevAI/codevai-hub` 的只读接口。
