import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkspaceAgentTeam } from "../server/agent-team-loader.js";
import {
  buildSystemPromptBanner,
  findSpecialist,
  inferTierFromModel,
  isFederatedLocalProvider,
  isModelCompatibleWithProvider,
  normalizePrimarySkills,
  normalizeTierAlias,
  resolveEffectiveHarnessConfig,
  resolveResumeExecutionMode,
  resolveSessionMcpServers,
  resolveSpecialistEnvironment,
  resolveTargetAgentAndModel,
  resolveTargetModelForTier,
  resolveTierTarget,
  stripHarnessBannerFromSystemPrompt,
} from "../shared/config-resolver.js";
import { DEFAULT_AGENT_HARNESS_SETTINGS, agentHarnessSettings } from "../shared/settings.js";
import type {
  HarnessPhase,
  HostProviderRuntimeInfo,
  RepoHarnessOverride,
} from "../shared/types.js";
import {
  areManifestsEqual,
  computeMissingRecommendedDeps,
  createManifestFromPreset,
  normalizeEditableManifest,
  toggleCapabilityWithAutoDeps,
  toggleGuardItem,
  toggleMcpWithAutoDeps,
  toggleRoleWithAutoDeps,
  toggleTargetItem,
  type AgentTeamCatalogData,
  type AgentTeamPresetData,
} from "../shared/team-editor-utils.js";

