import type { PluginClientContext, PluginComposer } from "@getpaseo/plugin/client";

export type PaseoClientApi = PluginClientContext["paseo"];
export type PaseoClientAgentHandle = ReturnType<PaseoClientApi["agents"]["ref"]>;
export type ModelSwitcherComposer = Pick<PluginComposer, "setModel">;

export type ExtendedClientAgentHandle = PaseoClientAgentHandle & {
  setModel?: (modelId: string | null) => Promise<void>;
};

export type ModelSwitchResult = "switched" | "unsupported";

export async function switchAgentModel(options: {
  agentId: string;
  paseo: PaseoClientApi;
  composer?: ModelSwitcherComposer | null;
  modelId: string;
}): Promise<ModelSwitchResult> {
  const { agentId, paseo, composer, modelId } = options;

  // Prefer standard Paseo's composer.setModel when available, and fall back to
  // the custom-features agent handle extension when running without a composer.
  if (typeof composer?.setModel === "function") {
    await composer.setModel(modelId);
    return "switched";
  }

  const handle = paseo.agents?.ref?.(agentId) as ExtendedClientAgentHandle | undefined;
  if (typeof handle?.setModel === "function") {
    await handle.setModel(modelId);
    return "switched";
  }

  return "unsupported";
}
