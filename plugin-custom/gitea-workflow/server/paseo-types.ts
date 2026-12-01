import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHandlerContext["paseo"];
export type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
export type PaseoWorkspaceActions = PaseoApi["workspaces"];
export type PaseoWorkspaceHandle = ReturnType<PaseoWorkspaceActions["ref"]>;
