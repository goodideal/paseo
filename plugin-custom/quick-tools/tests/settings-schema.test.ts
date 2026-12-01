import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contracts from "../shared/contracts.js";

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
        getter?: () => unknown;
      };
    }
  ).def;
  if (!def) return;

  expect(def.type, `${label} must not use transform/pipe/catch`).not.toBe("catch");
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
    const parsed = contracts.quickPromptsSettings.schema.parse({
      aiSuggestions: "not-a-boolean",
      autoLabelWorkspaces: false,
      localLabelColor: "future-color",
      worktreeLabelColor: "amber",
    });

    expect(parsed).toEqual({
      aiSuggestions: true,
      autoLabelWorkspaces: false,
      localLabelColor: contracts.DEFAULT_LOCAL_LABEL_COLOR,
      worktreeLabelColor: "amber",
    });
  });

  it("serializes persisted settings schema cleanly with z.toJSONSchema()", () => {
    const jsonSchema = z.toJSONSchema(contracts.quickPromptsSettings.schema);
    expect(jsonSchema).toMatchObject({
      type: "object",
      properties: {
        aiSuggestions: { type: "boolean", default: true },
        autoLabelWorkspaces: { type: "boolean", default: true },
        localLabelColor: { type: "string", default: contracts.DEFAULT_LOCAL_LABEL_COLOR },
        worktreeLabelColor: { type: "string", default: contracts.DEFAULT_WORKTREE_LABEL_COLOR },
      },
    });
  });

  it("keeps all RPC input/output contracts pure without .catch(), .transform(), or .preprocess()", () => {
    const rpcEntries = Object.entries(contracts).filter(
      ([key, value]) => key.endsWith("Rpc") && value && typeof value === "object",
    );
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
