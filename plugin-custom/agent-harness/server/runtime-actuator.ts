import type { PaseoAgentHandle, PaseoApi } from "./paseo-types.js";
import type {
  EffectiveHarnessConfig,
  HarnessAgentMetadata,
  HarnessPhase,
  HarnessSpecialistConfig,
  HarnessSwitchApplyAction,
  HostProviderRuntimeInfo,
  JsonValue,
  MatrixTier,
} from "../shared/types.js";
import {
  findSpecialist,
  isNativePlanModeSupported,
  normalizeProviderName,
  resolveEffectiveHarnessConfig,
  resolveResumeExecutionMode,
  resolveTargetAgentAndModel,
} from "../shared/config-resolver.js";
import {
  HARNESS_ENTER_PLAN_TOOL_NAME,
  type HarnessEnterPlanToolOutput,
  type HarnessSwitchTierInput,
  type HarnessSwitchTierOutput,
} from "../shared/contracts.js";
import {
  isProviderUnmanagedOrBypassed,
  resolveModelBypassStatus,
} from "../shared/intent-detector.js";
import { isReadOnlyRoleOrSpecialist } from "../shared/lifecycle-state.js";
import { evaluateTurn } from "../shared/turn-policy-engine.js";
import { normalizeTierAlias } from "../shared/config-resolver.js";
import { HARNESS_METADATA_KEY, type DomainRole } from "../shared/types.js";
import {
  extractSnapshotModeId,
  extractSnapshotModel,
  extractTimelineItems,
  HARNESS_BYPASS_REASON_META_KEY,
  HARNESS_BYPASSED_META_KEY,
  inspectTurnTimeline,
  parseHarnessMetadata,
  resolveRestoredRoleOnStepDown,
} from "../shared/lifecycle-state.js";
import {
  applyManualSwitch as applyManualSwitchToLedger,
  applyPreTurnDecision,
  initLedger,
  ledgerFromMetadata,
  ledgerToMetadata,
  setPinAuthority,
  type SessionStateLedger,
} from "../shared/session-state-ledger.js";
import { DEFAULT_AGENT_HARNESS_SETTINGS } from "../shared/settings.js";
import type { TurnPolicyDecision } from "../shared/turn-policy-engine.js";
import { applyAgentModeOption, applyAgentThinkingOption } from "./agent-controls.js";
import type { HarnessDebugLogger } from "./debug-logger.js";
import {
  emitHarnessTimelineTransition,
  type EmitHarnessTransitionParams,
} from "./timeline-emitter.js";

export interface RuntimeActuatorDependencies {
  readLatestMetadata: (agentId: string) => Promise<HarnessAgentMetadata | null>;
  setLatestMetadata: (
    agentId: string,
    meta: HarnessAgentMetadata,
    handle: { setMetadata: (patch: Record<string, JsonValue>) => Promise<void> },
  ) => Promise<void>;
  getConfig?: (workspaceId?: string | null, cwd?: string | null) => EffectiveHarnessConfig;
  getHostProviders?: (
    paseo: PaseoApi,
  ) => Promise<readonly HostProviderRuntimeInfo[]> | readonly HostProviderRuntimeInfo[];
  emitTimelineEvent?: (
    agentId: string,
    params: Omit<EmitHarnessTransitionParams, "handle">,
  ) => Promise<void>;
  emitTimelineTransitionsEnabled?: () => boolean;
  onManualTierSwitch?: (agentId: string, tier: string) => void;
  onBypassReleased?: (agentId: string) => void;
  debugLogger?: HarnessDebugLogger;
}

type FullAgentHandle = PaseoAgentHandle & {
  reload?: () => Promise<unknown>;
  send?: (prompt: string) => Promise<void>;
};

export async function resolveLiveProviders(
  deps: Pick<RuntimeActuatorDependencies, "getHostProviders">,
  paseo: PaseoApi,
): Promise<readonly HostProviderRuntimeInfo[]> {
  if (deps.getHostProviders) {
    try {
      return await deps.getHostProviders(paseo);
    } catch {
      return [];
    }
  }
  if (!paseo.providers?.snapshot) {
    return [];
  }
  try {
    const snap = await paseo.providers.snapshot();
    let entries: Array<Record<string, unknown>> = [];
    const snapObj = snap as { entries?: unknown[] } | null;
    if (Array.isArray(snapObj?.entries)) {
      entries = snapObj.entries as Array<Record<string, unknown>>;
    } else if (Array.isArray(snap)) {
      entries = snap as Array<Record<string, unknown>>;
    }
    return entries.map((entry) => {
      const rawModels = Array.isArray(entry.models)
        ? (entry.models as Array<Record<string, unknown>>)
        : [];
      const models = rawModels.map((m) => ({
        id: String(m.id ?? ""),
        label: typeof m.label === "string" ? m.label : undefined,
        isDefault: Boolean(m.isDefault),
        thinkingOptions: Array.isArray(m.thinkingOptions)
          ? (m.thinkingOptions as Array<{ id: string; label?: string }>).map((opt) => ({
              id: String(opt.id),
              label: opt.label,
            }))
          : undefined,
      }));
      const defaultModel =
        typeof entry.defaultModel === "string"
          ? entry.defaultModel
          : models.find((m) => m.isDefault)?.id;
      return {
        provider: String(entry.provider ?? ""),
        enabled: Boolean(entry.enabled),
        status: typeof entry.status === "string" ? entry.status : "ready",
        label: typeof entry.label === "string" ? entry.label : undefined,
        defaultModel,
        models,
      };
    });
  } catch {
    return [];
  }
}

function buildFallbackLedgerFromSnapshot(params: {
  meta: HarnessAgentMetadata | null;
  provider: string;
  snapshotModel: string | null;
  currentModeId?: string | null;
  targetTier: string;
  targetPhase: HarnessPhase;
  targetModel: string;
  targetThinking: string | null;
  config: EffectiveHarnessConfig;
}): SessionStateLedger {
  if (params.meta) {
    return ledgerFromMetadata(params.meta);
  }
  return initLedger({
    role: params.config.defaultFallbackRole || "general",
    tier: params.targetTier,
    model: params.snapshotModel ?? params.targetModel,
    thinking: params.targetThinking,
    phase: params.targetPhase,
    roleMatchedRule: "default_general",
    tierMatchedRule: `manual_switch:${params.targetTier}`,
    userModelLocked: false,
    roleLockedByLabel: false,
    authority: "auto",
    resumeModeId: params.currentModeId ?? null,
  });
}

