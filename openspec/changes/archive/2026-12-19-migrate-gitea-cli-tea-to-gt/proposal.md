# Proposal

## Why

本机 Gitea CLI 已从 `tea` 切换为 `gt`（v2.3.0）。Paseo 当前在协议清单、服务端 Gitea/Forgejo 适配器、变更请求轮询器、文档与主规格中仍绑定 `tea` 命令与语义，存在 5 处不兼容问题：多实例场景下忽略当前仓库 remote 误路由至 `default_host`、`gt api -i` 非 2xx 非零退出绕过 HTTP 状态处理、Fork PR `head_repo`/`head_remote_deleted` 语义变化、`gt pr list` 无 `ci` 字段、以及宿主仅设裸 `GITEA_TOKEN` 时 `gt` 直接以 exit 4 失败。

## What Changes

- 将 `packages/protocol/src/forge-manifest.ts` 中 Gitea 系（`gitea`、`forgejo`、`codeberg`）的 `signIn` 元数据从 `tea login add` 改为 `gt auth login --host`。
- 新增薄适配模块 `packages/server/src/services/gitea-gt-cli.ts`，集中收口 `gt` 协议 schema、环境变量清理（删除孤立 `GITEA_TOKEN`）、`gt auth status` 解析与按需 `ssh_host` 匹配、`gt api -i` 双流 HTTP 响应解包、认证失败判定（`exitCode === 4` 与文案）和敏感参数脱敏。
- 将 `gitea-service.ts`、`gitea-change-requests.ts`、`gitea-checks.ts`、`forge-cli-command.ts` 与相关注释/单测整体迁移至 `gt`，移除旧 `Tea*` 命名与无用解析函数，不做 `tea` 双轨回退。
- 更新 `docs/forge-providers.md` 与 `openspec/specs/team-collab/workspace-organizer/spec.md` 中残留的 `tea` 描述。
- 新增主规格 `openspec/specs/forge-providers/gitea-gt-cli/spec.md` 固化上述协议与安全不变量。

## Non-Goals

- 不保留 `tea` 双轨回退或 `Tea*` 兼容别名（避免与仓库禁未标记 fallback 约定冲突）。
- 不修改独立插件文档 `docs/superpowers/*`、`plugin-custom/`、已归档的 `openspec/changes/archive/2026-11-28-team-collab-workspace-organizer/*`，也不修改英文单词 `tea` 误报用例。
- 不修改客户端多语言文案文件（各语言已通过 `{{cli}}` / `{{command}}` 动态插值）。
