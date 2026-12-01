import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contracts from "../shared/contracts.js";
import { giteaSettingsDefinition } from "../shared/settings.js";
import * as workflowContracts from "../shared/workflow-rpc-contracts.js";
import * as workflowTypes from "../shared/workflow-types.js";

function assertNoTransformOrCatch(
  schema: unknown,
  label: string,
  visited = new Set<unknown>(),
): void {
  if (!schema || typeof schema !== "object" || visited.has(schema)) return;
  visited.add(schema);

  const def = (
    schema as {
      def?: {
        type?: string;
        innerType?: unknown;
        shape?: Record<string, unknown>;
        element?: unknown;
        options?: unknown[];
      };
    }
  ).def;
  if (!def) return;

  expect(def.type, `${label} must not use catch`).not.toBe("catch");
  expect(def.type, `${label} must not use transform`).not.toBe("transform");
  expect(def.type, `${label} must not use pipe/preprocess`).not.toBe("pipe");

  if (def.innerType) assertNoTransformOrCatch(def.innerType, label, visited);
  if (def.element) assertNoTransformOrCatch(def.element, label, visited);
  if (def.shape) {
    for (const [k, v] of Object.entries(def.shape)) {
      assertNoTransformOrCatch(v, `${label}.${k}`, visited);
    }
  }
  if (Array.isArray(def.options)) {
    for (const opt of def.options) {
      assertNoTransformOrCatch(opt, label, visited);
    }
  }
}

describe("settings schema evolution & pure RPC contracts", () => {
  it("falls back per-field to defaults when persisted settings contain unknown or invalid values", () => {
    const parsed = giteaSettingsDefinition.schema.parse({
      enabled: "not-a-boolean",
      pollIntervalSeconds: 5,
      harnessMode: "future_harness_mode",
      workflowPolicy: "future_policy",
      defaultBaseBranch: "",
      projects: {
        "proj-good": {
          enabled: true,
          readyLabel: "bot-ready",
          workflowPolicyOverride: "unknown_override",
        },
      },
    });

    expect(parsed.enabled).toBe(false);
    expect(parsed.pollIntervalSeconds).toBe(60);
    expect(parsed.harnessMode).toBe("auto");
    expect(parsed.workflowPolicy).toBe("direct_pr");
    expect(parsed.defaultBaseBranch).toBeUndefined();
    expect(parsed.projects["proj-good"]).toMatchObject({
      enabled: true,
      readyLabel: "bot-ready",
      workflowPolicyOverride: undefined,
    });
  });

  it("serializes persisted settings schema cleanly with z.toJSONSchema()", () => {
    const jsonSchema = z.toJSONSchema(giteaSettingsDefinition.schema);
    expect(jsonSchema).toMatchObject({
      type: "object",
      properties: {
        enabled: { type: "boolean", default: false },
        pollIntervalSeconds: { type: "integer", default: 60 },
        workflowPolicy: { type: "string", default: "direct_pr" },
        harnessMode: { type: "string", default: "auto" },
      },
    });
  });

  it("keeps all RPC input/output contracts pure without .catch(), .transform(), or .preprocess()", () => {
    const rpcEntries = [contracts, workflowContracts, workflowTypes]
      .flatMap((mod) => Object.entries(mod))
      .filter(([key, value]) => key.endsWith("Rpc") && value && typeof value === "object");

    expect(rpcEntries.length).toBeGreaterThan(0);

    for (const [name, rpc] of rpcEntries) {
      const contract = rpc as { input: z.ZodType; output: z.ZodType };
      assertNoTransformOrCatch(contract.input, `${name}.input`);
      assertNoTransformOrCatch(contract.output, `${name}.output`);
      expect(() => z.toJSONSchema(contract.input)).not.toThrow();
      expect(() => z.toJSONSchema(contract.output)).not.toThrow();
    }
  });
});