function resolveManualPhase(params: {
  specialist?: HarnessSpecialistConfig;
  meta: HarnessAgentMetadata | null;
  targetPhase?: HarnessPhase;
  resolvedTier: string;
}): HarnessPhase {
  if (params.specialist?.readonly) {
    const role = params.meta?.role ?? "";
    return role === "architect" || role.includes("architect") ? "design" : "review";
  }
  if (params.targetPhase) {
    return params.targetPhase;
  }
  if (params.resolvedTier === "plan") {
    return "design";
  }
  if (params.resolvedTier === "review") {
    return "review";
  }
  return "exec";
}

function resolveManualRecommendedMode(params: {
  isReadonlyPlanLocked: boolean;
  nextPhase: HarnessPhase;
  planModeSupported: boolean;
  observedModeId: string | null;
  meta: HarnessAgentMetadata | null;
  previousTier: string | null;
  baseConfig: EffectiveHarnessConfig;
  normalizedProvider: string;
  initialResumeModeId: string | null;
}): { recommendedModeId: string | null; nextResumeModeId: string | null } {
  let recommendedModeId: string | null = null;
  let nextResumeModeId = params.initialResumeModeId;

  if (params.isReadonlyPlanLocked) {
    return { recommendedModeId: "plan", nextResumeModeId };
  }
  if (
    (params.nextPhase === "design" || params.nextPhase === "review") &&
    params.planModeSupported
  ) {
    if (params.observedModeId && params.observedModeId !== "plan") {
      nextResumeModeId = params.observedModeId;
    }
    return { recommendedModeId: "plan", nextResumeModeId };
  }
  if (
    params.observedModeId === "plan" ||
    params.meta?.phase === "design" ||
    params.meta?.phase === "review" ||
    params.previousTier === "plan"
  ) {
    recommendedModeId = resolveResumeExecutionMode(
      params.baseConfig,
      params.normalizedProvider,
      nextResumeModeId,
    );
  }
  return { recommendedModeId, nextResumeModeId };
}

function resolvePreTurnTargetMode(params: {
  decisionPhase: HarnessPhase;
  previousPhase: HarnessPhase;
  currentModeId?: string | null;
  planModeSupported: boolean;
  isReadOnly: boolean;
  initialResumeModeId: string | null;
  config: EffectiveHarnessConfig;
  normalizedProvider: string;
}): { targetModeId: string | null; nextResumeModeId: string | null } {
  let nextResumeModeId = params.initialResumeModeId;
  if (
    (params.decisionPhase === "design" || params.decisionPhase === "review" || params.isReadOnly) &&
    params.planModeSupported
  ) {
    if (params.currentModeId && params.currentModeId !== "plan") {
      nextResumeModeId = params.currentModeId;
    }
    return { targetModeId: "plan", nextResumeModeId };
  }
  if (
    params.decisionPhase === "exec" &&
    (params.previousPhase === "design" ||
      params.previousPhase === "review" ||
      params.currentModeId === "plan")
  ) {
    return {
      targetModeId: resolveResumeExecutionMode(
        params.config,
        params.normalizedProvider,
        nextResumeModeId,
      ),
      nextResumeModeId,
    };
  }
  return { targetModeId: null, nextResumeModeId };
}

export class RuntimeActuator {
  constructor(private readonly deps: RuntimeActuatorDependencies) {}

  private async syncRuntimeSettings(
    paseo: PaseoApi,
    handle: FullAgentHandle,
    agentId: string,
    targetModel: string,
    targetThinking: string | null,
    recommendedModeId: string | null,
  ): Promise<void> {
    await handle.setModel?.(targetModel);
    await applyAgentThinkingOption(paseo, agentId, targetThinking);
    await applyAgentModeOption(paseo, agentId, recommendedModeId);
  }

  private async inspectRunningTurnEffects(
    handle: FullAgentHandle,
    wasRunning: boolean,
    docWhitelistPattern: string | undefined,
  ): Promise<{ hasWriteSideEffects: boolean; latestUserText: string }> {
    if (!wasRunning || !handle.timeline?.refetch) {
      return { hasWriteSideEffects: false, latestUserText: "" };
    }
    try {
      const timelineResult = await handle.timeline.refetch({
        direction: "tail",
        limit: 20,
        wholeTurns: true,
      });
      const items = extractTimelineItems(timelineResult);
      const inspection = inspectTurnTimeline(items, docWhitelistPattern);
      return {
        hasWriteSideEffects: inspection.detectedCodeWrite || inspection.writableSubagentInvoked,
        latestUserText: inspection.latestUserText.trim(),
      };
    } catch {
      return { hasWriteSideEffects: false, latestUserText: "" };
    }
  }

  private async executeManualApplyAction(params: {
    paseo: PaseoApi;
    handle: FullAgentHandle;
    agentId: string;
    targetModel: string;
    targetThinking: string | null;
    recommendedModeId: string | null;
    isPinToggleOnly: boolean;
    wasRunning: boolean;
    hasWriteSideEffects: boolean;
    latestUserText: string;
    immediateEnabled: boolean;
    phaseChanged: boolean;
  }): Promise<HarnessSwitchApplyAction> {
    if (!params.isPinToggleOnly) {
      await this.syncRuntimeSettings(
        params.paseo,
        params.handle,
        params.agentId,
        params.targetModel,
        params.targetThinking,
        params.recommendedModeId,
      );
    }

    const hasReload = typeof params.handle.reload === "function";
    if (!params.isPinToggleOnly && params.wasRunning) {
      if (!params.immediateEnabled || !hasReload) {
        return "applied_next_turn_fallback";
      }
      await params.handle.reload!();
      await this.syncRuntimeSettings(
        params.paseo,
        params.handle,
        params.agentId,
        params.targetModel,
        params.targetThinking,
        params.recommendedModeId,
      );
      const refreshed = await params.handle.refresh?.().catch(() => null);
      if (refreshed?.agent?.status === "error") {
        this.deps.debugLogger?.record({
          event: "tier.switch.reload_error",
          level: "warn",
          agentId: params.agentId,
          detail: {
            reason: "agent_status_error_after_reload",
          },
        });
        return "interrupted_awaiting_user";
      }
      if (
        !params.hasWriteSideEffects &&
        params.latestUserText &&
        typeof params.handle.send === "function"
      ) {
        try {
          await params.handle.send(params.latestUserText);
          return "restarted_and_replayed";
        } catch (error) {
          this.deps.debugLogger?.record({
            event: "tier.switch.replay_error",
            level: "warn",
            agentId: params.agentId,
            detail: {
              error: error instanceof Error ? error.message : String(error),
            },
          });
          return "interrupted_awaiting_user";
        }
      }
      return "interrupted_awaiting_user";
    }

    if (params.immediateEnabled && params.phaseChanged && hasReload) {
      await params.handle.reload!();
      await this.syncRuntimeSettings(
        params.paseo,
        params.handle,
        params.agentId,
        params.targetModel,
        params.targetThinking,
        params.recommendedModeId,
      );
    }
    return "applied_idle";
  }