describe("Agent Harness Config Resolver & Settings v2", () => {
  it("DEFAULT_AGENT_HARNESS_SETTINGS has all 9 builtin specialists, 5 tiers, and Semantic Router defaults", () => {
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.specialists.length).toBe(9);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.tiers.length).toBe(5);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.tiers.map((t) => t.id)).toEqual([
      "fast",
      "standard",
      "plan",
      "review",
      "max",
    ]);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.enabled).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.profilesDir).toBe("~/.agents/profiles");
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.autoSyncDiskProfiles).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerEnabled).toBe(false);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.autoStepUpPlanOnDiscussion).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.immediateSwitchOnManualTier).toBe(true);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerEndpoint).toBe(
      "https://llm.ezcloud.cc/v1/chat/completions",
    );
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerApiKey).toBe("");
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerModel).toBe("gemini-lite");
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerEffort).toBe("low");
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerTimeoutMs).toBe(6000);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.routerConfidenceThreshold).toBe(0.75);
    expect(DEFAULT_AGENT_HARNESS_SETTINGS.enforceSessionMcpFiltering).toBe(false);
    for (const s of DEFAULT_AGENT_HARNESS_SETTINGS.specialists) {
      expect(s.preferredProvider).toBe("");
      expect(s.matchPatterns).toEqual([]);
      if (s.id === "pm" || s.id === "architect") {
        expect(s.primarySkills[2]).toBe("diagram-design");
        expect(s.primarySkills.length).toBe(3);
      } else {
        expect(s.primarySkills.length).toBeLessThanOrEqual(2);
      }
    }
  });

  it("migrates v1 settings cleanly to latest schema", () => {
    const v1Values = {
      enabled: true,
      overrideIfDefaultOnly: false,
      debugLogs: true,
      llmFallbackEnabled: true,
      llmFallbackEndpoint: "https://api.myllm.com/v1",
      llmFallbackApiKey: "sk-secret-123",
      llmFallbackModel: "lite-custom",
      llmFallbackTimeoutMs: 600,
      phaseLifecycleEnabled: true,
      planTurnSoftLimit: 5,
      autoDowngradePlanOnExec: true,
      enforceNativePlanMode: true,
      emitTimelineTransitions: true,
    };

    const migrate = agentHarnessSettings.migrate!;
    const migrated = migrate(v1Values, 1) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;

    expect(migrated.overrideIfDefaultOnly).toBe(false);
    expect(migrated.debugLogs).toBe(true);
    expect(migrated.planTurnSoftLimit).toBe(5);
    expect(migrated.routerEnabled).toBe(false);
    // Schema defaults populated
    expect(migrated.specialists.length).toBe(9);
    expect(migrated.tiers.length).toBe(5);
    expect(migrated.autoSyncDiskProfiles).toBe(true);
  });

  it("merges repo-level overrides safely", () => {
    const repoOverride: RepoHarnessOverride = {
      defaultFallbackRole: "architect",
      extraDocsFocus: ["docs/special-project-guidelines.md"],
      extraQualityGates: ["strict-audit"],
      specialistOverrides: {
        backend: {
          modelOverride: "custom/fast-backend",
          docsFocus: ["docs/db-schema.md"],
        },
      },
    };

    const effective = resolveEffectiveHarnessConfig(
      DEFAULT_AGENT_HARNESS_SETTINGS,
      repoOverride,
      "/my/repo",
    );

    expect(effective.defaultFallbackRole).toBe("architect");
    expect(effective.repoOverrideLoaded).toBe(true);
    expect(effective.repoRoot).toBe("/my/repo");

    const backend = findSpecialist(effective, "backend");
    expect(backend).toBeDefined();
    expect(backend?.modelOverride).toBe("custom/fast-backend");
    expect(backend?.docsFocus).toContain("docs/db-schema.md");
    expect(backend?.docsFocus).toContain("docs/special-project-guidelines.md");
    expect(backend?.qualityGates).toContain("strict-audit");
    // Security: builtIn cannot be tampered with by repo override
    expect(backend?.builtIn).toBe(true);
  });

  it("findSpecialist matches by ID and aliases", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    expect(findSpecialist(config, "ui")?.id).toBe("ui");
    expect(findSpecialist(config, "frontend")?.id).toBe("ui");
    expect(findSpecialist(config, "ui-specialist")?.id).toBe("ui");
    expect(findSpecialist(config, "lead")?.id).toBe("orchestrator");
    expect(findSpecialist(config, "non_existent")).toBeUndefined();
  });

  it("resolveTargetModelForTier respects provider mappings and modelOverride", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    expect(resolveTargetModelForTier(config, "opencode", "deep")).toBe("custom/pro");
    expect(resolveTargetModelForTier(config, "opencode", "plan")).toBe("custom/pro");
    expect(resolveTargetModelForTier(config, "opencode", "max")).toBe("custom/plan");
    expect(resolveTargetModelForTier(config, "claude", "standard")).toBe("flash");
    expect(resolveTargetModelForTier(config, "claude", "flash")).toBe("flash");
    expect(resolveTargetModelForTier(config, "pi", "review")).toBe("headroom/pro");
    expect(resolveTargetModelForTier(config, "pi", "fast")).toBe("headroom/lite");
  });

  it("normalizes legacy tier aliases and resolves v9 target models and thinking with fallback chains", () => {
    expect(normalizeTierAlias("lite")).toBe("fast");
    expect(normalizeTierAlias("flash")).toBe("standard");
    expect(normalizeTierAlias("plan")).toBe("plan");
    expect(normalizeTierAlias("review")).toBe("review");
    expect(normalizeTierAlias("deep")).toBe("plan");
    expect(normalizeTierAlias("deep", "review")).toBe("review");
    expect(normalizeTierAlias("max")).toBe("max");
    expect(normalizeTierAlias("custom-tier")).toBe("custom-tier");

    const effective = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    expect(resolveTierTarget(effective, "antigravity", "fast")).toEqual({
      canonicalTier: "fast",
      model: "gemini-4-hydrogen",
      thinkingOptionId: "medium",
    });
    expect(resolveTierTarget(effective, "antigravity", "standard")).toEqual({
      canonicalTier: "standard",
      model: "gemini-4-hydrogen",
      thinkingOptionId: "high",
    });
    expect(resolveTierTarget(effective, "antigravity", "plan")).toEqual({
      canonicalTier: "plan",
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
    });
    expect(resolveTierTarget(effective, "antigravity", "review")).toEqual({
      canonicalTier: "review",
      model: "gemini-4-neon",
      thinkingOptionId: "high",
    });
    expect(resolveTierTarget(effective, "antigravity", "deep")).toEqual({
      canonicalTier: "plan",
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
    });
    expect(resolveTierTarget(effective, "antigravity", "max")).toEqual({
      canonicalTier: "max",
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
    });

    // Custom 3-model provider omitting max falls back to plan/deep model + xhigh thinking
    const customTarget = resolveTierTarget(
      {
        providerMappings: {
          mycustom: { fast: "small", standard: "medium", deep: "large" },
        },
        providerThinkingMappings: {
          mycustom: { fast: "low", standard: "medium", deep: "high" },
        },
      },
      "mycustom",
      "max",
    );
    expect(customTarget).toEqual({
      canonicalTier: "max",
      model: "large",
      thinkingOptionId: "xhigh",
    });
  });

  it("resolveResumeExecutionMode resolves correct modes for claude, opencode, and antigravity", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    expect(resolveResumeExecutionMode(config, "claude", null)).toBe("acceptEdits");
    expect(resolveResumeExecutionMode(config, "opencode", null)).toBe("build");
    expect(resolveResumeExecutionMode(config, "antigravity", null)).toBe("full-access");
    expect(resolveResumeExecutionMode(config, "claude", "custom-mode")).toBe("custom-mode");
  });

  it("buildSystemPromptBanner produces concise bullets, caps required skill reads at 2, and honors includeHandoffToolHint", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const specialist = findSpecialist(config, "ui")!;
    const banner = buildSystemPromptBanner({
      config,
      specialist,
      tier: "standard",
      targetModel: "flash",
      roleMatchedRule: "semantic_router:ui",
      homeDir: "/tmp/mock-home",
      includeHandoffToolHint: true,
    });

    expect(banner).toContain("[Capability Harness Active Profile]");
    expect(banner).toContain("- Role: ui (rule: semantic_router:ui)");
    expect(banner).toContain("- Focus Documents: docs/design.md");
    expect(banner).toContain("- Primary Skills: ui-ux-pro-max, unslop");
    expect(banner).toContain("- Workspace Boundary Guardrail (CRITICAL):");
    expect(banner).toContain("Mandatory Skill Activation");
    expect(banner).toContain("- Review Gate Mode: risk-based (source: global)");
    expect(banner).not.toContain("NEVER full suite");

    // In design phase, includeHandoffToolHint controls harness_handoff instructions
    const designBanner = buildSystemPromptBanner({
      config,
      specialist,
      tier: "plan",
      phase: "design",
      targetModel: "pro",
      roleMatchedRule: "label:role",
      homeDir: "/tmp/mock-home",
      provider: "claude",
      includeHandoffToolHint: true,
    });
    expect(designBanner).toContain("harness_handoff");

    // When includeHandoffToolHint=false, omit harness_handoff instructions
    const leafNoToolBanner = buildSystemPromptBanner({
      config,
      specialist: {
        ...specialist,
        primarySkills: ["ui-ux-pro-max", "unslop", "visual-verdict", "extra-skill"],
      },
      tier: "plan",
      phase: "design",
      targetModel: "pro",
      roleMatchedRule: "label:role",
      homeDir: "/tmp/mock-home",
      provider: "claude",
      includeHandoffToolHint: false,
    });
    expect(leafNoToolBanner).not.toContain("harness_handoff");
    expect(leafNoToolBanner).toContain("ui-ux-pro-max/SKILL.md");
    expect(leafNoToolBanner).toContain("unslop/SKILL.md");
    expect(leafNoToolBanner).not.toContain("visual-verdict/SKILL.md");
    expect(leafNoToolBanner).toContain("optional on-demand");

    // docExists filters out missing documents and omits Focus Documents line when empty
    const filteredDocsBanner = buildSystemPromptBanner({
      config,
      specialist,
      tier: "standard",
      targetModel: "flash",
      roleMatchedRule: "semantic_router:ui",
      homeDir: "/tmp/mock-home",
      docExists: (docPath) => docPath === "docs/design.md",
    });
    expect(filteredDocsBanner).toContain("- Focus Documents: docs/design.md");
    expect(filteredDocsBanner).not.toContain("docs/unistyles.md");

    const noDocsBanner = buildSystemPromptBanner({
      config,
      specialist,
      tier: "standard",
      targetModel: "flash",
      roleMatchedRule: "semantic_router:ui",
      homeDir: "/tmp/mock-home",
      docExists: () => false,
    });
    expect(noDocsBanner).not.toContain("Focus Documents:");
  });

  it("places diagram-design in the 3rd optional on-demand slot for pm/architect banners and inherits into workspace agent-team roles", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    for (const roleId of ["pm", "architect"] as const) {
      const specialist = findSpecialist(config, roleId)!;
      expect(specialist.primarySkills).toContain("diagram-design");
      expect(specialist.primarySkills.indexOf("diagram-design")).toBe(2);

      for (const provider of ["antigravity", "claude"] as const) {
        const banner = buildSystemPromptBanner({
          config,
          specialist,
          tier: "plan",
          phase: "design",
          targetModel: provider === "antigravity" ? "gemini-4-neon" : "pro",
          roleMatchedRule: `label:${roleId}`,
          homeDir: "/tmp/mock-home",
          provider,
          includeHandoffToolHint: true,
        });
        expect(banner).toContain("diagram-design");
        expect(banner).not.toContain("diagram-design/SKILL.md");
        expect(banner).toContain("optional on-demand: `diagram-design`");
      }
    }

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "harness-diagram-team-"));
    try {
      const mockHome = path.join(tmpBase, "home");
      const repoDir = path.join(tmpBase, "repo");
      fs.mkdirSync(path.join(repoDir, ".agents"), { recursive: true });
      fs.mkdirSync(mockHome, { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, ".agents", "agent-team.json"),
        JSON.stringify({
          schema_version: "1.0.0",
          project_slug: "diagram-team-demo",
          preset: "fullstack-monorepo",
          roles: ["fe-pm", "fe-architect", "be-architect"],
        }),
      );

      const loaded = loadWorkspaceAgentTeam(repoDir, mockHome);
      expect(loaded).not.toBeNull();
      const byId = new Map(loaded!.specialists.map((s) => [s.id, s]));
      expect(byId.get("fe-pm")?.primarySkills).toContain("diagram-design");
      expect(byId.get("fe-pm")?.primarySkills.indexOf("diagram-design")).toBe(2);
      expect(byId.get("fe-architect")?.primarySkills).toContain("diagram-design");
      expect(byId.get("fe-architect")?.primarySkills.indexOf("diagram-design")).toBe(2);
      expect(byId.get("be-architect")?.primarySkills).toContain("diagram-design");
      expect(byId.get("be-architect")?.primarySkills.indexOf("diagram-design")).toBe(2);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("stripHarnessBannerFromSystemPrompt cleanly strips legacy persisted harness banners while keeping base prompt", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const banner = buildSystemPromptBanner({
      config,
      specialist: findSpecialist(config, "backend")!,
      tier: "standard",
      targetModel: "flash",
      roleMatchedRule: "label:role",
      homeDir: "/tmp/mock-home",
      provider: "claude",
    });

    expect(stripHarnessBannerFromSystemPrompt(banner)).toBeUndefined();
    expect(stripHarnessBannerFromSystemPrompt(`Base prompt rules.\n\n${banner}`)).toBe(
      "Base prompt rules.",
    );
    expect(
      stripHarnessBannerFromSystemPrompt(`Base prompt.\n\n${banner}\n\nTrailing instruction.`),
    ).toBe("Base prompt.\n\nTrailing instruction.");
    expect(stripHarnessBannerFromSystemPrompt("Plain user prompt")).toBe("Plain user prompt");
  });

  it("resolveSessionMcpServers preserves existing servers non-destructively and injects missing catalog servers", () => {
    const baseSettings = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      enforceSessionMcpFiltering: true, // even if an old flag was set, v9 never destructively removes MCPs
      mcpServerCatalog: {
        "custom-db": {
          type: "stdio" as const,
          command: "custom-db-mcp",
          args: [],
          env: {},
          alwaysLoad: false,
        },
      },
      specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) =>
        s.id === "ui"
          ? {
              ...s,
              excludedMcpServers: ["dbx", "terminal-worker-heavy"],
              injectedMcpServers: ["custom-db"],
            }
          : s,
      ),
    };

    const config = resolveEffectiveHarnessConfig(baseSettings);
    const ui = findSpecialist(config, "ui")!;

    const incomingServers = {
      serena: { type: "stdio" as const, command: "serena" },
      dbx: { type: "stdio" as const, command: "dbx" },
      playwright: { type: "stdio" as const, command: "playwright" },
      paseo: { type: "http" as const, url: "http://127.0.0.1:6767/mcp/agents" },
    };

    const resolved = resolveSessionMcpServers({
      config,
      specialist: ui,
      existingMcpServers: incomingServers,
    });

    // Non-destructive: all incoming MCP servers preserved
    expect(resolved.dbx).toBeDefined();
    expect(resolved.serena).toBeDefined();
    expect(resolved.playwright).toBeDefined();
    expect(resolved.paseo).toBeDefined();
    // custom-db injected additively from catalog
    expect(resolved["custom-db"]).toMatchObject({ type: "stdio", command: "custom-db-mcp" });
  });

  it("resolveSpecialistEnvironment populates role, profile, lazy-tool slice and skills root", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const specialist = findSpecialist(config, "backend")!;

    const env = resolveSpecialistEnvironment({
      config,
      specialist,
      existingEnv: { EXISTING_KEY: "1" },
      homeDir: "/Users/testuser",
    });

    expect(env.EXISTING_KEY).toBe("1");
    expect(env.PASEO_HARNESS_ROLE).toBe("backend");
    expect(env.PASEO_HARNESS_PROFILE).toBe(
      "/Users/testuser/.agents/profiles/backend-specialist.json",
    );
    expect(env.LAZY_TOOL_CONFIG).toBe("/Users/testuser/.config/lazy-tool/profiles/backend.yaml");
    expect(env.PASEO_HARNESS_SKILLS_ROOT).toBe("/Users/jerry/.agents/skills");
  });

  it("migrates v2 settings cleanly to v3 (model-level antigravity bypass and specialist fixes)", () => {
    const v2Values = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      bypassProviders: ["antigravity", "custom-bypass"],
      bypassModels: undefined,
      llmFallbackEnabled: true,
      llmFallbackEndpoint: "",
      providerMappings: {
        claude: { plan: "plan", review: "review", flash: "flash" },
      },
      providerModes: {
        claude: { supportsNativePlanMode: true, resumeExecutionModeId: "acceptEdits" },
      },
      specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) => {
        if (s.id === "general") {
          return {
            ...s,
            profileFilename: "architect.json",
            mandatorySkillActivation: true,
            ssotOutputTarget: "openspec/changes/<change-name>/design.md",
          };
        }
        if (s.id === "pm" || s.id === "architect") {
          return { ...s, defaultModeId: "plan" };
        }
        if (s.id === "orchestrator") {
          return {
            ...s,
            rolePromptTemplate:
              "Spawn via paseo run --provider claude --mode bypassPermissions --label role=architect",
          };
        }
        return s;
      }),
    };

    const migrate = agentHarnessSettings.migrate!;
    const migrated = migrate(v2Values, 2) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;

    expect(migrated.bypassProviders).toEqual(["custom-bypass"]);
    expect(migrated.bypassModels).toEqual(["^gemini-pro-orchestrator"]);
    expect(migrated.providerMappings.antigravity).toEqual({
      fast: "gemini-4-hydrogen",
      standard: "gemini-4-hydrogen",
      plan: "gemini-4-neon",
      review: "gemini-4-neon",
      deep: "gemini-4-neon",
      max: "gemini-4-neon",
    });
    expect(migrated.providerThinkingMappings.antigravity).toEqual({
      fast: "medium",
      standard: "high",
      plan: "xhigh",
      review: "high",
      deep: "xhigh",
      max: "xhigh",
    });
    expect(migrated.providerModes.antigravity).toEqual({
      supportsNativePlanMode: true,
      resumeExecutionModeId: "full-access",
    });
    expect(migrated.llmFallbackEnabled).toBe(false);

    const general = migrated.specialists.find((s) => s.id === "general")!;
    expect(general.profileFilename).toBe("general.json");
    expect(general.mandatorySkillActivation).toBe(false);
    expect(general.ssotOutputTarget).toBe("");

    const pm = migrated.specialists.find((s) => s.id === "pm")!;
    const architect = migrated.specialists.find((s) => s.id === "architect")!;
    expect(pm.defaultModeId).toBe("");
    expect(architect.defaultModeId).toBe("");

    const orchestrator = migrated.specialists.find((s) => s.id === "orchestrator")!;
    expect(orchestrator.rolePromptTemplate).not.toContain("--provider claude");
    expect(orchestrator.preferredTier).toBe("fast");
  });

  it("migrates v4 settings cleanly to latest schema while preserving user-customized mappings and custom tiers", () => {
    const customTier = {
      id: "ultra",
      name: "Ultra Custom",
      icon: "Flame",
      defaultPhase: "exec",
      description: "Custom user tier",
    };
    const v4Values = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      defaultFallbackTier: "flash",
      tiers: [
        { id: "plan", name: "Plan", icon: "Compass", defaultPhase: "design", description: "old" },
        { id: "flash", name: "Flash", icon: "Zap", defaultPhase: "exec", description: "old" },
        {
          id: "review",
          name: "Review",
          icon: "ShieldCheck",
          defaultPhase: "review",
          description: "old",
        },
        customTier,
      ],
      providerMappings: {
        // User customized claude.flash; untouched codex upgrades to v9 defaults
        claude: {
          plan: "claude-opus-custom",
          flash: "claude-sonnet-custom",
          review: "claude-sonnet-custom",
        },
        codex: { plan: "plan", review: "review", flash: "flash" },
      },
      specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) => {
        if (s.id === "orchestrator") return { ...s, preferredTier: "flash" };
        if (s.id === "ui") return { ...s, preferredTier: "flash" };
        if (s.id === "architect") return { ...s, preferredTier: "plan" };
        if (s.id === "review") return { ...s, preferredTier: "review" };
        return s;
      }),
    };

    const migrated = agentHarnessSettings.migrate!(
      v4Values,
      4,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;

    expect(migrated.tiers.map((t) => t.id)).toEqual([
      "fast",
      "standard",
      "plan",
      "review",
      "max",
      "ultra",
    ]);
    expect(migrated.defaultFallbackTier).toBe("standard");
    expect(migrated.providerMappings.claude.standard).toBe("claude-sonnet-custom");
    expect(migrated.providerMappings.claude.plan).toBe("claude-opus-custom");
    expect(migrated.providerMappings.claude.deep).toBe("claude-opus-custom");
    expect(migrated.providerMappings.codex).toEqual({
      fast: "lite",
      standard: "flash",
      plan: "pro",
      review: "pro",
      deep: "pro",
      max: "plan",
    });
    expect(migrated.providerThinkingMappings.codex).toEqual({
      fast: "low",
      standard: "medium",
      plan: "high",
      review: "high",
      deep: "high",
      max: "xhigh",
    });
    expect(migrated.specialists.find((s) => s.id === "orchestrator")?.preferredTier).toBe("fast");
    expect(migrated.specialists.find((s) => s.id === "ui")?.preferredTier).toBe("standard");
    expect(migrated.specialists.find((s) => s.id === "architect")?.preferredTier).toBe("plan");
    expect(migrated.specialists.find((s) => s.id === "review")?.preferredTier).toBe("review");
    expect(migrated.providerMappings.claude.max).toBeUndefined();
    expect(
      resolveTierTarget(
        migrated as unknown as ReturnType<typeof resolveEffectiveHarnessConfig>,
        "claude",
        "max",
      ),
    ).toEqual({
      canonicalTier: "max",
      model: "claude-opus-custom",
      thinkingOptionId: "high",
    });
  });

  it("preserves custom antigravity v2 overrides, omitted-max custom providers, and claude-code alias compatibility", () => {
    const migrate = agentHarnessSettings.migrate!;

    // 1. Custom v2 Antigravity overrides must not be shadowed by fromVersion < 3 pre-fill
    const customAgV2 = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      providerMappings: {
        antigravity: {
          flash: "custom-ag-standard",
          plan: "custom-ag-deep",
        },
        custom3: {
          fast: "c-fast",
          standard: "c-std",
          deep: "c-deep",
        },
      },
    };
    const migratedAg = migrate(customAgV2, 2) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedAg.providerMappings.antigravity).toEqual({
      fast: "gemini-4-hydrogen",
      standard: "custom-ag-standard",
      plan: "custom-ag-deep",
      review: "custom-ag-deep",
      deep: "custom-ag-deep",
    });
    expect(migratedAg.providerMappings.custom3).toEqual({
      fast: "c-fast",
      standard: "c-std",
      plan: "c-deep",
      review: "c-deep",
      deep: "c-deep",
    });

    const agConfig = resolveEffectiveHarnessConfig(migratedAg);
    expect(resolveTierTarget(agConfig, "antigravity", "max")).toEqual({
      canonicalTier: "max",
      model: "custom-ag-deep",
      thinkingOptionId: "xhigh",
    });
    expect(resolveTierTarget(agConfig, "custom3", "max")).toEqual({
      canonicalTier: "max",
      model: "c-deep",
      thinkingOptionId: "xhigh",
    });

    // 2. Legacy v3 review specialist with preferredProvider: "claude-code" clears in v9 to inherit active provider
    const v3ClaudeCode = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) =>
        s.id === "review" ? { ...s, preferredProvider: "claude-code" } : s,
      ),
    };
    const migratedV3 = migrate(v3ClaudeCode, 3) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedV3.specialists.find((s) => s.id === "review")?.preferredProvider).toBe("");

    // 3. resolveTierTarget("claude-code", ...) falls back to "claude" and honors explicit "claude-code" overrides
    const defaultCfg = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    expect(resolveTierTarget(defaultCfg, "claude-code", "deep")).toEqual({
      canonicalTier: "plan",
      model: "pro",
      thinkingOptionId: "high",
    });
    const customClaudeCodeCfg = resolveEffectiveHarnessConfig({
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      providerMappings: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.providerMappings,
        "claude-code": {
          fast: "claude-haiku-custom",
          standard: "claude-sonnet-custom",
          deep: "claude-opus-custom",
        },
      },
    });
    expect(resolveTierTarget(customClaudeCodeCfg, "claude-code", "deep").model).toBe(
      "claude-opus-custom",
    );
  });

  it("clones schema defaults independently and repairs empty/gemini-3 antigravity configs while preserving custom orchestrator prompts", () => {
    const sampleA = agentHarnessSettings.schema.parse({});
    const sampleB = agentHarnessSettings.schema.parse({});
    sampleA.bypassProviders.push("mutated-provider");
    sampleA.providerMappings.antigravity.standard = "mutated-model";
    expect(sampleB.bypassProviders).toEqual([]);
    expect(sampleB.providerMappings.antigravity.standard).toBe("gemini-4-hydrogen");

    const customOrchestratorPrompt = "Custom company orchestrator protocol — keep verbatim.";
    const v2Values = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      providerMappings: {
        antigravity: {},
        claude: { plan: "plan", review: "review", flash: "flash" },
      },
      specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) => {
        if (s.id === "ui") {
          return { ...s, modelOverride: "gemini-3.8-flash-old" };
        }
        if (s.id === "orchestrator") {
          return { ...s, rolePromptTemplate: customOrchestratorPrompt };
        }
        return s;
      }),
      phaseRules: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules,
        orchestrator: customOrchestratorPrompt,
      },
    };

    const migrated = agentHarnessSettings.migrate!(
      v2Values,
      2,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migrated.providerMappings.antigravity).toEqual({
      fast: "gemini-4-hydrogen",
      standard: "gemini-4-hydrogen",
      plan: "gemini-4-neon",
      review: "gemini-4-neon",
      deep: "gemini-4-neon",
      max: "gemini-4-neon",
    });

    const ui = migrated.specialists.find((s) => s.id === "ui")!;
    expect(ui.modelOverride).toBe("");

    const orchestrator = migrated.specialists.find((s) => s.id === "orchestrator")!;
    expect(orchestrator.rolePromptTemplate).toBe(customOrchestratorPrompt);
    expect(migrated.phaseRules.orchestrator).toBe(customOrchestratorPrompt);
  });

  it("adapts buildSystemPromptBanner for antigravity using read_file and normalized skills", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const ui = findSpecialist(config, "ui")!;
    const uiBanner = buildSystemPromptBanner({
      config,
      specialist: ui,
      tier: "standard",
      targetModel: "gemini-4-hydrogen",
      roleMatchedRule: "label:role",
      tierMatchedRule: "role_tier:ui",
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
    });

    expect(uiBanner).toContain("read_file");
    expect(uiBanner).not.toContain("invoke the `Skill` tool");
    expect(uiBanner).toContain("ui-ux-pro-max, unslop");
    expect(uiBanner).not.toContain("mattpocock-skills:");

    const backend = findSpecialist(config, "backend")!;
    const backendBanner = buildSystemPromptBanner({
      config,
      specialist: backend,
      tier: "standard",
      targetModel: "gemini-4-neon",
      roleMatchedRule: "label:role",
      tierMatchedRule: "role_tier:backend",
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
    });
    expect(backendBanner).not.toContain("Mandatory Skill Activation");
    expect(backendBanner).toContain("codebase-design, tdd");
  });

  it("normalizes primarySkills across all 5 providers banners (no superpowers:* or mattpocock-skills:)", () => {
    expect(
      normalizePrimarySkills([
        "  paseo  ",
        "superpowers:dispatching-parallel-agents",
        "superpowers:verification-before-completion",
        "superpowers:brainstorming",
        "mattpocock-skills:codebase-design",
        "mattpocock-skills:tdd",
        "custom-skill",
      ]),
    ).toEqual(["paseo", "codebase-design", "tdd", "diagnosing-bugs", "custom-skill"]);

    const effective = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS, {
      specialistOverrides: {
        backend: {
          primarySkills: [
            "superpowers:verification-before-completion",
            "mattpocock-skills:domain-modeling",
            "superpowers:legacy-removed",
          ],
        },
      },
    });
    const backend = findSpecialist(effective, "backend")!;
    expect(backend.primarySkills).toEqual([
      "codebase-design",
      "tdd",
      "diagnosing-bugs",
      "domain-modeling",
    ]);

    for (const provider of ["claude", "codex", "opencode", "pi", "antigravity"]) {
      const banner = buildSystemPromptBanner({
        config: effective,
        specialist: backend,
        tier: "standard",
        targetModel: "flash",
        roleMatchedRule: "label:role",
        homeDir: "/tmp/mock-home",
        provider,
      });
      expect(banner).toContain(
        "- Primary Skills: codebase-design, tdd, diagnosing-bugs, domain-modeling",
      );
      expect(banner).not.toContain("superpowers:");
      expect(banner).not.toContain("mattpocock-skills:");
    }
  });

  it("replaces builtin specialists with workspace agent-team N roles, preserves antigravity LAZY_TOOL_CONFIG, and enforces federation/leaf prompts", () => {
    const dynamicSpecialists = [
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.specialists[1],
        id: "fe-uiux",
        name: "UI/UX Lead",
        shortLabel: "fe-uiux",
        builtIn: false,
        readonly: false,
        preferredProvider: "",
        preferredTier: "flash",
        lazyToolSlice: "ui.yaml",
        rolePromptTemplate: "Own unslop and design tokens.",
      },
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.specialists[2],
        id: "be-developer",
        name: "Backend Engineer",
        shortLabel: "be-developer",
        builtIn: false,
        readonly: false,
        preferredProvider: "codex",
        preferredTier: "flash",
        lazyToolSlice: "backend.yaml",
        rolePromptTemplate: "Own backend API and TDD.",
      },
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.specialists[6],
        id: "be-reviewer",
        name: "Backend Reviewer",
        shortLabel: "be-reviewer",
        builtIn: false,
        readonly: true,
        preferredProvider: "claude",
        preferredTier: "review",
        lazyToolSlice: "review.yaml",
        rolePromptTemplate: "Strict read-only review.",
      },
    ];

    const federatedConfig = resolveEffectiveHarnessConfig(
      DEFAULT_AGENT_HARNESS_SETTINGS,
      null,
      "/tmp/demo-repo",
      {
        summary: {
          projectSlug: "demo",
          preset: "fullstack-monorepo",
          manifestPath: "/tmp/demo-repo/.agents/agent-team.json",
          checkoutRoot: "/tmp/demo-repo",
          mainRepoRoot: "/tmp/demo-repo",
          hasLocalAntigravityPlugin: true,
          roles: ["fe-uiux", "be-developer", "be-reviewer"],
        },
        specialists: dynamicSpecialists,
      },
    );

    expect(federatedConfig.specialists.map((s) => s.id)).toEqual([
      "fe-uiux",
      "be-developer",
      "be-reviewer",
      "general",
    ]);
    expect(federatedConfig.specialists.find((s) => s.id === "general")?.handoffEnabled).toBe(false);
    expect(federatedConfig.agentTeam?.projectSlug).toBe("demo");

    // Root single-tier Antigravity gets concise 3-line Federation Bridge while preserving LAZY_TOOL_CONFIG
    const rootBridge = buildSystemPromptBanner({
      config: federatedConfig,
      specialist: federatedConfig.specialists[0],
      tier: "flash",
      targetModel: "gemini-4-hydrogen-high",
      roleMatchedRule: "default_general",
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
    });
    expect(rootBridge).toContain("[Agent Harness — Federation Bridge]");
    expect(rootBridge).toContain("be-developer (codex·flash)");
    expect(rootBridge).toContain("be-reviewer (claude·review·RO)");
    expect(rootBridge).not.toContain("[Capability Harness Active Profile]");

    const agEnv = resolveSpecialistEnvironment({
      config: federatedConfig,
      specialist: federatedConfig.specialists[0],
      existingEnv: {},
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
    });
    expect(agEnv.LAZY_TOOL_CONFIG).toBe("/tmp/mock-home/.config/lazy-tool/profiles/ui.yaml");
    expect(agEnv.PASEO_HARNESS_LEAF).toBeUndefined();

    // Non-Antigravity provider (codex) keeps LAZY_TOOL_CONFIG, and leaf gets PASEO_HARNESS_LEAF=1
    const codexLeafEnv = resolveSpecialistEnvironment({
      config: federatedConfig,
      specialist: federatedConfig.specialists[1],
      existingEnv: {},
      homeDir: "/tmp/mock-home",
      provider: "codex",
      isLeaf: true,
    });
    expect(codexLeafEnv.LAZY_TOOL_CONFIG).toBe(
      "/tmp/mock-home/.config/lazy-tool/profiles/backend.yaml",
    );
    expect(codexLeafEnv.PASEO_HARNESS_LEAF).toBe("1");

    // Readonly leaf reviewer banner includes role markdown, read-only enforcement, and leaf guardrail
    const reviewerBanner = buildSystemPromptBanner({
      config: federatedConfig,
      specialist: federatedConfig.specialists[2],
      tier: "review",
      targetModel: "review",
      roleMatchedRule: "label:role",
      homeDir: "/tmp/mock-home",
      provider: "claude",
      isLeaf: true,
      isSpawnedSpecialist: true,
    });
    expect(reviewerBanner).toContain("Strict read-only review.");
    expect(reviewerBanner).toContain("Read-Only Specialist Enforcement");
    expect(reviewerBanner).toContain("Leaf Specialist Boundary");
  });

  it("generalizes Federation Bridge & LAZY_TOOL_CONFIG preservation to claude/opencode/codex when in localFederatedTargets", () => {
    const multiTargetCfg = resolveEffectiveHarnessConfig(
      DEFAULT_AGENT_HARNESS_SETTINGS,
      null,
      "/repo",
      {
        summary: {
          projectSlug: "multi-demo",
          preset: "go-api",
          manifestPath: "/repo/.agents/agent-team.json",
          checkoutRoot: "/repo",
          mainRepoRoot: "/repo",
          hasLocalAntigravityPlugin: false,
          targets: ["claude", "codex"],
          localFederatedTargets: ["claude", "codex"],
          roles: ["be-developer"],
        },
        specialists: [
          {
            id: "be-developer",
            name: "Backend Engineer",
            shortLabel: "be-developer",
            description: "Backend dev",
            icon: "Server",
            enabled: true,
            builtIn: false,
            preferredProvider: "claude",
            preferredTier: "flash",
            modelOverride: "",
            lockTierOnLabel: false,
            handoffEnabled: true,
            handoffPriority: 10,
            handoffTitlePrefix: "[be-developer]",
            handoffDefaultPrompt: "Go backend",
            syncToDaemonProfile: false,
            primarySkills: [],
            mandatorySkillActivation: false,
            docsFocus: [],
            qualityGates: [],
            lazyToolSlice: "backend.yaml",
            allowedMcpServers: [],
            excludedMcpServers: [],
            injectedMcpServers: [],
            aliases: ["backend"],
            matchPatterns: [],
            profileFilename: "be-developer.json",
          },
        ],
      },
    );

    expect(isFederatedLocalProvider(multiTargetCfg, "claude")).toBe(true);
    expect(isFederatedLocalProvider(multiTargetCfg, "claude-code")).toBe(true);
    expect(isFederatedLocalProvider(multiTargetCfg, "codex")).toBe(true);
    expect(isFederatedLocalProvider(multiTargetCfg, "opencode")).toBe(false);
    expect(isFederatedLocalProvider(multiTargetCfg, "antigravity")).toBe(false);

    const claudeEnv = resolveSpecialistEnvironment({
      config: multiTargetCfg,
      specialist: multiTargetCfg.specialists[0],
      existingEnv: {},
      homeDir: "/tmp/mock-home",
      provider: "claude",
    });
    expect(claudeEnv.LAZY_TOOL_CONFIG).toBe(
      "/tmp/mock-home/.config/lazy-tool/profiles/backend.yaml",
    );

    const opencodeEnv = resolveSpecialistEnvironment({
      config: multiTargetCfg,
      specialist: multiTargetCfg.specialists[0],
      existingEnv: {},
      homeDir: "/tmp/mock-home",
      provider: "opencode",
    });
    expect(opencodeEnv.LAZY_TOOL_CONFIG).toBe(
      "/tmp/mock-home/.config/lazy-tool/profiles/backend.yaml",
    );

    const claudeBridge = buildSystemPromptBanner({
      config: multiTargetCfg,
      specialist: multiTargetCfg.specialists[0],
      tier: "flash",
      targetModel: "flash",
      roleMatchedRule: "default_general",
      homeDir: "/tmp/mock-home",
      provider: "claude",
    });
    expect(claudeBridge).toContain("[Agent Harness — Federation Bridge]");
    expect(claudeBridge).toContain("local synthesized claude agents (team-multi-demo)");
  });

  it("infers tiers from runtime model IDs including suffix-stripped variants and shared max fallback", () => {
    const effective = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);

    expect(inferTierFromModel(effective, "antigravity", "gemini-4-hydrogen")).toEqual({
      tier: "standard",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    expect(inferTierFromModel(effective, "antigravity", "gemini-4-hydrogen", "fast")).toEqual({
      tier: "fast",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    expect(inferTierFromModel(effective, "antigravity", "gemini-4-hydrogen-high", "fast")).toEqual({
      tier: "fast",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    expect(inferTierFromModel(effective, "antigravity", "gemini-4-neon")).toEqual({
      tier: "plan",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    expect(inferTierFromModel(effective, "antigravity", "gemini-4-neon", "review")).toEqual({
      tier: "review",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    // Shared fast/standard model ("gemini-4-hydrogen") prefers standard unless fallbackTier is explicitly fast
    expect(inferTierFromModel(effective, "antigravity", "gemini-4-hydrogen", "plan")).toEqual({
      tier: "standard",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    expect(inferTierFromModel(effective, "antigravity", "gemini-4-hydrogen", "review")).toEqual({
      tier: "standard",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    expect(inferTierFromModel(effective, "antigravity", "custom-unknown-model", "flash")).toEqual({
      tier: "standard",
      isKnownTierModel: false,
      isRouterManagedNonMax: false,
      isDedicatedMax: false,
    });
    expect(
      inferTierFromModel(
        {
          providerMappings: {
            mycustom: { fast: "small", standard: "medium", deep: "large", max: "large" },
          },
        },
        "mycustom",
        "large",
      ),
    ).toEqual({
      tier: "plan",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    // Shared plan/review model ("pro" in claude) honors fallbackTier="review" hint
    expect(inferTierFromModel(effective, "claude", "pro", "review")).toEqual({
      tier: "review",
      isKnownTierModel: true,
      isRouterManagedNonMax: true,
      isDedicatedMax: false,
    });
    // Dedicated max model (claude "plan") resolves as isDedicatedMax: true
    expect(inferTierFromModel(effective, "claude", "plan")).toEqual({
      tier: "max",
      isKnownTierModel: true,
      isRouterManagedNonMax: false,
      isDedicatedMax: true,
    });
  });

  it("includes Antigravity mcp_paseo_create_agent specialist handoff instructions for non-leaf sessions only", () => {
    const effective = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const uiSpec = findSpecialist(effective, "ui")!;

    const rootBanner = buildSystemPromptBanner({
      config: effective,
      specialist: uiSpec,
      tier: "standard",
      targetModel: "gemini-4-neon",
      roleMatchedRule: "semantic_router:ui",
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(rootBanner).toContain("mcp_paseo_create_agent");
    expect(rootBanner).toContain('"harness.leaf": "1"');
    expect(rootBanner).not.toContain('"paseo.harness-leaf"');

    const leafBanner = buildSystemPromptBanner({
      config: effective,
      specialist: uiSpec,
      tier: "standard",
      targetModel: "gemini-4-neon",
      roleMatchedRule: "label:role",
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
      isLeaf: true,
    });
    expect(leafBanner).not.toContain("mcp_paseo_create_agent");

    // UI specialist with custom vendor skillsRoot includes fallback defaultSkillsRoot in banner
    const customVendorUi = {
      ...uiSpec,
      skillsRoot: "/Users/jerry/.agents/vendor/ui-ux-pro-max-skill/.claude/skills",
    };
    const customVendorBanner = buildSystemPromptBanner({
      config: effective,
      specialist: customVendorUi,
      tier: "standard",
      targetModel: "gemini-4-neon",
      roleMatchedRule: "semantic_router:ui",
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(customVendorBanner).toContain("fallback: ~/.agents/skills");
    expect(customVendorBanner).toContain("or fallback `~/.agents/skills`");

    // UI specialist whose expanded skillsRoot equals defaultSkillsRoot omits fallback
    const uiMandatorySpec = findSpecialist(effective, "ui")!;
    const uiMandatoryBanner = buildSystemPromptBanner({
      config: effective,
      specialist: uiMandatorySpec,
      tier: "standard",
      targetModel: "gemini-4-hydrogen",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: true,
    });
    expect(uiMandatoryBanner).not.toContain("fallback:");
    expect(uiMandatoryBanner).toContain("/Users/jerry/.agents/skills/ui-ux-pro-max/SKILL.md");

    // Antigravity banners use dynamic configured models, mention invoke_subagent + mcp_paseo_create_agent, and never mention harness_handoff
    const customAgEffective = resolveEffectiveHarnessConfig({
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      providerMappings: {
        ...DEFAULT_AGENT_HARNESS_SETTINGS.providerMappings,
        antigravity: {
          fast: "custom-ag-fast",
          standard: "custom-ag-std",
          plan: "custom-ag-plan",
          review: "custom-ag-review",
          deep: "custom-ag-plan",
          max: "custom-ag-max",
        },
      },
    });
    const agDesignBanner = buildSystemPromptBanner({
      config: customAgEffective,
      specialist: findSpecialist(customAgEffective, "ui")!,
      tier: "plan",
      targetModel: "custom-ag-plan",
      phase: "design",
      roleMatchedRule: "semantic_router:ui",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(agDesignBanner).toContain("custom-ag-plan");
    expect(agDesignBanner).toContain("custom-ag-std");
    expect(agDesignBanner).not.toContain("configured tier targets:");
    expect(agDesignBanner).not.toContain("custom-ag-review");
    expect(agDesignBanner).not.toContain("gemini-4-hydrogen-high");
    expect(agDesignBanner).not.toContain("gemini-4-argon-high");
    expect(agDesignBanner).not.toContain("gemini-4-carbon");
    expect(agDesignBanner).toContain("invoke_subagent");
    expect(agDesignBanner).toContain("mcp_paseo_create_agent");
    expect(agDesignBanner).not.toContain("harness_handoff");
    expect(agDesignBanner).toContain("exit_plan_mode");
    expect(agDesignBanner).not.toContain("ExitPlanMode");

    const agExecBanner = buildSystemPromptBanner({
      config: customAgEffective,
      specialist: findSpecialist(customAgEffective, "backend")!,
      tier: "standard",
      targetModel: "custom-ag-std",
      phase: "exec",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(agExecBanner).toContain("invoke_subagent");
    expect(agExecBanner).toContain("mcp_paseo_create_agent");
    expect(agExecBanner).toContain("- Review Gate Mode: risk-based (source: global)");
    expect(agExecBanner).not.toContain(">10 non-test files, >3 shards");
    expect(agExecBanner).not.toContain("configured tier targets:");
    expect(agExecBanner).toContain('labels: { "role": "<targetRole>", "harness.leaf": "1" }');
    expect(agExecBanner).not.toContain("harness_handoff");
    expect(agExecBanner).not.toContain("paseo-handoff");
    expect(agExecBanner).not.toContain("ExitPlanMode");

    // Expands tilde (~/) skillsRoot when homeDir is passed to buildSystemPromptBanner
    const tildeUiSpec = {
      ...findSpecialist(effective, "ui")!,
      skillsRoot: "~/.agents/skills",
    };
    const expandedSkillsBanner = buildSystemPromptBanner({
      config: effective,
      specialist: tildeUiSpec,
      tier: "standard",
      targetModel: "gemini-4-argon",
      roleMatchedRule: "heuristic:ui",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: true,
    });
    expect(expandedSkillsBanner).toContain("/Users/jerry/.agents/skills/ui-ux-pro-max/SKILL.md");
    expect(expandedSkillsBanner).not.toContain("`~/.agents/skills/ui-ux-pro-max/SKILL.md`");
    expect(expandedSkillsBanner).not.toContain("mcp_paseo_create_agent");
    expect(expandedSkillsBanner).not.toContain("harness_handoff");
    expect(expandedSkillsBanner).toContain(
      "- Review Gate Mode: risk-based (source: global, leaf self-check only)",
    );
    expect(agExecBanner).toContain("- Review Gate Mode: risk-based (source: global)");
    expect(agDesignBanner).not.toContain("Review Gate Mode:");
  });

  it("supports two-level reviewGateMode precedence (project > global) and all 4 gate modes", () => {
    const offEffective = resolveEffectiveHarnessConfig(
      { ...DEFAULT_AGENT_HARNESS_SETTINGS, reviewGateMode: "strict" },
      { reviewGateMode: "off", phaseRules: { exec: "- [Phase: Exec] Custom repo rule." } },
    );
    expect(offEffective.reviewGateMode).toBe("off");
    expect(offEffective.reviewGateSource).toBe("project");

    const offBanner = buildSystemPromptBanner({
      config: offEffective,
      specialist: findSpecialist(offEffective, "backend")!,
      tier: "standard",
      targetModel: "gemini-4-hydrogen",
      phase: "exec",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(offBanner).toContain("Custom repo rule.");
    expect(offBanner).toContain("- Review Gate Mode: off (source: project)");

    const prOnlyEffective = resolveEffectiveHarnessConfig(
      DEFAULT_AGENT_HARNESS_SETTINGS,
      null,
      "/r",
      {
        summary: {
          projectSlug: "p",
          preset: "go-api",
          manifestPath: "/r/.agents/agent-team.json",
          checkoutRoot: "/r",
          mainRepoRoot: "/r",
          hasLocalAntigravityPlugin: false,
          roles: ["be-developer"],
          reviewGateMode: "pr-only",
        },
        specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists,
      },
    );
    expect(prOnlyEffective.reviewGateMode).toBe("pr-only");
    expect(prOnlyEffective.reviewGateSource).toBe("project");

    const prBanner = buildSystemPromptBanner({
      config: prOnlyEffective,
      specialist: findSpecialist(prOnlyEffective, "backend")!,
      tier: "standard",
      targetModel: "gemini-4-hydrogen",
      phase: "exec",
      roleMatchedRule: "label:role",
      provider: "claude",
      isLeaf: false,
    });
    expect(prBanner).toContain("- Review Gate Mode: pr-only (source: project)");

    // Three-tier precedence: .paseo/agent-harness.json > .agents/agent-team.json > global settings
    const threeTierEffective = resolveEffectiveHarnessConfig(
      { ...DEFAULT_AGENT_HARNESS_SETTINGS, reviewGateMode: "off" },
      { reviewGateMode: "strict", mandatorySkillActivation: false },
      "/r",
      {
        summary: {
          projectSlug: "p",
          preset: "go-api",
          manifestPath: "/r/.agents/agent-team.json",
          checkoutRoot: "/r",
          mainRepoRoot: "/r",
          hasLocalAntigravityPlugin: false,
          roles: ["be-developer", "fe-architect"],
          reviewGateMode: "pr-only",
        },
        specialists: [
          {
            ...findSpecialist(
              resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS),
              "backend",
            )!,
            id: "be-developer",
            readonly: false,
            mandatorySkillActivation: true,
          },
          {
            ...findSpecialist(
              resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS),
              "architect",
            )!,
            id: "fe-architect",
            readonly: true,
            mandatorySkillActivation: true,
          },
        ],
      },
    );
    expect(threeTierEffective.reviewGateMode).toBe("strict");
    expect(threeTierEffective.reviewGateSource).toBe("project");
    expect(threeTierEffective.teamManagementMode).toBe("paseo-managed");
    expect(threeTierEffective.hasStaleFederatedArtifacts).toBe(false);
    // Repo-level mandatorySkillActivation override applies to readonly specialists too while keeping readonly=true
    const roTeamArch = findSpecialist(threeTierEffective, "fe-architect")!;
    expect(roTeamArch.mandatorySkillActivation).toBe(false);
    expect(roTeamArch.readonly).toBe(true);

    const strictBanner = buildSystemPromptBanner({
      config: threeTierEffective,
      specialist: findSpecialist(threeTierEffective, "be-developer")!,
      tier: "standard",
      targetModel: "gemini-4-hydrogen",
      phase: "exec",
      roleMatchedRule: "label:role",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(strictBanner).toContain("- Review Gate Mode: strict (source: project)");
    expect(strictBanner).not.toContain("non-trivial changes (>3 files or core logic)");
  });

  it("includes dynamic Review Gate Mode for default antigravity exec banners without static tier/gate prose and hides handoff tools when includeHandoffToolHint=false", () => {
    const effective = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const generalSpec = findSpecialist(effective, "general")!;

    const nonLeafDefaultExec = buildSystemPromptBanner({
      config: effective,
      specialist: generalSpec,
      tier: "standard",
      targetModel: "gemini-4-hydrogen",
      phase: "exec",
      roleMatchedRule: "default_general",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(nonLeafDefaultExec).toContain("- Review Gate Mode: risk-based (source: global)");
    expect(nonLeafDefaultExec).not.toContain(">10 non-test files, >3 shards");
    expect(nonLeafDefaultExec).not.toContain("configured tier targets:");
    expect(nonLeafDefaultExec).toContain('labels: { "role": "<targetRole>", "harness.leaf": "1" }');
    expect(nonLeafDefaultExec).toContain('provider: "antigravity/gemini-4-hydrogen"');

    const noHandoffExec = buildSystemPromptBanner({
      config: effective,
      specialist: generalSpec,
      tier: "standard",
      targetModel: "gemini-4-hydrogen",
      phase: "exec",
      roleMatchedRule: "default_general",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: false,
      includeHandoffToolHint: false,
    });
    expect(noHandoffExec).toContain("- Review Gate Mode: risk-based (source: global)");
    expect(noHandoffExec).not.toContain("mcp_paseo_create_agent");
    expect(noHandoffExec).not.toContain("harness_handoff");
  });

  it("omits Review Gate for unattended workflow and includes only concise Review Gate Mode for claude exec", () => {
    const effective = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const backendSpec = findSpecialist(effective, "backend")!;

    const unattendedExec = buildSystemPromptBanner({
      config: effective,
      specialist: backendSpec,
      tier: "standard",
      targetModel: "gemini-4-hydrogen",
      phase: "exec",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: true,
      isUnattendedWorkflow: true,
    });
    expect(unattendedExec).not.toContain("Review Gate Mode:");

    const claudeNoHandoffExec = buildSystemPromptBanner({
      config: effective,
      specialist: backendSpec,
      tier: "standard",
      targetModel: "flash",
      phase: "exec",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "claude",
      isLeaf: false,
      includeHandoffToolHint: false,
    });
    expect(claudeNoHandoffExec).toContain("- Review Gate Mode: risk-based (source: global)");
    expect(claudeNoHandoffExec).not.toContain("hand off via");
  });

  it("injects unattended workflow design phaseRule and suppresses Antigravity handoff prompt when isUnattendedWorkflow=true", () => {
    const effective = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const architectSpec = findSpecialist(effective, "architect")!;

    const unattendedDesignBanner = buildSystemPromptBanner({
      config: effective,
      specialist: architectSpec,
      tier: "deep",
      targetModel: "gemini-4-carbon",
      phase: "design",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isLeaf: false,
      isUnattendedWorkflow: true,
    });

    expect(unattendedDesignBanner).toContain(
      "- [Phase: Unattended Workflow Design & Spec] Rule: You are running in an automated workflow stage (phase=design). Author concise architectural proposals, design specs, or implementation plans as instructed by the workflow prompt (writing spec/plan Markdown files if requested); DO NOT edit business source files in this design stage, DO NOT invoke interactive ExitPlanMode, and DO NOT spawn subagents.",
    );
    expect(unattendedDesignBanner).not.toContain("[Phase: Design & Planning]");
    expect(unattendedDesignBanner).not.toContain("mcp_paseo_create_agent");

    // When specialist has custom rolePromptTemplate, custom prompt wins over unattended design default
    const customTemplateBanner = buildSystemPromptBanner({
      config: effective,
      specialist: {
        ...architectSpec,
        rolePromptTemplate: "- [Custom Architect Template] Follow repo ADR strictly.",
      },
      tier: "deep",
      targetModel: "gemini-4-carbon",
      phase: "design",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isUnattendedWorkflow: true,
    });
    expect(customTemplateBanner).toContain(
      "- [Custom Architect Template] Follow repo ADR strictly.",
    );
    expect(customTemplateBanner).not.toContain("[Phase: Unattended Workflow Design & Spec]");

    // Agent-team suffixed roles (fe-architect, be-reviewer) resolve banner phase accurately even when options.phase is omitted
    const feArchitectBanner = buildSystemPromptBanner({
      config: effective,
      specialist: {
        ...architectSpec,
        id: "fe-architect",
        rolePromptTemplate: "",
      },
      tier: "deep",
      targetModel: "gemini-4-carbon",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isUnattendedWorkflow: true,
    });
    expect(feArchitectBanner).toContain("[Phase: Unattended Workflow Design & Spec]");

    const beReviewerSpec = {
      ...findSpecialist(effective, "review")!,
      id: "be-reviewer",
      rolePromptTemplate: "",
    };
    const beReviewerBanner = buildSystemPromptBanner({
      config: effective,
      specialist: beReviewerSpec,
      tier: "deep",
      targetModel: "gemini-4-carbon",
      roleMatchedRule: "label:role",
      homeDir: "/Users/jerry",
      provider: "antigravity",
      isUnattendedWorkflow: true,
    });
    expect(beReviewerBanner).toContain("[Phase: Review Gate]");
  });

  it("migrates v5 settings cleanly through v9 while preserving user-customized fields", async () => {
    const presets = await import("../shared/presets.js");
    const v5Untouched = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      fullstackUiPattern: presets.LEGACY_V5_FULLSTACK_UI_PATTERN,
      affirmativeConfirmWords: [
        "继续",
        "好",
        "可以",
        "行",
        "没问题",
        "ok",
        "lgtm",
        "go ahead",
        "proceed",
        "yes",
        "sure",
        "start",
        "开始吧",
        "改吧",
        "做吧",
        "搞起",
        "干吧",
      ],
      specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) => {
        if (s.id === "ui") {
          return {
            ...s,
            matchPatterns: [...presets.LEGACY_V5_UI_MATCH_PATTERNS],
            allowedMcpServers: [...presets.LEGACY_V5_UI_ALLOWED_MCP],
          };
        }
        if (s.id === "general") {
          return {
            ...s,
            allowedMcpServers: [...presets.LEGACY_V5_GENERAL_ALLOWED_MCP],
          };
        }
        return s;
      }),
    };

    const migrated = agentHarnessSettings.migrate!(
      v5Untouched,
      5,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    const migratedUi = migrated.specialists.find((s) => s.id === "ui")!;
    const migratedGeneral = migrated.specialists.find((s) => s.id === "general")!;

    // v9 clears builtin regex heuristics & legacy MCP filtering; v15 strips retired claude-mem
    expect(migratedUi.matchPatterns).toEqual([]);
    expect(migratedUi.allowedMcpServers).toEqual(["playwright", "serena"]);
    expect(migratedGeneral.allowedMcpServers).toEqual(["serena", "hub", "sequential-thinking"]);
    expect(migrated.enforceSessionMcpFiltering).toBe(false);
    expect(migrated.affirmativeConfirmWords).toContain("ok, continue");
    expect(migrated.affirmativeConfirmWords).toContain("go");

    // User-customized arrays must NOT be overwritten
    const customizedSpecialists = v5Untouched.specialists.map((s) =>
      s.id === "ui" ? Object.assign({}, s, { allowedMcpServers: ["serena", "custom-ui-mcp"] }) : s,
    );
    const v5Customized = {
      ...v5Untouched,
      affirmativeConfirmWords: ["ok", "custom-confirm"],
      specialists: customizedSpecialists,
    };
    const migratedCustom = agentHarnessSettings.migrate!(
      v5Customized,
      5,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedCustom.affirmativeConfirmWords).toEqual(["ok", "custom-confirm"]);
    expect(migratedCustom.specialists.find((s) => s.id === "ui")?.allowedMcpServers).toEqual([
      "serena",
      "custom-ui-mcp",
    ]);
  });

  it("migrates v6 and v7 settings cleanly through v9 for schema version and user-customized primarySkills", async () => {
    const presets = await import("../shared/presets.js");
    const v6Values = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      specialists: [
        ...DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) => {
          const legacySkills = presets.LEGACY_V6_SPECIALIST_PRIMARY_SKILLS[s.id];
          if (s.id === "backend") {
            return {
              ...s,
              primarySkills: [
                "mattpocock-skills:codebase-design",
                "superpowers:verification-before-completion",
                "superpowers:subagent-driven-development",
                "my-custom-backend-skill",
              ],
            };
          }
          return legacySkills ? { ...s, primarySkills: [...legacySkills] } : s;
        }),
        {
          id: "custom-ops",
          name: "Custom Ops",
          shortLabel: "Ops",
          description: "Custom ops role",
          icon: "Server",
          color: "slate",
          enabled: true,
          builtIn: false,
          preferredProvider: "codex",
          preferredTier: "standard",
          modelOverride: "",
          defaultModeId: "",
          thinkingOptionId: "",
          lockTierOnLabel: false,
          handoffEnabled: true,
          handoffPriority: 90,
          handoffTitlePrefix: "[Ops]",
          handoffDefaultPrompt: "Run ops checks.",
          syncToDaemonProfile: false,
          primarySkills: [
            "superpowers:dispatching-parallel-agents",
            "mattpocock-skills:grilling",
            "k8s-triage",
          ],
          mandatorySkillActivation: true,
          skillsRoot: "~/.agents/skills",
          docsFocus: [],
          qualityGates: [],
          ssotOutputTarget: "",
          rolePromptTemplate: "",
          lazyToolSlice: "backend.yaml",
          allowedMcpServers: [],
          excludedMcpServers: [],
          injectedMcpServers: [],
          extraEnv: {},
          aliases: [],
          matchPatterns: [],
          profileFilename: "custom-ops.json",
        },
      ],
    };

    const migrated = agentHarnessSettings.migrate!(
      v6Values,
      6,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;

    // Untouched v6/v8 built-in specialists get upgraded all the way to v9 trimmed primarySkills
    expect(migrated.specialists.find((s) => s.id === "orchestrator")?.primarySkills).toEqual([
      "paseo",
    ]);
    expect(migrated.specialists.find((s) => s.id === "ui")?.primarySkills).toEqual([
      "ui-ux-pro-max",
      "unslop",
    ]);
    expect(migrated.specialists.find((s) => s.id === "qa")?.primarySkills).toEqual([
      "diagnosing-bugs",
      "test-gardener",
    ]);
    expect(migrated.specialists.find((s) => s.id === "general")?.primarySkills).toEqual([
      "codebase-design",
      "tdd",
    ]);
    expect(migrated.specialists.find((s) => s.id === "review")?.primarySkills).toEqual([
      "code-review",
      "open-code-review-delegate",
    ]);

    // User-customized built-in specialist preserves custom skill while migrating prefixes
    expect(migrated.specialists.find((s) => s.id === "backend")?.primarySkills).toEqual([
      "codebase-design",
      "tdd",
      "diagnosing-bugs",
      "my-custom-backend-skill",
    ]);

    // Custom specialist normalizes primarySkills cleanly
    expect(migrated.specialists.find((s) => s.id === "custom-ops")?.primarySkills).toEqual([
      "codebase-design",
      "grilling",
      "k8s-triage",
    ]);
  });

  it("migrates v8 -> v11 losslessly: enables HTTP router, clears gemini-3 and legacy preferredProviders, and preserves user overrides", async () => {
    const presets = await import("../shared/presets.js");
    const { SETTINGS_SCHEMA_VERSION } = await import("../shared/settings.js");
    expect(SETTINGS_SCHEMA_VERSION).toBe(17);

    const v8Values = {
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      enforceSessionMcpFiltering: true,
      defaultFallbackTier: "deep",
      tiers: [
        { id: "fast", name: "Fast", icon: "Zap", defaultPhase: "exec", description: "old" },
        { id: "standard", name: "Standard", icon: "Cpu", defaultPhase: "exec", description: "old" },
        { id: "deep", name: "Deep", icon: "Brain", defaultPhase: "design", description: "old" },
        { id: "max", name: "Max", icon: "Flame", defaultPhase: "exec", description: "old" },
      ],
      providerMappings: {
        antigravity: { ...presets.LEGACY_V8_PROVIDER_MAPPINGS.antigravity },
        claude: { fast: "gemini-3-flash", standard: "my-custom-sonnet", deep: "pro", max: "plan" },
      },
      providerThinkingMappings: {
        antigravity: { ...presets.LEGACY_V8_PROVIDER_THINKING_MAPPINGS.antigravity },
      },
      specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) => {
        const v8Prov = presets.LEGACY_V8_SPECIALIST_PROVIDERS[s.id];
        const v8Skills = presets.LEGACY_V8_SPECIALIST_PRIMARY_SKILLS[s.id];
        if (s.id === "ui") {
          return {
            ...s,
            preferredProvider: v8Prov,
            preferredTier: "standard",
            modelOverride: "gemini-3.5-pro",
            matchPatterns: ["old-ui-regex"],
            primarySkills: [...(v8Skills ?? [])],
          };
        }
        if (s.id === "backend") {
          // User explicitly overrode backend to codex + custom model + custom skills
          return {
            ...s,
            preferredProvider: "codex",
            modelOverride: "codex-custom-model",
            primarySkills: ["codebase-design", "my-backend-custom-skill"],
          };
        }
        if (s.id === "orchestrator") {
          return {
            ...s,
            preferredProvider: v8Prov,
            defaultModeId: "bypassPermissions",
            rolePromptTemplate: presets.LEGACY_V8_ORCHESTRATOR_DISPATCHER_RULE,
            primarySkills: [...(v8Skills ?? [])],
          };
        }
        if (s.id === "pm" || s.id === "architect" || s.id === "review") {
          return {
            ...s,
            preferredProvider: v8Prov,
            preferredTier: "deep",
            primarySkills: [...(v8Skills ?? [])],
          };
        }
        return s;
      }),
      phaseRules: {
        orchestrator: presets.LEGACY_V8_ORCHESTRATOR_DISPATCHER_RULE,
        design: presets.LEGACY_V8_DESIGN_PHASE_RULE,
        exec: presets.LEGACY_V8_EXEC_PHASE_RULE,
        review: presets.LEGACY_V8_REVIEW_PHASE_RULE,
      },
    };

    const migrated = agentHarnessSettings.migrate!(
      v8Values,
      8,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;

    expect(migrated.routerEnabled).toBe(false);
    expect(migrated.routerConfidenceThreshold).toBe(0.75);
    expect(migrated.enforceSessionMcpFiltering).toBe(false);
    expect(migrated.defaultFallbackTier).toBe("plan");
    expect(migrated.tiers.map((t) => t.id)).toEqual(["fast", "standard", "plan", "review", "max"]);

    expect(migrated.providerMappings.antigravity).toEqual({
      fast: "gemini-4-hydrogen",
      standard: "gemini-4-hydrogen",
      plan: "gemini-4-neon",
      review: "gemini-4-neon",
      deep: "gemini-4-neon",
      max: "gemini-4-neon",
    });
    expect(migrated.providerMappings.claude.fast).toBe("lite");
    expect(migrated.providerMappings.claude.standard).toBe("my-custom-sonnet");
    expect(migrated.providerMappings.claude.plan).toBe("pro");
    expect(migrated.providerMappings.claude.deep).toBe("pro");

    const mUi = migrated.specialists.find((s) => s.id === "ui")!;
    expect(mUi.preferredProvider).toBe("");
    expect(mUi.modelOverride).toBe("");
    expect(mUi.matchPatterns).toEqual([]);
    expect(mUi.primarySkills).toEqual(["ui-ux-pro-max", "unslop"]);

    // User's custom modelOverride + custom primarySkills preserved
    const mBackend = migrated.specialists.find((s) => s.id === "backend")!;
    expect(mBackend.preferredProvider).toBe("codex");
    expect(mBackend.modelOverride).toBe("codex-custom-model");
    expect(mBackend.primarySkills).toEqual(["codebase-design", "my-backend-custom-skill"]);

    const mOrch = migrated.specialists.find((s) => s.id === "orchestrator")!;
    expect(mOrch.defaultModeId).toBe("full-access");
    expect(mOrch.preferredProvider).toBe("");
    expect(mOrch.rolePromptTemplate).toContain("`plan`");

    expect(migrated.specialists.find((s) => s.id === "pm")?.preferredTier).toBe("plan");
    expect(migrated.specialists.find((s) => s.id === "architect")?.preferredTier).toBe("plan");
    expect(migrated.specialists.find((s) => s.id === "review")?.preferredTier).toBe("review");

    expect(migrated.phaseRules.design).toContain("`plan`");
    expect(migrated.phaseRules.review).toContain("single context");
    expect(migrated.phaseRules.exec).toContain("Keep cohesive single-domain changes inline");
    expect(migrated.reviewGateMode).toBe("risk-based");
    expect(migrated.specialists.find((s) => s.id === "backend")?.mandatorySkillActivation).toBe(
      false,
    );
    expect(migrated.routerEndpoint).toBe("https://llm.ezcloud.cc/v1/chat/completions");
    expect(migrated.routerModel).toBe("gemini-lite");
    expect(migrated.routerTimeoutMs).toBe(6000);

    // v9 -> v11 migration resets legacy broken hub aliases ("lite"/"flash"/gemini-4-hydrogen) & bumps timeout to 6000ms
    const migratedV9 = agentHarnessSettings.migrate!(
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS,
        routerModel: "lite",
        routerTimeoutMs: 10000,
      },
      9,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedV9.routerModel).toBe("gemini-lite");
    expect(migratedV9.routerTimeoutMs).toBe(6000);
    expect(migratedV9.routerEndpoint).toBe("https://llm.ezcloud.cc/v1/chat/completions");

    // v10 -> v11 upgrades old 4500ms default to 6000ms while preserving explicit custom timeouts
    const migratedV10Default = agentHarnessSettings.migrate!(
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS,
        routerTimeoutMs: 4500,
      },
      10,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedV10Default.routerTimeoutMs).toBe(6000);

    const migratedV10Custom = agentHarnessSettings.migrate!(
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS,
        routerTimeoutMs: 3000,
      },
      10,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedV10Custom.routerTimeoutMs).toBe(3000);

    // v11 -> v12 migration upgrades untouched LEGACY_V11 phase rules and backend/qa/review mandatorySkillActivation, while preserving custom rules
    const migratedV11 = agentHarnessSettings.migrate!(
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS,
        specialists: DEFAULT_AGENT_HARNESS_SETTINGS.specialists.map((s) =>
          s.id === "backend" || s.id === "qa" || s.id === "review" || s.id === "ui"
            ? { ...s, mandatorySkillActivation: true }
            : s,
        ),
        phaseRules: {
          ...DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules,
          exec: presets.LEGACY_V11_EXEC_PHASE_RULE,
          review: presets.LEGACY_V11_REVIEW_PHASE_RULE,
        },
      },
      11,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedV11.reviewGateMode).toBe("risk-based");
    expect(migratedV11.phaseRules.exec).toContain("Keep cohesive single-domain changes inline");
    expect(migratedV11.phaseRules.review).toContain("within this single context");
    expect(migratedV11.specialists.find((s) => s.id === "backend")?.mandatorySkillActivation).toBe(
      false,
    );
    expect(migratedV11.specialists.find((s) => s.id === "qa")?.mandatorySkillActivation).toBe(
      false,
    );
    expect(migratedV11.specialists.find((s) => s.id === "review")?.mandatorySkillActivation).toBe(
      false,
    );
    expect(migratedV11.specialists.find((s) => s.id === "ui")?.mandatorySkillActivation).toBe(true);

    const customV11ExecRule = "- [Phase: Execution] Custom user rule preserved.";
    const migratedV11Custom = agentHarnessSettings.migrate!(
      {
        ...DEFAULT_AGENT_HARNESS_SETTINGS,
        reviewGateMode: "pr-only",
        phaseRules: {
          ...DEFAULT_AGENT_HARNESS_SETTINGS.phaseRules,
          exec: customV11ExecRule,
        },
      },
      11,
    ) as typeof DEFAULT_AGENT_HARNESS_SETTINGS;
    expect(migratedV11Custom.reviewGateMode).toBe("pr-only");
    expect(migratedV11Custom.phaseRules.exec).toBe(customV11ExecRule);
  });

  it("resolveTargetAgentAndModel enforces Agent -> Model two-stage cascade with host provider fallback and model validation", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const hostProviders: HostProviderRuntimeInfo[] = [
      {
        provider: "antigravity",
        enabled: true,
        status: "ready",
        defaultModel: "gemini-4-neon",
        models: [
          {
            id: "gemini-4-hydrogen",
            thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }],
          },
          {
            id: "gemini-4-neon",
            isDefault: true,
            thinkingOptions: [{ id: "medium" }, { id: "high" }],
          },
          {
            id: "gemini-4-argon",
            thinkingOptions: [{ id: "medium" }, { id: "high" }],
          },
          {
            id: "gemini-4-carbon",
            thinkingOptions: [{ id: "high" }],
          },
        ],
      },
      {
        provider: "codex",
        enabled: false,
        status: "disabled",
        models: [{ id: "pro" }],
      },
    ];

    // 1. Empty preferredProvider inherits active enabled host provider
    const uiSpec = findSpecialist(config, "ui")!;
    const inherited = resolveTargetAgentAndModel({
      config,
      specialist: uiSpec,
      activeSessionProvider: "antigravity",
      hostProviders,
      tier: "standard",
      phase: "exec",
    });
    expect(inherited.provider).toBe("antigravity");
    expect(inherited.model).toBe("gemini-4-hydrogen");
    expect(inherited.thinkingOptionId).toBe("high");
    expect(inherited.fallbackReason).toBeNull();

    // 2. Disabled preferredProvider falls back cleanly to enabled provider & rejects incompatible modelOverride
    const disabledCodexSpec = {
      ...uiSpec,
      preferredProvider: "codex",
      modelOverride: "codex-only-model",
    };
    const fellBack = resolveTargetAgentAndModel({
      config,
      specialist: disabledCodexSpec,
      activeSessionProvider: "antigravity",
      hostProviders,
      tier: "plan",
      phase: "design",
    });
    expect(fellBack.provider).toBe("antigravity");
    expect(fellBack.model).toBe("gemini-4-neon");
    expect(fellBack.fallbackReason).toBeTruthy();

    // 3. Deprecated gemini-3 modelOverride or invalid currentModel is rejected cleanly
    const deprecatedSpec = {
      ...uiSpec,
      modelOverride: "gemini-3-flash",
    };
    const cleanTarget = resolveTargetAgentAndModel({
      config,
      specialist: deprecatedSpec,
      activeSessionProvider: "antigravity",
      hostProviders,
      tier: "review",
      phase: "review",
    });
    expect(cleanTarget.model).toBe("gemini-4-neon");
    expect(cleanTarget.fallbackReason).toContain("model");
  });

  it("clears modelLockedByUser on rejected invalid/cross-provider user models and aligns resolveBannerPhase review precedence", () => {
    const config = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const uiSpec = findSpecialist(config, "ui")!;
    const reviewSpec = findSpecialist(config, "review")!;
    const hostProviders = [
      {
        provider: "antigravity",
        enabled: true,
        models: [
          { id: "gemini-4-hydrogen" },
          { id: "gemini-4-neon" },
          { id: "gemini-4-carbon" },
          { id: "gemini-4-argon" },
        ],
      },
    ];

    // Invalid/deprecated currentModel rejected -> modelLockedByUser MUST be false even if userModelLocked=true
    const rejectedDeprecated = resolveTargetAgentAndModel({
      config,
      specialist: uiSpec,
      activeSessionProvider: "antigravity",
      hostProviders,
      tier: "plan",
      phase: "design",
      currentModel: "gemini-3-flash",
      userModelLocked: true,
    });
    expect(rejectedDeprecated.model).toBe("gemini-4-neon");
    expect(rejectedDeprecated.modelLockedByUser).toBe(false);

    // Cross-provider requestedModel rejected -> modelLockedByUser MUST be false even if userModelLocked=true
    const rejectedCrossProvider = resolveTargetAgentAndModel({
      config,
      specialist: uiSpec,
      activeSessionProvider: "antigravity",
      hostProviders,
      tier: "standard",
      phase: "exec",
      requestedModel: "flash",
      userModelLocked: true,
    });
    expect(rejectedCrossProvider.model).toBe("gemini-4-hydrogen");
    expect(rejectedCrossProvider.modelLockedByUser).toBe(false);

    // resolveBannerPhase: review / *-reviewer role takes precedence over plan tier unless explicit phase is provided
    const reviewerRoleSpec = {
      ...reviewSpec,
      id: "be-reviewer",
      rolePromptTemplate: undefined,
    };
    const reviewBannerOnPlanTier = buildSystemPromptBanner({
      config,
      specialist: reviewerRoleSpec,
      tier: "plan",
      targetModel: "gemini-4-argon",
      roleMatchedRule: "test",
      provider: "antigravity",
    });
    expect(reviewBannerOnPlanTier).toContain("[Phase: Review Gate]");
    expect(reviewBannerOnPlanTier).toContain("phase=review");

    const explicitDesignOverride = buildSystemPromptBanner({
      config,
      specialist: reviewerRoleSpec,
      tier: "plan",
      phase: "design",
      targetModel: "gemini-4-carbon",
      roleMatchedRule: "test",
      provider: "antigravity",
    });
    expect(explicitDesignOverride).toContain("[Phase: Design & Planning]");
    expect(explicitDesignOverride).toContain("phase=design");

    // Design-phase antigravity non-leaf banner warns against Model: "inherit" writable subagents and avoids plan model in create_agent hint
    const archSpec = findSpecialist(config, "architect")!;
    const designAntigravityBanner = buildSystemPromptBanner({
      config,
      specialist: archSpec,
      tier: "plan",
      phase: "design",
      targetModel: "gemini-4-neon",
      roleMatchedRule: "label:role",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(designAntigravityBanner).toContain(
      'do NOT spawn writable execution subagents with `Model: "inherit"`',
    );
    expect(designAntigravityBanner).toContain('ALWAYS pass `Workspace: "share"`');
    expect(designAntigravityBanner).toContain('provider: "antigravity/gemini-4-hydrogen"');
    expect(designAntigravityBanner).not.toContain('provider: "antigravity/gemini-4-neon"');

    const execAntigravityBanner = buildSystemPromptBanner({
      config,
      specialist: archSpec,
      tier: "standard",
      phase: "exec",
      targetModel: "gemini-4-hydrogen",
      roleMatchedRule: "label:role",
      provider: "antigravity",
      isLeaf: false,
    });
    expect(execAntigravityBanner).not.toContain(
      'do NOT spawn writable execution subagents with `Model: "inherit"`',
    );

    // Federation Bridge also emits the Model: "inherit" guard during phase=design (with or without handoffEnabled specialists)
    const fedBase = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS, null, "/repo", {
      summary: {
        projectSlug: "fed-design-guard",
        preset: "go-api",
        manifestPath: "/repo/.agents/agent-team.json",
        checkoutRoot: "/repo",
        mainRepoRoot: "/repo",
        hasLocalAntigravityPlugin: true,
        targets: ["antigravity"],
        localFederatedTargets: ["antigravity"],
        roles: ["fe-pm"],
      },
      specialists: [
        {
          ...archSpec,
          id: "fe-pm",
          handoffEnabled: true,
        },
      ],
    });
    const fedDesignWithHandoffs = buildSystemPromptBanner({
      config: fedBase,
      specialist: fedBase.specialists[0]!,
      tier: "plan",
      phase: "design",
      targetModel: "gemini-4-carbon",
      roleMatchedRule: "label:role",
      provider: "antigravity",
      isLeaf: false,
      isSpawnedSpecialist: false,
    });
    expect(fedDesignWithHandoffs).toContain("[Agent Harness — Federation Bridge]");
    expect(fedDesignWithHandoffs).toContain(
      'do NOT spawn writable execution subagents with `Model: "inherit"`',
    );
    expect(fedDesignWithHandoffs).toContain('ALWAYS pass `Workspace: "share"`');
    expect(fedDesignWithHandoffs).toContain('"harness.leaf": "1"');

    const fedNoHandoffs = {
      ...fedBase,
      specialists: fedBase.specialists.map((s) => Object.assign({}, s, { handoffEnabled: false })),
    };
    const fedDesignNoHandoffs = buildSystemPromptBanner({
      config: fedNoHandoffs,
      specialist: fedNoHandoffs.specialists[0]!,
      tier: "plan",
      phase: "design",
      targetModel: "gemini-4-carbon",
      roleMatchedRule: "label:role",
      provider: "antigravity",
      isLeaf: false,
      isSpawnedSpecialist: false,
    });
    expect(fedDesignNoHandoffs).toContain("[Agent Harness — Federation Bridge]");
    expect(fedDesignNoHandoffs).toContain(
      'do NOT spawn writable execution subagents with `Model: "inherit"`',
    );
    expect(fedDesignNoHandoffs).not.toContain("Review Gate (");

    const fedExecRoot = buildSystemPromptBanner({
      config: fedBase,
      specialist: fedBase.specialists[0]!,
      tier: "standard",
      phase: "exec",
      targetModel: "gemini-4-hydrogen",
      roleMatchedRule: "default_general",
      provider: "antigravity",
      isLeaf: false,
      isSpawnedSpecialist: false,
    });
    expect(fedExecRoot).toContain("[Agent Harness — Federation Bridge]");
    expect(fedExecRoot).toContain("- Review Gate Mode: risk-based (source: global)");
    expect(fedExecRoot).not.toContain(">10 non-test files, >3 shards");
    expect(fedExecRoot).toContain('labels: { "role": "<targetRole>", "harness.leaf": "1" }');

    const fedExecUnattended = buildSystemPromptBanner({
      config: fedBase,
      specialist: fedBase.specialists[0]!,
      tier: "standard",
      phase: "exec",
      targetModel: "gemini-4-hydrogen",
      roleMatchedRule: "default_general",
      provider: "antigravity",
      isLeaf: false,
      isSpawnedSpecialist: false,
      isUnattendedWorkflow: true,
    });
    expect(fedExecUnattended).toContain("[Agent Harness — Federation Bridge]");
    expect(fedExecUnattended).not.toContain("Review Gate (");
  });

  it("includes sanitized phaseRule and Read-Only enforcement in Federation Bridge without dumping rolePromptTemplate, and strips cleanly", () => {
    const federatedConfig = resolveEffectiveHarnessConfig(
      DEFAULT_AGENT_HARNESS_SETTINGS,
      null,
      "/repo",
      {
        summary: {
          projectSlug: "fed-phase",
          preset: "go-api",
          manifestPath: "/repo/.agents/agent-team.json",
          checkoutRoot: "/repo",
          mainRepoRoot: "/repo",
          hasLocalAntigravityPlugin: true,
          targets: ["antigravity", "claude"],
          localFederatedTargets: ["antigravity", "claude"],
          roles: ["fe-pm", "be-reviewer"],
        },
        specialists: [
          {
            id: "fe-pm",
            name: "Product Manager",
            shortLabel: "fe-pm",
            description: "PM",
            icon: "FileText",
            enabled: true,
            builtIn: false,
            readonly: false,
            preferredProvider: "antigravity",
            preferredTier: "plan",
            modelOverride: "",
            lockTierOnLabel: false,
            handoffEnabled: false,
            handoffPriority: 10,
            handoffTitlePrefix: "[fe-pm]",
            handoffDefaultPrompt: "PM",
            syncToDaemonProfile: false,
            primarySkills: ["deliver-prd"],
            mandatorySkillActivation: false,
            docsFocus: [],
            qualityGates: [],
            rolePromptTemplate: "MULTI_LINE_LOCAL_PLUGIN_TEMPLATE\nLine 2 should not leak",
            lazyToolSlice: "pm.yaml",
            allowedMcpServers: [],
            excludedMcpServers: [],
            injectedMcpServers: [],
            aliases: ["pm"],
            matchPatterns: [],
            profileFilename: "product-specialist.json",
          },
          {
            id: "be-reviewer",
            name: "Backend Reviewer",
            shortLabel: "be-reviewer",
            description: "Reviewer",
            icon: "ShieldCheck",
            enabled: true,
            builtIn: false,
            readonly: true,
            preferredProvider: "antigravity",
            preferredTier: "review",
            modelOverride: "",
            lockTierOnLabel: true,
            handoffEnabled: true,
            handoffPriority: 20,
            handoffTitlePrefix: "[be-reviewer]",
            handoffDefaultPrompt: "Review",
            syncToDaemonProfile: false,
            primarySkills: [],
            mandatorySkillActivation: false,
            docsFocus: [],
            qualityGates: [],
            rolePromptTemplate: "REVIEWER_LOCAL_PLUGIN_TEMPLATE",
            lazyToolSlice: "review.yaml",
            allowedMcpServers: [],
            excludedMcpServers: [],
            injectedMcpServers: [],
            aliases: ["review"],
            matchPatterns: [],
            profileFilename: "security-review.json",
          },
        ],
      },
    );

    const agDesignBridge = buildSystemPromptBanner({
      config: federatedConfig,
      specialist: federatedConfig.specialists[0],
      tier: "plan",
      phase: "design",
      targetModel: "gemini-4-carbon",
      roleMatchedRule: "slash:/grill-me",
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
    });
    expect(agDesignBridge).toContain("[Agent Harness — Federation Bridge]");
    expect(agDesignBridge).toContain("[Phase: Design & Planning]");
    expect(agDesignBridge).toContain("`exit_plan_mode`");
    expect(agDesignBridge).not.toContain("`ExitPlanMode`");
    expect(agDesignBridge).not.toContain("`harness_handoff`");
    expect(agDesignBridge).not.toContain("MULTI_LINE_LOCAL_PLUGIN_TEMPLATE");
    expect(agDesignBridge).not.toContain("Read-Only Specialist Enforcement");

    const readonlyBridge = buildSystemPromptBanner({
      config: federatedConfig,
      specialist: federatedConfig.specialists[1],
      tier: "review",
      phase: "review",
      targetModel: "claude-sonnet-4",
      roleMatchedRule: "slash:/ocr",
      homeDir: "/tmp/mock-home",
      provider: "claude",
    });
    expect(readonlyBridge).toContain("Read-Only Specialist Enforcement (CRITICAL)");
    expect(readonlyBridge).toContain("[Phase: Review Gate]");
    expect(readonlyBridge).not.toContain("REVIEWER_LOCAL_PLUGIN_TEMPLATE");

    const stripped = stripHarnessBannerFromSystemPrompt(
      `${agDesignBridge}\n\nProject user instructions stay intact.`,
    );
    expect(stripped).toBe("Project user instructions stay intact.");

    const multiLineRuleConfig = {
      ...federatedConfig,
      phaseRules: {
        ...federatedConfig.phaseRules,
        design: "Design rule line 1\nDesign rule line 2",
      },
    };
    const multiLineBridge = buildSystemPromptBanner({
      config: multiLineRuleConfig,
      specialist: federatedConfig.specialists[0],
      tier: "plan",
      phase: "design",
      targetModel: "gemini-4-carbon",
      roleMatchedRule: "slash:/grill-me",
      homeDir: "/tmp/mock-home",
      provider: "antigravity",
    });
    expect(multiLineBridge).toContain("- Design rule line 1\n- Design rule line 2");
    expect(stripHarnessBannerFromSystemPrompt(`${multiLineBridge}\n\nKept body line.`)).toBe(
      "Kept body line.",
    );
  });
});

describe("Agent Team Visual Editor Utils", () => {
  const sampleCatalog: AgentTeamCatalogData = {
    roles: [
      {
        id: "fe-uiux",
        team: "fe",
        title: "UI/UX Lead",
        readonly: false,
        recommended_model: "inherit",
        requires_mcp: ["serena"],
        requires_guards: ["guard-serena-nomem"],
      },
      {
        id: "be-reviewer",
        team: "be",
        title: "Backend Reviewer (Read-Only)",
        readonly: true,
        recommended_model: "pro",
        requires_mcp: ["serena", "postgres-ro"],
        requires_guards: ["guard-sql-ro"],
      },
    ],
    capabilities: [
      {
        id: "matt-sdd",
        title: "Spec-Driven Dev",
        description: "OpenSpec + contracts",
        requires_mcp: ["serena"],
        requires_guards: ["guard-git-safety"],
        enables_flow: { openspec: true, contracts: true },
      },
    ],
    mcp_sources: [
      {
        id: "serena",
        description: "Symbol intelligence",
        implies_guards: ["guard-serena-nomem"],
      },
      {
        id: "postgres-ro",
        description: "Read-only Postgres",
        implies_guards: ["guard-sql-ro"],
      },
    ],
    guards: [
      { id: "guard-serena-nomem", description: "Disable Serena memory" },
      { id: "guard-sql-ro", description: "Read-only SQL" },
      { id: "guard-git-safety", description: "No force push" },
    ],
  };

  const samplePreset: AgentTeamPresetData = {
    id: "go-api",
    title: "Go API",
    description: "Go backend",
    roles: ["be-reviewer"],
    capabilities: [],
    mcp_sources: ["serena"],
    guards: ["guard-serena-nomem"],
    flow: { openspec: false, contracts: true, workflows: false, scaffold_docs: true },
  };

  it("normalizes bindings, defaults targets to antigravity, and preserves compatible bindings on preset switch", () => {
    const initialized = createManifestFromPreset("go-api", samplePreset, "My_Demo Repo", {
      targets: ["claude-code", "codex"],
      existingBindings: {
        "be-reviewer": { provider: "claude-code", tier: "review", model: "claude-sonnet-4" },
        "unused-role": { provider: "codex", tier: "flash" },
      },
    });

    expect(initialized.project_slug).toBe("my-demo-repo");
    expect(initialized.targets).toEqual(["claude", "codex"]);
    expect(initialized.bindings["be-reviewer"]).toEqual({
      provider: "claude",
      tier: "review",
      model: "claude-sonnet-4",
    });
    expect(initialized.bindings["unused-role"]).toBeUndefined();

    const emptyTargets = normalizeEditableManifest({
      project_slug: "!!!",
      targets: [],
      roles: ["fe-uiux", "../escape", "bad role"],
      capabilities: ["matt-sdd", "../bad-cap"],
      mcp_sources: ["serena", "/etc/passwd"],
      guards: ["guard-git-safety", "a/b"],
      bindings: {
        "fe-uiux": { provider: "OpenCode", tier: "flash" },
      },
    });
    expect(emptyTargets.targets).toEqual(["antigravity"]);
    expect(emptyTargets.project_slug).toBe("project");
    expect(emptyTargets.roles).toEqual(["fe-uiux"]);
    expect(emptyTargets.capabilities).toEqual(["matt-sdd"]);
    expect(emptyTargets.mcp_sources).toEqual(["serena"]);
    expect(emptyTargets.guards).toEqual(["guard-git-safety"]);
    expect(emptyTargets.bindings["fe-uiux"]?.provider).toBe("opencode");
  });

  it("auto-adds recommended deps on toggle while preserving manual guard uncheck and missing advisory", () => {
    let manifest = createManifestFromPreset("go-api", samplePreset, "demo");

    const roleAdded = toggleRoleWithAutoDeps(manifest, "fe-uiux", sampleCatalog);
    manifest = roleAdded.manifest;
    expect(manifest.roles).toContain("fe-uiux");

    const capAdded = toggleCapabilityWithAutoDeps(manifest, "matt-sdd", sampleCatalog);
    manifest = capAdded.manifest;
    expect(manifest.capabilities).toContain("matt-sdd");
    expect(manifest.flow.openspec).toBe(true);
    expect(manifest.guards).toContain("guard-git-safety");
    expect(capAdded.autoAdded).toContain("Guard: guard-git-safety");

    const mcpAdded = toggleMcpWithAutoDeps(manifest, "postgres-ro", sampleCatalog);
    manifest = mcpAdded.manifest;
    expect(manifest.guards).toContain("guard-sql-ro");

    manifest = toggleGuardItem(manifest, "guard-sql-ro");
    expect(manifest.guards).not.toContain("guard-sql-ro");
    const missing = computeMissingRecommendedDeps(manifest, sampleCatalog);
    expect(missing.missingGuards).toContain("guard-sql-ro");
  });

  it("prevents disabling the last target and detects equality accurately", () => {
    const manifest = createManifestFromPreset("go-api", samplePreset, "demo");
    const blocked = toggleTargetItem(manifest, "antigravity");
    expect(blocked.blockedLastTarget).toBe(true);
    expect(blocked.manifest.targets).toEqual(["antigravity"]);

    const addedCodex = toggleTargetItem(manifest, "codex");
    expect(addedCodex.blockedLastTarget).toBe(false);
    expect(areManifestsEqual(manifest, addedCodex.manifest)).toBe(false);

    const sameCopy = normalizeEditableManifest({
      ...manifest,
      bindings: { "be-reviewer": { provider: "claude" } },
    });
    const modifiedBinding = normalizeEditableManifest({
      ...manifest,
      bindings: { "be-reviewer": { provider: "codex" } },
    });
    expect(areManifestsEqual(sameCopy, modifiedBinding)).toBe(false);
    expect(areManifestsEqual(manifest, { ...manifest })).toBe(true);
    expect(areManifestsEqual(manifest, { ...manifest, review_gate_mode: "off" })).toBe(false);
    expect(
      areManifestsEqual(
        { ...manifest, review_gate_mode: "pr-only" },
        { ...manifest, review_gate_mode: "pr-only" },
      ),
    ).toBe(true);
  });
});

describe("honorPreferredProvider and tightened isModelCompatibleWithProvider", () => {
  it("skips cross-provider specialist.modelOverride when honorPreferredProvider is false without losing provider context", () => {
    const config = resolveEffectiveHarnessConfig({
      ...DEFAULT_AGENT_HARNESS_SETTINGS,
      honorSpecialistPreferredProvider: true,
    });
    const uiSpec = findSpecialist(config, "ui")!;
    const crossProviderSpec = {
      ...uiSpec,
      preferredProvider: "antigravity",
      modelOverride: "my-custom-antigravity-model",
    };

    const target = resolveTargetAgentAndModel({
      config,
      specialist: crossProviderSpec,
      requestedProvider: "claude",
      activeSessionProvider: "claude",
      tier: "standard",
      phase: "exec",
      allowProviderFallback: false,
      honorPreferredProvider: false,
    });

    expect(target.provider).toBe("claude");
    expect(target.model).toBe("flash");
    expect(target.fallbackReason).toContain(
      "skipped_cross_provider_override:my-custom-antigravity-model",
    );

    // Same-provider override (including alias like claude-code) is still applied when honorPreferredProvider is false
    const sameProviderSpec = {
      ...uiSpec,
      preferredProvider: "claude-code",
      modelOverride: "sonnet",
    };
    const sameTarget = resolveTargetAgentAndModel({
      config,
      specialist: sameProviderSpec,
      requestedProvider: "claude",
      activeSessionProvider: "claude",
      tier: "standard",
      phase: "exec",
      allowProviderFallback: false,
      honorPreferredProvider: false,
    });
    expect(sameTarget.provider).toBe("claude");
    expect(sameTarget.model).toBe("sonnet");
  });

  it("rejects incompatible cross-provider prefixes in offline isModelCompatibleWithProvider", () => {
    expect(isModelCompatibleWithProvider("antigravity", "o4-mini")).toBe(false);
    expect(isModelCompatibleWithProvider("antigravity", "custom/pro")).toBe(false);
    expect(isModelCompatibleWithProvider("antigravity", "headroom/pro")).toBe(false);
    expect(isModelCompatibleWithProvider("antigravity", "gemini-4-neon")).toBe(true);

    expect(isModelCompatibleWithProvider("claude", "gpt-5.4")).toBe(false);
    expect(isModelCompatibleWithProvider("claude", "o1-preview")).toBe(false);
    expect(isModelCompatibleWithProvider("claude", "o3-mini")).toBe(false);
    expect(isModelCompatibleWithProvider("claude", "o4-mini")).toBe(false);
    expect(isModelCompatibleWithProvider("claude", "custom/pro")).toBe(false);
    expect(isModelCompatibleWithProvider("claude", "sonnet")).toBe(true);

    expect(isModelCompatibleWithProvider("codex", "custom/pro")).toBe(false);
    expect(isModelCompatibleWithProvider("codex", "gpt-5.4")).toBe(true);

    expect(isModelCompatibleWithProvider("pi", "claude-sonnet-4")).toBe(false);
    expect(isModelCompatibleWithProvider("pi", "gpt-5.4")).toBe(false);
    expect(isModelCompatibleWithProvider("pi", "o4-mini")).toBe(false);
    expect(isModelCompatibleWithProvider("pi", "headroom/pro")).toBe(true);
  });

  it("never instructs Antigravity mcp_paseo_create_agent prompts to write reserved paseo.* labels", () => {
    const modes = ["risk-based", "pr-only", "strict"] as const;
    const phases: HarnessPhase[] = ["design", "exec"];

    for (const reviewGateMode of modes) {
      const baseConfig = resolveEffectiveHarnessConfig({
        ...DEFAULT_AGENT_HARNESS_SETTINGS,
        reviewGateMode,
      });
      const generalSpec = findSpecialist(baseConfig, "general")!;
      const reviewSpec = findSpecialist(baseConfig, "review")!;
      const fedConfig = resolveEffectiveHarnessConfig(
        {
          ...DEFAULT_AGENT_HARNESS_SETTINGS,
          reviewGateMode,
        },
        null,
        undefined,
        {
          summary: {
            projectSlug: "paseo",
            preset: "core",
            manifestPath: "/tmp/mock-repo/.agents/agent-team.json",
            checkoutRoot: "/tmp/mock-repo",
            mainRepoRoot: "/tmp/mock-repo",
            hasLocalAntigravityPlugin: true,
            targets: ["antigravity"],
            localFederatedTargets: ["antigravity"],
            roles: ["general", "review"],
            reviewGateMode,
          },
          specialists: [generalSpec, { ...reviewSpec, handoffEnabled: true }],
        },
      );

      for (const phase of phases) {
        const tier = phase === "design" ? "plan" : "standard";
        for (const isFederatedLocal of [false, true]) {
          const effective = isFederatedLocal ? fedConfig : baseConfig;
          const banner = buildSystemPromptBanner({
            config: effective,
            specialist: findSpecialist(effective, "general")!,
            tier,
            targetModel: phase === "design" ? "gemini-4-neon" : "gemini-4-hydrogen",
            phase,
            roleMatchedRule: "default_general",
            homeDir: "/tmp/mock-home",
            provider: "antigravity",
            isLeaf: false,
            includeEnterPlanToolHint: phase === "exec",
          });
          expect(banner).toContain("mcp_paseo_create_agent");
          expect(banner).not.toMatch(/mcp_paseo_create_agent[^\n]*"paseo\./);
          if (phase === "exec") {
            expect(banner).toContain("harness_enter_plan");
          } else {
            expect(banner).not.toContain("Plan Mode Escalation (`harness_enter_plan`)");
          }
        }
      }
    }
  });
});
