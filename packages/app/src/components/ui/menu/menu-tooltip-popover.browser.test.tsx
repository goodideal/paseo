import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { ToastApi } from "@/components/toast-host";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { pluginButtonStore } from "@/plugins/buttons/store";
import { PluginComposerPills } from "@/plugins/buttons/view";
import type { InstalledPlugin } from "@/plugins/types";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { seedSessionHosts } from "@/test/seed-session";
import { MenuRoot, MenuTrigger } from "./menu-root";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];
const containerStyle = { paddingTop: 220, paddingLeft: 48 } as const;
let fakeClient: DaemonClient;

function setHostRuntimeClient(serverId: string, client: DaemonClient | null) {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(serverId);
  if (!controller) throw new Error(`Missing controller for ${serverId}`);
  (
    controller as unknown as {
      updateSnapshot: (
        patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot({ client });
}

const toast: ToastApi = {
  show: () => () => {},
  copied: vi.fn(),
  error: vi.fn(),
};

function mount(node: ReactNode): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <CoreRegistriesProvider>
        <ToastApiProvider api={toast}>{node}</ToastApiProvider>
      </CoreRegistriesProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function createInstallation(client: DaemonClient): InstalledPlugin {
  return {
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    id: "agent-harness",
    serverId: "host-a",
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createPaseoApi(client),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    settingsScreens: [],
    surfaces: [],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    actions: [],
    keybindings: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
    chatFooterItems: [],
    timelineTransformers: [],
    timelineRenderers: [],
    codeBlockRenderers: [],
    markdownMatchers: [],
    notificationOpenHandlers: [],
  };
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await page.viewport(1280, 900);
  fakeClient = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "menu-tooltip-popover-test",
    reconnect: { enabled: false },
  });
  seedSessionHosts(["host-a"]);
  setHostRuntimeClient("host-a", fakeClient);
});

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  seedSessionHosts([]);
  vi.unstubAllGlobals();
});

describe("MenuTrigger tooltip & composer pill popover coordination", () => {
  it("closes a wrapping TooltipTrigger when pressed to open the menu", async () => {
    const onOpenChange = vi.fn();

    mount(
      <MenuRoot onOpenChange={onOpenChange}>
        <Tooltip enabledOnMobile={false} delayDuration={0}>
          <TooltipTrigger asChild>
            <MenuTrigger accessibilityRole="button" accessibilityLabel="Agent Harness">
              <Text>Standard · UI</Text>
            </MenuTrigger>
          </TooltipTrigger>
          <TooltipContent>
            <Text>Agent Harness</Text>
          </TooltipContent>
        </Tooltip>
      </MenuRoot>,
    );

    const trigger = page.getByRole("button", { name: "Agent Harness" });
    const tooltip = page.getByRole("tooltip");

    await trigger.hover();
    await expect.element(tooltip).toBeVisible();
    expect(tooltip.element().textContent).toContain("Agent Harness");

    await trigger.click();
    expect(onOpenChange).toHaveBeenCalledWith(true);
    await expect.element(tooltip).not.toBeInTheDocument();
  });

  it("opens only one popover surface and hides the tooltip when a composer pill is clicked across panes", async () => {
    const plugin = createInstallation(fakeClient);
    const registration = pluginButtonStore.addComposerPill(plugin, {
      id: "agent-harness",
      workspaceId: "ws-1",
      agentId: "agent-1",
      button: {
        title: "Agent Harness",
        label: "Standard · UI",
        icon: "Scan",
        behavior: {
          kind: "popover",
          Content: () => <Text>Harness Popover Body</Text>,
        },
      },
    });

    try {
      mount(
        <View style={containerStyle}>
          <PluginComposerPills
            serverId="host-a"
            workspaceId="ws-1"
            agentId="agent-1"
            compact={false}
          />
          <PluginComposerPills
            serverId="host-a"
            workspaceId="ws-1"
            agentId="agent-1"
            compact={false}
          />
        </View>,
      );

      const firstTrigger = page.getByRole("button", { name: "Agent Harness" }).first();
      const tooltip = page.getByRole("tooltip");

      await expect
        .poll(() => document.querySelectorAll('[aria-label="Agent Harness"]').length)
        .toBe(2);

      await firstTrigger.hover();
      await expect.element(tooltip).toBeVisible();
      expect(tooltip.element().textContent).toContain("Agent Harness");

      await firstTrigger.click();
      await expect.element(tooltip).not.toBeInTheDocument();
      await expect.element(page.getByText("Harness Popover Body")).toBeVisible();
      expect(document.body.innerText.match(/Harness Popover Body/g)).toHaveLength(1);
    } finally {
      registration.remove();
      plugin.i18n.dispose();
    }
  });
});
