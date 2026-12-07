import type { PluginHookContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHookContext["paseo"];
export type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type AgentProviderNotice = NonNullable<Awaited<ReturnType<PaseoAgentHandle["setMode"]>>>;
