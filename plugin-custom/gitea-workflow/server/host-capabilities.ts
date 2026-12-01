import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "./paseo-types.js";

export interface PluginInvokeCapable {
  invoke: (pluginId: string, method: string, input?: unknown) => Promise<unknown>;
}

export type ExtendedPaseoApi = PaseoApi & {
  plugins?: Partial<PluginInvokeCapable>;
};

export interface HostCapabilities {
  pluginInvoke: boolean;
  providerListModels: boolean;
}

export function hasPluginInvoke(paseo: unknown): boolean {
  const plugins = (paseo as { plugins?: { invoke?: unknown } } | null | undefined)?.plugins;
  return typeof plugins?.invoke === "function";
}

export function probeHostCapabilities(paseo: unknown): HostCapabilities {
  const providers = (paseo as { providers?: { listModels?: unknown } } | null | undefined)
    ?.providers;
  return {
    pluginInvoke: hasPluginInvoke(paseo),
    providerListModels: typeof providers?.listModels === "function",
  };
}

/**
 * Safely invokes a cross-plugin RPC when running on a Paseo host that exposes `paseo.plugins.invoke`.
 * Returns `{ invoked: false, value: null }` on standard Paseo hosts or on timeout/error.
 */
export async function tryInvokePluginRpc<T = unknown>(
  paseo: unknown,
  pluginId: string,
  method: string,
  input: unknown,
  timeoutMs = 2000,
): Promise<{ invoked: boolean; value: T | null }> {
  const plugins = (paseo as { plugins?: { invoke?: unknown } } | null | undefined)?.plugins;
  const invoke = plugins?.invoke;
  if (typeof invoke !== "function") {
    return { invoked: false, value: null };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const invokePromise = (invoke as PluginInvokeCapable["invoke"]).call(
      plugins,
      pluginId,
      method,
      input,
    );
    const result = await new Promise<{ timedOut: boolean; value: unknown }>((resolve, reject) => {
      timer = setTimeout(() => resolve({ timedOut: true, value: null }), timeoutMs);
      Promise.resolve(invokePromise).then(
        (value) => resolve({ timedOut: false, value }),
        (err) => reject(err),
      );
    });
    if (result.timedOut) {
      return { invoked: false, value: null };
    }
    return { invoked: true, value: (result.value ?? null) as T | null };
  } catch {
    return { invoked: false, value: null };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Invokes a cross-plugin RPC when required for external step delegation, failing explicitly if
 * the host runtime does not expose `paseo.plugins.invoke`.
 */
export async function invokePluginRpcOrThrow<T = unknown>(
  paseo: unknown,
  pluginId: string,
  method: string,
  input: unknown,
): Promise<T> {
  const plugins = (paseo as { plugins?: { invoke?: unknown } } | null | undefined)?.plugins;
  const invoke = plugins?.invoke;
  if (typeof invoke !== "function") {
    throw new Error(
      `Host Paseo runtime does not support cross-plugin RPC (${pluginId}/${method}): paseo.plugins.invoke is unavailable`,
    );
  }
  return (await (invoke as PluginInvokeCapable["invoke"]).call(
    plugins,
    pluginId,
    method,
    input,
  )) as T;
}

function pickDefaultModelFromList(
  models: ReadonlyArray<{ id?: string; isDefault?: boolean }> | undefined,
): string | null {
  if (!Array.isArray(models) || models.length === 0) {
    return null;
  }
  const preferred = models.find((m) => m?.isDefault && typeof m.id === "string" && m.id.trim());
  const first = models.find((m) => typeof m?.id === "string" && m.id.trim());
  const chosen = preferred?.id?.trim() || first?.id?.trim();
  return chosen || null;
}

/**
 * Queries the host's provider model catalog on standard Paseo to pick the provider's default model
 * without relying on local proxy aliases (`lite`/`flash`/`pro`, `headroom/*`, `custom/*`).
 */
export async function resolveHostDefaultModel(
  paseo: unknown,
  provider: string,
  cwd?: string,
  timeoutMs = 2000,
): Promise<string | null> {
  const providers = (
    paseo as {
      providers?: {
        listModels?: (
          provider: string,
          options?: { cwd?: string },
        ) => Promise<{ models?: Array<{ id?: string; isDefault?: boolean }> }>;
        snapshot?: (options?: { cwd?: string }) => Promise<{
          entries?: Array<{
            provider?: string;
            defaultModelId?: string;
            models?: Array<{ id?: string; isDefault?: boolean }>;
          }>;
        }>;
      };
    } | null
  )?.providers;

  if (typeof providers?.listModels === "function") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const queryPromise = providers.listModels(provider, cwd ? { cwd } : undefined);
      const res = await Promise.race([
        Promise.resolve(queryPromise),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
      const chosen = pickDefaultModelFromList(res?.models);
      if (chosen) return chosen;
    } catch {
      // Fall through to snapshot probe
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  if (typeof providers?.snapshot === "function") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snapPromise = providers.snapshot(cwd ? { cwd } : undefined);
      const snap = await Promise.race([
        Promise.resolve(snapPromise),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
      const entry = snap?.entries?.find((e) => e?.provider === provider);
      if (typeof entry?.defaultModelId === "string" && entry.defaultModelId.trim()) {
        return entry.defaultModelId.trim();
      }
      const chosen = pickDefaultModelFromList(entry?.models);
      if (chosen) return chosen;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  return null;
}

/**
 * Registers standard passive lifecycle hooks (`workspace.create.after`, `agent.create.after`)
 * when supported by the server context so background polling can wake up even in headless usage.
 */
export function tryRegisterLifecycleWakeupHooks(
  server: PluginServerContext,
  onPaseo: (paseo: PaseoApi) => void,
): () => void {
  if (typeof server.addHook !== "function") {
    return () => {};
  }
  const cleanups: Array<() => void> = [];
  const register = (registerFn: () => () => void) => {
    try {
      cleanups.push(registerFn());
    } catch {
      // Ignore if host runtime or test mock omits lifecycle hooks
    }
  };
  register(() =>
    server.addHook("workspace.create.after", async (_payload, context) => {
      if (context?.paseo) onPaseo(context.paseo);
    }),
  );
  register(() =>
    server.addHook("agent.create.after", async (_payload, context) => {
      if (context?.paseo) onPaseo(context.paseo);
    }),
  );
  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