  private async emitManualSwitchTimeline(params: {
    agentId: string;
    handle: FullAgentHandle;
    provider: string;
    nextMeta: HarnessAgentMetadata;
    previousTier: string | null;
    canonicalTier: MatrixTier;
    previousModel: string | null;
    targetModel: string;
    nextPhase: HarnessPhase;
    transitionReason: string;
    shouldEmit: boolean;
  }): Promise<void> {
    if (!params.shouldEmit || !params.handle) {
      return;
    }
    await emitHarnessTimelineTransition(params.handle, {
      transitionKind: "manual_switch",
      role: params.nextMeta.role,
      fromTier: params.previousTier,
      toTier: params.canonicalTier,
      fromModel: params.previousModel,
      toModel: params.targetModel,
      phase: params.nextPhase,
      reason: params.transitionReason,
      turnNumber: params.nextMeta.turnCount,
      onError: (error, kind) => {
        this.deps.debugLogger?.record({
          event: "timeline.emit.error",
          level: "warn",
          agentId: params.agentId,
          role: params.nextMeta.role,
          phase: params.nextMeta.phase,
          provider: params.provider,
          model: params.targetModel,
          detail: {
            source: "rpc_manual_switch",
            transitionKind: kind,
            error: error instanceof Error ? error.message : String(error),
          },
        });
      },
    });
    if (!this.deps.emitTimelineEvent) {
      return;
    }
    try {
      await this.deps.emitTimelineEvent(params.agentId, {
        transitionKind: "manual_switch",
        role: params.nextMeta.role,
        fromTier: params.previousTier,
        toTier: params.canonicalTier,
        fromModel: params.previousModel,
        toModel: params.targetModel,
        phase: params.nextPhase,
        reason: params.transitionReason,
        turnNumber: params.nextMeta.turnCount,
      });
    } catch {
      // Never fail manual switch because timeline annotation errored
    }
  }

  private maybeRestoreManualResolvedTarget(params: {
    meta: HarnessAgentMetadata | null;
    nextPhase: HarnessPhase;
    previousTier: string | null;
    targetTier: string;
    provider: string;
    liveHostProviders: readonly HostProviderRuntimeInfo[];
    effectiveConfig: EffectiveHarnessConfig | null | undefined;
    baseConfig: EffectiveHarnessConfig;
    initialTarget: ReturnType<typeof resolveTargetAgentAndModel>;
  }) {
    const { meta, nextPhase, previousTier, initialTarget, effectiveConfig } = params;
    if (!meta || !effectiveConfig || nextPhase !== "exec") {
      return initialTarget;
    }
    const isTargetExecTier = initialTarget.tier === "fast" || initialTarget.tier === "standard";
    const wasInDesign =
      meta.phase === "design" || previousTier === "plan" || previousTier === "deep";
    const isManualStepDown = wasInDesign && isTargetExecTier;
    const hasPreviousRole =
      (meta.phase === "review" || isTargetExecTier) && Boolean(meta.previousRole);
    if (!isManualStepDown && !hasPreviousRole) {
      return initialTarget;
    }
    const roleRestore = resolveRestoredRoleOnStepDown(meta, {
      effectiveConfig,
      allowPlanningRoleFallback: false,
    });
    if (!roleRestore.roleRestored) {
      return initialTarget;
    }
    const restoredSpecialist = findSpecialist(effectiveConfig, roleRestore.role);
    if (!restoredSpecialist) {
      return initialTarget;
    }
    return resolveTargetAgentAndModel({
      config: params.baseConfig,
      specialist: restoredSpecialist,
      requestedProvider: params.provider,
      activeSessionProvider: params.provider,
      hostProviders: params.liveHostProviders,
      tier: params.targetTier,
      phase: nextPhase,
      allowProviderFallback: false,
      honorPreferredProvider: false,
    });
  }

  private extractManualSwitchDefaults(params: {
    input: HarnessSwitchTierInput;
    agentSnapshot: ReturnType<FullAgentHandle["current"]> | undefined;
    meta: HarnessAgentMetadata | null;
    effectiveConfig: EffectiveHarnessConfig | null | undefined;
    baseConfig: EffectiveHarnessConfig;
    snapshotModel: string | null;
    liveHostProviders: readonly HostProviderRuntimeInfo[];
  }) {
    const fallbackEnabledProvider =
      params.liveHostProviders.find((p) => p.enabled)?.provider ?? "antigravity";
    const provider = params.agentSnapshot?.provider?.trim() || fallbackEnabledProvider;
    const normalizedProvider = normalizeProviderName(provider);
    const specialist = params.meta?.role
      ? findSpecialist(params.baseConfig, params.meta.role)
      : undefined;
    const previousTier = params.meta?.currentTier ?? null;
    const previousModel: string | null = params.meta?.currentModel ?? params.snapshotModel;
    const previousPhase: HarnessPhase = params.meta?.phase ?? "exec";
    const planModeSupported = isNativePlanModeSupported(params.baseConfig, normalizedProvider);
    const isReadonlyPlanLocked = Boolean(specialist?.readonly && planModeSupported);
    const observedModeId =
      params.input.currentModeId ?? extractSnapshotModeId(params.agentSnapshot);
    const initialResumeModeId = params.meta?.resumeModeId ?? observedModeId ?? null;

    return {
      provider,
      normalizedProvider,
      specialist,
      previousTier,
      previousModel,
      previousPhase,
      planModeSupported,
      isReadonlyPlanLocked,
      observedModeId,
      initialResumeModeId,
    };
  }

