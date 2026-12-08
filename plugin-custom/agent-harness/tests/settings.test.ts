import { describe, expect, it } from "vitest";
import {
  BUILTIN_PHASE_RULES,
  DEFAULT_DOC_WHITELIST_PATTERN,
  LEGACY_V13_ARCHITECT_PRIMARY_SKILLS,
  LEGACY_V13_DESIGN_PHASE_RULE,
  LEGACY_V13_DOC_WHITELIST_PATTERN,
  LEGACY_V13_PM_PRIMARY_SKILLS,
} from "../shared/presets.js";
import {
  agentHarnessSettings,
  DEFAULT_AGENT_HARNESS_SETTINGS,
  SETTINGS_SCHEMA_VERSION,
} from "../shared/settings.js";

describe("settings schema v13-v14 migration", () => {
  it("exports SETTINGS_SCHEMA_VERSION === 14 with v2 zero-latency and diagram-design defaults", () => {
    expect(SETTINGS_SCHEMA_VERSION).toBe(14);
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

  it("migrates untouched v13 pm/architect skills, docWhitelistPattern, and design rule to v14 while preserving customizations", () => {
    const overrideSkills = (overrides: Record<string, readonly string[]>) =>
      DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((spec) => {
        const skills = overrides[spec.id];
        return skills ? Object.assign({}, spec, { primarySkills: [...skills] }) : spec;
      });

    const v13Untouched: Record<string, unknown> = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      docWhitelistPattern: LEGACY_V13_DOC_WHITELIST_PATTERN,
      phaseRules: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules,
        design: LEGACY_V13_DESIGN_PHASE_RULE,
      },
      specialists: overrideSkills({
        pm: LEGACY_V13_PM_PRIMARY_SKILLS,
        architect: LEGACY_V13_ARCHITECT_PRIMARY_SKILLS,
      }),
    };

    const migrated = agentHarnessSettings.migrate!(
      v13Untouched,
      13,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migrated.specialists.find((s) => s.id === "pm")?.primarySkills).toEqual([
      "grilling",
      "deliver-prd",
      "diagram-design",
    ]);
    expect(migrated.specialists.find((s) => s.id === "architect")?.primarySkills).toEqual([
      "codebase-design",
      "domain-modeling",
      "diagram-design",
    ]);
    expect(migrated.docWhitelistPattern).toBe(DEFAULT_DOC_WHITELIST_PATTERN);
    expect(migrated.phaseRules.design).toBe(BUILTIN_PHASE_RULES.design);

    const customDocPattern = "\\.(?:md|txt)$";
    const customDesignRule = "- [Phase: Design] Custom user design rule.";
    const v13Custom: Record<string, unknown> = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      docWhitelistPattern: customDocPattern,
      phaseRules: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules,
        design: customDesignRule,
      },
      specialists: overrideSkills({
        pm: ["grilling", "custom-pm-skill"],
        architect: ["codebase-design", "custom-arch-skill"],
      }),
    };

    const migratedCustom = agentHarnessSettings.migrate!(
      v13Custom,
      13,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedCustom.specialists.find((s) => s.id === "pm")?.primarySkills).toEqual([
      "grilling",
      "custom-pm-skill",
    ]);
    expect(migratedCustom.specialists.find((s) => s.id === "architect")?.primarySkills).toEqual([
      "codebase-design",
      "custom-arch-skill",
    ]);
    expect(migratedCustom.docWhitelistPattern).toBe(customDocPattern);
    expect(migratedCustom.phaseRules.design).toBe(customDesignRule);
  });
});
