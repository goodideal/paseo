import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { WorkspaceLabelColor } from "../shared/contracts.js";

export type PaseoServerApi = PluginHookContext["paseo"];
export type PaseoWorkspaceHandle = ReturnType<PaseoServerApi["workspaces"]["ref"]>;

export type ExtendedWorkspaceHandle = PaseoWorkspaceHandle & {
  setLabel(
    name: string,
    options: { assigned: boolean; color?: WorkspaceLabelColor },
  ): Promise<{ labels: string[] }>;
};

/**
 * Assigns or unassigns a workspace label. On custom Paseo hosts that support the
 * `color` option on `setLabel`, the configured color is passed through; standard
 * Paseo hosts ignore the extra property and apply the host's default label color.
 */
export async function setWorkspaceLabelWithColor(
  handle: Pick<PaseoWorkspaceHandle, "setLabel">,
  name: string,
  options: { assigned: boolean; color?: WorkspaceLabelColor },
): Promise<{ labels: string[] }> {
  if (options.assigned && options.color) {
    return (handle as Pick<ExtendedWorkspaceHandle, "setLabel">).setLabel(name, {
      assigned: true,
      color: options.color,
    });
  }
  return handle.setLabel(name, { assigned: options.assigned });
}