  private async resolveManualTargetContext(params: {
    input: HarnessSwitchTierInput;
    paseo: PaseoApi;
    agentSnapshot: ReturnType<FullAgentHandle["current"]> | undefined;
    meta: HarnessAgentMetadata | null;
    effectiveConfig: EffectiveHarnessConfig | null | undefined;
    baseConfig: EffectiveHarnessConfig;
    snapshotModel: string | null;
  }) {
    const liveHostProviders = await resolveLiveProviders(this.deps, params.paseo);
    const defaults = this.extractManualSwitchDefaults({
      input: params.input,
      agentSnapshot: params.agentSnapshot,
      meta: params.meta,
      effectiveConfig: params.effectiveConfig,
      baseConfig: params.baseConfig,
      snapshotModel: params.snapshotModel,
      liveHostProviders,
    });

    const initialTarget = resolveTargetAgentAndModel({
      config: params.baseConfig,
      specialist: defaults.specialist,
      requestedProvider: defaults.provider,
      activeSessionProvider: defaults.provider,
      hostProviders: liveHostProviders,
      tier: params.input.targetTier,
      phase: params.input.targetPhase ?? params.meta?.phase,
      allowProviderFallback: false,
      honorPreferredProvider: false,
    });

    const nextPhase = resolveManualPhase({
      specialist: defaults.specialist,
      meta: params.meta,
      targetPhase: params.input.targetPhase,
      resolvedTier: initialTarget.tier,
    });

    const resolvedTarget = this.maybeRestoreManualResolvedTarget({
      meta: params.meta,
      nextPhase,
      previousTier: defaults.previousTier,
      targetTier: params.input.targetTier,
      provider: defaults.provider,
      liveHostProviders,
      effectiveConfig: params.effectiveConfig,
      baseConfig: params.baseConfig,
      initialTarget,
    });

    const { recommendedModeId, nextResumeModeId } = resolveManualRecommendedMode({
      isReadonlyPlanLocked: defaults.isReadonlyPlanLocked,
      nextPhase,
      planModeSupported: defaults.planModeSupported,
      observedModeId: defaults.observedModeId,
      meta: params.meta,
      previousTier: defaults.previousTier,
      baseConfig: params.baseConfig,
      normalizedProvider: defaults.normalizedProvider,
      initialResumeModeId: defaults.initialResumeModeId,
    });

    return {
      provider: defaults.provider,
      normalizedProvider: defaults.normalizedProvider,
      previousTier: defaults.previousTier,
      previousModel: defaults.previousModel,
      previousPhase: defaults.previousPhase,
      nextPhase,
      canonicalTier: resolvedTarget.tier,
      targetModel: resolvedTarget.model,
      targetThinking: resolvedTarget.thinkingOptionId,
      observedModeId: defaults.observedModeId,
      recommendedModeId,
      nextResumeModeId,
    };
  }

  private async readAgentSnapshotWithRefresh(handle: FullAgentHandle) {
    let agentSnapshot = handle.current?.();
    if (!extractSnapshotModel(agentSnapshot) && typeof handle.refresh === "function") {
      const refreshed = await handle.refresh().catch(() => undefined);
      agentSnapshot = refreshed?.agent ?? agentSnapshot;
    }
    return agentSnapshot;
  }

  private readonly planReplayInFlight = new Set<string>();

  private extractSnapshotProvider(agentSnapshot: unknown): string | undefined {
    const provider = (agentSnapshot as { provider?: unknown } | null | undefined)?.provider;
    return typeof provider === "string" ? provider : undefined;
  }

  private validateBypassOnSwitch(
    agentSnapshot: Awaited<ReturnType<RuntimeActuator["readAgentSnapshotWithRefresh"]>>,
    baseConfig: EffectiveHarnessConfig,
  ): { snapshotModel: string | null; releasedModelBypass: boolean } {
    const snapshotModel = extractSnapshotModel(agentSnapshot);
    const rawMetaRecord = agentSnapshot?.metadata as Record<string, unknown> | undefined;
    const rawHarnessMeta = rawMetaRecord?.[HARNESS_METADATA_KEY] as
      | HarnessAgentMetadata
      | undefined;
    const snapshotBypassed = Boolean(rawMetaRecord?.[HARNESS_BYPASSED_META_KEY]);
    const snapshotBypassReason = rawMetaRecord?.[HARNESS_BYPASS_REASON_META_KEY];
    const provider = this.extractSnapshotProvider(agentSnapshot);

    if (snapshotBypassed && snapshotBypassReason === "explicit") {
      throw new Error("Tier switching is disabled while session is in Direct Mode.");
    }

    const providerUnmanaged = isProviderUnmanagedOrBypassed(provider, baseConfig);
    if (providerUnmanaged) {
      throw new Error("Tier switching is disabled for unmanaged or bypassed providers.");
    }

    const modelBypassStatus = resolveModelBypassStatus({
      provider,
      model: snapshotModel,
      config: baseConfig,
      allowUnmappedBypass: !rawHarnessMeta?.roleLockedByLabel,
    });
    const releasedBypass = Boolean(
      snapshotBypassed &&
      ((snapshotBypassReason === "provider" && provider && !providerUnmanaged) ||
        (snapshotBypassReason === "model" && snapshotModel && !modelBypassStatus.bypassed)),
    );
    if (modelBypassStatus.bypassed || (snapshotBypassed && !releasedBypass)) {
      const msg =
        modelBypassStatus.matchedBy === "unmapped"
          ? "Tier switching is disabled for unmapped models excluded from Harness routing."
          : "Tier switching is disabled for sessions managed natively by Antigravity Orchestrator.";
      throw new Error(msg);
    }
    return { snapshotModel, releasedModelBypass: releasedBypass };
  }

  private buildPlanSwitchResult(
    overrides: Partial<HarnessEnterPlanToolOutput> &
      Pick<HarnessEnterPlanToolOutput, "applyAction" | "message">,
  ): HarnessEnterPlanToolOutput {
    return {
      switched: false,
      alreadyInPlan: false,
      targetRole: "general",
      targetTier: "standard",
      targetModel: null,
      ...overrides,
    };
  }

  private isSessionBypassedForPlanSwitch(params: {
    meta: HarnessAgentMetadata | null;
    provider: string;
    snapshotModel: string | null;
    effectiveConfig: EffectiveHarnessConfig;
    agentSnapshot: unknown;
  }): boolean {
    const { meta, provider, snapshotModel, effectiveConfig, agentSnapshot } = params;
    const rawMetaRecord = (agentSnapshot as { metadata?: unknown } | null | undefined)?.metadata as
      | Record<string, unknown>
      | undefined;
    const snapshotLabels = (agentSnapshot as { labels?: Record<string, string> } | null | undefined)
      ?.labels;
    if (rawMetaRecord?.[HARNESS_BYPASSED_META_KEY]) {
      return true;
    }
    if (isProviderUnmanagedOrBypassed(provider, effectiveConfig)) {
      return true;
    }
    const isExplicitRole = Boolean(meta?.roleLockedByLabel || snapshotLabels?.role);
    return resolveModelBypassStatus({
      provider,
      model: snapshotModel,
      config: effectiveConfig,
      allowUnmappedBypass: !isExplicitRole,
    }).bypassed;
  }

