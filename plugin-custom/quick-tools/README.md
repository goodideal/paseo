[English](./README.md) | [简体中文](./README.zh-CN.md)

# Quick Tools (`@paseo-plugin/quick-tools`)

Quick Tools is a Paseo plugin for one-click quick prompts, slash shortcuts, workspace quick inspection/copy actions, and automated `Local` / `WT` workspace labeling.

## Core Capabilities

1. **Quick Tools Composer Popover**: Adds a `Sparkles` pill inside active agent composers showing workspace type (`Local` / `WT`), branch, directory path, quick copy/sync actions, and a two-column grid of active quick prompts.
2. **Draft & New Workspace Selector**: Registers a `Combobox` composer item in draft and new-workspace composers to search prompts and populate the input with optional model switching.
3. **Ephemeral Option Extraction & Rule Matching**: Extracts confirmed `[y/n]` or anchored choice lists from the latest idle assistant message while ignoring code blocks and status reports, alongside keyword, regex, status, and agent-profile rules.
4. **Global & Project Prompt Manager**: Persists global and per-project prompt configurations under `<PASEO_HOME>/plugin-data/quick-tools/` with enable/disable toggles, ordering, icons, color badges, slash shortcuts, and reset confirmation.
5. **Automated Workspace Labeling**: Tags newly created and existing workspaces as `Local` or `WT` via `workspace.create.after` and manual/settings-triggered sync RPCs.

## Standard Paseo vs Custom-Features Paseo

| Capability                                                      | Standard Paseo (`>=0.17.3`)                                   | Custom-Features Paseo                                                           |
| :-------------------------------------------------------------- | :------------------------------------------------------------ | :------------------------------------------------------------------------------ |
| Composer popover, draft combobox, slash commands, settings UI   | Native                                                        | Native                                                                          |
| Ephemeral option extraction & global/project prompt persistence | Native                                                        | Native                                                                          |
| `targetModelId` switching before sending                        | Uses `useComposers({ agentId })` (`composer.setModel`)        | Uses `composer.setModel`, falling back to `agent.setModel`                      |
| `Local` / `WT` workspace label assignment                       | Native (`setLabel({ assigned })`, host default catalog color) | Native + applies `localLabelColor` / `worktreeLabelColor` to host label catalog |

## Prerequisites and Host Data

- **Paseo**: `>= 0.17.3` (declared in `paseo-plugin.json`)
- **Host Data Directory**: `<PASEO_HOME>/plugin-data/quick-tools/` (`quick-prompts.json` and `project-quick-prompts.json`, written atomically with `0600` permissions; automatically migrates legacy `quick-prompts` data on first load).
- **External CLI Dependencies**: None. Zero third-party runtime dependencies.

> **Trust boundary**: Paseo plugins are unsandboxed, trusted code. Server code runs under the Paseo daemon OS user on the host, and client contributions run inside the Paseo App process.

## Installation

Repository URL: `https://github.com/CoDevAI-cc/paseo-quick-tools`

### 1. Install Directly from GitHub

```bash
paseo plugin install git:CoDevAI-cc/paseo-quick-tools
```

To pin a specific branch or tag:

```bash
paseo plugin install git:CoDevAI-cc/paseo-quick-tools --ref main
```

### 2. Install from a Local Clone (Development)

```bash
git clone https://github.com/CoDevAI-cc/paseo-quick-tools.git
cd paseo-quick-tools
npm install
npm run typecheck && npm test && npm run lint && npm run format:check
paseo plugin install /absolute/path/to/paseo-quick-tools
```

After editing source files locally, reload the plugin instance:

```bash
paseo plugin reload quick-tools
```

### 3. Verify Status

Confirm external plugins are enabled in `~/.paseo/config.json` (`"pluginsEnabled": true`), then run:

```bash
paseo plugin ls
```

## Entry Points

- **Plugin Settings**: `Settings → Plugins → Quick Tools` — toggle AI ephemeral suggestions, open the Quick Prompts Manager modal, toggle auto-labeling, configure `Local` / `WT` badge colors, and trigger workspace label sync.
- **Command Center**: `Configure Quick Tools` (`quick-tools-settings`) opens plugin settings directly.
- **Slash Commands**: Enabled prompts with a `shortcut` register `/<shortcut>` in active agent composers.

## License

[Apache-2.0](./LICENSE)
