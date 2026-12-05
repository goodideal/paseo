import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import {
  HARNESS_TRANSITION_TIMELINE_KIND,
  HARNESS_TRANSITION_TIMELINE_VERSION,
  HarnessTransitionPayloadSchema,
} from "./shared/contracts.js";
import {
  extractAgentHarnessMetadata,
  formatHarnessPillLabel,
  resolveHarnessPillIcon,
} from "./client/metadata-utils.js";
import { HarnessTransitionCard } from "./client/transition-card.js";
import { HarnessPopover } from "./client/harness-popover.js";
import { HarnessSettingsScreen } from "./client/settings-screen.js";
import { AgentTeamFilePanelHost, WorkspaceTeamPanelHost } from "./client/team-editor-panel.js";

const AGENT_TEAM_PANEL_ID = "agent-team-panel";
// Defer initial pill mount slightly so quick-tools registers ahead of agent-harness
// in Paseo's registration-ordered PluginComposerPills row.
const PILL_REGISTRATION_DELAY_MS = 120;

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  // 1. Timeline Transition Card Renderer
  if (typeof client.addTimelineRenderer === "function") {
    cleanups.push(
      client.addTimelineRenderer({
        kind: HARNESS_TRANSITION_TIMELINE_KIND,
        version: HARNESS_TRANSITION_TIMELINE_VERSION,
        schema: HarnessTransitionPayloadSchema,
        Component: (props) => <HarnessTransitionCard {...props} />,
      }),
    );
  }

  // 2. Settings Screen
  if (typeof client.addSettingsScreen === "function") {
    cleanups.push(
      client.addSettingsScreen({
        id: "agent-harness-settings",
        title: "Agent Harness",
        icon: "Compass",
        Component: (props) => (
          <HarnessSettingsScreen
            {...props}
            onOpenWorkspaceTeam={(workspaceId) =>
              client.openPanel?.(AGENT_TEAM_PANEL_ID, { workspaceId })
            }
          />
        ),
      }),
    );
  }

  // 2b. Workspace Team Visual Editor Panel & .agents/agent-team.json File Panel
  if (typeof client.addWorkspacePanel === "function") {
    cleanups.push(
      client.addWorkspacePanel({
        id: AGENT_TEAM_PANEL_ID,
        title: "Agent team",
        icon: "Users",
        locations: ["workspace", "explorer"],
        Component: (props) => (
          <WorkspaceTeamPanelHost
            {...props}
            onOpenGlobalSettings={() => client.openSettings?.("agent-harness-settings")}
          />
        ),
      }),
    );
  }

  if (typeof client.addFilePanel === "function") {
    cleanups.push(
      client.addFilePanel({
        id: "agent-team-file-panel",
        title: "Agent team",
        icon: "Users",
        files: {
          // Intentionally empty: Paseo ORs extensions with filenames, so [] matches agent-team.json only.
          extensions: [],
          filenames: ["agent-team.json"],
        },
        Component: (props) => (
          <AgentTeamFilePanelHost
            {...props}
            onOpenGlobalSettings={() => client.openSettings?.("agent-harness-settings")}
          />
        ),
      }),
    );
  }

  // 3. Command Center Items
  if (typeof client.addCommandCenterItem === "function") {
    cleanups.push(
      client.addCommandCenterItem({
        id: "agent-harness-settings-command",
        title: "Configure Agent Harness",
        icon: "Compass",
        context: "global",
        onSelect({ openSettings }) {
          openSettings("agent-harness-settings");
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "agent-harness-workspace-team-command",
        title: "Configure workspace agent team",
        icon: "Users",
        context: "workspace",
        keywords: ["agent-team", "team", "roles", "bindings"],
        onSelect({ openPanel }) {
          openPanel?.(AGENT_TEAM_PANEL_ID);
        },
      }),
    );
  }

  // 4. Composer Pill observation & dynamic dual-state label updates
  interface ObservedAgent {
    id: string;
    workspaceId?: string | null;
    metadata?: unknown;
  }
  const pills = new Map<string, PluginButtonRegistration>();
  const pendingPills = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; agent: ObservedAgent }
  >();
  let stopped = false;
  const lifetime = new AbortController();

  const cancelPendingPill = (agentId: string) => {
    const pending = pendingPills.get(agentId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingPills.delete(agentId);
    }
  };

  const cancelAllPendingPills = () => {
    for (const { timer } of pendingPills.values()) {
      clearTimeout(timer);
    }
    pendingPills.clear();
  };

  const removePill = (agentId: string) => {
    cancelPendingPill(agentId);
    pills.get(agentId)?.remove();
    pills.delete(agentId);
  };

  const mountPill = (agent: ObservedAgent) => {
    if (stopped || !agent.workspaceId) return;

    const workspaceId = agent.workspaceId;
    const agentId = agent.id;
    const meta = extractAgentHarnessMetadata(agent.metadata);
    const label = formatHarnessPillLabel(meta);
    const icon = resolveHarnessPillIcon(meta);

    const existingPill = pills.get(agentId);
    if (existingPill) {
      existingPill.update({
        label,
        icon,
      });
      return;
    }

    if (typeof client.addComposerPill === "function") {
      const pill = client.addComposerPill({
        id: "agent-harness",
        workspaceId,
        agentId,
        button: {
          title: "Agent Harness",
          label,
          icon,
          behavior: {
            kind: "popover",
            Content: (props) => (
              <HarnessPopover
                {...props}
                workspaceId={workspaceId}
                agentId={agentId}
                onOpenSettings={() => client.openSettings?.("agent-harness-settings")}
                onOpenTeamEditor={() => client.openPanel?.(AGENT_TEAM_PANEL_ID, { workspaceId })}
              />
            ),
          },
        },
      });
      pills.set(agentId, pill);
    }
  };

  const registerPill = (agent: ObservedAgent) => {
    if (stopped) return;
    if (!agent.workspaceId) {
      removePill(agent.id);
      return;
    }

    const existingPill = pills.get(agent.id);
    if (existingPill) {
      const meta = extractAgentHarnessMetadata(agent.metadata);
      existingPill.update({
        label: formatHarnessPillLabel(meta),
        icon: resolveHarnessPillIcon(meta),
      });
      return;
    }

    const existingPending = pendingPills.get(agent.id);
    if (existingPending) {
      existingPending.agent = agent;
      return;
    }

    const timer = setTimeout(() => {
      const current = pendingPills.get(agent.id);
      pendingPills.delete(agent.id);
      if (current) {
        mountPill(current.agent);
      }
    }, PILL_REGISTRATION_DELAY_MS);
    pendingPills.set(agent.id, { timer, agent });
  };

  let activeSubscription: { close?: () => void; release?: () => void } | null = null;
  let activeUnsub: (() => void) | undefined;

  if (client.paseo?.agents?.list) {
    void client.paseo.agents
      .list({ subscribe: {}, signal: lifetime.signal })
      .then(({ subscription }) => {
        const sub = subscription as unknown as { close?: () => void; release?: () => void };
        if (stopped) {
          if (sub.close) {
            sub.close();
          } else {
            sub.release?.();
          }
          return undefined;
        }

        activeSubscription = sub;

        if (typeof subscription.subscribe === "function") {
          activeUnsub = subscription.subscribe({
            snapshot: ({ entries }) => {
              cancelAllPendingPills();
              for (const pill of pills.values()) pill.remove();
              pills.clear();
              for (const { agent } of entries) registerPill(agent);
            },
            update: (message) => {
              if (message.type !== "agent_update") return;
              const update = message.payload;
              if (update.kind === "remove") {
                removePill(update.agentId);
              } else {
                registerPill(update.agent);
              }
            },
          });
        }

        return undefined;
      })
      .catch((error) => {
        if (!stopped) {
          console.error("[AgentHarness] Agent observation failed:", error);
        }
      });
  }

  cleanups.push(() => {
    stopped = true;
    lifetime.abort();
    cancelAllPendingPills();
    activeUnsub?.();
    if (activeSubscription?.close) {
      activeSubscription.close();
    } else {
      activeSubscription?.release?.();
    }
    for (const pill of pills.values()) {
      pill.remove();
    }
    pills.clear();
  });

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