  private evaluatePlanLedgerEligibility(params: {
    meta: HarnessAgentMetadata;
    snapshotModel: string | null;
    effectiveConfig: EffectiveHarnessConfig;
  }): HarnessEnterPlanToolOutput | null {
    const { meta, snapshotModel, effectiveConfig } = params;
    const ledger = ledgerFromMetadata(meta);
    const currentTier = normalizeTierAlias(ledger.desired.tier, ledger.desired.phase);
    const desiredModel = ledger.desired.model ?? snapshotModel;
    if (ledger.desired.phase === "design" || currentTier === "plan" || currentTier === "deep") {
      return this.buildPlanSwitchResult({
        alreadyInPlan: true,
        targetRole: ledger.desired.role,
        targetTier: currentTier,
        targetModel: desiredModel,
        applyAction: "already_in_plan",
        message: "Session is already in Design/Plan mode.",
      });
    }

    const currentSpecialist = findSpecialist(effectiveConfig, ledger.desired.role);
    const lockedOrReadonlyFlags = [
      ledger.desired.phase === "review",
      currentTier === "review",
      currentTier === "max",
      ledger.desired.roleLockedByLabel,
      meta.userModelLocked,
      ledger.desired.authority === "label_lock",
      ledger.desired.authority === "pinned_session",
      Boolean(currentSpecialist?.readonly),
      isReadOnlyRoleOrSpecialist(ledger.desired.role, currentSpecialist),
    ];
    if (lockedOrReadonlyFlags.some(Boolean)) {
      return this.buildPlanSwitchResult({
        targetRole: ledger.desired.role,
        targetTier: currentTier,
        targetModel: desiredModel,
        applyAction: "skipped",
        message: "Plan mode escalation is skipped because this session is locked or read-only.",
      });
    }
    return null;
  }

  private evaluatePlanSwitchEligibility(params: {
    meta: HarnessAgentMetadata | null;
    agentSnapshot: unknown;
    effectiveConfig: EffectiveHarnessConfig;
  }):
    | { ok: false; output: HarnessEnterPlanToolOutput }
    | {
        ok: true;
        meta: HarnessAgentMetadata;
        provider: string;
        snapshotModel: string | null;
        currentModeId: string | null;
      } {
    const { meta, agentSnapshot, effectiveConfig } = params;
    const snapshotRecord = agentSnapshot as
      | { modeId?: string | null; config?: { modeId?: string | null } }
      | null
      | undefined;
    const fallbackRole = (meta?.role as DomainRole | undefined) ?? "general";
    const fallbackTier = meta?.currentTier ?? "standard";
    const snapshotModel = extractSnapshotModel(agentSnapshot) ?? meta?.currentModel ?? null;

    if (
      !effectiveConfig.enabled ||
      !effectiveConfig.phaseLifecycleEnabled ||
      effectiveConfig.autoStepUpPlanOnDiscussion === false
    ) {
      return {
        ok: false,
        output: this.buildPlanSwitchResult({
          targetRole: fallbackRole,
          targetTier: fallbackTier,
          targetModel: snapshotModel,
          applyAction: "skipped",
          message: "Automatic plan mode escalation is disabled in Agent Harness settings.",
        }),
      };
    }

    const provider = this.extractSnapshotProvider(agentSnapshot) ?? "";
    if (
      this.isSessionBypassedForPlanSwitch({
        meta,
        provider,
        snapshotModel,
        effectiveConfig,
        agentSnapshot,
      })
    ) {
      return {
        ok: false,
        output: this.buildPlanSwitchResult({
          targetRole: fallbackRole,
          targetTier: fallbackTier,
          targetModel: snapshotModel,
          applyAction: "skipped",
          message: "Plan mode escalation is skipped because this session bypasses Agent Harness.",
        }),
      };
    }

    if (!meta) {
      return {
        ok: false,
        output: this.buildPlanSwitchResult({
          targetModel: snapshotModel,
          applyAction: "skipped",
          message: "Harness session metadata is not initialized.",
        }),
      };
    }

    const ledgerRejection = this.evaluatePlanLedgerEligibility({
      meta,
      snapshotModel,
      effectiveConfig,
    });
    if (ledgerRejection) {
      return { ok: false, output: ledgerRejection };
    }

    return {
      ok: true,
      meta,
      provider,
      snapshotModel,
      currentModeId: snapshotRecord?.modeId ?? snapshotRecord?.config?.modeId ?? null,
    };
  }

  private scheduleDetachedPlanReplay(params: {
    agentId: string;
    handle: FullAgentHandle;
    replayText: string;
    provider: string;
    role: DomainRole;
  }): boolean {
    const { agentId, handle, replayText, provider, role } = params;
    if (
      typeof handle.reload !== "function" ||
      typeof handle.send !== "function" ||
      this.planReplayInFlight.has(agentId)
    ) {
      return false;
    }
    this.planReplayInFlight.add(agentId);
    setTimeout(() => {
      void (async () => {
        try {
          await handle.reload!();
          await handle.send!(replayText);
        } catch (error) {
          this.deps.debugLogger?.record({
            event: "error",
            level: "warn",
            agentId,
            provider: provider || undefined,
            role,
            phase: "design",
            detail: {
              stage: "harness_enter_plan.replay",
              error: error instanceof Error ? error.message : String(error),
            },
          });
        } finally {
          this.planReplayInFlight.delete(agentId);
        }
      })();
    }, 0);
    return true;
  }

