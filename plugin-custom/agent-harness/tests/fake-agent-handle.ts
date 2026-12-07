import { vi, type Mock } from "vitest";
import { parseHarnessMetadata } from "../shared/lifecycle-state.js";
import { HARNESS_METADATA_KEY, type HarnessAgentMetadata } from "../shared/types.js";

export interface FakeTimelineEntry {
  type: string;
  name?: string;
  text?: string;
  arguments?: Record<string, unknown>;
}

export interface CreateFakeAgentHandleOptions {
  agentId: string;
  provider?: string;
  cwd: string;
  initialModel?: string;
  initialModeId?: string;
  initialMetadata: HarnessAgentMetadata;
  refetchImpl?: () => Promise<{ items: FakeTimelineEntry[] }>;
}

export interface FakeAgentContext {
  paseo: {
    agents: {
      ref: Mock;
    };
  };
}

export interface FakeAgentHarnessBundle {
  handle: {
    current: () => {
      id: string;
      provider: string;
      runtimeInfo: {
        provider: string;
        model: string;
        modeId?: string;
      };
      metadata: Record<string, unknown>;
    };
    setModel: Mock;
    setMode: Mock;
    setMetadata: Mock;
    send: Mock;
    timeline: {
      refetch: Mock;
      append: Mock;
    };
  };
  context: FakeAgentContext;
  agentArg: {
    id: string;
    provider: string;
    cwd: string;
    metadata: Record<string, unknown>;
  };
  getHarnessMetadata: () => HarnessAgentMetadata;
  getRuntimeModel: () => string;
  getRuntimeModeId: () => string | undefined;
}

/**
 * Builds a stateful in-memory agent handle for server hook tests so setModel,
 * setMode, and setMetadata synchronize with subsequent current() snapshots.
 */
export function createFakeAgentHandle(
  options: CreateFakeAgentHandleOptions,
): FakeAgentHarnessBundle {
  const provider = options.provider ?? "antigravity";
  let liveHarnessMetadata = options.initialMetadata;
  let extraMetadata: Record<string, unknown> = {
    [HARNESS_METADATA_KEY]: liveHarnessMetadata,
  };
  let runtimeModel =
    options.initialModel ?? options.initialMetadata.currentModel ?? "gemini-4-hydrogen";
  let runtimeModeId = options.initialModeId;

  const setMetadata = vi.fn().mockImplementation(async (patch: Record<string, unknown>) => {
    extraMetadata = { ...extraMetadata, ...patch };
    const parsed = parseHarnessMetadata(extraMetadata);
    if (parsed) {
      liveHarnessMetadata = parsed;
    }
  });
  const setModel = vi.fn().mockImplementation(async (nextModel: string) => {
    runtimeModel = nextModel;
  });
  const setMode = vi.fn().mockImplementation(async (nextModeId: string) => {
    runtimeModeId = nextModeId;
  });
  const refetch = vi.fn().mockImplementation(options.refetchImpl ?? (async () => ({ items: [] })));
  const append = vi.fn().mockResolvedValue(undefined);
  const send = vi.fn().mockResolvedValue(undefined);

  const handle = {
    current: () => ({
      id: options.agentId,
      provider,
      runtimeInfo: {
        provider,
        model: runtimeModel,
        ...(runtimeModeId !== undefined ? { modeId: runtimeModeId } : {}),
      },
      metadata: extraMetadata,
    }),
    setModel,
    setMode,
    setMetadata,
    send,
    timeline: {
      refetch,
      append,
    },
  };

  return {
    handle,
    context: {
      paseo: {
        agents: {
          ref: vi.fn().mockReturnValue(handle),
        },
      },
    },
    agentArg: {
      id: options.agentId,
      provider,
      cwd: options.cwd,
      metadata: extraMetadata,
    },
    getHarnessMetadata: () => liveHarnessMetadata,
    getRuntimeModel: () => runtimeModel,
    getRuntimeModeId: () => runtimeModeId,
  };
}
