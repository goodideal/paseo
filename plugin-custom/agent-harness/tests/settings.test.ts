import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_PHASE_RULES,
  DEFAULT_DOC_WHITELIST_PATTERN,
  LEGACY_V13_ARCHITECT_PRIMARY_SKILLS,
  LEGACY_V13_DESIGN_PHASE_RULE,
  LEGACY_V13_DOC_WHITELIST_PATTERN,
  LEGACY_V13_PM_PRIMARY_SKILLS,
  LEGACY_V16_EXEC_PHASE_RULE,
} from "../shared/presets.js";
import {
  agentHarnessSettings,
  DEFAULT_AGENT_HARNESS_SETTINGS,
  SETTINGS_SCHEMA_VERSION,
} from "../shared/settings.js";

describe("settings schema v13-v15 migration", () => {
  it("exports SETTINGS_SCHEMA_VERSION === 17 with v2 zero-latency, diagram-design, claude-mem-free, opt-in bypass, and two-stage exec rule defaults", () => {
    expect(SETTINGS_SCHEMA_VERSION).toBe(17);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules.exec).not.toContain("NEVER full suite");
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules.exec).toContain("AGENTS.md");
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerEnabled).toBe(false);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.autoStepUpPlanOnDiscussion).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.immediateSwitchOnManualTier).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.providerModes.antigravity).toEqual({
      supportsNativePlanMode: true,
      resumeExecutionModeId: "full-access",
    });

    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain(`SETTINGS_SCHEMA_VERSION = ${SETTINGS_SCHEMA_VERSION}`);
    expect(readme).toContain(`-> v${SETTINGS_SCHEMA_VERSION}`);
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

  it("strips retired claude-mem from built-in specialists while preserving custom MCPs and custom specialists in v14 -> v15 migration", () => {
    const baseCustomSpec = DEFAULT_AGENT_HARNESS_SETTINGS.specialists[0]!;
    const v14Specialists = [
      ...DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((spec) => {
        if (spec.id === "architect") {
          return Object.assign({}, spec, {
            allowedMcpServers: ["serena", "claude-mem", "custom-mcp"],
          });
        }
        if (spec.id === "scout") {
          return Object.assign({}, spec, {
            allowedMcpServers: ["claude-mem"],
          });
        }
        if (spec.id === "ui") {
          return Object.assign({}, spec, {
            allowedMcpServers: ["playwright", "Claude-Mem", "serena"],
          });
        }
        return spec;
      }),
      Object.assign({}, baseCustomSpec, {
        id: "custom-legacy-mem",
        name: "Custom Legacy Mem",
        builtIn: false,
        allowedMcpServers: ["claude-mem", "custom-mcp"],
      }),
    ];

    const migrated = agentHarnessSettings.migrate!(
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS,
        specialists: v14Specialists,
      },
      14,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;

    expect(migrated.specialists.find((s) => s.id === "architect")?.allowedMcpServers).toEqual([
      "serena",
      "custom-mcp",
    ]);
    expect(migrated.specialists.find((s) => s.id === "scout")?.allowedMcpServers).toEqual([]);
    expect(migrated.specialists.find((s) => s.id === "ui")?.allowedMcpServers).toEqual([
      "playwright",
      "serena",
    ]);
    expect(
      migrated.specialists.find((s) => s.id === "custom-legacy-mem")?.allowedMcpServers,
    ).toEqual(["claude-mem", "custom-mcp"]);
  });

  it("populates managedProviders from providerMappings and bypassProviders during v15 -> v16 migration", () => {
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.bypassUnmappedModels).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.zeroInjectBypassedModels).toBe(false);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.autoApproveReadOnlyInNativePlan).toBe(true);

    const v15Settings: Record<string, unknown> = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      bypassProviders: ["codex", "custom-bypass"],
      providerMappings: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.providerMappings,
        codex: { ...DEFAULT_AGENT_HARNESS_SETTINGS.providerMappings.codex },
        claude: { ...DEFAULT_AGENT_HARNESS_SETTINGS.providerMappings.claude },
      },
    };
    delete v15Settings.managedProviders;
    delete v15Settings.bypassUnmappedModels;
    delete v15Settings.zeroInjectBypassedModels;
    delete v15Settings.autoApproveReadOnlyInNativePlan;

    const migrated = agentHarnessSettings.migrate!(
      v15Settings,
      15,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;

    expect(migrated.managedProviders.claude).toBe(true);
    expect(migrated.managedProviders.antigravity).toBe(true);
    expect(migrated.managedProviders.codex).toBe(false);
    expect(migrated.bypassUnmappedModels).toBe(true);
    expect(migrated.zeroInjectBypassedModels).toBe(false);
    expect(migrated.autoApproveReadOnlyInNativePlan).toBe(true);
  });

  it("migrates untouched v16 phaseRules.exec to v17 two-stage rule while preserving custom exec rules", () => {
    const v16Untouched: Record<string, unknown> = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      phaseRules: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules,
        exec: LEGACY_V16_EXEC_PHASE_RULE,
      },
    };
    const migrated = agentHarnessSettings.migrate!(
      v16Untouched,
      16,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migrated.phaseRules.exec).toBe(BUILTIN_PHASE_RULES.exec);
    expect(migrated.phaseRules.exec).not.toContain("NEVER full suite");

    const customExecRule = "- [Phase: Exec] Custom project execution rule.";
    const v16Custom: Record<string, unknown> = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      phaseRules: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules,
        exec: customExecRule,
      },
    };
    const migratedCustom = agentHarnessSettings.migrate!(
      v16Custom,
      16,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedCustom.phaseRules.exec).toBe(customExecRule);
  });
});