  private async commitPlanSwitchTransition(params: {
    agentId: string;
    paseo: PaseoApi;
    handle: FullAgentHandle;
    effectiveConfig: EffectiveHarnessConfig;
    meta: HarnessAgentMetadata;
    provider: string;
    snapshotModel: string | null;
    currentModeId: string | null;
    reason: string;
    focus?: "architect" | "pm";
  }): Promise<HarnessEnterPlanToolOutput> {
    const {
      agentId,
      paseo,
      handle,
      effectiveConfig,
      meta,
      provider,
      snapshotModel,
      currentModeId,
      reason,
      focus,
    } = params;
    const ledger = ledgerFromMetadata(meta);
    const currentTier = normalizeTierAlias(ledger.desired.tier, ledger.desired.phase);
    const currentSpecialist = findSpecialist(effectiveConfig, ledger.desired.role);
    const preferredRoleId = focus === "pm" ? "pm" : "architect";
    const planSpecialist =
      findSpecialist(effectiveConfig, preferredRoleId) ??
      findSpecialist(effectiveConfig, "architect") ??
      findSpecialist(effectiveConfig, "pm");
    const targetRole: DomainRole = planSpecialist ? planSpecialist.id : ledger.desired.role;

    const liveHostProviders = await resolveLiveProviders(this.deps, paseo);
    const resolvedTarget = resolveTargetAgentAndModel({
      config: effectiveConfig,
      specialist: planSpecialist ?? currentSpecialist,
      activeSessionProvider: provider || "antigravity",
      hostProviders: liveHostProviders,
      tier: "plan",
      phase: "design",
      userModelLocked: false,
      allowProviderFallback: false,
      honorPreferredProvider: false,
    });

    const normalizedTargetProvider = normalizeProviderName(provider || resolvedTarget.provider);
    const { targetModeId, nextResumeModeId } = resolvePreTurnTargetMode({
      config: effectiveConfig,
      normalizedProvider: normalizedTargetProvider,
      planModeSupported: isNativePlanModeSupported(effectiveConfig, normalizedTargetProvider),
      currentModeId,
      initialResumeModeId: ledger.desired.resumeModeId,
      decisionPhase: "design",
      previousPhase: ledger.desired.phase,
      isReadOnly: Boolean(planSpecialist?.readonly),
    });

    const { hasWriteSideEffects, latestUserText } = await this.inspectRunningTurnEffects(
      handle,
      true,
      effectiveConfig.docWhitelistPattern,
    );

    const baselineDecision = evaluateTurn({
      stage: "pre_turn",
      text: reason,
      currentTier,
      currentPhase: ledger.desired.phase,
      currentRole: ledger.desired.role,
      authority: ledger.desired.authority,
      epochCompletedTurns: ledger.desired.epochCompletedTurns,
      config: effectiveConfig,
    });

    const nextLedger = applyPreTurnDecision(
      ledger,
      {
        ...baselineDecision,
        role: targetRole,
        tier: "plan",
        phase: "design",
        roleMatchedRule: "tool:harness_enter_plan",
        tierMatchedRule: "tool:harness_enter_plan",
        transitionKind: "auto_upgrade",
        nextAuthority: "auto",
        changed: true,
        skipReason: null,
      },
      {
        model: resolvedTarget.model,
        thinkingOptionId: resolvedTarget.thinkingOptionId,
        resumeModeId: nextResumeModeId,
      },
    );
    const nextMeta = ledgerToMetadata(nextLedger);
    await this.deps.setLatestMetadata(agentId, nextMeta, handle);
    await this.syncRuntimeSettings(
      paseo,
      handle,
      agentId,
      resolvedTarget.model,
      resolvedTarget.thinkingOptionId,
      targetModeId,
    );

    const previousModel = ledger.desired.model ?? snapshotModel ?? null;
    await emitHarnessTimelineTransition(handle, {
      transitionKind: "auto_upgrade",
      role: nextMeta.role,
      fromTier: currentTier,
      toTier: "plan",
      fromModel: previousModel,
      toModel: resolvedTarget.model,
      phase: "design",
      reason,
      turnNumber: nextMeta.turnCount,
    });

    this.deps.debugLogger?.record({
      event: "turn.transition",
      level: "info",
      agentId,
      provider: provider || undefined,
      role: nextMeta.role,
      phase: "design",
      detail: {
        transitionKind: "auto_upgrade",
        fromTier: currentTier,
        toTier: "plan",
        fromModel: previousModel,
        toModel: resolvedTarget.model,
        reason,
        trigger: HARNESS_ENTER_PLAN_TOOL_NAME,
        hasWriteSideEffects,
      },
    });

    const trimmedReplay = latestUserText?.trim() ?? "";
    const replayed =
      !hasWriteSideEffects &&
      trimmedReplay.length > 0 &&
      this.scheduleDetachedPlanReplay({
        agentId,
        handle,
        replayText: trimmedReplay,
        provider,
        role: nextMeta.role,
      });

    return {
      switched: true,
      alreadyInPlan: false,
      targetRole: nextMeta.role,
      targetTier: "plan",
      targetModel: resolvedTarget.model,
      applyAction: replayed ? "restarting_and_replaying" : "applied_for_next_turn",
      message: replayed
        ? `Switched session to Plan mode (${nextMeta.role} / ${resolvedTarget.model}). Reloading and replaying the latest prompt cleanly.`
        : `Switched session to Plan mode (${nextMeta.role} / ${resolvedTarget.model}) starting from the next turn.`,
    };
  }

  /**
   * Escalates a managed interactive session from execution (`exec`) to Design/Plan mode
   * when invoked by the model via `harness_enter_plan`, reloading & replaying cleanly if no writes occurred.
   */
  async applyModelInitiatedPlanSwitch(params: {
    agentId: string;
    reason: string;
    focus?: "architect" | "pm";
    paseo?: PaseoApi;
  }): Promise<HarnessEnterPlanToolOutput> {
    const { agentId, reason, focus, paseo } = params;
    if (!paseo?.agents?.ref) {
      return this.buildPlanSwitchResult({
        applyAction: "skipped",
        message: "Paseo agent handle API is unavailable.",
      });
    }

    const handle = paseo.agents.ref(agentId) as FullAgentHandle;
    const initialMeta = await this.deps.readLatestMetadata(agentId);
    const agentSnapshot = await this.readAgentSnapshotWithRefresh(handle);
    const rawMetaRecord = agentSnapshot?.metadata as Record<string, unknown> | undefined;
    const meta =
      (await this.deps.readLatestMetadata(agentId)) ??
      initialMeta ??
      (rawMetaRecord?.[HARNESS_METADATA_KEY] as HarnessAgentMetadata | undefined) ??
      null;
    const snapLoc = agentSnapshot as { workspaceId?: string | null; cwd?: string | null } | null;
    const effectiveConfig =
      this.deps.getConfig?.(snapLoc?.workspaceId, snapLoc?.cwd) ??
      resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);

    const eligible = this.evaluatePlanSwitchEligibility({ meta, agentSnapshot, effectiveConfig });
    if (!eligible.ok) {
      return eligible.output;
    }

