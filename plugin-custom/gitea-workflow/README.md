[English](./README.md) | [简体中文](./README.zh-CN.md)

# Gitea Workflow (`@paseo-plugin/gitea-workflow`)

Gitea Issue-to-PR automated workflow and quality gate workbench for Paseo.

## Core Capabilities

1. **Zero-Config Gitea Discovery & Multi-Identity Auth**: Resolves self-hosted Gitea hosts and `owner/repo` targets from Git `origin` remotes, local `tea` CLI logins, environment variables (`GITEA_TOKEN_<HOST>` / `GITEA_TOKEN`), or optional `team-collab` member identities.
2. **Embedded In-Process DAG Engine**: Runs workflow presets (`direct_pr` 0-gate delivery and `grill_plan` 1-gate planning), step attempts, interactions, approvals, and artifact retention directly inside the plugin process.
3. **Automated Quality Gate & Same-Session Repair**: Executes workspace verification (`typecheck` / `tsc` / `go vet` / `cargo check`) and read-only independent code review, resuming the coding agent session for up to `maxAutomaticRepairCycles` (default `2`) or delivering a `[WIP]` PR when blockers remain.
4. **Unified Workbench & Settings UI**: Adds the **Gitea Workflow** workspace panel (`DAG 工作流` / `审查卡片`), Command Center item (`Open Gitea Workflow`), and host/per-project settings screen.

## Standard Paseo vs Custom-Features Paseo

| Capability                                                              | Standard Paseo (`>=0.17.3`)                                                               | Custom-Features Paseo                                                             |
| :---------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------- |
| Embedded DAG engine, workbench panel, settings UI, `tea`/env auth       | Native                                                                                    | Native                                                                            |
| Background issue poller startup                                         | Starts when a Paseo client loads (`gitea.poller.bootstrap`) or workspace/agent hooks fire | Same (`context.paseo` captured on RPC or lifecycle hooks; no headless cold-start) |
| Agent provider/model selection without `agent-harness`                  | Queries host `providers.listModels` default or falls back to `<provider>/default`         | Same when `agent-harness` is absent; uses 4-tier matrix when connected            |
| `agent-harness` routing (`role`/`tier`/slice)                           | Gracefully disabled; falls back to static plugin settings                                 | Active when `paseo.plugins.invoke` and `agent-harness` are present                |
| `team-collab` roster & credential sync                                  | Reads local `tea` config and `GITEA_TOKEN*` (plus disk roster files if present)           | Active via `paseo.plugins.invoke` + local `tea` fallback                          |
| Remote cross-plugin workflow step delegation (`workflow.step.dispatch`) | Not supported (builtin & local `gitea.*` adapters run natively)                           | Supported via `paseo.plugins.invoke`                                              |

> **Note on headless cold-start**: Because this plugin uses only Paseo's official plugin SDK (`context.paseo`) with zero external client connections, the background Gitea issue poller activates once any Paseo client connects (App/Web/Desktop) or a `workspace.create.after` / `agent.create.after` / `gitea.*` RPC runs. Purely unattended daemon restarts with zero connected clients and zero workspace/agent activity do not start polling until a client or hook delivers `context.paseo`.

## Prerequisites and Host Data

- **Paseo**: `>= 0.17.3` (declared in `paseo-plugin.json`)
- **Host CLI Tools**: `git` (required for remote resolution and worktree identity config); `tea` (optional, for automatic Gitea login discovery); `ocr` (optional, for `open-code-review-delegate` rule resolution in review prompts).
- **Host Data Directory**: `<PASEO_HOME>/plugins/gitea-workflow/` (`tasks.json`, `issue-index.json`) and `<PASEO_HOME>/workflows/` (DAG run state & artifacts).
- **Runtime Dependencies**: Zero third-party npm runtime dependencies.

> **Trust boundary**: Paseo plugins are unsandboxed, trusted code. Server code runs under the Paseo daemon OS user on the host, and client contributions run inside the Paseo App process.

## Installation

Repository URL: `https://github.com/CoDevAI-cc/paseo-gitea-workflow`

### 1. Install Directly from GitHub

```bash
paseo plugin install git:CoDevAI-cc/paseo-gitea-workflow
```

To pin a specific branch or tag:

```bash
paseo plugin install git:CoDevAI-cc/paseo-gitea-workflow --ref main
```

### 2. Install from a Local Clone (Development)

```bash
git clone https://github.com/CoDevAI-cc/paseo-gitea-workflow.git
cd paseo-gitea-workflow
npm install
npm run typecheck && npm test && npm run lint && npm run format:check
paseo plugin install /absolute/path/to/paseo-gitea-workflow
```

After editing source files locally, reload the plugin instance:

```bash
paseo plugin reload gitea-workflow
```

### 3. Verify Status

Confirm external plugins are enabled in `~/.paseo/config.json` (`"pluginsEnabled": true`), then run:

```bash
paseo plugin ls
```

Navigate to **Settings → Plugins → Gitea Workflow** to enable automation and authorize specific Git projects.

## License

[Apache-2.0](./LICENSE)
