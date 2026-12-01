import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import * as contracts from "../shared/contracts.js";
import * as settingsModule from "../shared/settings.js";
import * as workflowContracts from "../shared/workflow-rpc-contracts.js";
import * as workflowTypes from "../shared/workflow-types.js";

describe("standalone server entry contract registration", () => {
  const previousPaseoHome = process.env.PASEO_HOME;
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(path.join(tmpdir(), "paseo-gw-server-entry-"));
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

  it("registers every host-scoped settings definition and every *Rpc contract without registering device settings", async () => {
    const registeredSettings: Array<{ id: string; scope: string }> = [];
    const registeredRpcs = new Set<string>();

    const server = {
      registerSettings: vi.fn((definition: { id: string; scope: string }) => {
        expect(definition.scope).toBe("host");
        registeredSettings.push({ id: definition.id, scope: definition.scope });
        return {
          read: vi.fn().mockResolvedValue({
            status: "ready",
            revision: "rev-1",
            values: settingsModule.giteaSettingsDefinition.schema.parse({}),
          }),
          subscribe: vi.fn(() => () => {}),
        };
      }),
      handle: vi.fn((contract: { name: string }) => {
        registeredRpcs.add(contract.name);
      }),
      addHook: vi.fn(() => () => {}),
    } as unknown as PluginServerContext;

    const cleanup = contribute(server);
    try {
      const exportedSettings = (
        [...Object.values(contracts), ...Object.values(settingsModule)] as unknown[]
      ).filter(
        (value): value is { id: string; scope: "host" | "device" } =>
          value !== null &&
          typeof value === "object" &&
          "scope" in value &&
          "schema" in value &&
          "id" in value,
      );

      const hostSettingsIds = exportedSettings
        .filter((s) => s.scope === "host")
        .map((s) => s.id)
        .sort();
      const deviceSettingsIds = exportedSettings
        .filter((s) => s.scope === "device")
        .map((s) => s.id);

      expect(registeredSettings.map((s) => s.id).sort()).toEqual(hostSettingsIds);
      for (const deviceId of deviceSettingsIds) {
        expect(registeredSettings.some((s) => s.id === deviceId)).toBe(false);
      }

      const exportedRpcNames = [contracts, workflowContracts, workflowTypes]
        .flatMap((mod) => Object.entries(mod))
        .filter(([key, value]) => key.endsWith("Rpc") && value && typeof value === "object")
        .map(([, value]) => (value as { name: string }).name)
        .sort();

      expect(Array.from(registeredRpcs).sort()).toEqual(exportedRpcNames);
    } finally {
      if (typeof cleanup === "function") {
        await cleanup();
      }
    }
  });
});
