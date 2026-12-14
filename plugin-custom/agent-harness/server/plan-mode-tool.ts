import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import {
  HARNESS_ENTER_PLAN_TOOL_NAME,
  HarnessEnterPlanToolInputSchema,
  type HarnessEnterPlanToolOutput,
} from "../shared/contracts.js";
import type { RuntimeActuator } from "./runtime-actuator.js";

export interface CreateHarnessEnterPlanToolDeps {
  runtimeActuator: Pick<RuntimeActuator, "applyModelInitiatedPlanSwitch">;
}

/**
 * Host tool exposed on managed interactive `exec` sessions so the model can escalate
 * to Design/Plan mode mid-conversation before editing code when design alignment is needed.
 */
export function createHarnessEnterPlanTool(
  deps: CreateHarnessEnterPlanToolDeps,
): AgentToolDefinition {
  return defineAgentTool({
    name: HARNESS_ENTER_PLAN_TOOL_NAME,
    title: "Enter Plan Mode",
    description:
      "Escalate the current Agent Harness session from execution (`standard`/`fast`) to Design/Plan mode (`plan` tier + `design` phase) BEFORE writing source code whenever the user asks to design architecture, debate trade-offs, draft specs/PRDs, or run `/grill-me`-style alignment.",
    input: HarnessEnterPlanToolInputSchema,
    async execute(input, context) {
      const result: HarnessEnterPlanToolOutput =
        await deps.runtimeActuator.applyModelInitiatedPlanSwitch({
          agentId: context.agent.id,
          reason: input.reason,
          focus: input.focus,
          paseo: context.paseo,
        });
      return {
        text: result.message,
        structuredContent: result,
      };
    },
  });
}