    return this.commitPlanSwitchTransition({
      agentId,
      paseo,
      handle,
      effectiveConfig,
      meta: eligible.meta,
      provider: eligible.provider,
      snapshotModel: eligible.snapshotModel,
      currentModeId: eligible.currentModeId,
      reason,
      focus,
    });
  }

  private async loadValidatedManualSwitchAgent(agentId: string, handle: FullAgentHandle) {
    let meta = await this.deps.readLatestMetadata(agentId);
    const agentSnapshot = await this.readAgentSnapshotWithRefresh(handle);

    if (!meta && agentSnapshot?.metadata) {
      meta = parseHarnessMetadata(agentSnapshot.metadata);
      if (meta) {
        await this.deps.setLatestMetadata(agentId, meta, handle);
      }
    }

    const effectiveConfig = this.deps.getConfig?.(agentSnapshot?.workspaceId, agentSnapshot?.cwd);
    const baseConfig =
      effectiveConfig ?? resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);
    const { snapshotModel, releasedModelBypass } = this.validateBypassOnSwitch(
      agentSnapshot,
      baseConfig,
    );

    return {
      meta,
      agentSnapshot,
      effectiveConfig,
      baseConfig,
      snapshotModel,
      releasedModelBypass,
    };
  }

  private async finalizeManualSwitchEvents(params: {
    agentId: string;
    handle: FullAgentHandle;
    meta: HarnessAgentMetadata | null;
    nextMeta: HarnessAgentMetadata;
    baseConfig: EffectiveHarnessConfig;
    reason?: string;
    wasRunning: boolean;
    hasWriteSideEffects: boolean;
    applyAction: HarnessSwitchApplyAction;
    targetCtx: {
      provider: string;
      normalizedProvider: string;
      previousTier: string | null;
      canonicalTier: MatrixTier;
      previousModel: string | null;
      targetModel: string;
      previousPhase: HarnessPhase;
      nextPhase: HarnessPhase;
      targetThinking: string | null;
      recommendedModeId: string | null;
    };
  }): Promise<void> {
    const { agentId, handle, meta, nextMeta, baseConfig, reason, targetCtx } = params;
    const timelineEnabled =
      this.deps.emitTimelineTransitionsEnabled !== undefined
        ? this.deps.emitTimelineTransitionsEnabled()
        : baseConfig.emitTimelineTransitions;
    const shouldEmit =
      timelineEnabled &&
      (targetCtx.previousTier !== targetCtx.canonicalTier ||
        targetCtx.nextPhase !== targetCtx.previousPhase ||
        meta === null);
    const transitionReason =
      reason ??
      `Manual tier switch via RPC: ${targetCtx.previousTier ?? "unknown"} -> ${targetCtx.canonicalTier}`;

    await this.emitManualSwitchTimeline({
      agentId,
      handle,
      provider: targetCtx.provider,
      nextMeta,
      previousTier: targetCtx.previousTier,
      canonicalTier: targetCtx.canonicalTier,
      previousModel: targetCtx.previousModel,
      targetModel: targetCtx.targetModel,
      nextPhase: targetCtx.nextPhase,
      transitionReason,
      shouldEmit,
    });

    this.deps.debugLogger?.record({
      event: "tier.switch",
      level: "info",
      agentId,
      role: nextMeta.role,
      phase: nextMeta.phase,
      provider: targetCtx.normalizedProvider,
      model: targetCtx.targetModel,
      detail: {
        fromTier: targetCtx.previousTier,
        toTier: targetCtx.canonicalTier,
        previousTier: targetCtx.previousTier,
        currentTier: targetCtx.canonicalTier,
        fromModel: targetCtx.previousModel,
        toModel: targetCtx.targetModel,
        fromPhase: targetCtx.previousPhase,
        toPhase: targetCtx.nextPhase,
        userModelLocked: nextMeta.userModelLocked,
        reason: reason ?? "rpc:manual_switch",
        turnCount: nextMeta.turnCount,
        targetThinking: targetCtx.targetThinking,
        recommendedModeId: targetCtx.recommendedModeId,
        authority: nextMeta.authority,
        epochId: nextMeta.epochId,
        wasRunning: params.wasRunning,
        hasWriteSideEffects: params.hasWriteSideEffects,
        applyAction: params.applyAction,
      },
    });
  }

  async applyManualSwitch(
    input: HarnessSwitchTierInput,
    paseo: PaseoApi,
  ): Promise<HarnessSwitchTierOutput> {
    const { agentId, reason, pinMode } = input;
    const handle = paseo.agents.ref(agentId) as FullAgentHandle;
    const { meta, agentSnapshot, effectiveConfig, baseConfig, snapshotModel, releasedModelBypass } =
      await this.loadValidatedManualSwitchAgent(agentId, handle);

    const targetCtx = await this.resolveManualTargetContext({
      input,
      paseo,
      agentSnapshot,
      meta,
      effectiveConfig,
      baseConfig,
      snapshotModel,
    });

    const wasRunning = agentSnapshot?.status === "running";
    const { hasWriteSideEffects, latestUserText } = await this.inspectRunningTurnEffects(
      handle,
      wasRunning,
      baseConfig.docWhitelistPattern,
    );

    const baseLedger = buildFallbackLedgerFromSnapshot({
      meta,
      provider: targetCtx.provider,
      snapshotModel,
      currentModeId: targetCtx.observedModeId,
      targetTier: targetCtx.canonicalTier,
      targetPhase: targetCtx.nextPhase,
      targetModel: targetCtx.targetModel,
      targetThinking: targetCtx.targetThinking,
      config: baseConfig,
    });

    const nextLedger = applyManualSwitchToLedger(baseLedger, {
      targetTier: targetCtx.canonicalTier,
      targetPhase: targetCtx.nextPhase,
      targetModel: targetCtx.targetModel,
      targetThinking: targetCtx.targetThinking,
      reason: reason ?? "manual_switch",
      pinMode,
      resumeModeId: targetCtx.nextResumeModeId,
      config: baseConfig,
    });

    const nextMeta = ledgerToMetadata(nextLedger);
    await this.deps.setLatestMetadata(agentId, nextMeta, handle);
    if (releasedModelBypass) {
      await handle
        .setMetadata?.({
          [HARNESS_BYPASSED_META_KEY]: null,
          [HARNESS_BYPASS_REASON_META_KEY]: null,
        })
        .catch(() => {});
      this.deps.onBypassReleased?.(agentId);
      this.deps.debugLogger?.record({
        event: "harness.bypass_released",
        level: "info",
        agentId,
        role: nextMeta.role,
        phase: nextMeta.phase,
        provider: targetCtx.normalizedProvider,
        model: targetCtx.targetModel,
        detail: {
          reason: "manual_tier_switch",
          previousModel: snapshotModel,
          toTier: targetCtx.canonicalTier,
          toPhase: nextMeta.phase,
        },
      });
    }

    const isPinToggleOnly =
      typeof pinMode === "boolean" &&
      targetCtx.previousTier === targetCtx.canonicalTier &&
      targetCtx.nextPhase === targetCtx.previousPhase;
    const immediateEnabled = baseConfig.immediateSwitchOnManualTier !== false;
    const phaseChanged = targetCtx.nextPhase !== targetCtx.previousPhase;
    const applyAction = await this.executeManualApplyAction({
      paseo,
      handle,
      agentId,
      targetModel: targetCtx.targetModel,
      targetThinking: targetCtx.targetThinking,
      recommendedModeId: targetCtx.recommendedModeId,
      isPinToggleOnly,
      wasRunning,
      hasWriteSideEffects,
      latestUserText,
      immediateEnabled,
      phaseChanged,
    });

    this.deps.onManualTierSwitch?.(agentId, targetCtx.canonicalTier);

    await this.finalizeManualSwitchEvents({
      agentId,
      handle,
      meta,
      nextMeta,
      baseConfig,
      reason,
      wasRunning,
      hasWriteSideEffects,
      applyAction,
      targetCtx,
    });

    return {
      agentId,
      previousTier: targetCtx.previousTier,
      currentTier: targetCtx.canonicalTier,
      previousModel: targetCtx.previousModel,
      currentModel: targetCtx.targetModel,
      currentThinking: targetCtx.targetThinking,
      phase: targetCtx.nextPhase,
      recommendedModeId: targetCtx.recommendedModeId,
      recommendedThinkingOptionId: targetCtx.targetThinking,
      applyAction,
      metadata: nextMeta,
    };
  }

  private async emitPreTurnTimeline(params: {
    agentId: string;
    handle: FullAgentHandle;
    decision: TurnPolicyDecision;
    nextMeta: HarnessAgentMetadata;
    prevTier: MatrixTier;
    prevModel: string | null;
    resolvedModel: string;
    config: EffectiveHarnessConfig;
  }): Promise<void> {
    const timelineEnabled =
      this.deps.emitTimelineTransitionsEnabled !== undefined
        ? this.deps.emitTimelineTransitionsEnabled()
        : params.config.emitTimelineTransitions;
    if (
      !timelineEnabled ||
      params.decision.transitionKind === "none" ||
      params.decision.tier === params.prevTier
    ) {
      return;
    }
    await emitHarnessTimelineTransition(params.handle, {
      transitionKind: params.decision.transitionKind,
      role: params.nextMeta.role,
      fromTier: params.prevTier,
      toTier: params.nextMeta.currentTier,
      fromModel: params.prevModel,
      toModel: params.resolvedModel,
      phase: params.nextMeta.phase,
      reason: params.decision.tierMatchedRule,
      turnNumber: params.nextMeta.turnCount,
    });
    if (!this.deps.emitTimelineEvent) {
      return;
    }
    try {
      await this.deps.emitTimelineEvent(params.agentId, {
        transitionKind: params.decision.transitionKind,
        role: params.nextMeta.role,
        fromTier: params.prevTier,
        toTier: params.nextMeta.currentTier,
        fromModel: params.prevModel,
        toModel: params.resolvedModel,
        phase: params.nextMeta.phase,
        reason: params.decision.tierMatchedRule,
        turnNumber: params.nextMeta.turnCount,
      });
    } catch {
      // Best-effort timeline notification
    }
  }

  async applyPreTurnTransition(params: {
    agentId: string;
    paseo: PaseoApi;
    ledger: SessionStateLedger;
    decision: TurnPolicyDecision;
    provider: string;
    config: EffectiveHarnessConfig;
    hostProviders: readonly HostProviderRuntimeInfo[];
    currentModeId?: string | null;
  }): Promise<{ ledger: SessionStateLedger; changed: boolean }> {
    const { agentId, paseo, ledger, decision, provider, config, hostProviders, currentModeId } =
      params;
    const normalizedProvider = normalizeProviderName(provider);
    const specialist = findSpecialist(config, decision.role);
    const resolvedTarget = resolveTargetAgentAndModel({
      config,
      specialist,
      requestedProvider: provider,
      activeSessionProvider: provider,
      hostProviders,
      tier: decision.tier,
      phase: decision.phase,
      allowProviderFallback: false,
      honorPreferredProvider: false,
    });

    const { targetModeId, nextResumeModeId } = resolvePreTurnTargetMode({
      decisionPhase: decision.phase,
      previousPhase: ledger.desired.phase,
      currentModeId,
      planModeSupported: isNativePlanModeSupported(config, normalizedProvider),
      isReadOnly: specialist?.readonly ?? false,
      initialResumeModeId: ledger.desired.resumeModeId,
      config,
      normalizedProvider,
    });

    const prevTier = ledger.desired.tier;
    const prevModel = ledger.desired.model;
    const prevThinking = ledger.desired.thinking;

    const nextLedger = applyPreTurnDecision(ledger, decision, {
      model: resolvedTarget.model,
      thinkingOptionId: resolvedTarget.thinkingOptionId,
      resumeModeId: nextResumeModeId,
    });

    const authorityOnlyChanged =
      !decision.changed && nextLedger.desired.authority !== ledger.desired.authority;

    if (!decision.changed && !authorityOnlyChanged) {
      return { ledger, changed: false };
    }

    const handle = paseo.agents.ref(agentId) as FullAgentHandle;
    const nextMeta = ledgerToMetadata(nextLedger);

    if (decision.changed) {
      if (resolvedTarget.model && resolvedTarget.model !== prevModel) {
        await handle.setModel?.(resolvedTarget.model);
      }
      if (resolvedTarget.thinkingOptionId !== prevThinking) {
        await applyAgentThinkingOption(paseo, agentId, resolvedTarget.thinkingOptionId);
      }
      if (targetModeId) {
        await applyAgentModeOption(paseo, agentId, targetModeId);
      }
      await this.emitPreTurnTimeline({
        agentId,
        handle,
        decision,
        nextMeta,
        prevTier,
        prevModel,
        resolvedModel: resolvedTarget.model,
        config,
      });
    }

    await this.deps.setLatestMetadata(agentId, nextMeta, handle);
    return { ledger: nextLedger, changed: true };
  }

  async setPinLock(params: {
    agentId: string;
    pinned: boolean;
    paseo: PaseoApi;
  }): Promise<HarnessAgentMetadata | null> {
    const handle = params.paseo.agents.ref(params.agentId);
    let meta = await this.deps.readLatestMetadata(params.agentId);
    const snapshot = handle.current?.() ?? (await handle.refresh?.())?.agent;
    if (!meta && snapshot?.metadata) {
      meta = parseHarnessMetadata(snapshot.metadata);
    }
    if (!meta) {
      return null;
    }
    const nextLedger = setPinAuthority(ledgerFromMetadata(meta), params.pinned);
    const nextMeta = ledgerToMetadata(nextLedger);
    await this.deps.setLatestMetadata(params.agentId, nextMeta, handle);
    return nextMeta;
  }
}
