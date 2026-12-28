import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { build } from "esbuild";
import type { PaseoApi } from "@getpaseo/client";
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import {
  createLazyScopedPaseo,
  createPluginWorker,
  type PluginWorkerChannel,
  type ScopedPaseo,
} from "./plugin-process.js";
import type { PluginProcessMessage, PluginProcessRequest } from "./plugin-process-protocol.js";

it("keeps React out of the plugin host's runtime dependency graph", async () => {
  await expect(
    build({
      entryPoints: [
        fileURLToPath(new URL("./plugin-process.ts", import.meta.url)),
        "@getpaseo/plugin",
        "@getpaseo/plugin/server",
        "@getpaseo/plugin/server/provider",
        "@getpaseo/plugin/server/acp",
      ],
      outdir: "unused",
      conditions: ["source"],
      bundle: true,
      platform: "node",
      format: "esm",
      // Node evaluates re-exports even when the host only imports one helper.
      treeShaking: false,
      write: false,
      logLevel: "silent",
      plugins: [
        {
          name: "no-react",
          setup(context) {
            context.onResolve(
              { filter: /^(react|react-dom|react-native|use-sync-external-store)(\/|$)/ },
              ({ path, importer }) => ({
                errors: [{ text: `React dependency ${path} imported by ${importer}` }],
              }),
            );
          },
        },
      ],
    }),
  ).resolves.toMatchObject({ errors: [] });
});

