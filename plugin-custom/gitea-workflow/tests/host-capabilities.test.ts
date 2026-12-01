import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import {
  hasPluginInvoke,
  invokePluginRpcOrThrow,
  probeHostCapabilities,
  resolveHostDefaultModel,
  tryInvokePluginRpc,
  tryRegisterLifecycleWakeupHooks,
} from "../server/host-capabilities.js";

describe("host-capabilities & standard Paseo graceful degradation", () => {
  const previousPaseoHome = process.env.PASEO_HOME;
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(path.join(tmpdir(), "paseo-gw-caps-"));
    process.env.PASEO_HOME = tempHome;
  });

  afterEach(() => {
    if (previousPaseoHome !== undefined) {
      process.env.PASEO_HOME = previousPaseoHome;
    } else {
      delete process.env.PASEO_HOME;
    }
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("probes capabilities and degrades gracefully when plugins.invoke or providers.listModels are absent", async () => {
    expect(hasPluginInvoke(null)).toBe(false);
    expect(hasPluginInvoke({})).toBe(false);
    expect(probeHostCapabilities({})).toEqual({
      pluginInvoke: false,
      providerListModels: false,
    });

    const missingInvoke = await tryInvokePluginRpc({}, "agent-harness", "test.method", {});
    expect(missingInvoke).toEqual({ invoked: false, value: null });

    await expect(
      invokePluginRpcOrThrow({}, "other-plugin", "workflow.step.dispatch", {}),
    ).rejects.toThrow("paseo.plugins.invoke is unavailable");

    expect(await resolveHostDefaultModel({}, "claude")).toBeNull();

    const snapshotPaseo = {
      providers: {
        listModels: vi.fn().mockResolvedValue({ models: [] }),
        snapshot: vi.fn().mockResolvedValue({
          entries: [{ provider: "claude", defaultModelId: "claude-sonnet-4-5" }],
        }),
      },
    };
    expect(await resolveHostDefaultModel(snapshotPaseo, "claude", "/repo")).toBe(
      "claude-sonnet-4-5",
    );
  });

  it("handles plugins.invoke errors and timeouts without throwing in tryInvokePluginRpc", async () => {
    const throwingPaseo = {
      plugins: {
        invoke: vi.fn().mockRejectedValue(new Error("RPC failed")),
      },
    };
    expect(await tryInvokePluginRpc(throwingPaseo, "team-collab", "status", {})).toEqual({
      invoked: false,
      value: null,
    });

    const slowPaseo = {
      plugins: {
        invoke: vi.fn().mockImplementation(() => new Promise(() => {})),
      },
    };
    expect(await tryInvokePluginRpc(slowPaseo, "team-collab", "status", {}, 15)).toEqual({
      invoked: false,
      value: null,
    });
  });

  it("registers standard lifecycle wakeup hooks safely and starts poller via bootstrap RPC", async () => {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<void>>();
    const hookCleanup = vi.fn();

    const server = {
      registerSettings: vi.fn().mockReturnValue({
        read: vi.fn().mockResolvedValue({
          status: "ready",
          revision: "1",
          values: { enabled: true, projects: {} },
        }),
        subscribe: vi.fn().mockReturnValue(() => {}),
      }),
      handle: vi.fn((contract: { name: string }, handler) => {
        handlers.set(contract.name, handler);
      }),
      addHook: vi.fn((name: string, fn) => {
        hooks.set(name, fn);
        return hookCleanup;
      }),
    } as unknown as PluginServerContext;

    const cleanup = contribute(server);
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(hooks.has("workspace.create.after")).toBe(true);
      expect(hooks.has("agent.create.after")).toBe(true);

      const listProjects = vi.fn().mockResolvedValue({ projects: [] });
      const bootstrapHandler = handlers.get("gitea.poller.bootstrap");
      expect(bootstrapHandler).toBeDefined();

      const res = (await bootstrapHandler!(
        {},
        {
          paseo: {
            projects: { list: listProjects },
            workspaces: { list: vi.fn(), ref: vi.fn() },
          },
        },
      )) as { started: boolean };

      expect(res.started).toBe(true);
      await vi.waitFor(() => expect(listProjects).toHaveBeenCalled());

      const throwingHookServer = {
        addHook: vi.fn(() => {
          throw new Error("Hook unsupported");
        }),
      } as unknown as PluginServerContext;
      const stop = tryRegisterLifecycleWakeupHooks(throwingHookServer, () => {});
      expect(() => stop()).not.toThrow();
    } finally {
      cleanup();
      expect(hookCleanup).toHaveBeenCalledTimes(2);
    }
  });

  it("awaits slow settingsManager.initialize() before starting poller on bootstrap RPC", async () => {
    let resolveSettings!: (val: unknown) => void;
    const settingsReadPromise = new Promise((resolve) => {
      resolveSettings = resolve;
    });
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const listProjects = vi.fn().mockResolvedValue({ projects: [] });

    const server = {
      registerSettings: vi.fn().mockReturnValue({
        read: vi.fn().mockReturnValue(settingsReadPromise),
        subscribe: vi.fn().mockReturnValue(() => {}),
      }),
      handle: vi.fn((contract: { name: string }, handler) => {
        handlers.set(contract.name, handler);
      }),
      addHook: vi.fn(() => () => {}),
    } as unknown as PluginServerContext;

    const cleanup = contribute(server);
    try {
      const bootstrapHandler = handlers.get("gitea.poller.bootstrap")!;
      const bootstrapPromise = bootstrapHandler(
        {},
        {
          paseo: {
            projects: { list: listProjects },
            workspaces: { list: vi.fn(), ref: vi.fn() },
          },
        },
      );

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(listProjects).not.toHaveBeenCalled();

      resolveSettings({
        status: "ready",
        revision: "1",
        values: { enabled: true, projects: {} },
      });

      const res = (await bootstrapPromise) as { started: boolean };
      expect(res.started).toBe(true);
      await vi.waitFor(() => expect(listProjects).toHaveBeenCalled());
    } finally {
      cleanup();
    }
  });
});
