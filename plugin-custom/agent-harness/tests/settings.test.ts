import { describe, expect, it } from "vitest";
import {
  agentHarnessSettings,
  DEFAULT_AGENT_HARNESS_SETTINGS,
  SETTINGS_SCHEMA_VERSION,
} from "../shared/settings.js";

describe("settings schema v13 migration", () => {
  it("exports SETTINGS_SCHEMA_VERSION === 13 with v2 zero-latency defaults", () => {
    expect(SETTINGS_SCHEMA_VERSION).toBe(13);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerEnabled).toBe(false);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.autoStepUpPlanOnDiscussion).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.immediateSwitchOnManualTier).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.providerModes.antigravity).toEqual({
      supportsNativePlanMode: true,
      resumeExecutionModeId: "full-access",
    });
  });

  it("migrates v12 settings losslessly to v13 while preserving customizations and tolerating legacy router fields", () => {
    const customSpecialists = DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((spec) =>
      spec.id === "architect"
        ? { ...spec, preferredProvider: "claude", modelOverride: "custom/claude-opus" }
        : spec,
    );

    const v12Values: Record<string, unknown> = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      routerEnabled: true,
      routerEndpoint: "https://llm.example.invalid/v1/chat/completions",
      routerApiKey: "legacy-secret-key",
      routerFallbackEnabled: true,
      reviewGateMode: "strict",
      affirmativeConfirmWords: ["同意", "go ahead", "ship it"],
      providerMappings: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.providerMappings,
        codex: {
          ...DEFAULT_AGENT_HARNESS_SETTINGS.providerMappings.codex,
          plan: "gpt-5.4-custom",
        },
      },
      providerThinkingMappings: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.providerThinkingMappings,
        antigravity: {
          ...DEFAULT_AGENT_HARNESS_SETTINGS.providerThinkingMappings.antigravity,
          standard: "xhigh",
        },
      },
      providerModes: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.providerModes,
        antigravity: {
          supportsNativePlanMode: false,
          resumeExecutionModeId: "full-access",
        },
      },
      specialists: customSpecialists,
      unknownFutureOrLegacyExtraField: "should-not-crash",
    };

    const migrated = agentHarnessSettings.migrate!(
      v12Values,
      12,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;

    expect(migrated.routerEnabled).toBe(false);
    expect(migrated.routerFallbackEnabled).toBe(false);
    expect(migrated.autoStepUpPlanOnDiscussion).toBe(true);
    expect(migrated.immediateSwitchOnManualTier).toBe(true);
    expect(migrated.reviewGateMode).toBe("strict");
    expect(migrated.affirmativeConfirmWords).toEqual(["同意", "go ahead", "ship it"]);
    expect(migrated.providerMappings.codex.plan).toBe("gpt-5.4-custom");
    expect(migrated.providerThinkingMappings.antigravity.standard).toBe("xhigh");
    expect(migrated.providerModes.antigravity).toEqual({
      supportsNativePlanMode: true,
      resumeExecutionModeId: "full-access",
    });

    const architect = migrated.specialists.find((spec) => spec.id === "architect");
    expect(architect?.preferredProvider).toBe("claude");
    expect(architect?.modelOverride).toBe("custom/claude-opus");
  });

  it("preserves explicit custom antigravity resumeExecutionModeId during v12 -> v13 migration", () => {
    const v12CustomMode: Record<string, unknown> = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      providerModes: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.providerModes,
        antigravity: {
          supportsNativePlanMode: false,
          resumeExecutionModeId: "custom-exec-mode",
        },
      },
    };

    const migrated = agentHarnessSettings.migrate!(
      v12CustomMode,
      12,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migrated.providerModes.antigravity).toEqual({
      supportsNativePlanMode: false,
      resumeExecutionModeId: "custom-exec-mode",
    });
  });

  it("respects explicit false values when re-migrating partial v13 objects", () => {
    const partial: Record<string, unknown> = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      autoStepUpPlanOnDiscussion: false,
      immediateSwitchOnManualTier: false,
    };

    const migrated = agentHarnessSettings.migrate!(
      partial,
      12,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migrated.autoStepUpPlanOnDiscussion).toBe(false);
    expect(migrated.immediateSwitchOnManualTier).toBe(false);
  });
});