it("exposes CLI probes through the plugin host's server SDK", async () => {
  const { evaluateBundle } = await import("./bundle-evaluator.js");
  const setup = evaluateBundle(`(require) => ({ default: async () => {
    const { execCommand } = require("@getpaseo/plugin/server");
    const { stdout } = await execCommand(${JSON.stringify(process.execPath)}, ["-e", "process.stdout.write('plugin CLI ready')"]);
    if (stdout !== "plugin CLI ready") throw new Error("CLI output was lost");
  } })`);
  // This contribution uses no server context APIs; it exercises the host's real SDK binding.
  await expect(setup(undefined as never)).resolves.toBeUndefined();
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeScopedPaseo() {
  const calls: string[] = [];
  const dispose = vi.fn(async () => undefined);
  const agentsTarget = {
    tag: "agents-ns",
    async list(this: { tag: string }, options?: { limit?: number }) {
      calls.push(`agents.list:${this.tag}:${options?.limit ?? "none"}`);
      return { entries: [{ id: "agt_1" }] };
    },
    ref(this: { tag: string }, id: string) {
      calls.push(`agents.ref:${this.tag}:${id}`);
      let snapshot: { id: string; status: string } | null = null;
      return {
        id,
        current: () => snapshot,
        async refresh() {
          calls.push(`agents.ref.refresh:${id}`);
          snapshot = { id, status: "idle" };
          return { agent: snapshot };
        },
        async send(prompt: string) {
          calls.push(`agents.ref.send:${id}:${prompt}`);
        },
        timeline: {
          async append(item: unknown) {
            calls.push(`agents.ref.timeline.append:${id}:${JSON.stringify(item)}`);
          },
        },
      };
    },
    subscribe(this: { tag: string }, handler: () => void) {
      calls.push(`agents.subscribe:${this.tag}`);
      handler();
      return () => {
        calls.push("agents.unsubscribe");
      };
    },
  };
  const workspacesTarget = {
    tag: "workspaces-ns",
    async list(this: { tag: string }) {
      calls.push(`workspaces.list:${this.tag}`);
      return { entries: [{ id: "ws_1" }] };
    },
  };
  const projectsTarget = {
    tag: "projects-ns",
    async list(this: { tag: string }) {
      calls.push(`projects.list:${this.tag}`);
      return { projects: [{ projectId: "proj_1" }] };
    },
  };
  const terminalsTarget = {
    tag: "terminals-ns",
    async list(this: { tag: string }) {
      calls.push(`terminals.list:${this.tag}`);
      return { entries: [{ id: "term_1" }] };
    },
  };
  const accessAccountsTarget = {
    tag: "accounts-ns",
    async list(this: { tag: string }) {
      calls.push(`access.accounts.list:${this.tag}`);
      return [];
    },
  };
  const paseo = {
    agents: agentsTarget,
    workspaces: workspacesTarget,
    projects: projectsTarget,
    terminals: terminalsTarget,
    access: { accounts: accessAccountsTarget },
    observeEvents(events: string[]) {
      calls.push(`observeEvents:${events.join(",")}`);
      return {
        subscriptionId: "sub_1",
        ready: Promise.resolve({ snapshot: "ok" }),
        subscribe: () => () => undefined,
        release: async () => {
          calls.push("observeEvents.release");
        },
      };
    },
    dispose,
  } as unknown as PaseoApi;

  return { scoped: { paseo, dispose } satisfies ScopedPaseo, calls, dispose };
}

describe("createLazyScopedPaseo", () => {
  it("triggers 0 opens when handler never touches paseo, on Promise.resolve/return, or on Symbol inspection", async () => {
    const fake = createFakeScopedPaseo();
    const open = vi.fn(async () => fake.scoped);
    const lazy = createLazyScopedPaseo(open);

    // Promise.resolve / async return checks `.then`
    expect((lazy.paseo as unknown as { then?: unknown }).then).toBeUndefined();
    await expect(Promise.resolve(lazy.paseo)).resolves.toBe(lazy.paseo);
    const asyncReturn = async () => lazy.paseo;
    await expect(asyncReturn()).resolves.toBe(lazy.paseo);

    // Symbol access & util.inspect must not trigger connection
    expect((lazy.paseo as unknown as Record<symbol, unknown>)[Symbol.toStringTag]).toBeUndefined();
    expect(inspect(lazy.paseo)).toContain("{}");
    await lazy.paseo.dispose();

    await lazy.dispose();
    expect(open).toHaveBeenCalledTimes(0);
    expect(fake.dispose).toHaveBeenCalledTimes(0);
  });

  it("opens once on first namespace access, deduplicates concurrent calls, preserves `this`, and disposes once", async () => {
    const fake = createFakeScopedPaseo();
    const gate = createDeferred<ScopedPaseo>();
    const open = vi.fn(() => gate.promise);
    const lazy = createLazyScopedPaseo(open);

    const pProjects = lazy.paseo.projects.list();
    const pWorkspaces = lazy.paseo.workspaces.list();
    const pAgents = lazy.paseo.agents.list({ limit: 5 } as never);
    const pTerminals = lazy.paseo.terminals.list();
    const pAccounts = lazy.paseo.access.accounts.list();

    expect(open).toHaveBeenCalledTimes(1);
    gate.resolve(fake.scoped);

    const [projects, workspaces, agents, terminals, accounts] = await Promise.all([
      pProjects,
      pWorkspaces,
      pAgents,
      pTerminals,
      pAccounts,
    ]);
    expect(projects).toEqual({ projects: [{ projectId: "proj_1" }] });
    expect(workspaces).toEqual({ entries: [{ id: "ws_1" }] });
    expect(agents).toEqual({ entries: [{ id: "agt_1" }] });
    expect(terminals).toEqual({ entries: [{ id: "term_1" }] });
    expect(accounts).toEqual([]);
    expect(fake.calls).toEqual([
      "projects.list:projects-ns",
      "workspaces.list:workspaces-ns",
      "agents.list:agents-ns:5",
      "terminals.list:terminals-ns",
      "access.accounts.list:accounts-ns",
    ]);

    await lazy.dispose();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it("supports deferred handle chaining, ref.current/refresh fallback, observeEvents.ready, and subscribe cleanup before open resolves", async () => {
    const fake = createFakeScopedPaseo();
    const gate = createDeferred<ScopedPaseo>();
    const open = vi.fn(() => gate.promise);
    const lazy = createLazyScopedPaseo(open);

    const ref = lazy.paseo.agents.ref("agt_42");
    expect(ref.id).toBe("agt_42");
    const preRefreshCurrent = ref.current();
    expect(preRefreshCurrent).toBeNull();

    const refreshPromise = preRefreshCurrent ?? ref.refresh();
    const sendPromise = ref.send("hello");
    const timelinePromise = ref.timeline.append({ text: "hi" } as never);
    const sub = lazy.paseo.observeEvents(["agent_update"]);
    const readyPromise = sub.ready;
    let subscribed = false;
    const unsub = lazy.paseo.agents.subscribe(() => {
      subscribed = true;
    });

    expect(open).toHaveBeenCalledTimes(1);
    gate.resolve(fake.scoped);

    await expect(refreshPromise).resolves.toEqual({ agent: { id: "agt_42", status: "idle" } });
    await sendPromise;
    await timelinePromise;
    await expect(readyPromise).resolves.toEqual({ snapshot: "ok" });
    await sub.release();
    await unsub();
    expect(subscribed).toBe(true);
    expect(fake.calls).toContain("agents.ref:agents-ns:agt_42");
    expect(fake.calls).toContain("agents.ref.send:agt_42:hello");
    expect(fake.calls).toContain('agents.ref.timeline.append:agt_42:{"text":"hi"}');
    expect(fake.calls).toContain("observeEvents.release");
    expect(fake.calls).toContain("agents.unsubscribe");

    await lazy.dispose();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it("waits for in-flight open during dispose and fails closed on post-dispose access", async () => {
    const fake = createFakeScopedPaseo();
    const gate = createDeferred<ScopedPaseo>();
    const open = vi.fn(() => gate.promise);
    const lazy = createLazyScopedPaseo(open);

    const savedAgents = lazy.paseo.agents;
    const savedRef = lazy.paseo.agents.ref("agt_9");
    const inFlightList = savedAgents.list();
    expect(open).toHaveBeenCalledTimes(1);

    const disposing = lazy.dispose();
    // Synchronous post-dispose access must fail immediately without re-opening.
    expect(() => lazy.paseo.projects).toThrow(/cannot be used after its handler returned/i);
    expect(() => savedAgents.list()).toThrow(/cannot be used after its handler returned/i);

    gate.resolve(fake.scoped);
    await disposing;
    await expect(inFlightList).rejects.toThrow(/cannot be used after its handler returned/i);
    expect(fake.dispose).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);

    expect(() => savedRef.send("late")).toThrow(/cannot be used after its handler returned/i);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe("createPluginWorker lazy scoped paseo integration", () => {
  it("opens zero scoped WS frames for RPC and subscription handlers that never touch paseo", async () => {
    const listeners = new Set<(message: PluginProcessRequest) => void>();
    const dispatch = (message: PluginProcessRequest) => {
      for (const listener of listeners) listener(message);
    };
    const sent: PluginProcessMessage[] = [];
    const channel: PluginWorkerChannel = {
      send(message, callback) {
        sent.push(message);
        if (message.type === "paseo_frame" && typeof message.data === "string") {
          const parsed = JSON.parse(message.data) as { type?: string };
          if (parsed.type === "hello") {
            const callScopeId = message.callScopeId;
            queueMicrotask(() => {
              dispatch({
                type: "paseo_frame",
                ...(callScopeId !== undefined ? { callScopeId } : {}),
                isBinary: false,
                data: JSON.stringify({
                  type: "session",
                  message: {
                    type: "status",
                    payload: {
                      status: "server_info",
                      serverId: "srv_test",
                      hostname: "localhost",
                      version: "1.0.0",
                      features: {},
                    },
                  },
                }),
              });
            });
          } else if (parsed.type === "session") {
            const inner = JSON.parse(message.data) as {
              message?: { type?: string; requestId?: string };
            };
            if (inner.message?.type === "project.list.request") {
              const callScopeId = message.callScopeId;
              const requestId = inner.message.requestId;
              queueMicrotask(() => {
                dispatch({
                  type: "paseo_frame",
                  ...(callScopeId !== undefined ? { callScopeId } : {}),
                  isBinary: false,
                  data: JSON.stringify({
                    type: "session",
                    message: {
                      type: "project.list.response",
                      payload: { requestId, projects: [] },
                    },
                  }),
                });
              });
            }
          }
        }
        callback?.();
      },
      onMessage(handler) {
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
      disconnect: vi.fn(),
    };

    const pingRpc = defineRpc({
      name: "ping",
      input: z.object({ value: z.string() }),
      output: z.object({ echo: z.string() }),
    });
    const projectsRpc = defineRpc({
      name: "projects",
      input: z.object({}),
      output: z.object({ count: z.number() }),
    });
    const ticksSub = defineSubscription({
      name: "ticks",
      input: z.object({}),
      event: z.object({ n: z.number() }),
    });

    const worker = createPluginWorker({
      channel,
      contribute: (server) => {
        server.handle(pingRpc, async (input, ctx) => {
          void Promise.resolve(ctx.paseo);
          return { echo: input.value };
        });
        server.handle(projectsRpc, async (_input, ctx) => {
          const result = await ctx.paseo.projects.list();
          return { count: result.projects.length };
        });
        server.handle(ticksSub, async (_input, { push }) => {
          await push({ n: 1 });
          return () => {};
        });
        return () => {};
      },
    });

    const dataDir = await createTempDir("paseo-plugin-worker-lazy-");
    try {
      dispatch({
        type: "initialize",
        pluginId: "lazy-test",
        bundle: "",
        pluginDirectory: "/tmp/lazy-test",
        dataDir,
        host: { id: "srv_test", label: "localhost" },
        appVersion: "1.0.0",
      });

      const findReadyOrFatal = () => sent.find((m) => m.type === "ready" || m.type === "fatal");
      const findResult = (requestId: string) =>
        sent.find((m) => m.type === "result" && m.requestId === requestId);
      const hasSubEvent = (subscriptionId: string) =>
        sent.some((m) => m.type === "subscription.event" && m.subscriptionId === subscriptionId);

      await expect
        .poll(findReadyOrFatal, { timeout: 10_000 })
        .toEqual(expect.objectContaining({ type: "ready" }));

      dispatch({
        type: "invoke",
        requestId: "req_1",
        method: "ping",
        input: { value: "pong" },
        callScopeId: "scope_rpc_1",
      });
      await expect
        .poll(() => findResult("req_1"), { timeout: 10_000 })
        .toEqual({ type: "result", requestId: "req_1", output: { echo: "pong" } });

      dispatch({
        type: "subscribe",
        requestId: "req_sub_1",
        subscriptionId: "sub_1",
        method: "ticks",
        input: {},
        callScopeId: "scope_sub_1",
      });
      await expect.poll(() => hasSubEvent("sub_1"), { timeout: 10_000 }).toBe(true);

      dispatch({ type: "unsubscribe", subscriptionId: "sub_1" });

      const scopedFramesBeforeUse = sent.filter(
        (m) =>
          (m.type === "paseo_frame" || m.type === "paseo_close") && m.callScopeId !== undefined,
      );
      expect(scopedFramesBeforeUse).toEqual([]);

      dispatch({
        type: "invoke",
        requestId: "req_2",
        method: "projects",
        input: {},
        callScopeId: "scope_rpc_2",
      });
      await expect
        .poll(() => findResult("req_2"), { timeout: 10_000 })
        .toEqual({ type: "result", requestId: "req_2", output: { count: 0 } });

      const scopedRpc2Frames = sent.filter(
        (m) =>
          (m.type === "paseo_frame" || m.type === "paseo_close") && m.callScopeId === "scope_rpc_2",
      );
      expect(scopedRpc2Frames.some((m) => m.type === "paseo_frame")).toBe(true);
      expect(scopedRpc2Frames.some((m) => m.type === "paseo_close")).toBe(true);

      const helloFrames = sent.flatMap((m) => {
        if (m.type !== "paseo_frame" || typeof m.data !== "string") return [];
        const parsed = JSON.parse(m.data) as {
          type?: string;
          capabilities?: Record<string, boolean>;
        };
        return parsed.type === "hello" ? [{ callScopeId: m.callScopeId, ...parsed }] : [];
      });
      expect(helloFrames).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            callScopeId: undefined,
            capabilities: expect.objectContaining({
              [CLIENT_CAPS.workspaceArchiveWarnings]: true,
              [CLIENT_CAPS.projectlessWorkspaces]: true,
            }),
          }),
          expect.objectContaining({
            callScopeId: "scope_rpc_2",
            capabilities: expect.objectContaining({
              [CLIENT_CAPS.workspaceArchiveWarnings]: true,
              [CLIENT_CAPS.projectlessWorkspaces]: true,
            }),
          }),
        ]),
      );

      await worker.shutdown();
    } finally {
      await removeTempDir(dataDir);
    }
  });
});
