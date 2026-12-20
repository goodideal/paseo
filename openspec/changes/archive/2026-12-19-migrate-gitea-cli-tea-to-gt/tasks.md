# Tasks

- [x] 更新 `packages/protocol/src/forge-manifest.ts` 的 Gitea/Forgejo/Codeberg `signIn` 配置为 `gt auth login --host` 并执行 `build:client`。
- [x] 新增 `packages/server/src/services/gitea-gt-cli.ts`，放宽 `forge-cli-command.ts` 的 `envOverlay` 类型并导出 `normalizeIpv6Literal`。
- [x] 将 `gitea-checks.ts`、`gitea-change-requests.ts`、`gitea-service.ts`、`github-service.ts` 注释及对应 6 个既有测试文件迁移至 `gt` 并通过定向单测。
- [x] 新增 `packages/server/src/services/gitea-gt-cli.test.ts`，覆盖孤立 `GITEA_TOKEN` 删除、合法 token+host 透传、`ssh_host` 按需匹配、HTTP 双流解包、认证失败与脱敏规则。
- [x] 更新 `docs/forge-providers.md` 中 `tea api` 引用为 `gt api`。
- [x] 新增并同步 `openspec/specs/forge-providers/gitea-gt-cli/spec.md`，更新 `openspec/specs/team-collab/workspace-organizer/spec.md`，并完成 OpenSpec 归档。
