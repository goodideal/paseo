# Quick Tools

Quick Tools provides one-click quick prompts, slash shortcuts, a workspace inspection and quick-action popover, and automatic `Local` / `WT` workspace labeling for Paseo.

## Core Mechanisms

### 1. Composer Quick Tools Popover and Draft Selector

- Registers a per-agent composer pill (`quick-tools`) in active agent sessions using `addComposerPill` and `client.paseo.agents.list({ subscribe: {} })`.
- Displays a workspace info header showing the workspace kind badge (`Local` or `WT` with WCAG AA light/dark contrast palettes), Git branch name, and working directory path, with one-click copy actions (`copyText`) and manual label synchronization.
- Registers a draft and new-workspace composer control (`quick-prompts-draft`) via `addComposerItem` using Paseo's `Combobox` and `useComposer()` to search prompts, apply optional target models via `composer.setModel`, and populate the draft prompt text.

### 2. Global, Project, and Context-Aware Prompt Resolution

- Persists global prompts (`quick-prompts.json`) and per-project overrides (`project-quick-prompts.json`) under `<PASEO_HOME>/plugin-data/quick-tools/` using atomic `0600` file writes and automatic one-time migration from legacy `quick-prompts` paths.
- Evaluates prompts in priority order: ephemeral options extracted from the latest idle assistant message (strict binary `[y/n]` confirmations and anchored numbered/lettered choice lists, rejecting code blocks and summary headings), followed by project-scoped prompts and enabled global prompts.
- Supports `fixed`, `rule` (keywords, regex, agent status, and agent profile matching), and `ephemeral` prompt triggers, as well as optional `targetModelId` switching before submission (`composer.setModel` via `useComposers` on standard Paseo, with fallback to agent handle `setModel` on custom Paseo builds).
- Registers enabled prompts that define a `shortcut` as agent slash commands via `addSlashCommand`.

### 3. Automated Workspace Labeling

- Registers `workspace.create.after` and the `quick_tools.workspace_labels.sync.request` RPC to assign `Local` to directory/local-checkout workspaces and `WT` to Git worktree workspaces while removing the opposite label if a workspace kind changes.
- Reads `autoLabelWorkspaces`, `localLabelColor`, and `worktreeLabelColor` from host-scoped plugin settings (`defineSettings`, `id: "quick-tools"`).
- On custom Paseo builds whose `PaseoWorkspaceHandle.setLabel` supports `{ assigned, color }`, passes the configured label color to the host label catalog; on standard Paseo hosts, assigns and unassigns labels using the host's default catalog color.

## Known Limitations

- Optional `targetModelId` execution requires either an active composer returned by `useComposers` (standard Paseo) or a host exposing `setModel` on the agent handle; if neither is available, execution stops with an error toast rather than sending under the wrong model.
- Customizing host workspace label catalog colors via `setLabel(..., { color })` takes effect only on Paseo hosts that support the `color` option; standard Paseo hosts still apply `Local` / `WT` badge colors in the Quick Tools popover and assign labels with default catalog colors.
