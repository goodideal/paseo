# Gitea Workflow

Gitea Workflow automates Gitea Issue-to-PR delivery inside Paseo using an embedded workflow DAG engine, multi-source Gitea credential discovery, automated verification and code-review quality gates, and a workspace review workbench.

## Core Mechanisms

### 1. Gitea Project Discovery and Multi-Identity Resolution

- Resolves `owner/repo` and hostnames from Git `origin` remotes (`server/git-remote.ts`, `server/resolver.ts`), supporting HTTP/HTTPS, SSH, and SCP-style remotes plus `ssh -G` host alias resolution while ignoring `github.com` and `gitlab.com`.
- Resolves API tokens and commit identities from optional `team-collab` roster/credential RPCs (`paseo.plugins.invoke` when available), local `tea` CLI login configs (`config.yml` and `tea login list -o json`), or `GITEA_TOKEN_<HOST>` / `GITEA_TOKEN` environment variables.
- Supports host-level default identities, per-project identity overrides, and Gitea issue-assignee matching (`preferIssueAssignee`), applying Git author name/email and SSH key settings to created worktrees.

### 2. Issue Polling and Embedded Workflow DAG Runtime

- Polls authorized Git projects via `MultiProjectPoller` for issues carrying the configured ready label (default `agent-ready`) and routes `agent-auto` / `agent:auto` to `gitea.issue-to-pr` (0-gate `direct_pr`) or `agent-plan` / `agent:plan` to `gitea.issue-to-pr.plan` (1-gate `grill_plan`).
- Executes workflow DAG definitions, step attempts, human-in-the-loop interactions, approval gates, and artifacts in-process (`server/embedded-workflow-runtime.ts`) under `<PASEO_HOME>/workflows/` and `<PASEO_HOME>/plugins/gitea-workflow/`, with 90-day configurable evidence pruning.
- Captures `context.paseo` from client bootstrap (`gitea.poller.bootstrap`), plugin RPC handlers, and passive lifecycle hooks (`workspace.create.after`, `agent.create.after`) to start and drive background polling without creating standalone daemon WebSocket clients.

### 3. Quality Gate, Agent Launch Resolution, and Review Workbench

- Launches worktree coding and read-only review agents via `resolveWorkflowAgentLaunch`: queries `agent-harness` (`agent_harness.config.effective.request`) when `paseo.plugins.invoke` is available, and otherwise probes `paseo.providers.listModels` or falls back to `<provider>/default` without synthesizing local proxy model aliases.
- Runs workspace build/test verification and independent code review in `gitea.quality_gate`, automatically resuming the coding agent session for up to `maxAutomaticRepairCycles` iterations before opening a PR (or `[WIP]` PR when blockers remain) via `gitea.deliver_pr`.
- Contributes the **Gitea Workflow** workspace panel (`DAG 工作流` / `审查卡片`), the `Open Gitea Workflow` Command Center item, and the host/project settings screen (`id: "config"`, `scope: "host"`).

## Known Limitations

- Because the plugin uses `context.paseo` injected by Paseo handlers and hooks, background issue polling does not start on a purely headless daemon restart until at least one client connects or a `workspace.create.after`, `agent.create.after`, or `gitea.*` RPC executes.
- Cross-plugin features (`agent-harness` specialist routing, `team-collab` live RPC roster sync, and remote `workflow.step.dispatch` step delegation) require a host exposing `paseo.plugins.invoke`; on standard Paseo hosts, `agent-harness` routing is bypassed and `team-collab` RPCs fall back to local `tea`/environment credentials.
- External host CLIs (`git`, and optionally `tea` / `ocr`) must be installed on the Paseo daemon host for repository remote resolution, `tea` config discovery, and OCR rule delegation.
