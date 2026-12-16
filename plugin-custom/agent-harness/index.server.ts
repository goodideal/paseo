import os from "node:os";
import path from "node:path";
import type { PaseoApi } from "./server/paseo-types.js";
import { createTurnLifecycleGuard } from "./server/turn-lifecycle-guard.js";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import {
  buildSystemPromptBanner,
  findSpecialist,
  inferTierFromModel,
  isNativePlanModeSupported,
  normalizeProviderName,
  normalizeTierAlias,
  resolveEffectiveHarnessConfig,
  resolveResumeExecutionMode,
  resolveSessionMcpServers,
  resolveTargetAgentAndModel,
  isFederatedLocalProvider,
  resolveTierTarget,
  stripHarnessBannerFromSystemPrompt,
} from "./shared/config-resolver.js";
import {
  coerceAutoRoutingTier,
  isControlSlashCommand,
  isDefaultOrUnsetModel,
  isProviderUnmanagedOrBypassed,
  resolveHarnessEnv,
  resolveModelBypassStatus,
} from "./shared/intent-detector.js";
import { evaluateTurn, hasMultiItemNumberedApproval } from "./shared/turn-policy-engine.js";
import {
  applyPermissionStepDown,
  freezeActiveTurn,
  ledgerFromMetadata,
  ledgerToMetadata,
  reconcileExternalSnapshot,
  settleTurnAfter,
} from "./shared/session-state-ledger.js";
import {
  HARNESS_ENTER_PLAN_TOOL_NAME,
  HARNESS_HANDOFF_TOOL_NAME,
  resolveSpecialistTargetTier,
  type HarnessSessionBypassInput,
  type HarnessSessionBypassOutput,
} from "./shared/contracts.js";
import {
  createInitialHarnessMetadata,
  evaluateAutoDowngradeEligibility,
  extractSnapshotModeId,
  extractSnapshotModel,
  extractSnapshotThinking,
  extractTimelineItems,
  HARNESS_BYPASS_REASON_META_KEY,
  HARNESS_BYPASSED_META_KEY,
  HARNESS_LEAF_META_KEY,
  hasHarnessLeafLabel,
  HARNESS_WORKFLOW_PHASE_LABEL_KEY,
  HARNESS_WORKFLOW_TIER_LABEL_KEY,
  HARNESS_WORKFLOW_UNATTENDED_LABEL_KEY,
  hasPriorTurnActivity,
  inspectInboundTurnBoundary,
  inspectPermissionRequestInPlan,
  inspectTurnTimeline,
  isReadOnlyRoleOrSpecialist,
  needsPriorTurnContextForStepDown,
  parseHarnessMetadata,
  resolveAutoDowngradeReason,
  resolveRestoredRoleOnStepDown,
  shouldEnforceNativePlanMode,
  shouldStepDownOnUserExecIntent,
  tierToPhase,
  unwrapPaseoPromptText,
} from "./shared/lifecycle-state.js";

export { extractSnapshotModel } from "./shared/lifecycle-state.js";
import { isReadOnlyPlanMcpTool, isReadOnlyShellCommand } from "./shared/plan-shell-policy.js";
import {
  agentHarnessSettings,
  DEFAULT_AGENT_HARNESS_SETTINGS,
  HarnessSpecialistConfigSchema,
  type AgentHarnessSettings,
} from "./shared/settings.js";
import {
  HARNESS_METADATA_KEY,
  type DomainRole,
  type DomainRoleDecision,
  type EffectiveHarnessConfig,
  type HarnessAgentMetadata,
  type HarnessPhase,
  type HarnessSpecialistConfig,
  type HostProviderRuntimeInfo,
  type JsonValue,
  type MatrixTier,
  type RouterDecision,
} from "./shared/types.js";
import { applyAgentModeOption, applyAgentThinkingOption } from "./server/agent-controls.js";
import { RuntimeActuator } from "./server/runtime-actuator.js";
import {
  invalidateWorkspaceAgentTeamCache,
  loadWorkspaceAgentTeam,
} from "./server/agent-team-loader.js";
import { HarnessDebugLogger, resolveAgentHarnessDataDir } from "./server/debug-logger.js";
import {
  consumeSdkEmittedHandoffChild,
  createHarnessHandoffTool,
  isSdkHandoffInFlight,
} from "./server/handoff-tool.js";
import { createHarnessEnterPlanTool } from "./server/plan-mode-tool.js";
import {
  doesFocusDocExist,
  exportSpecialistsToDisk,
  loadRepoHarnessOverride,
  syncDaemonAgentProfiles,
} from "./server/profile-sync.js";
import { registerHarnessRpcHandlers } from "./server/rpc-handlers.js";
import { emitHarnessTimelineTransition } from "./server/timeline-emitter.js";

const PROMPT_CACHE_TTL_MS = 60_000;
const PRE_ROUTED_PROMPT_TTL_MS = 15_000;
const HOST_PROVIDERS_CACHE_TTL_MS = 15_000;
const TITLE_PREVIEW_MAX_CODE_POINTS = 60;

function hasObservatoryPrefix(labels?: Readonly<Record<string, string>>): boolean {
  if (!labels) return false;
  for (const [k, v] of Object.entries(labels)) {
    const lk = k.toLowerCase();
    const lv = v.toLowerCase();
    if (
      lk.startsWith("observatory.") ||
      lk.startsWith("agent-observatory.") ||
      lv.startsWith("observatory.") ||
      lv.startsWith("agent-observatory.")
    ) {
      return true;
    }
  }
  return false;
}

function isTruthyInternalValue(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== "false" && trimmed !== "0";
}

function hasPluginInternalMarker(record: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!record) return false;
  if (
    isTruthyInternalValue(record["paseo.internal"]) ||
    isTruthyInternalValue(record.internal) ||
    isTruthyInternalValue(record["team-collab.internal"])
  ) {
    return true;
  }
  return Object.entries(record).some(
    ([key, val]) => key.endsWith(".internal") && isTruthyInternalValue(val),
  );
}

/** Recognizes team-collab Bot sessions/workspaces so engineering harness guardrails are never injected. */
function hasTeamCollabBotMarker(record: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!record) return false;
  return (
    isTruthyInternalValue(record["team-collab.bot"]) ||
    isTruthyInternalValue(record["team-collab.bot-id"]) ||
    isTruthyInternalValue(record["team-collab.bot-thread-id"])
  );
}

function shouldBypassSystemRequest(params: {
  request: object;
  mergedLabels?: Readonly<Record<string, string>>;
}): boolean {
  const { mergedLabels } = params;
  const request = params.request as Record<string, unknown>;
  const reqConfig =
    request.config && typeof request.config === "object"
      ? (request.config as Record<string, unknown>)
      : undefined;
  const reqAgent =
    request.agent && typeof request.agent === "object"
      ? (request.agent as Record<string, unknown>)
      : undefined;
  const reqEnv =
    request.env && typeof request.env === "object"
      ? (request.env as Record<string, string>)
      : undefined;
  const cfgEnv =
    reqConfig?.env && typeof reqConfig.env === "object"
      ? (reqConfig.env as Record<string, string>)
      : undefined;
  const reqMeta =
    request.metadata && typeof request.metadata === "object"
      ? (request.metadata as Record<string, unknown>)
      : undefined;
  const reqAgentMeta =
    reqAgent?.metadata && typeof reqAgent.metadata === "object"
      ? (reqAgent.metadata as Record<string, unknown>)
      : undefined;

  if (
    request.internal === true ||
    reqConfig?.internal === true ||
    hasPluginInternalMarker(mergedLabels) ||
    hasPluginInternalMarker(reqMeta) ||
    hasPluginInternalMarker(reqAgentMeta) ||
    hasTeamCollabBotMarker(mergedLabels) ||
    hasTeamCollabBotMarker(reqMeta) ||
    hasTeamCollabBotMarker(reqAgentMeta)
  ) {
    return true;
  }

  const purpose = typeof request.purpose === "string" ? request.purpose : undefined;
  if (purpose !== undefined && purpose !== "interactive") {
    return true;
  }

  if (
    reqEnv?.PASEO_HARNESS_INTERNAL_ROUTER === "1" ||
    cfgEnv?.PASEO_HARNESS_INTERNAL_ROUTER === "1" ||
    process.env.PASEO_HARNESS_INTERNAL_ROUTER === "1"
  ) {
    return true;
  }

  const hasExplicitRole = Boolean(mergedLabels?.role || mergedLabels?.profile);
  const hasExplicitWorkflow = Boolean(
    mergedLabels?.[HARNESS_WORKFLOW_PHASE_LABEL_KEY] ||
    mergedLabels?.["paseo.workflow"] ||
    mergedLabels?.[HARNESS_WORKFLOW_TIER_LABEL_KEY] ||
    reqMeta?.[HARNESS_WORKFLOW_PHASE_LABEL_KEY],
  );

  if (!hasExplicitRole && !hasExplicitWorkflow) {
    if (hasObservatoryPrefix(mergedLabels)) {
      return true;
    }
    const agentId = typeof request.agentId === "string" ? request.agentId.toLowerCase() : "";
    let title = "";
    if (typeof request.title === "string") {
      title = request.title.toLowerCase();
    } else if (typeof reqConfig?.title === "string") {
      title = reqConfig.title.toLowerCase();
    }
    if (
      agentId.startsWith("observatory.") ||
      agentId.startsWith("agent-observatory.") ||
      title.startsWith("observatory.") ||
      title.startsWith("agent-observatory.")
    ) {
      return true;
    }
    if (request.background === true || reqConfig?.background === true) {
      return true;
    }
  }

  return false;
}

function readStringLabels(obj: unknown): Record<string, string> | undefined {
  if (typeof obj !== "object" || obj === null || !("labels" in obj)) {
    return undefined;
  }
  const candidate = (obj as { labels?: unknown }).labels;
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidate as Record<string, unknown>)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function mergeLabels(
  primary: Readonly<Record<string, string>> | null | undefined,
  secondary: Readonly<Record<string, string>> | null | undefined,
): Record<string, string> | undefined {
  if (!primary && !secondary) {
    return undefined;
  }
  const merged = { ...secondary, ...primary };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function truncateByCodePoints(text: string, maxCodePoints: number): string {
  return Array.from(text).slice(0, maxCodePoints).join("");
}

type HostProviderSnapshotEntry = Awaited<
  ReturnType<NonNullable<PaseoApi["providers"]>["snapshot"]>
>["entries"][number];

function normalizeHostProviderEntry(entry: HostProviderSnapshotEntry): HostProviderRuntimeInfo {
  const models = (entry.models ?? []).map((m) => ({
    id: m.id,
    label: m.label,
    isDefault: m.isDefault,
    thinkingOptions: m.thinkingOptions?.map((opt) => ({
      id: opt.id,
      label: opt.label,
    })),
  }));
  const defaultModel =
    (entry as { defaultModel?: string }).defaultModel ?? models.find((m) => m.isDefault)?.id;
  return {
    provider: entry.provider,
    enabled: entry.enabled,
    status: entry.status,
    label: entry.label,
    defaultModel,
    models,
  };
}

interface DaemonProfileSyncStatus {
  status: "skipped" | "synced" | "partial" | "idle";
  syncedCount?: number;
  errorCount?: number;
  reason?: string;
}

interface DaemonProfileSyncState extends DaemonProfileSyncStatus {
  lastSyncedSignature: string;
}

function toDaemonProfilesSyncLogDetail(state: DaemonProfileSyncStatus): Record<string, unknown> {
  return {
    status: state.status,
    ...(state.syncedCount !== undefined ? { syncedCount: state.syncedCount } : {}),
    ...(state.errorCount !== undefined ? { errorCount: state.errorCount } : {}),
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
  };
}

interface RoutedAgentConfigResult<T> {
  config: T;
  roleDecision: DomainRoleDecision;
  routerDecision: RouterDecision;
  specialist?: HarnessSpecialistConfig;
  isBypassed: boolean;
}

export interface AgentHarnessContributeOptions {
  dataDir?: string;
  disableAutoDiskSync?: boolean;
  /** @deprecated Legacy HTTP semantic router fetch override (retained for signature compatibility). */
  routerFetchImpl?: typeof fetch;
  /** @deprecated Legacy HTTP semantic router home dir override. */
  routerHomeDir?: string;
  /** @deprecated Legacy HTTP semantic router instance (ignored in v2 zero-latency mode). */
  intentRouter?: unknown;
}

export { resolveAgentHarnessDataDir };

export default function contribute(
  server: PluginServerContext,
  options?: AgentHarnessContributeOptions,
) {
  const dataDir = resolveAgentHarnessDataDir(options?.dataDir);
  const disableAutoDiskSync = options?.disableAutoDiskSync === true;
  const settings = server.registerSettings(agentHarnessSettings);
  let cachedSettings: AgentHarnessSettings = { ...DEFAULT_AGENT_HARNESS_SETTINGS };
  const debugLogger = new HarnessDebugLogger({
    dataDir,
    enabled: cachedSettings.debugLogs,
  });
  let hasHydratedSettings = false;
  let hasSubscriptionUpdate = false;
  let daemonSyncSeq = 0;
  let hasInitializedDebugState = false;
  let lastRecordedDebugState: boolean | null = null;
  let runtimeDebugOverride: boolean | null = null;
  let latestPaseo: PaseoApi | null = null;
  let lastDaemonProfileSyncState: DaemonProfileSyncState = {
    status: "idle",
    lastSyncedSignature: "",
  };
  let hostProvidersCache: { entries: HostProviderRuntimeInfo[]; fetchedAt: number } | null = null;
  let hostProvidersInFlight: Promise<HostProviderRuntimeInfo[]> | null = null;

  async function getHostProvidersSnapshot(
    paseo?: PaseoApi | null,
  ): Promise<HostProviderRuntimeInfo[]> {
    const api = paseo ?? latestPaseo;
    if (
      hostProvidersCache &&
      Date.now() - hostProvidersCache.fetchedAt < HOST_PROVIDERS_CACHE_TTL_MS
    ) {
      return hostProvidersCache.entries;
    }
    if (hostProvidersInFlight) {
      return hostProvidersInFlight;
    }
    if (!api?.providers?.snapshot) {
      return hostProvidersCache?.entries ?? [];
    }
    const fetchPromise = api.providers
      .snapshot()
      .then((snap) => {
        const entries = (snap?.entries ?? []).map(normalizeHostProviderEntry);
        hostProvidersCache = { entries, fetchedAt: Date.now() };
        return entries;
      })
      .catch(() => hostProvidersCache?.entries ?? [])
      .finally(() => {
        hostProvidersInFlight = null;
      });
    hostProvidersInFlight = fetchPromise;
    return fetchPromise;
  }

  function getEffectiveConfig(cwd?: string | null): EffectiveHarnessConfig {
    if (!cwd) {
      return resolveEffectiveHarnessConfig(cachedSettings);
    }
    const repoOverride = cachedSettings.enableRepoConfigOverride
      ? loadRepoHarnessOverride(cwd, cachedSettings.repoConfigRelativePath)
      : null;
    const agentTeamContext = loadWorkspaceAgentTeam(cwd, os.homedir());
    return resolveEffectiveHarnessConfig(cachedSettings, repoOverride, cwd, agentTeamContext);
  }

  async function syncDaemonProfilesIfNeeded(
    settingsValues: AgentHarnessSettings,
    expectedSeq?: number,
  ): Promise<DaemonProfileSyncStatus> {
    const seq = expectedSeq ?? ++daemonSyncSeq;
    const commitSyncState = (
      status: DaemonProfileSyncStatus,
      nextSig?: string,
    ): DaemonProfileSyncStatus => {
      if (seq !== daemonSyncSeq) {
        return { status: "skipped", reason: "superseded" };
      }
      lastDaemonProfileSyncState = {
        ...status,
        lastSyncedSignature: nextSig ?? lastDaemonProfileSyncState.lastSyncedSignature,
      };
      return status;
    };

    if (disableAutoDiskSync) {
      return commitSyncState({ status: "skipped", reason: "disableAutoDiskSync" });
    }
    if (!hasHydratedSettings && !hasSubscriptionUpdate) {
      return commitSyncState({ status: "skipped", reason: "awaiting_settings_hydration" });
    }
    if (!settingsValues.autoSyncDaemonAgentProfiles) {
      return commitSyncState({
        status: "skipped",
        reason: "autoSyncDaemonAgentProfiles_disabled",
      });
    }
    if (!latestPaseo) {
      return commitSyncState({ status: "skipped", reason: "paseo_unavailable" });
    }
    const effective = resolveEffectiveHarnessConfig(settingsValues);
    const hostProviders = await getHostProvidersSnapshot(latestPaseo);
    if (seq !== daemonSyncSeq) {
      return { status: "skipped", reason: "superseded" };
    }
    const fallbackProvider =
      hostProviders.find((p) => p.enabled && normalizeProviderName(p.provider) === "antigravity")
        ?.provider ??
      hostProviders.find((p) => p.enabled)?.provider ??
      "antigravity";
    const signature = JSON.stringify(
      settingsValues.specialists
        .filter((s) => s.enabled && s.syncToDaemonProfile)
        .map((s) => {
          const provider = normalizeProviderName(s.preferredProvider || fallbackProvider);
          return [
            s.id,
            s.name,
            s.description,
            s.preferredProvider,
            s.preferredTier,
            s.modelOverride,
            s.defaultModeId,
            s.thinkingOptionId,
            s.icon,
            s.color,
            provider,
            effective.providerMappings[provider],
            effective.providerThinkingMappings?.[provider],
          ];
        }),
    );
    if (signature === lastDaemonProfileSyncState.lastSyncedSignature) {
      return commitSyncState({ status: "idle", reason: "signature_unchanged" });
    }
    const syncResult = await syncDaemonAgentProfiles(
      latestPaseo,
      settingsValues.specialists,
      effective,
      hostProviders,
    );
    if (seq !== daemonSyncSeq) {
      return { status: "skipped", reason: "superseded" };
    }
    if (syncResult.errors.length === 0) {
      return commitSyncState(
        {
          status: "synced",
          syncedCount: syncResult.syncedCount,
          errorCount: 0,
        },
        signature,
      );
    }
    return commitSyncState({
      status: "partial",
      syncedCount: syncResult.syncedCount,
      errorCount: syncResult.errors.length,
      reason: syncResult.errors[0],
    });
  }

  function capturePaseoApi(paseo?: PaseoApi | null): void {
    if (!paseo) {
      return;
    }
    latestPaseo = paseo;
    if (!hasHydratedSettings && !hasSubscriptionUpdate) {
      const syncStatus = resolveImmediateDaemonSyncStatus(cachedSettings);
      lastDaemonProfileSyncState = {
        ...syncStatus,
        lastSyncedSignature: lastDaemonProfileSyncState.lastSyncedSignature,
      };
      recordPluginSettingsLog(syncStatus);
      return;
    }
    if (
      lastDaemonProfileSyncState.lastSyncedSignature === "" &&
      !disableAutoDiskSync &&
      cachedSettings.autoSyncDaemonAgentProfiles
    ) {
      const seq = ++daemonSyncSeq;
      const snapshotSettings = cachedSettings;
      void (async () => {
        const syncStatus = await syncDaemonProfilesIfNeeded(snapshotSettings, seq);
        if (seq === daemonSyncSeq && syncStatus.reason !== "superseded") {
          recordPluginSettingsLog(syncStatus);
        }
      })();
    }
  }

  function recordPluginSettingsLog(syncStatus: DaemonProfileSyncStatus): void {
    debugLogger.record({
      event: "plugin.settings",
      level: "info",
      detail: {
        enabled: cachedSettings.enabled,
        debugLogs: cachedSettings.debugLogs,
        disableAutoDiskSync,
        daemonProfilesSync: toDaemonProfilesSyncLogDetail(syncStatus),
      },
    });
  }

  function resolveImmediateDaemonSyncStatus(
    settingsValues: AgentHarnessSettings,
  ): DaemonProfileSyncStatus {
    if (disableAutoDiskSync) {
      return { status: "skipped", reason: "disableAutoDiskSync" };
    }
    if (!hasHydratedSettings && !hasSubscriptionUpdate) {
      return { status: "skipped", reason: "awaiting_settings_hydration" };
    }
    if (!settingsValues.autoSyncDaemonAgentProfiles) {
      return { status: "skipped", reason: "autoSyncDaemonAgentProfiles_disabled" };
    }
    if (!latestPaseo) {
      return { status: "skipped", reason: "paseo_unavailable" };
    }
    return {
      status: lastDaemonProfileSyncState.status,
      ...(lastDaemonProfileSyncState.syncedCount !== undefined
        ? { syncedCount: lastDaemonProfileSyncState.syncedCount }
        : {}),
      ...(lastDaemonProfileSyncState.errorCount !== undefined
        ? { errorCount: lastDaemonProfileSyncState.errorCount }
        : {}),
      ...(lastDaemonProfileSyncState.reason !== undefined
        ? { reason: lastDaemonProfileSyncState.reason }
        : {}),
    };
  }

  function applySettings(state: Awaited<ReturnType<typeof settings.read>>) {
    if (state.status !== "ready") {
      if (!hasHydratedSettings && !hasSubscriptionUpdate) {
        const syncStatus = resolveImmediateDaemonSyncStatus(cachedSettings);
        lastDaemonProfileSyncState = {
          ...syncStatus,
          lastSyncedSignature: lastDaemonProfileSyncState.lastSyncedSignature,
        };
        recordPluginSettingsLog(syncStatus);
      }
      return;
    }
    hasHydratedSettings = true;
    cachedSettings = { ...cachedSettings, ...state.values };
    debugLogger.setEnabled(cachedSettings.debugLogs);
    if (!hasInitializedDebugState) {
      hasInitializedDebugState = true;
      lastRecordedDebugState = cachedSettings.debugLogs;
    } else if (lastRecordedDebugState !== cachedSettings.debugLogs) {
      debugLogger.record(
        {
          event: "debug.toggled",
          level: "info",
          detail: { enabled: cachedSettings.debugLogs, source: "settings" },
        },
        { force: true },
      );
      lastRecordedDebugState = cachedSettings.debugLogs;
    }

    if (
      !disableAutoDiskSync &&
      cachedSettings.autoSyncDiskProfiles &&
      cachedSettings.specialists?.length > 0
    ) {
      exportSpecialistsToDisk(cachedSettings.specialists, cachedSettings.profilesDir);
    }

    const shouldSyncAsync =
      !disableAutoDiskSync &&
      (hasHydratedSettings || hasSubscriptionUpdate) &&
      cachedSettings.autoSyncDaemonAgentProfiles &&
      latestPaseo !== null;
    if (shouldSyncAsync) {
      const seq = ++daemonSyncSeq;
      const snapshotSettings = cachedSettings;
      void (async () => {
        const syncStatus = await syncDaemonProfilesIfNeeded(snapshotSettings, seq);
        if (seq === daemonSyncSeq && syncStatus.reason !== "superseded") {
          recordPluginSettingsLog(syncStatus);
        }
      })();
      return;
    }

    ++daemonSyncSeq;
    const syncStatus = resolveImmediateDaemonSyncStatus(cachedSettings);
    lastDaemonProfileSyncState = {
      ...syncStatus,
      lastSyncedSignature: lastDaemonProfileSyncState.lastSyncedSignature,
    };
    recordPluginSettingsLog(syncStatus);
  }

  const unsubscribeSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      hasSubscriptionUpdate = true;
      runtimeDebugOverride = null;
    }
    applySettings(state);
  });

  async function hydrateInitialSettings() {
    try {
      const state = await settings.read();
      if (!hasSubscriptionUpdate) {
        const nextState =
          state.status === "ready" && runtimeDebugOverride !== null
            ? {
                ...state,
                values: {
                  ...state.values,
                  debugLogs: runtimeDebugOverride,
                },
              }
            : state;
        applySettings(nextState);
      }
    } catch (error) {
      debugLogger.record({
        event: "plugin.settings.error",
        level: "error",
        detail: { error: error instanceof Error ? error.message : String(error) },
      });
      console.error("[AgentHarness] Failed to read settings", error);
    }
  }
  void hydrateInitialSettings();

  // In-memory shadow metadata cache: agentId -> HarnessAgentMetadata
  const latestMetadataByAgent = new Map<string, HarnessAgentMetadata>();
  const turnLifecycleGuard = createTurnLifecycleGuard();
  const modelBypassedAgentIds = new Set<string>();
  const fullBypassedAgentIds = new Set<string>();
  const pendingBypassPlanModeRelease = new Map<string, string>();
  const preemptiveStepDownInFlight = new Set<string>();

  // In-flight plan permission requests: requestId -> { agentId, createdAt }
  const pendingPlanPermissions = new Map<string, { agentId: string; createdAt: number }>();

  function readLatestMetadata(agent: {
    id: string;
    metadata?: unknown;
  }): HarnessAgentMetadata | null {
    const cached = latestMetadataByAgent.get(agent.id);
    if (cached) {
      return cached;
    }
    const parsed = parseHarnessMetadata(agent.metadata);
    if (parsed) {
      latestMetadataByAgent.set(agent.id, parsed);
    }
    return parsed;
  }

  async function updateAgentMetadata(
    agentId: string,
    meta: HarnessAgentMetadata,
    handle: { setMetadata: (patch: Record<string, JsonValue>) => Promise<void> },
  ): Promise<void> {
    latestMetadataByAgent.set(agentId, meta);
    try {
      await handle.setMetadata({ [HARNESS_METADATA_KEY]: meta });
    } catch (error) {
      if (cachedSettings.debugLogs) {
        console.error(`[AgentHarness] Failed to update metadata for ${agentId}`, error);
      }
    }
  }

  const runtimeActuator = new RuntimeActuator({
    readLatestMetadata: async (id) => latestMetadataByAgent.get(id) ?? null,
    setLatestMetadata: async (id, meta, handle) => {
      await updateAgentMetadata(id, meta, handle);
    },
    getConfig: (_wId, cwd) => getEffectiveConfig(cwd),
    getHostProviders: (paseo) => getHostProvidersSnapshot(paseo),
    emitTimelineTransitionsEnabled: () => cachedSettings.emitTimelineTransitions,
    onBypassReleased: (id) => {
      clearAgentBypassTracking(id);
    },
    debugLogger,
  });

  interface CachedWorkspaceRoute {
    roleDecision: DomainRoleDecision;
    routerDecision: RouterDecision;
    specialist?: HarnessSpecialistConfig;
    nextProvider: string;
    providerChanged: boolean;
    resolvedPhase: HarnessPhase;
    userModelLocked: boolean;
    roleLockedByLabel: boolean;
    explicitSpecialistThinking: string | null;
    targetModeId?: string;
  }

  interface WorkspaceContextEntry {
    prompt: string;
    labels?: Record<string, string>;
    bypassed?: boolean;
    bypassReason?: "provider" | "model" | "explicit";
    routedModel?: string;
    routedProvider?: string;
    routedThinking?: string | null;
    resolvedRole?: DomainRole;
    resolvedRoleRule?: string;
    resolvedTier?: MatrixTier;
    resolvedPhase?: HarnessPhase;
    resolvedTierRule?: string;
    cachedRoute?: CachedWorkspaceRoute;
    timestamp: number;
  }

  interface AgentCreationContextEntry {
    prompt: string;
    labels?: Record<string, string>;
    bypassed: boolean;
    bypassReason?: "provider" | "model" | "explicit";
    routedModel?: string;
    isLeaf: boolean;
    role?: DomainRole;
    title?: string;
    resolvedRole?: DomainRole;
    resolvedRoleRule?: string;
    resolvedTier?: MatrixTier;
    resolvedPhase?: HarnessPhase;
    resolvedTierRule?: string;
    timestamp: number;
  }

  interface CreateRouteAuditEntry {
    title?: string;
    role: DomainRole;
    fromProvider: string;
    fromModel: string | null;
    fallbackReason: string | null;
    timestamp: number;
  }

  // Separate workspace-level and agent-level creation contexts so sibling agent spawns never bleed labels or leaf/bypass flags.
  const pendingWorkspaceContext = new Map<string, WorkspaceContextEntry>();
  let lastWorkspaceCreationContext: WorkspaceContextEntry | null = null;
  const recentAgentContextQueue = new Map<string, AgentCreationContextEntry[]>();
  const recentCreateRouteAuditQueue = new Map<string, CreateRouteAuditEntry[]>();

  function cleanupOldPrompts() {
    const now = Date.now();
    for (const [key, val] of pendingWorkspaceContext.entries()) {
      if (now - val.timestamp > PROMPT_CACHE_TTL_MS) {
        pendingWorkspaceContext.delete(key);
      }
    }
    for (const [key, queue] of recentAgentContextQueue.entries()) {
      const fresh = queue.filter((entry) => now - entry.timestamp <= PROMPT_CACHE_TTL_MS);
      if (fresh.length === 0) {
        recentAgentContextQueue.delete(key);
      } else if (fresh.length !== queue.length) {
        recentAgentContextQueue.set(key, fresh);
      }
    }
    for (const [key, queue] of recentCreateRouteAuditQueue.entries()) {
      const fresh = queue.filter((entry) => now - entry.timestamp <= PROMPT_CACHE_TTL_MS);
      if (fresh.length === 0) {
        recentCreateRouteAuditQueue.delete(key);
      } else if (fresh.length !== queue.length) {
        recentCreateRouteAuditQueue.set(key, fresh);
      }
    }
    if (
      lastWorkspaceCreationContext &&
      now - lastWorkspaceCreationContext.timestamp > PROMPT_CACHE_TTL_MS
    ) {
      lastWorkspaceCreationContext = null;
    }
    for (const [reqId, info] of pendingPlanPermissions.entries()) {
      if (now - info.createdAt > 300_000) {
        pendingPlanPermissions.delete(reqId);
      }
    }
    turnLifecycleGuard.sweepExpiredPromptRoutes({ ttlMs: PRE_ROUTED_PROMPT_TTL_MS, nowMs: now });
  }

  function rememberWorkspaceContext(
    cwd: string | undefined,
    prompt: string,
    labels?: Readonly<Record<string, string>>,
    bypassed?: boolean,
    routedModel?: string,
    extras?: Partial<
      Omit<WorkspaceContextEntry, "prompt" | "labels" | "bypassed" | "routedModel" | "timestamp">
    >,
  ) {
    if (!cwd || (!prompt && !labels && bypassed === undefined && !routedModel && !extras)) {
      return;
    }
    const key = path.resolve(cwd);
    const existing = pendingWorkspaceContext.get(key);
    pendingWorkspaceContext.set(key, {
      prompt: prompt || existing?.prompt || "",
      labels: mergeLabels(labels, existing?.labels),
      bypassed: Boolean(bypassed),
      bypassReason: extras?.bypassReason ?? existing?.bypassReason,
      routedModel: routedModel ?? existing?.routedModel,
      routedProvider: extras?.routedProvider ?? existing?.routedProvider,
      routedThinking: extras?.routedThinking ?? existing?.routedThinking,
      resolvedRole: extras?.resolvedRole ?? existing?.resolvedRole,
      resolvedRoleRule: extras?.resolvedRoleRule ?? existing?.resolvedRoleRule,
      resolvedTier: extras?.resolvedTier ?? existing?.resolvedTier,
      resolvedPhase: extras?.resolvedPhase ?? existing?.resolvedPhase,
      resolvedTierRule: extras?.resolvedTierRule ?? existing?.resolvedTierRule,
      cachedRoute: extras?.cachedRoute ?? existing?.cachedRoute,
      timestamp: Date.now(),
    });
  }

  function enqueueAgentCreationContext(
    cwd: string | undefined,
    entry: Omit<AgentCreationContextEntry, "timestamp">,
  ) {
    if (!cwd) {
      return;
    }
    const key = path.resolve(cwd);
    const queue = recentAgentContextQueue.get(key) ?? [];
    queue.push({
      ...entry,
      labels: entry.labels ? { ...entry.labels } : undefined,
      timestamp: Date.now(),
    });
    recentAgentContextQueue.set(key, queue);
  }

  function enqueueCreateRouteAudit(
    cwd: string | undefined,
    entry: Omit<CreateRouteAuditEntry, "timestamp">,
  ) {
    if (!cwd) {
      return;
    }
    const key = path.resolve(cwd);
    const queue = recentCreateRouteAuditQueue.get(key) ?? [];
    queue.push({
      ...entry,
      timestamp: Date.now(),
    });
    recentCreateRouteAuditQueue.set(key, queue);
  }

  function consumeCreateRouteAudit(
    cwd: string | undefined,
    role: DomainRole,
    title?: string | null,
  ): CreateRouteAuditEntry | null {
    if (!cwd) {
      return null;
    }
    const key = path.resolve(cwd);
    const queue = recentCreateRouteAuditQueue.get(key);
    if (!queue || queue.length === 0) {
      return null;
    }
    const wantTitle = title?.trim();
    let bestIndex = -1;
    if (wantTitle) {
      bestIndex = queue.findIndex((e) => e.role === role && e.title === wantTitle);
    }
    if (bestIndex === -1) {
      bestIndex = queue.findIndex((e) => e.role === role);
    }
    if (bestIndex === -1) {
      return null;
    }
    const [matched] = queue.splice(bestIndex, 1);
    if (queue.length === 0) {
      recentCreateRouteAuditQueue.delete(key);
    }
    return matched ?? null;
  }

  function recordTimelineEmitError(
    agentId: string,
    role: DomainRole,
    phase: HarnessPhase,
    provider: string,
    model: string | null | undefined,
    transitionKind: string,
    error: unknown,
  ): void {
    debugLogger.record({
      event: "timeline.emit.error",
      level: "warn",
      agentId,
      role,
      phase,
      provider,
      model: model ?? undefined,
      detail: {
        transitionKind,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }

  function consumePendingWorkspaceContext(
    cwd: string | undefined,
  ): WorkspaceContextEntry | undefined {
    if (!cwd) {
      return undefined;
    }
    const key = path.resolve(cwd);
    const entry = pendingWorkspaceContext.get(key);
    if (entry) {
      pendingWorkspaceContext.delete(key);
    }
    return entry;
  }

  function pickTextContext(title: string | null | undefined, cachedPrompt: string): string {
    const trimmedTitle = title?.trim() ?? "";
    if (cachedPrompt && (!trimmedTitle || cachedPrompt.startsWith(trimmedTitle))) {
      return cachedPrompt;
    }
    return trimmedTitle || cachedPrompt;
  }

  function consumeAgentCreationContext(contextParams: {
    cwd: string | undefined;
    labels: Readonly<Record<string, string>> | null | undefined;
    title?: string | null;
    metadata?: Record<string, unknown>;
    env?: Record<string, string>;
  }): {
    prompt: string;
    labels?: Record<string, string>;
    bypassed: boolean;
    bypassReason?: "provider" | "model" | "explicit";
    routedModel?: string;
    isLeaf: boolean;
    resolvedRole?: DomainRole;
    resolvedRoleRule?: string;
    resolvedTier?: MatrixTier;
    resolvedPhase?: HarnessPhase;
    resolvedTierRule?: string;
  } {
    const normalizedRequestLabels =
      contextParams.labels && Object.keys(contextParams.labels).length > 0
        ? { ...contextParams.labels }
        : undefined;
    if (!contextParams.cwd) {
      return {
        prompt: "",
        labels: normalizedRequestLabels,
        bypassed: false,
        routedModel: undefined,
        isLeaf: false,
      };
    }
    const key = path.resolve(contextParams.cwd);
    const queue = recentAgentContextQueue.get(key);
    const metaObj = contextParams.metadata;
    const hasMetaKey = (k: string): boolean =>
      Boolean(metaObj && Object.prototype.hasOwnProperty.call(metaObj, k));
    const hasExplicitLeafFlag =
      hasMetaKey(HARNESS_LEAF_META_KEY) ||
      hasMetaKey(HARNESS_METADATA_KEY) ||
      hasMetaKey(HARNESS_BYPASSED_META_KEY) ||
      hasHarnessLeafLabel(contextParams.labels) ||
      contextParams.env?.PASEO_HARNESS_LEAF === "1";
    const wantLeaf =
      Boolean(metaObj?.[HARNESS_LEAF_META_KEY]) ||
      hasHarnessLeafLabel(contextParams.labels) ||
      contextParams.env?.PASEO_HARNESS_LEAF === "1";
    const hasExplicitBypassFlag =
      hasMetaKey(HARNESS_BYPASSED_META_KEY) || hasMetaKey(HARNESS_METADATA_KEY);
    const wantBypass = Boolean(metaObj?.[HARNESS_BYPASSED_META_KEY]);
    const wantRole = contextParams.labels?.role?.trim() || parseHarnessMetadata(metaObj)?.role;
    const wantTitle = contextParams.title?.trim();

    if (queue && queue.length > 0) {
      let bestIndex = -1;
      let bestScore = -1;
      for (let i = 0; i < queue.length; i += 1) {
        const candidate = queue[i];
        if (hasExplicitLeafFlag && candidate.isLeaf !== wantLeaf) {
          continue;
        }
        if (hasExplicitBypassFlag && candidate.bypassed !== wantBypass) {
          continue;
        }
        if (wantRole && candidate.role !== wantRole && candidate.labels?.role !== wantRole) {
          continue;
        }
        let score = 0;
        if (wantRole && (candidate.role === wantRole || candidate.labels?.role === wantRole)) {
          score += 8;
        }
        if (
          hasMetaKey(HARNESS_METADATA_KEY) &&
          candidate.isLeaf === Boolean(metaObj?.[HARNESS_LEAF_META_KEY])
        ) {
          score += 4;
        }
        if (wantTitle && candidate.title && candidate.title === wantTitle) {
          score += 2;
        }
        if (score > bestScore) {
          bestScore = score;
          bestIndex = i;
        }
      }
      if (bestIndex >= 0) {
        const [matched] = queue.splice(bestIndex, 1);
        if (queue.length === 0) {
          recentAgentContextQueue.delete(key);
        }
        return {
          prompt: matched.prompt,
          labels: mergeLabels(normalizedRequestLabels, matched.labels),
          bypassed: Boolean(matched.bypassed),
          bypassReason: matched.bypassReason,
          routedModel: matched.routedModel,
          isLeaf: Boolean(matched.isLeaf),
          resolvedRole: matched.resolvedRole,
          resolvedRoleRule: matched.resolvedRoleRule,
          resolvedTier: matched.resolvedTier,
          resolvedPhase: matched.resolvedPhase,
          resolvedTierRule: matched.resolvedTierRule,
        };
      }
    }

    // Fallback: direct workspace.create -> agent.open without intermediate agent.create hook
    const wsCached = consumePendingWorkspaceContext(contextParams.cwd);
    if (wsCached) {
      return {
        prompt: wsCached.prompt,
        labels: mergeLabels(normalizedRequestLabels, wsCached.labels),
        bypassed: Boolean(wsCached.bypassed),
        bypassReason: wsCached.bypassReason,
        routedModel: wsCached.routedModel,
        isLeaf: false,
        resolvedRole: wsCached.resolvedRole,
        resolvedRoleRule: wsCached.resolvedRoleRule,
        resolvedTier: wsCached.resolvedTier,
        resolvedPhase: wsCached.resolvedPhase,
        resolvedTierRule: wsCached.resolvedTierRule,
      };
    }

    return {
      prompt: "",
      labels: normalizedRequestLabels,
      bypassed: false,
      routedModel: undefined,
      isLeaf: false,
    };
  }

  function resolveSpecialistWithFallback(
    effectiveConfig: EffectiveHarnessConfig,
    role: DomainRole,
    preferred?: HarnessSpecialistConfig,
  ): HarnessSpecialistConfig | undefined {
    return (
      preferred ??
      findSpecialist(effectiveConfig, role) ??
      findSpecialist(effectiveConfig, effectiveConfig.defaultFallbackRole) ??
      effectiveConfig.specialists.find((s) => !s.readonly) ??
      effectiveConfig.specialists[0]
    );
  }

  function clearAgentBypassTracking(agentId: string): void {
    modelBypassedAgentIds.delete(agentId);
    pendingBypassPlanModeRelease.delete(agentId);
  }

  function stripHarnessInjectionsFromOpenRequest<
    T extends { tools: AgentToolDefinition[]; appendSystemPrompt?: string[] },
  >(req: T): T {
    let nextTools = req.tools;
    let toolsChanged = false;
    if (Array.isArray(req.tools)) {
      const filteredTools = req.tools.filter(
        (t) => t?.name !== HARNESS_HANDOFF_TOOL_NAME && t?.name !== HARNESS_ENTER_PLAN_TOOL_NAME,
      );
      if (filteredTools.length !== req.tools.length) {
        nextTools = filteredTools;
        toolsChanged = true;
      }
    }

    let nextAppend = req.appendSystemPrompt;
    let appendChanged = false;
    if (Array.isArray(req.appendSystemPrompt)) {
      const filteredAppend = req.appendSystemPrompt.filter(
        (item) =>
          !(
            typeof item === "string" &&
            (item.includes("[Capability Harness Active Profile]") ||
              item.includes("[Capability Harness Guardrail]") ||
              item.includes("[Agent Harness — Federation Bridge]"))
          ),
      );
      if (filteredAppend.length !== req.appendSystemPrompt.length) {
        nextAppend = filteredAppend;
        appendChanged = true;
      }
    }

    if (!toolsChanged && !appendChanged) {
      return req;
    }
    return {
      ...req,
      ...(toolsChanged ? { tools: nextTools } : {}),
      ...(appendChanged ? { appendSystemPrompt: nextAppend } : {}),
    };
  }

  function isFullBypassAgent(
    agent: { id: string; provider?: string; metadata?: unknown; labels?: unknown },
    effectiveConfig: EffectiveHarnessConfig,
  ): boolean {
    if (isProviderUnmanagedOrBypassed(agent.provider, effectiveConfig)) {
      return true;
    }
    if (fullBypassedAgentIds.has(agent.id)) {
      return true;
    }
    const metaObj = agent.metadata as Record<string, unknown> | undefined;
    const labelsObj = readStringLabels(agent);
    if (
      hasPluginInternalMarker(metaObj) ||
      hasPluginInternalMarker(labelsObj) ||
      hasTeamCollabBotMarker(metaObj) ||
      hasTeamCollabBotMarker(labelsObj)
    ) {
      return true;
    }
    if (!metaObj?.[HARNESS_BYPASSED_META_KEY]) {
      return false;
    }
    const bypassReason = metaObj[HARNESS_BYPASS_REASON_META_KEY];
    if (bypassReason === "model") {
      return false;
    }
    if (bypassReason === "provider") {
      return isProviderUnmanagedOrBypassed(agent.provider, effectiveConfig);
    }
    return true;
  }

  function isModelBypassFlagged(
    agent: { id: string; metadata?: unknown },
    snap?: unknown,
  ): boolean {
    if (modelBypassedAgentIds.has(agent.id)) {
      return true;
    }
    const agentMeta = agent.metadata as Record<string, unknown> | undefined;
    if (
      agentMeta?.[HARNESS_BYPASSED_META_KEY] &&
      agentMeta?.[HARNESS_BYPASS_REASON_META_KEY] === "model"
    ) {
      return true;
    }
    const snapMeta = (snap as { metadata?: unknown } | undefined)?.metadata as
      | Record<string, unknown>
      | undefined;
    return Boolean(
      snapMeta?.[HARNESS_BYPASSED_META_KEY] &&
      snapMeta?.[HARNESS_BYPASS_REASON_META_KEY] === "model",
    );
  }

  async function flushPendingBypassPlanModeRelease(
    agentId: string,
    paseoApi?: PaseoApi | null,
  ): Promise<boolean> {
    const resumeMode = pendingBypassPlanModeRelease.get(agentId);
    if (!resumeMode) {
      return false;
    }
    const released = await applyAgentModeOption(paseoApi, agentId, resumeMode);
    if (released) {
      pendingBypassPlanModeRelease.delete(agentId);
    }
    return released;
  }

  function buildBypassNormalizedMeta(params: {
    meta: HarnessAgentMetadata;
    bypassedModel: string;
    effectiveConfig: EffectiveHarnessConfig;
  }): { nextMeta: HarnessAgentMetadata; restoredRole: boolean; releasedPlanStage: boolean } {
    const { meta, bypassedModel, effectiveConfig } = params;
    const specialist = findSpecialist(effectiveConfig, meta.role);
    const isReadOnly = isReadOnlyRoleOrSpecialist(meta.role, specialist);
    if (meta.phase === "design" && !isReadOnly) {
      const restored = resolveRestoredRoleOnStepDown(
        {
          role: meta.role,
          roleMatchedRule: meta.roleMatchedRule,
          previousRole: meta.previousRole,
          previousRoleMatchedRule: meta.previousRoleMatchedRule,
          roleLockedByLabel: meta.roleLockedByLabel,
        },
        {
          effectiveConfig,
          allowPlanningRoleFallback: true,
        },
      );
      const nextMeta: HarnessAgentMetadata = {
        ...meta,
        role: restored.role,
        roleMatchedRule: restored.roleMatchedRule,
        previousRole: restored.previousRole,
        previousRoleMatchedRule: restored.previousRoleMatchedRule,
        phase: "exec",
        currentModel: bypassedModel,
        currentThinking: null,
        tierMatchedRule: "bypass:external_model_switch",
        activeTurn: null,
      };
      return { nextMeta, restoredRole: restored.roleRestored, releasedPlanStage: true };
    }
    const nextMeta: HarnessAgentMetadata = {
      ...meta,
      currentModel: bypassedModel,
      tierMatchedRule: "bypass:external_model_switch",
      activeTurn: null,
    };
    return { nextMeta, restoredRole: false, releasedPlanStage: false };
  }

  async function finalizeModelBypassTransition(params: {
    agent: {
      id: string;
      provider?: string;
      metadata?: unknown;
      runtimeInfo?: unknown;
      modeId?: unknown;
    };
    bypassedModel: string;
    effectiveConfig: EffectiveHarnessConfig;
    paseoApi?: PaseoApi | null;
    handle?: {
      current?: () => unknown;
      setMetadata?: (patch: Record<string, JsonValue>) => Promise<void>;
    } | null;
    snap?: unknown;
    baseMeta?: HarnessAgentMetadata | null;
    reason?: string;
  }): Promise<void> {
    const { agent, bypassedModel, effectiveConfig, paseoApi, handle } = params;
    modelBypassedAgentIds.add(agent.id);
    const snap = params.snap ?? handle?.current?.();
    const meta =
      params.baseMeta ??
      readLatestMetadata(agent) ??
      parseHarnessMetadata((snap as { metadata?: unknown } | undefined)?.metadata);
    const patch: Record<string, JsonValue> = {
      [HARNESS_BYPASSED_META_KEY]: true,
      [HARNESS_BYPASS_REASON_META_KEY]: "model",
    };

    let nextMeta: HarnessAgentMetadata | undefined;
    let restoredRole = false;
    let releasedPlanMode = false;
    let deferredPlanModeRelease = false;

    const providerName = agent.provider ?? "antigravity";
    const snapMode = extractSnapshotModeId(snap ?? agent);

    if (meta) {
      const normalized = buildBypassNormalizedMeta({
        meta,
        bypassedModel,
        effectiveConfig,
      });
      nextMeta = normalized.nextMeta;
      restoredRole = normalized.restoredRole;
      patch[HARNESS_METADATA_KEY] = nextMeta as unknown as JsonValue;
      latestMetadataByAgent.set(agent.id, nextMeta);

      const specialist = findSpecialist(effectiveConfig, meta.role);
      const isReadOnly = isReadOnlyRoleOrSpecialist(meta.role, specialist);
      const resumeMode = resolveResumeExecutionMode(
        effectiveConfig,
        providerName,
        meta.resumeModeId,
      );
      if (
        !isReadOnly &&
        (normalized.releasedPlanStage || snapMode === "plan") &&
        (snapMode === "plan" ||
          (!snapMode && isNativePlanModeSupported(effectiveConfig, providerName))) &&
        resumeMode &&
        resumeMode !== "plan"
      ) {
        releasedPlanMode = await applyAgentModeOption(paseoApi, agent.id, resumeMode);
        if (releasedPlanMode) {
          pendingBypassPlanModeRelease.delete(agent.id);
        } else {
          pendingBypassPlanModeRelease.set(agent.id, resumeMode);
          deferredPlanModeRelease = true;
        }
      }
    } else if (snapMode === "plan") {
      const resumeMode = resolveResumeExecutionMode(effectiveConfig, providerName, null);
      if (resumeMode && resumeMode !== "plan") {
        releasedPlanMode = await applyAgentModeOption(paseoApi, agent.id, resumeMode);
        if (releasedPlanMode) {
          pendingBypassPlanModeRelease.delete(agent.id);
        } else {
          pendingBypassPlanModeRelease.set(agent.id, resumeMode);
          deferredPlanModeRelease = true;
        }
      }
    }

    if (typeof handle?.setMetadata === "function") {
      await handle.setMetadata(patch).catch(() => {});
    }

    debugLogger.record({
      event: "harness.bypass",
      level: "info",
      agentId: agent.id,
      role: nextMeta?.role ?? meta?.role,
      phase: nextMeta?.phase ?? meta?.phase,
      provider: agent.provider,
      model: bypassedModel,
      detail: {
        reason: params.reason ?? "model_bypass_switch",
        previousModel: meta?.currentModel ?? null,
        previousPhase: meta?.phase ?? null,
        turnCount: nextMeta?.turnCount ?? null,
        planTurnCount: nextMeta?.planTurnCount ?? null,
        billedModel: nextMeta?.lastBilledModel ?? null,
        releasedPlanMode,
        deferredPlanModeRelease,
        restoredRole,
      },
    });
  }

  async function releaseModelBypassIfManaged(params: {
    agent: {
      id: string;
      provider?: string;
      metadata?: unknown;
      labels?: unknown;
      title?: string | null;
    };
    liveModel: string;
    effectiveConfig: EffectiveHarnessConfig;
    paseoApi?: PaseoApi | null;
    handle?: {
      setMetadata?: (patch: Record<string, JsonValue>) => Promise<void>;
    } | null;
    snap?: unknown;
  }): Promise<HarnessAgentMetadata> {
    const { agent, liveModel, effectiveConfig, paseoApi, handle, snap } = params;
    const hadPendingPlanRelease = pendingBypassPlanModeRelease.has(agent.id);
    clearAgentBypassTracking(agent.id);
    const provider = agent.provider ?? "antigravity";
    const existingMeta =
      readLatestMetadata(agent) ??
      parseHarnessMetadata((snap as { metadata?: unknown } | undefined)?.metadata);

    let nextMeta: HarnessAgentMetadata;
    if (existingMeta) {
      const sanitizedMeta: HarnessAgentMetadata = existingMeta.activeTurn
        ? { ...existingMeta, activeTurn: null }
        : existingMeta;
      const reconciled = reconcileExternalSnapshot(ledgerFromMetadata(sanitizedMeta), {
        snapshot: snap ?? agent,
        provider,
        config: effectiveConfig,
      });
      nextMeta = ledgerToMetadata(reconciled.ledger);
      if (nextMeta.tierMatchedRule === "bypass:external_model_switch") {
        const inferred = inferTierFromModel(effectiveConfig, provider, liveModel, nextMeta.phase);
        const resolvedPhase = tierToPhase(inferred.tier);
        nextMeta = {
          ...nextMeta,
          currentTier: inferred.tier,
          currentModel: liveModel,
          phase: resolvedPhase,
          tierMatchedRule: "bypass_release:external_model_change",
          userModelLocked: !inferred.isRouterManagedNonMax,
        };
      }
      if (nextMeta.phase === "exec" && !nextMeta.roleLockedByLabel) {
        const restored = resolveRestoredRoleOnStepDown(nextMeta, {
          effectiveConfig,
          allowPlanningRoleFallback: true,
        });
        if (restored.roleRestored) {
          nextMeta = {
            ...nextMeta,
            role: restored.role,
            roleMatchedRule: restored.roleMatchedRule,
            previousRole: restored.previousRole,
            previousRoleMatchedRule: restored.previousRoleMatchedRule,
          };
        }
      }
    } else {
      const labelRole =
        readStringLabels(agent)?.role?.trim() || readStringLabels(snap)?.role?.trim() || "";
      const inferred = inferTierFromModel(effectiveConfig, provider, liveModel);
      const resolvedTier: MatrixTier = inferred.isKnownTierModel
        ? inferred.tier
        : effectiveConfig.defaultFallbackTier;
      const resolvedPhase = tierToPhase(resolvedTier);
      const specialist = findSpecialist(
        effectiveConfig,
        labelRole || effectiveConfig.defaultFallbackRole,
      );
      const role = specialist ? specialist.id : effectiveConfig.defaultFallbackRole;
      const snapThinking = extractSnapshotThinking(snap);
      const fallbackThinking = resolveTierTarget(
        effectiveConfig,
        provider,
        resolvedTier,
        resolvedPhase,
      ).thinkingOptionId;
      const snapMode = extractSnapshotModeId(snap);
      const resumeModeId =
        snapMode && snapMode !== "plan"
          ? snapMode
          : resolveResumeExecutionMode(effectiveConfig, provider, null);
      let releaseAuthority: "pinned_session" | "label_lock" | "user_epoch" = "user_epoch";
      if (inferred.tier === "max") {
        releaseAuthority = "pinned_session";
      } else if (labelRole && specialist?.lockTierOnLabel) {
        releaseAuthority = "label_lock";
      }
      nextMeta = {
        ...createInitialHarnessMetadata({
          role,
          tier: resolvedTier,
          phase: resolvedPhase,
          model: liveModel,
          thinkingOptionId: snapThinking ?? fallbackThinking ?? null,
          roleMatchedRule: labelRole ? `label:${role}` : "bypass_release:default_role",
          tierMatchedRule: "bypass_release:external_model_change",
          userModelLocked: !inferred.isRouterManagedNonMax,
          roleLockedByLabel: Boolean(labelRole),
          resumeModeId,
          config: effectiveConfig,
        }),
        authority: releaseAuthority,
        epochId: 1,
        epochStartTurn: 0,
        epochCompletedTurns: 0,
      };
    }

    latestMetadataByAgent.set(agent.id, nextMeta);
    if (
      paseoApi &&
      nextMeta.phase === "exec" &&
      (extractSnapshotModeId(snap) === "plan" || hadPendingPlanRelease)
    ) {
      const resumeMode = resolveResumeExecutionMode(
        effectiveConfig,
        provider,
        nextMeta.resumeModeId,
      );
      if (resumeMode && resumeMode !== "plan") {
        await applyAgentModeOption(paseoApi, agent.id, resumeMode);
      }
    }
    if (typeof handle?.setMetadata === "function") {
      await handle
        .setMetadata({
          [HARNESS_BYPASSED_META_KEY]: null,
          [HARNESS_BYPASS_REASON_META_KEY]: null,
          [HARNESS_METADATA_KEY]: nextMeta as unknown as JsonValue,
        })
        .catch(() => {});
    }

    debugLogger.record({
      event: "harness.bypass_released",
      level: "info",
      agentId: agent.id,
      role: nextMeta.role,
      phase: nextMeta.phase,
      provider,
      model: liveModel,
      detail: {
        reason: "model_switched_to_managed",
        previousModel: existingMeta?.currentModel ?? null,
        toTier: nextMeta.currentTier,
        toPhase: nextMeta.phase,
      },
    });
    return nextMeta;
  }

  async function inspectSnapshotBypassState(
    agent: {
      id: string;
      provider?: string;
      metadata?: unknown;
      labels?: unknown;
      title?: string | null;
    },
    effectiveConfig: EffectiveHarnessConfig,
    paseoApi?: PaseoApi | null,
    inspectOptions?: { allowFinalize?: boolean; preResolvedSnap?: unknown },
  ): Promise<{ bypassed: boolean; snapshot: unknown }> {
    if (isFullBypassAgent(agent, effectiveConfig)) {
      fullBypassedAgentIds.add(agent.id);
      return { bypassed: true, snapshot: agent };
    }

    const handle = paseoApi?.agents?.ref ? paseoApi.agents.ref(agent.id) : null;
    let snap: unknown = inspectOptions?.preResolvedSnap;
    if (snap === undefined) {
      if (extractSnapshotModel(agent)) {
        snap = agent;
      } else if (handle) {
        try {
          snap = handle.current?.();
          if (!extractSnapshotModel(snap) && typeof handle.refresh === "function") {
            const refreshed = await handle.refresh().catch(() => undefined);
            snap = refreshed?.agent ?? snap;
          }
        } catch {
          // Ignore snapshot inspection error
        }
      }
    }

    const snapAgentId = (snap as { id?: unknown } | undefined)?.id;
    if (typeof snapAgentId === "string" && snapAgentId !== agent.id) {
      snap = null;
    }

    const snapMeta = (snap as { metadata?: unknown } | undefined)?.metadata as
      | Record<string, unknown>
      | undefined;
    const snapLabels = readStringLabels(snap);
    const snapBypassReason = snapMeta?.[HARNESS_BYPASS_REASON_META_KEY];
    if (
      hasPluginInternalMarker(snapMeta) ||
      hasPluginInternalMarker(snapLabels) ||
      hasTeamCollabBotMarker(snapMeta) ||
      hasTeamCollabBotMarker(snapLabels) ||
      (snapMeta?.[HARNESS_BYPASSED_META_KEY] &&
        snapBypassReason !== "model" &&
        (snapBypassReason !== "provider" ||
          isProviderUnmanagedOrBypassed(agent.provider, effectiveConfig)))
    ) {
      fullBypassedAgentIds.add(agent.id);
      return { bypassed: true, snapshot: snap };
    }

    const liveModel = extractSnapshotModel(snap) ?? extractSnapshotModel(agent);
    const flaggedModelBypass = isModelBypassFlagged(agent, snap);
    const currentMetaForAllow = readLatestMetadata(agent) ?? parseHarnessMetadata(snapMeta);
    const allowUnmappedBypass = !currentMetaForAllow?.roleLockedByLabel;
    const liveModelBypassStatus = resolveModelBypassStatus({
      provider: agent.provider,
      model: liveModel,
      config: effectiveConfig,
      allowUnmappedBypass,
    });

    if (liveModel && liveModelBypassStatus.bypassed) {
      if (inspectOptions?.allowFinalize === false) {
        return { bypassed: flaggedModelBypass, snapshot: snap };
      }
      const currentMeta = currentMetaForAllow;
      if (
        !flaggedModelBypass ||
        currentMeta?.phase === "design" ||
        pendingBypassPlanModeRelease.has(agent.id)
      ) {
        await finalizeModelBypassTransition({
          agent,
          bypassedModel: liveModel,
          effectiveConfig,
          paseoApi,
          handle,
          snap,
        });
      } else {
        modelBypassedAgentIds.add(agent.id);
        await flushPendingBypassPlanModeRelease(agent.id, paseoApi);
      }
      return { bypassed: true, snapshot: snap };
    }

    if (flaggedModelBypass) {
      if (liveModel && !liveModelBypassStatus.bypassed) {
        await releaseModelBypassIfManaged({
          agent,
          liveModel,
          effectiveConfig,
          paseoApi,
          handle,
          snap,
        });
        return { bypassed: false, snapshot: snap };
      }
      modelBypassedAgentIds.add(agent.id);
      return { bypassed: true, snapshot: snap };
    }

    return { bypassed: false, snapshot: snap };
  }

  async function applyStandardStepDown(stepDownParams: {
    paseo: PaseoApi;
    agentId: string;
    provider: string;
    meta: HarnessAgentMetadata;
    targetRole?: DomainRole;
    effectiveConfig: EffectiveHarnessConfig;
    handle: ReturnType<PaseoApi["agents"]["ref"]>;
    transitionKind: "plan_approved" | "auto_downgrade";
    reasonText: string;
    turnNumber: number;
  }): Promise<{ targetModel: string; targetThinking: string | null }> {
    const normalizedProvider = normalizeProviderName(stepDownParams.provider);
    const resolvedStandard = resolveTierTarget(
      stepDownParams.effectiveConfig,
      normalizedProvider,
      "standard",
    );
    await stepDownParams.handle.setModel(resolvedStandard.model);
    await applyAgentThinkingOption(
      stepDownParams.paseo,
      stepDownParams.agentId,
      resolvedStandard.thinkingOptionId,
    );
    const recommendedModeId = resolveResumeExecutionMode(
      stepDownParams.effectiveConfig,
      stepDownParams.provider,
      stepDownParams.meta.resumeModeId,
    );
    await applyAgentModeOption(stepDownParams.paseo, stepDownParams.agentId, recommendedModeId);

    if (stepDownParams.effectiveConfig.emitTimelineTransitions) {
      await emitHarnessTimelineTransition(stepDownParams.handle, {
        transitionKind: stepDownParams.transitionKind,
        role: stepDownParams.targetRole ?? stepDownParams.meta.role,
        fromTier: stepDownParams.meta.currentTier,
        toTier: "standard",
        fromModel: stepDownParams.meta.currentModel,
        toModel: resolvedStandard.model,
        phase: "exec",
        reason: stepDownParams.reasonText,
        turnNumber: stepDownParams.turnNumber,
        onError: (error, kind) => {
          recordTimelineEmitError(
            stepDownParams.agentId,
            stepDownParams.targetRole ?? stepDownParams.meta.role,
            "exec",
            stepDownParams.provider,
            resolvedStandard.model,
            kind,
            error,
          );
        },
      });
    }

    return {
      targetModel: resolvedStandard.model,
      targetThinking: resolvedStandard.thinkingOptionId,
    };
  }

  async function routeAgentConfig<
    T extends {
      provider: string;
      model?: string | null;
      thinkingOptionId?: string | null;
      title?: string | null;
      systemPrompt?: string;
      modeId?: string;
      cwd?: string;
    },
  >(
    config: T,
    text: string,
    hookStage: string,
    mergedLabels?: Readonly<Record<string, string>>,
    parentAgentCheck?: boolean,
    routeOptions?: {
      isLeaf?: boolean;
      isExplicitRoleSpawn?: boolean;
      isUnattendedWorkflow?: boolean;
      treatConfigModelAsDefault?: boolean;
    },
  ): Promise<RoutedAgentConfigResult<T>> {
    const effectiveConfig = getEffectiveConfig(config.cwd);
    const providerBypassed = isProviderUnmanagedOrBypassed(config.provider, effectiveConfig);
    const allowUnmappedBypass = !(
      routeOptions?.treatConfigModelAsDefault ||
      routeOptions?.isExplicitRoleSpawn ||
      routeOptions?.isLeaf ||
      Boolean(mergedLabels?.role || mergedLabels?.profile)
    );
    const modelBypassStatus = resolveModelBypassStatus({
      provider: config.provider,
      model: config.model,
      config: effectiveConfig,
      allowUnmappedBypass,
    });
    const isBypassed = providerBypassed || modelBypassStatus.bypassed;

    const policyDecision = evaluateTurn({
      stage: "create",
      text,
      labels: mergedLabels,
      modeId: config.modeId,
      isBypassed,
      isUnattendedWorkflow: routeOptions?.isUnattendedWorkflow,
      homeDir: os.homedir(),
      config: effectiveConfig,
    });

    let roleDecision = policyDecision.roleDecision;
    let specialist = resolveSpecialistWithFallback(
      effectiveConfig,
      roleDecision.role,
      roleDecision.specialistConfig,
    );

    if (isBypassed) {
      let bypassReasonText = "Session bypassed via bypassModels";
      let bypassMatchedRule = "bypass_orchestrator_model";
      if (providerBypassed) {
        bypassReasonText = "Session bypassed via unmanaged or disabled provider";
        bypassMatchedRule = "bypass_safety_net";
      } else if (modelBypassStatus.matchedBy === "unmapped") {
        bypassReasonText = "Session bypassed via unmapped custom model";
        bypassMatchedRule = "bypass_unmapped_model";
      }
      const bypassDecision: RouterDecision = {
        tier: policyDecision.tier,
        targetProvider: config.provider,
        targetModel: config.model ?? "",
        targetThinking: null,
        phase: policyDecision.phase,
        reason: bypassReasonText,
        matchedRule: bypassMatchedRule,
        previousModel: config.model ?? undefined,
      };
      debugLogger.record({
        event: "harness.route",
        level: "info",
        role: roleDecision.role,
        phase: bypassDecision.phase,
        provider: config.provider,
        model: config.model ?? undefined,
        detail: {
          hookStage,
          bypassed: true,
          roleMatchedRule: roleDecision.matchedRule,
          tierMatchedRule: bypassDecision.matchedRule,
        },
      });
      return {
        config,
        roleDecision,
        routerDecision: bypassDecision,
        specialist,
        isBypassed: true,
      };
    }

    const treatAsDefault = Boolean(routeOptions?.treatConfigModelAsDefault);
    const isUserCustomModelLocked =
      !treatAsDefault &&
      effectiveConfig.overrideIfDefaultOnly &&
      Boolean(config.model?.trim()) &&
      !isDefaultOrUnsetModel(config.provider, config.model, undefined, effectiveConfig);

    let selectedTier = policyDecision.tier;
    let selectedPhase = policyDecision.phase;
    let tierMatchedRule = policyDecision.tierMatchedRule;
    const roleLockedByExplicitLabel = policyDecision.roleLocked;

    const hostProviders = await getHostProvidersSnapshot(latestPaseo);

    const rawWorkflowPhase = mergedLabels?.[HARNESS_WORKFLOW_PHASE_LABEL_KEY]?.trim().toLowerCase();
    const explicitWorkflowPhase: HarnessPhase | undefined =
      rawWorkflowPhase === "design" || rawWorkflowPhase === "exec" || rawWorkflowPhase === "review"
        ? rawWorkflowPhase
        : undefined;
    const normRoleId = roleDecision.role?.trim().toLowerCase() ?? "";
    const isDesignRole =
      normRoleId === "pm" ||
      normRoleId.endsWith("-pm") ||
      normRoleId === "architect" ||
      normRoleId.endsWith("-architect");
    let fallbackSpecialistPhase: HarnessPhase | undefined = explicitWorkflowPhase;
    if (!fallbackSpecialistPhase) {
      if (isDesignRole) {
        fallbackSpecialistPhase = "design";
      } else if (specialist?.readonly) {
        fallbackSpecialistPhase = "review";
      }
    }

    const hasExplicitWorkflowTier = Boolean(
      routeOptions?.isUnattendedWorkflow && mergedLabels?.[HARNESS_WORKFLOW_TIER_LABEL_KEY]?.trim(),
    );
    const lockTierForExplicitLeaf = Boolean(
      routeOptions?.isLeaf && roleLockedByExplicitLabel && specialist && !specialist.readonly,
    );
    const shouldEnforceSpecialistTier =
      !isUserCustomModelLocked &&
      (hasExplicitWorkflowTier ||
        lockTierForExplicitLeaf ||
        ((roleLockedByExplicitLabel || roleDecision.role === "orchestrator") &&
          (specialist?.lockTierOnLabel || tierMatchedRule === "policy:create_default")));

    if (shouldEnforceSpecialistTier) {
      const explicitWorkflowTier = hasExplicitWorkflowTier
        ? coerceAutoRoutingTier(
            mergedLabels![HARNESS_WORKFLOW_TIER_LABEL_KEY],
            explicitWorkflowPhase,
          )
        : undefined;
      const preferredTier = normalizeTierAlias(
        explicitWorkflowTier ??
          specialist?.preferredTier ??
          resolveSpecialistTargetTier(roleDecision.role),
        fallbackSpecialistPhase,
      );
      const shouldKeepTextTier = selectedPhase === "review" && roleDecision.role === "qa";

      if (preferredTier && !shouldKeepTextTier) {
        selectedTier = preferredTier;
        selectedPhase = tierToPhase(
          preferredTier,
          roleDecision.role,
          effectiveConfig,
          fallbackSpecialistPhase,
        );
        if (tierMatchedRule !== "default_empty") {
          tierMatchedRule = `role_tier:${roleDecision.role}`;
        }
      }
    }

    const resolvedPhase = tierToPhase(
      selectedTier,
      roleDecision.role,
      effectiveConfig,
      fallbackSpecialistPhase ??
        (tierMatchedRule.startsWith("role_tier:") ? undefined : selectedPhase),
    );

    const canSwitchSessionProvider = Boolean(
      effectiveConfig.honorSpecialistPreferredProvider &&
      (routeOptions?.isExplicitRoleSpawn || roleLockedByExplicitLabel) &&
      !isUserCustomModelLocked,
    );
    const isCallerModelDefault =
      treatAsDefault ||
      isDefaultOrUnsetModel(config.provider, config.model, undefined, effectiveConfig);

    const target = resolveTargetAgentAndModel({
      config: effectiveConfig,
      specialist,
      requestedProvider: config.provider,
      activeSessionProvider: config.provider,
      hostProviders,
      tier: selectedTier,
      phase: resolvedPhase,
      currentModel: isCallerModelDefault ? undefined : config.model,
      userModelLocked: isUserCustomModelLocked,
      allowProviderFallback: canSwitchSessionProvider,
      honorPreferredProvider: canSwitchSessionProvider,
    });
    const nextProvider =
      canSwitchSessionProvider && target.provider ? target.provider : config.provider;
    const providerChanged = nextProvider !== config.provider;

    const roleLockedByLabel =
      roleDecision.matchedRule.startsWith("label:") || Boolean(mergedLabels?.role);
    const explicitSpecialistThinking =
      roleLockedByLabel && specialist?.thinkingOptionId?.trim()
        ? specialist.thinkingOptionId.trim()
        : null;
    const resolvedThinking = explicitSpecialistThinking ?? target.thinkingOptionId;

    const matchedRule = target.modelLockedByUser
      ? `preserve_user_choice (${tierMatchedRule})`
      : tierMatchedRule;

    const decision: RouterDecision = {
      tier: target.tier,
      targetProvider: nextProvider,
      targetModel: target.model,
      targetThinking: resolvedThinking,
      phase: resolvedPhase,
      reason: target.modelLockedByUser
        ? `Preserving user-selected model '${target.model}' (phase: ${resolvedPhase})`
        : `Routed to ${target.tier} model '${target.model}' (phase: ${resolvedPhase})`,
      matchedRule,
      previousModel: config.model ?? undefined,
      fallbackReason: target.fallbackReason,
    };

    const hasTitle = Boolean(config.title?.trim());
    let nextTitle = config.title;
    if (!hasTitle && text) {
      nextTitle = truncateByCodePoints(text, TITLE_PREVIEW_MAX_CODE_POINTS);
    }
    const nextModel =
      decision.targetModel && decision.targetModel !== config.model
        ? decision.targetModel
        : config.model;

    const userModelLocked = target.modelLockedByUser;
    const hasParentAgent = Boolean(parentAgentCheck);

    const existingThinking =
      typeof config.thinkingOptionId === "string" && config.thinkingOptionId.trim()
        ? config.thinkingOptionId.trim()
        : undefined;
    const modelChangedByRouter = Boolean(
      decision.targetModel && decision.targetModel !== config.model && !userModelLocked,
    );
    const isHarnessDefaultModel = Boolean(
      !userModelLocked && (isCallerModelDefault || modelChangedByRouter),
    );
    const nextThinkingOptionId =
      decision.targetThinking &&
      (isHarnessDefaultModel ||
        Boolean(explicitSpecialistThinking) ||
        (!existingThinking && (!userModelLocked || decision.tier === "max")) ||
        decision.tier === "max")
        ? decision.targetThinking
        : config.thinkingOptionId;

    // Enforce native plan mode if applicable (driven orthogonally by phase === "design" or readonly role)
    let nextModeId = config.modeId;
    const skipPlanModeForUnattended = Boolean(
      routeOptions?.isUnattendedWorkflow && resolvedPhase !== "review",
    );
    const mustEnforcePlanMode =
      !skipPlanModeForUnattended &&
      shouldEnforceNativePlanMode({
        phaseLifecycleEnabled: effectiveConfig.phaseLifecycleEnabled,
        enforceNativePlanMode: effectiveConfig.enforceNativePlanMode,
        tier: decision.tier,
        phase: resolvedPhase,
        role: roleDecision.role,
        userModelLocked,
        roleLockedByLabel,
        hasParentAgent,
        provider: nextProvider,
        config: effectiveConfig,
      });

    if (mustEnforcePlanMode && hookStage !== "workspace.create") {
      nextModeId = "plan";
    } else if (
      !skipPlanModeForUnattended &&
      specialist?.readonly &&
      hookStage !== "workspace.create" &&
      isNativePlanModeSupported(effectiveConfig, nextProvider)
    ) {
      nextModeId = "plan";
    } else if (providerChanged) {
      nextModeId =
        target.modeId ??
        resolveResumeExecutionMode(effectiveConfig, nextProvider, null) ??
        undefined;
    }

    // P1.2: Strip any persisted legacy harness banner cleanly and NEVER write banners into persisted config.systemPrompt.
    // Transient banners are injected via `appendSystemPrompt` in `agent.open.before`.
    const cleanedSystemPrompt = stripHarnessBannerFromSystemPrompt(config.systemPrompt);
    const systemPromptChanged = cleanedSystemPrompt !== config.systemPrompt;

    let modePatch: { modeId?: string } = {};
    if (nextModeId !== undefined) {
      modePatch = { modeId: nextModeId };
    } else if (providerChanged && config.modeId !== undefined) {
      modePatch = { modeId: undefined };
    }

    const nextConfig =
      providerChanged ||
      nextModel !== config.model ||
      nextThinkingOptionId !== config.thinkingOptionId ||
      nextTitle !== config.title ||
      nextModeId !== config.modeId ||
      systemPromptChanged
        ? {
            ...config,
            ...(providerChanged ? { provider: nextProvider } : {}),
            model: nextModel,
            ...(nextThinkingOptionId !== undefined
              ? { thinkingOptionId: nextThinkingOptionId }
              : {}),
            title: nextTitle,
            ...modePatch,
            systemPrompt: cleanedSystemPrompt,
          }
        : config;

    debugLogger.record({
      event: "harness.route",
      level: "info",
      role: roleDecision.role,
      phase: resolvedPhase,
      provider: nextProvider,
      model: nextModel ?? undefined,
      detail: {
        hookStage,
        bypassed: false,
        fromProvider: config.provider,
        toProvider: nextProvider,
        fromModel: config.model ?? null,
        toModel: nextModel ?? null,
        tier: decision.tier,
        roleMatchedRule: roleDecision.matchedRule,
        tierMatchedRule: decision.matchedRule,
        fallbackReason: decision.fallbackReason ?? null,
        scores: policyDecision.scores,
        signals: policyDecision.signals,
      },
    });

    if (cachedSettings.debugLogs && (providerChanged || nextModel !== config.model)) {
      console.log(
        `[AgentHarness] (${hookStage}) Routed agent (${nextProvider}, len=${text.length}): ` +
          `'${config.model ?? "(default)"}' -> '${nextModel}' [tier: ${decision.tier}, phase: ${resolvedPhase}, rule: ${decision.matchedRule}]`,
      );
    }

    return {
      config: nextConfig,
      roleDecision,
      routerDecision: decision,
      specialist,
      isBypassed: false,
    };
  }

  // Hook 1: workspace.create.before
  const removeWorkspaceHook = server.addHook(
    "workspace.create.before",
    async (payload, context) => {
      capturePaseoApi(context?.paseo);
      if (!cachedSettings.enabled) {
        return undefined;
      }

      cleanupOldPrompts();

      const request = payload?.request ?? payload;
      if (!request || typeof request !== "object") {
        return undefined;
      }

      const mergedLabels = mergeLabels(
        readStringLabels(request.agent?.config),
        readStringLabels(request),
      );

      if (shouldBypassSystemRequest({ request, mergedLabels })) {
        return undefined;
      }

      const prompt =
        request.firstAgentContext?.prompt?.trim() ||
        request.agent?.initialPrompt?.trim() ||
        request.title?.trim() ||
        "";

      if (!prompt && !mergedLabels) {
        return undefined;
      }

      const sourcePath =
        request.source?.kind === "directory"
          ? request.source.path
          : (request.source as { cwd?: string })?.cwd || request.agent?.config?.cwd;

      const workspaceAgent = request.agent;
      const workspaceAgentConfig = workspaceAgent?.config;
      const explicitWorkspaceBypass = Boolean(
        (workspaceAgent?.metadata as Record<string, unknown> | undefined)?.[
          HARNESS_BYPASSED_META_KEY
        ] || (request.metadata as Record<string, unknown> | undefined)?.[HARNESS_BYPASSED_META_KEY],
      );
      let workspaceBypassed = explicitWorkspaceBypass;
      let workspaceBypassReason: "provider" | "model" | "explicit" | undefined =
        explicitWorkspaceBypass ? "explicit" : undefined;
      let routedAgentConfig = workspaceAgentConfig;
      let routedModel: string | undefined;
      let routedProvider: string | undefined;
      let routedThinking: string | null | undefined;
      let resolvedRole: DomainRole | undefined;
      let resolvedRoleRule: string | undefined;
      let resolvedTier: MatrixTier | undefined;
      let resolvedPhase: HarnessPhase | undefined;
      let resolvedTierRule: string | undefined;
      let cachedRoute: CachedWorkspaceRoute | undefined;

      if (workspaceAgentConfig && !explicitWorkspaceBypass) {
        const parentAgentCheck = Boolean(
          (request as { parentAgentId?: string; callerAgentId?: string }).parentAgentId ||
          (request as { callerAgentId?: string }).callerAgentId ||
          mergedLabels?.["paseo.parent-agent-id"],
        );
        const result = await routeAgentConfig(
          workspaceAgentConfig,
          prompt,
          "workspace.create",
          mergedLabels,
          parentAgentCheck,
        );
        workspaceBypassed = result.isBypassed;
        if (result.isBypassed) {
          workspaceBypassReason =
            result.routerDecision.matchedRule === "bypass_safety_net" ? "provider" : "model";
        }
        routedAgentConfig = result.config;
        resolvedRole = result.roleDecision.role;
        resolvedRoleRule = result.roleDecision.matchedRule;
        resolvedTier = result.routerDecision.tier;
        resolvedPhase = result.routerDecision.phase;
        resolvedTierRule = result.routerDecision.matchedRule;
        routedModel = result.config?.model ?? workspaceAgentConfig.model ?? undefined;
        if (!result.isBypassed) {
          routedProvider = result.config?.provider;
          routedThinking = result.routerDecision.targetThinking ?? null;
          const nextProvider =
            result.routerDecision.targetProvider ??
            result.config?.provider ??
            workspaceAgentConfig.provider;
          cachedRoute = {
            roleDecision: result.roleDecision,
            routerDecision: result.routerDecision,
            specialist: result.specialist,
            nextProvider,
            providerChanged: nextProvider !== workspaceAgentConfig.provider,
            resolvedPhase: result.routerDecision.phase ?? "exec",
            userModelLocked: result.routerDecision.matchedRule.startsWith("preserve_user_choice"),
            roleLockedByLabel:
              result.roleDecision.matchedRule.startsWith("label:") || Boolean(mergedLabels?.role),
            explicitSpecialistThinking:
              (result.roleDecision.matchedRule.startsWith("label:") ||
                Boolean(mergedLabels?.role)) &&
              result.specialist?.thinkingOptionId?.trim()
                ? result.specialist.thinkingOptionId.trim()
                : null,
          };
        }
      }

      const workspaceContextExtras = {
        bypassReason: workspaceBypassReason,
        routedProvider,
        routedThinking,
        resolvedRole,
        resolvedRoleRule,
        resolvedTier,
        resolvedPhase,
        resolvedTierRule,
        cachedRoute,
      };

      if (sourcePath) {
        rememberWorkspaceContext(
          sourcePath,
          prompt,
          mergedLabels,
          workspaceBypassed,
          routedModel,
          workspaceContextExtras,
        );
      }
      lastWorkspaceCreationContext = {
        prompt,
        labels: mergedLabels,
        bypassed: workspaceBypassed,
        routedModel,
        ...workspaceContextExtras,
        timestamp: Date.now(),
      };

      if (workspaceAgent && routedAgentConfig && routedAgentConfig !== workspaceAgentConfig) {
        return {
          ...request,
          agent: {
            ...workspaceAgent,
            config: routedAgentConfig,
          },
        };
      }

      return undefined;
    },
  );

  // Hook 1b: worktree.create.before
  const removeWorktreeHook = server.addHook("worktree.create.before", async (payload) => {
    if (!cachedSettings.enabled) {
      return undefined;
    }
    cleanupOldPrompts();
    const request = payload?.request ?? payload;
    if (!request || typeof request !== "object") {
      return undefined;
    }
    const repoContext = pendingWorkspaceContext.get(path.resolve(request.repoRoot));
    const sourceContext = pendingWorkspaceContext.get(path.resolve(request.sourceCheckout));
    const pending = repoContext ?? sourceContext ?? lastWorkspaceCreationContext;
    if (pending && request.path) {
      rememberWorkspaceContext(
        request.path,
        pending.prompt,
        pending.labels,
        pending.bypassed,
        pending.routedModel,
        {
          bypassReason: pending.bypassReason,
          routedProvider: pending.routedProvider,
          routedThinking: pending.routedThinking,
          resolvedRole: pending.resolvedRole,
          resolvedRoleRule: pending.resolvedRoleRule,
          resolvedTier: pending.resolvedTier,
          resolvedPhase: pending.resolvedPhase,
          resolvedTierRule: pending.resolvedTierRule,
          cachedRoute: pending.cachedRoute,
        },
      );
      lastWorkspaceCreationContext = null;
    }
    return undefined;
  });

  // Hook 2: agent.create.before
  const removeAgentHook = server.addHook("agent.create.before", async (payload, context) => {
    capturePaseoApi(context?.paseo);
    if (!cachedSettings.enabled) {
      return undefined;
    }

    cleanupOldPrompts();

    const request = payload?.request ?? payload;
    if (!request || typeof request !== "object" || !request.config) {
      return undefined;
    }

    const config = request.config;
    const preMergedLabels = mergeLabels(
      readStringLabels(config),
      mergeLabels(readStringLabels(request), request.labels),
    );

    // P0.1: System/internal/background non-user requests bypass BEFORE consuming workspace context
    if (
      shouldBypassSystemRequest({
        request,
        mergedLabels: preMergedLabels,
      })
    ) {
      return {
        ...request,
        metadata: {
          ...request.metadata,
          [HARNESS_BYPASSED_META_KEY]: true,
        },
      };
    }

    const effectiveConfig = getEffectiveConfig(config.cwd);

    const initialPrompt = request.initialPrompt?.trim() ?? "";
    const explicitTitle = config.title?.trim() ?? "";
    const workspaceContext = consumePendingWorkspaceContext(config.cwd);
    const promptOrTitle =
      initialPrompt || pickTextContext(config.title, workspaceContext?.prompt ?? "");
    const mergedLabels = mergeLabels(preMergedLabels, workspaceContext?.labels);

    const hasParentAgent = Boolean(
      (request as { parentAgentId?: string; parent?: string }).parentAgentId ||
      (request as { parent?: string }).parent ||
      mergedLabels?.["paseo.parent-agent-id"],
    );
    const isLeaf = hasHarnessLeafLabel(mergedLabels);
    const isExplicitRoleSpawn = Boolean(mergedLabels?.role || mergedLabels?.profile);
    const isUnattendedWorkflow = mergedLabels?.[HARNESS_WORKFLOW_UNATTENDED_LABEL_KEY] === "1";
    const explicitMetaBypass = Boolean(
      (request.metadata as Record<string, unknown> | undefined)?.[HARNESS_BYPASSED_META_KEY],
    );
    const explicitRequestBypass = Boolean(explicitMetaBypass || workspaceContext?.bypassed);
    const explicitBypassReason: "provider" | "model" | "explicit" = explicitMetaBypass
      ? "explicit"
      : (workspaceContext?.bypassReason ?? "explicit");

    if (explicitRequestBypass) {
      if (config.cwd) {
        enqueueAgentCreationContext(config.cwd, {
          prompt: promptOrTitle || explicitTitle,
          labels: mergedLabels,
          bypassed: true,
          bypassReason: explicitBypassReason,
          routedModel: config.model ?? workspaceContext?.routedModel ?? undefined,
          isLeaf,
          role: workspaceContext?.resolvedRole,
          resolvedRole: workspaceContext?.resolvedRole,
          resolvedRoleRule: workspaceContext?.resolvedRoleRule,
          title: explicitTitle || undefined,
        });
      }
      return {
        ...request,
        metadata: {
          ...request.metadata,
          [HARNESS_BYPASSED_META_KEY]: true,
          [HARNESS_BYPASS_REASON_META_KEY]: explicitBypassReason,
          ...(isLeaf ? { [HARNESS_LEAF_META_KEY]: true } : {}),
        },
      };
    }

    const treatConfigModelAsDefault = Boolean(
      workspaceContext?.routedModel && config.model === workspaceContext.routedModel,
    );

    const canReuseWorkspaceRoute = Boolean(
      workspaceContext?.cachedRoute &&
      !preMergedLabels?.role &&
      !preMergedLabels?.[HARNESS_WORKFLOW_PHASE_LABEL_KEY] &&
      !preMergedLabels?.[HARNESS_WORKFLOW_TIER_LABEL_KEY] &&
      (!initialPrompt || initialPrompt === workspaceContext.prompt) &&
      workspaceContext.routedProvider === config.provider &&
      workspaceContext.routedModel === config.model,
    );

    let nextConfig: typeof config;
    let roleDecision: DomainRoleDecision;
    let routerDecision: RouterDecision;
    let isBypassed: boolean;
    let cachedBypassReason: "provider" | "model" | undefined;

    if (canReuseWorkspaceRoute && workspaceContext?.cachedRoute) {
      const cached = workspaceContext.cachedRoute;
      roleDecision = cached.roleDecision;
      routerDecision = cached.routerDecision;
      isBypassed = false;
      const skipPlanModeForUnattended = Boolean(
        isUnattendedWorkflow && cached.resolvedPhase !== "review",
      );
      const mustEnforcePlanMode =
        !skipPlanModeForUnattended &&
        shouldEnforceNativePlanMode({
          phaseLifecycleEnabled: effectiveConfig.phaseLifecycleEnabled,
          enforceNativePlanMode: effectiveConfig.enforceNativePlanMode,
          tier: cached.routerDecision.tier,
          phase: cached.resolvedPhase,
          role: cached.roleDecision.role,
          userModelLocked: cached.userModelLocked,
          roleLockedByLabel: cached.roleLockedByLabel || isUnattendedWorkflow,
          hasParentAgent,
          provider: cached.nextProvider,
          config: effectiveConfig,
        });
      let nextModeId = config.modeId;
      if (mustEnforcePlanMode) {
        nextModeId = "plan";
      } else if (
        !skipPlanModeForUnattended &&
        cached.specialist?.readonly &&
        isNativePlanModeSupported(effectiveConfig, cached.nextProvider)
      ) {
        nextModeId = "plan";
      }
      const cachedTargetThinking = cached.routerDecision.targetThinking;
      const nextThinkingOptionId =
        cachedTargetThinking &&
        (!cached.userModelLocked ||
          Boolean(cached.explicitSpecialistThinking) ||
          cached.routerDecision.tier === "max")
          ? cachedTargetThinking
          : config.thinkingOptionId;
      const cleanedSystemPrompt = stripHarnessBannerFromSystemPrompt(config.systemPrompt);
      const systemPromptChanged = cleanedSystemPrompt !== config.systemPrompt;
      nextConfig =
        nextThinkingOptionId !== config.thinkingOptionId ||
        nextModeId !== config.modeId ||
        systemPromptChanged
          ? {
              ...config,
              ...(nextThinkingOptionId !== undefined
                ? { thinkingOptionId: nextThinkingOptionId }
                : {}),
              ...(nextModeId !== undefined ? { modeId: nextModeId } : {}),
              systemPrompt: cleanedSystemPrompt,
            }
          : config;
    } else {
      const routed = await routeAgentConfig(
        config,
        promptOrTitle,
        "agent.create",
        mergedLabels,
        hasParentAgent,
        {
          isLeaf,
          isExplicitRoleSpawn,
          isUnattendedWorkflow,
          treatConfigModelAsDefault,
        },
      );
      nextConfig = routed.config;
      roleDecision = routed.roleDecision;
      routerDecision = routed.routerDecision;
      isBypassed = routed.isBypassed;
      if (isBypassed) {
        cachedBypassReason =
          routerDecision.matchedRule === "bypass_safety_net" ? "provider" : "model";
      }
    }

    if (config.cwd) {
      enqueueAgentCreationContext(config.cwd, {
        prompt: promptOrTitle || explicitTitle,
        labels: mergedLabels,
        bypassed: isBypassed,
        bypassReason: cachedBypassReason,
        routedModel: nextConfig.model ?? config.model ?? workspaceContext?.routedModel ?? undefined,
        isLeaf,
        role: roleDecision.role,
        title: explicitTitle || undefined,
        resolvedRole: roleDecision.role,
        resolvedRoleRule: roleDecision.matchedRule,
        resolvedTier: routerDecision.tier,
        resolvedPhase: routerDecision.phase,
        resolvedTierRule: routerDecision.matchedRule,
      });
      if (!isBypassed) {
        enqueueCreateRouteAudit(config.cwd, {
          title: nextConfig.title?.trim() || explicitTitle || undefined,
          role: roleDecision.role,
          fromProvider: config.provider,
          fromModel: config.model ?? null,
          fallbackReason: routerDecision.fallbackReason ?? null,
        });
      }
    }

    if (isBypassed) {
      return {
        ...request,
        config: nextConfig,
        metadata: {
          ...request.metadata,
          [HARNESS_BYPASSED_META_KEY]: true,
          ...(cachedBypassReason ? { [HARNESS_BYPASS_REASON_META_KEY]: cachedBypassReason } : {}),
          ...(isLeaf ? { [HARNESS_LEAF_META_KEY]: true } : {}),
        },
      };
    }

    if (cachedSettings.phaseLifecycleEnabled) {
      const userModelLocked = routerDecision.matchedRule.startsWith("preserve_user_choice");
      const roleLockedByLabel =
        roleDecision.matchedRule.startsWith("label:") ||
        Boolean(mergedLabels?.role) ||
        isUnattendedWorkflow;

      const modeSource =
        nextConfig.provider !== config.provider ? nextConfig.modeId : config.modeId;
      const resumeModeId = modeSource && modeSource !== "plan" ? modeSource : null;

      const initialSpecialist = findSpecialist(effectiveConfig, roleDecision.role);
      let authority: "pinned_session" | "label_lock" | "auto" = "auto";
      if (userModelLocked || routerDecision.tier === "max") {
        authority = "pinned_session";
      } else if (
        (roleLockedByLabel && Boolean(initialSpecialist?.lockTierOnLabel)) ||
        routerDecision.matchedRule.startsWith("workflow:")
      ) {
        authority = "label_lock";
      }
      const initialMetadata: HarnessAgentMetadata = {
        ...createInitialHarnessMetadata({
          role: roleDecision.role,
          tier: routerDecision.tier,
          phase: routerDecision.phase,
          model: nextConfig.model ?? config.model ?? null,
          thinkingOptionId: nextConfig.thinkingOptionId ?? routerDecision.targetThinking ?? null,
          roleMatchedRule: roleDecision.matchedRule,
          tierMatchedRule: routerDecision.matchedRule,
          userModelLocked,
          roleLockedByLabel,
          resumeModeId,
          config: effectiveConfig,
        }),
        authority,
        epochId: 1,
        epochStartTurn: 0,
        epochCompletedTurns: 0,
      };

      return {
        ...request,
        config: nextConfig,
        metadata: {
          ...request.metadata,
          [HARNESS_METADATA_KEY]: initialMetadata,
          ...(isLeaf ? { [HARNESS_LEAF_META_KEY]: true } : {}),
        },
      };
    }

    if (nextConfig !== config || isLeaf) {
      return {
        ...request,
        config: nextConfig,
        ...(isLeaf
          ? {
              metadata: {
                ...request.metadata,
                [HARNESS_LEAF_META_KEY]: true,
              },
            }
          : {}),
      };
    }

    return request;
  });

  // Hook 2b: agent.create.after — Emits initial_route timeline transition event
  const removeAgentCreateAfterHook = server.addHook(
    "agent.create.after",
    async (payload, context) => {
      capturePaseoApi(context?.paseo);
      if (!cachedSettings.enabled || !cachedSettings.phaseLifecycleEnabled) {
        return;
      }
      const agent = payload?.agent ?? payload;
      if (!agent) return;
      const agentMetaObj = agent.metadata as Record<string, unknown> | undefined;
      if (
        agentMetaObj?.[HARNESS_BYPASSED_META_KEY] ||
        hasPluginInternalMarker(agentMetaObj) ||
        hasTeamCollabBotMarker(agentMetaObj)
      ) {
        if (agentMetaObj?.[HARNESS_BYPASS_REASON_META_KEY] === "model") {
          modelBypassedAgentIds.add(agent.id);
        } else {
          fullBypassedAgentIds.add(agent.id);
        }
        return;
      }

      const meta = parseHarnessMetadata(agent.metadata);
      if (!meta) {
        return;
      }
      latestMetadataByAgent.set(agent.id, meta);

      const createRouteAudit = consumeCreateRouteAudit(agent.cwd, meta.role, agent.title);

      debugLogger.record({
        event: "agent.create.after",
        level: "info",
        agentId: agent.id,
        role: meta.role,
        phase: meta.phase,
        provider: agent.provider,
        model: meta.currentModel ?? undefined,
        detail: {
          tier: meta.currentTier,
          roleMatchedRule: meta.roleMatchedRule,
          tierMatchedRule: meta.tierMatchedRule,
          thinkingOptionId: meta.currentThinking ?? null,
          userModelLocked: meta.userModelLocked,
          roleLockedByLabel: meta.roleLockedByLabel,
          resumeModeId: meta.resumeModeId ?? null,
          ...(createRouteAudit
            ? {
                fromProvider: createRouteAudit.fromProvider,
                fromModel: createRouteAudit.fromModel,
                fallbackReason: createRouteAudit.fallbackReason,
              }
            : {}),
          isLeaf: Boolean(
            (agent.metadata as Record<string, unknown> | undefined)?.[HARNESS_LEAF_META_KEY],
          ),
        },
      });

      if (context?.paseo?.agents) {
        if (
          cachedSettings.emitTimelineTransitions &&
          (meta.currentTier !== "standard" || meta.currentModel)
        ) {
          try {
            const handle = context.paseo.agents.ref(agent.id);
            await emitHarnessTimelineTransition(handle, {
              transitionKind: "initial_route",
              role: meta.role,
              fromTier: null,
              toTier: meta.currentTier,
              fromModel: null,
              toModel: meta.currentModel,
              phase: meta.phase,
              reason: `Initial route to ${meta.currentTier} (rule: ${meta.tierMatchedRule})`,
              turnNumber: 0,
              onError: (error, kind) => {
                recordTimelineEmitError(
                  agent.id,
                  meta.role,
                  meta.phase,
                  agent.provider,
                  meta.currentModel,
                  kind,
                  error,
                );
              },
            });
          } catch (error) {
            recordTimelineEmitError(
              agent.id,
              meta.role,
              meta.phase,
              agent.provider,
              meta.currentModel,
              "initial_route",
              error,
            );
          }
        }

        const parentAgentId =
          (typeof (agent as { parentAgentId?: unknown }).parentAgentId === "string" &&
            (agent as { parentAgentId: string }).parentAgentId.trim()) ||
          readStringLabels(agent)?.["paseo.parent-agent-id"]?.trim() ||
          "";
        const isLeafChild = Boolean(
          (agent.metadata as Record<string, unknown> | undefined)?.[HARNESS_LEAF_META_KEY],
        );

        if (
          parentAgentId &&
          (isLeafChild || meta.roleLockedByLabel) &&
          !isSdkHandoffInFlight(parentAgentId) &&
          !consumeSdkEmittedHandoffChild(agent.id)
        ) {
          if (cachedSettings.emitTimelineTransitions) {
            try {
              const parentHandle = context.paseo.agents.ref(parentAgentId);
              const parentMeta =
                readLatestMetadata({ id: parentAgentId }) ??
                parseHarnessMetadata(parentHandle?.current?.()?.metadata);
              await emitHarnessTimelineTransition(parentHandle, {
                transitionKind: "specialist_handoff",
                role: meta.role,
                fromTier: parentMeta?.currentTier ?? null,
                toTier: meta.currentTier,
                fromModel: parentMeta?.currentModel ?? null,
                toModel: meta.currentModel,
                phase: meta.phase,
                reason: "specialist_handoff",
                turnNumber: parentMeta?.turnCount ?? 0,
                childAgentId: agent.id,
                childAgentTitle: agent.title ?? null,
                onError: (error, kind) => {
                  recordTimelineEmitError(
                    parentAgentId,
                    meta.role,
                    meta.phase,
                    agent.provider,
                    meta.currentModel,
                    kind,
                    error,
                  );
                },
              });
            } catch (error) {
              recordTimelineEmitError(
                parentAgentId,
                meta.role,
                meta.phase,
                agent.provider,
                meta.currentModel,
                "specialist_handoff",
                error,
              );
            }
          }
          debugLogger.record({
            event: "handoff.spawn",
            level: "info",
            agentId: parentAgentId,
            role: meta.role,
            phase: meta.phase,
            provider: agent.provider,
            model: meta.currentModel ?? undefined,
            detail: {
              source: "agent.create.after",
              childAgentId: agent.id,
              toTier: meta.currentTier,
              childAgentTitle: agent.title ?? null,
            },
          });
        }
      }
    },
  );

  const lastOpenInjectSignatureByAgent = new Map<string, string>();

  // Hook 3: agent.open.before
  const removeOpenHook = server.addHook("agent.open.before", async (payload, context) => {
    capturePaseoApi(context?.paseo);
    if (!cachedSettings.enabled) {
      return undefined;
    }

    cleanupOldPrompts();
    const request = payload?.request ?? payload;
    if (!request || typeof request !== "object") {
      return undefined;
    }

    // P0.1: Non-interactive (history replay) and internal/background non-user sessions bypass BEFORE consuming contexts
    if (request.purpose !== undefined && request.purpose !== "interactive") {
      fullBypassedAgentIds.add(request.agentId);
      clearAgentBypassTracking(request.agentId);
      return request;
    }
    const preOpenLabels = mergeLabels(readStringLabels(request), readStringLabels(request.env));
    if (
      shouldBypassSystemRequest({
        request,
        mergedLabels: preOpenLabels,
      })
    ) {
      fullBypassedAgentIds.add(request.agentId);
      clearAgentBypassTracking(request.agentId);
      return stripHarnessInjectionsFromOpenRequest(request);
    }

    const normalizedProvider = normalizeProviderName(request.provider);
    const effectiveConfig = getEffectiveConfig(request.cwd);

    const existingMeta =
      latestMetadataByAgent.get(request.agentId) ?? parseHarnessMetadata(request.metadata);
    if (existingMeta) {
      latestMetadataByAgent.set(request.agentId, existingMeta);
    }

    const metaObj = request.metadata as Record<string, unknown> | undefined;
    const hasOwnHarnessMeta = Boolean(metaObj?.[HARNESS_METADATA_KEY]);
    const hasOwnLeafMeta = Boolean(metaObj?.[HARNESS_LEAF_META_KEY]);
    const hasBypassMeta = Boolean(metaObj?.[HARNESS_BYPASSED_META_KEY]);

    if (
      isProviderUnmanagedOrBypassed(request.provider, effectiveConfig) ||
      fullBypassedAgentIds.has(request.agentId)
    ) {
      fullBypassedAgentIds.add(request.agentId);
      clearAgentBypassTracking(request.agentId);
      return stripHarnessInjectionsFromOpenRequest(request);
    }

    const paseoApi = context?.paseo ?? latestPaseo;
    const isExistingSession = Boolean(request.reason && request.reason !== "create");
    if (request.reason === "refresh") {
      turnLifecycleGuard.clearPromptRoute(request.agentId);
      lastOpenInjectSignatureByAgent.delete(request.agentId);
    }

    // Check live model & snapshot bypass state
    let snap: unknown = null;
    let liveModel: string | null = null;
    let snapModel: string | null = existingMeta?.currentModel ?? null;
    let snapBypassMeta = false;
    let snapBypassReasonModel = false;
    let handleForMetaPatch: {
      setMetadata: (patch: Record<string, JsonValue>) => Promise<void>;
    } | null = null;
    if (paseoApi?.agents?.ref) {
      try {
        const handle = paseoApi.agents.ref(request.agentId);
        handleForMetaPatch = typeof handle?.setMetadata === "function" ? handle : null;
        snap = handle?.current?.();
        if (!extractSnapshotModel(snap) && typeof handle?.refresh === "function") {
          const refreshed = await handle.refresh().catch(() => undefined);
          snap = refreshed?.agent ?? snap;
        }
        const snapAgentId = (snap as { id?: unknown } | undefined)?.id;
        if (typeof snapAgentId === "string" && snapAgentId !== request.agentId) {
          snap = null;
          handleForMetaPatch = null;
        }
        liveModel = extractSnapshotModel(snap);
        if (liveModel) {
          snapModel = liveModel;
        }
        const snapMeta = (snap as { metadata?: unknown } | undefined)?.metadata as
          | Record<string, unknown>
          | undefined;
        snapBypassMeta = Boolean(snapMeta?.[HARNESS_BYPASSED_META_KEY]);
        snapBypassReasonModel = snapMeta?.[HARNESS_BYPASS_REASON_META_KEY] === "model";
      } catch {
        // Ignore snapshot lookup failures
      }
    }

    const consumedContext = isExistingSession
      ? {
          prompt: "",
          labels:
            request.labels && Object.keys(request.labels).length > 0
              ? { ...request.labels }
              : undefined,
          bypassed: false,
          bypassReason: undefined,
          routedModel: undefined,
          isLeaf: false,
          resolvedRole: undefined,
          resolvedRoleRule: undefined,
          resolvedTier: undefined,
          resolvedPhase: undefined,
          resolvedTierRule: undefined,
        }
      : consumeAgentCreationContext({
          cwd: request.cwd,
          labels: request.labels,
          title: request.title,
          metadata: metaObj,
          env: request.env,
        });

    const openExplicitRoleLock = Boolean(
      existingMeta?.roleLockedByLabel ||
      hasOwnLeafMeta ||
      hasHarnessLeafLabel(request.labels) ||
      hasHarnessLeafLabel(consumedContext.labels) ||
      request.labels?.role ||
      request.labels?.profile ||
      consumedContext.labels?.role ||
      consumedContext.labels?.profile,
    );
    const liveModelBypass = resolveModelBypassStatus({
      provider: request.provider,
      model: liveModel,
      config: effectiveConfig,
      allowUnmappedBypass: !openExplicitRoleLock,
    });
    const targetModelBypass = resolveModelBypassStatus({
      provider: request.provider,
      model: liveModel ?? snapModel,
      config: effectiveConfig,
      allowUnmappedBypass: !openExplicitRoleLock,
    });

    const hadPriorModelBypass =
      metaObj?.[HARNESS_BYPASS_REASON_META_KEY] === "model" ||
      snapBypassReasonModel ||
      modelBypassedAgentIds.has(request.agentId);
    const releasedModelBypass = Boolean(
      hadPriorModelBypass && liveModel && !liveModelBypass.bypassed,
    );

    const isModelBypassedByConfig =
      !releasedModelBypass &&
      (targetModelBypass.bypassed ||
        consumedContext.bypassReason === "model" ||
        (!liveModel &&
          (metaObj?.[HARNESS_BYPASS_REASON_META_KEY] === "model" || snapBypassReasonModel)));

    let effectiveExistingMeta = existingMeta;
    let normalizedBypassMetaPatch: HarnessAgentMetadata | undefined;
    if (releasedModelBypass && liveModel) {
      effectiveExistingMeta = await releaseModelBypassIfManaged({
        agent: {
          id: request.agentId,
          provider: request.provider,
          metadata: metaObj,
          labels: request.labels,
          title: request.title,
        },
        liveModel,
        effectiveConfig,
        paseoApi,
        handle: handleForMetaPatch,
        snap,
      });
    } else if (
      isModelBypassedByConfig &&
      effectiveExistingMeta &&
      effectiveExistingMeta.phase === "design" &&
      !isReadOnlyRoleOrSpecialist(
        effectiveExistingMeta.role,
        findSpecialist(effectiveConfig, effectiveExistingMeta.role),
      )
    ) {
      normalizedBypassMetaPatch = buildBypassNormalizedMeta({
        meta: effectiveExistingMeta,
        bypassedModel: snapModel ?? effectiveExistingMeta.currentModel ?? "",
        effectiveConfig,
      }).nextMeta;
      effectiveExistingMeta = normalizedBypassMetaPatch;
      latestMetadataByAgent.set(request.agentId, normalizedBypassMetaPatch);
    }

    if (
      !releasedModelBypass &&
      handleForMetaPatch &&
      (normalizedBypassMetaPatch ||
        (targetModelBypass.bypassed && (!snapBypassMeta || !snapBypassReasonModel)))
    ) {
      const openBypassPatch: Record<string, JsonValue> = {
        [HARNESS_BYPASSED_META_KEY]: true,
        [HARNESS_BYPASS_REASON_META_KEY]: "model",
        ...(normalizedBypassMetaPatch
          ? { [HARNESS_METADATA_KEY]: normalizedBypassMetaPatch as unknown as JsonValue }
          : {}),
      };
      void handleForMetaPatch.setMetadata(openBypassPatch).catch(() => {});
    }

    if (
      isModelBypassedByConfig &&
      normalizedBypassMetaPatch &&
      paseoApi &&
      extractSnapshotModeId(snap) === "plan"
    ) {
      const resumeMode = resolveResumeExecutionMode(
        effectiveConfig,
        request.provider,
        normalizedBypassMetaPatch.resumeModeId,
      );
      if (resumeMode && resumeMode !== "plan") {
        void (async () => {
          const ok = await applyAgentModeOption(paseoApi, request.agentId, resumeMode);
          if (!ok) {
            pendingBypassPlanModeRelease.set(request.agentId, resumeMode);
          }
        })();
      }
    }

    const requestBypassReason = metaObj?.[HARNESS_BYPASS_REASON_META_KEY];
    const snapMetaBypassReason = (snap as { metadata?: Record<string, unknown> } | undefined)
      ?.metadata?.[HARNESS_BYPASS_REASON_META_KEY];
    const hasFullBypassInRequestMeta =
      hasBypassMeta &&
      requestBypassReason !== "model" &&
      (requestBypassReason !== "provider" ||
        isProviderUnmanagedOrBypassed(request.provider, effectiveConfig));
    const hasFullBypassInSnapMeta =
      snapBypassMeta &&
      !snapBypassReasonModel &&
      (snapMetaBypassReason !== "provider" ||
        isProviderUnmanagedOrBypassed(request.provider, effectiveConfig));
    const hasFullBypassInConsumedContext =
      !hasOwnHarnessMeta && consumedContext.bypassed && consumedContext.bypassReason !== "model";
    const hasExplicitFullBypass =
      !isModelBypassedByConfig &&
      !releasedModelBypass &&
      (hasFullBypassInRequestMeta ||
        hasFullBypassInSnapMeta ||
        hasFullBypassInConsumedContext ||
        fullBypassedAgentIds.has(request.agentId));

    if (hasExplicitFullBypass) {
      fullBypassedAgentIds.add(request.agentId);
      clearAgentBypassTracking(request.agentId);
      return stripHarnessInjectionsFromOpenRequest(request);
    }

    if (isModelBypassedByConfig) {
      modelBypassedAgentIds.add(request.agentId);
      if (effectiveConfig.zeroInjectBypassedModels === true) {
        return stripHarnessInjectionsFromOpenRequest(request);
      }
    }

    const textContext = pickTextContext(request.title, consumedContext.prompt);
    const labelsContext = consumedContext.labels;
    const isLeaf =
      hasOwnLeafMeta ||
      hasHarnessLeafLabel(labelsContext) ||
      hasHarnessLeafLabel(request.labels) ||
      request.env?.PASEO_HARNESS_LEAF === "1" ||
      (!hasOwnHarnessMeta && consumedContext.isLeaf);
    const isUnattendedWorkflow =
      labelsContext?.[HARNESS_WORKFLOW_UNATTENDED_LABEL_KEY] === "1" ||
      request.labels?.[HARNESS_WORKFLOW_UNATTENDED_LABEL_KEY] === "1";

    if (
      !isModelBypassedByConfig &&
      !effectiveExistingMeta &&
      isExistingSession &&
      normalizedProvider === "antigravity" &&
      !labelsContext?.role &&
      !request.labels?.role &&
      !snapModel
    ) {
      fullBypassedAgentIds.add(request.agentId);
      clearAgentBypassTracking(request.agentId);
      return request;
    }

    const hostProviders = await getHostProvidersSnapshot(paseoApi);

    let roleDecision: DomainRoleDecision;
    let activeTier: MatrixTier = effectiveExistingMeta?.currentTier ?? "standard";
    let activePhase: HarnessPhase | undefined = effectiveExistingMeta?.phase;
    let activeTierRule: string | undefined = effectiveExistingMeta?.tierMatchedRule;
    let activeModel: string =
      effectiveExistingMeta?.currentModel ?? snapModel ?? consumedContext.routedModel ?? "";
    let activeThinking: string | null = effectiveExistingMeta?.currentThinking ?? null;

    if (effectiveExistingMeta) {
      roleDecision = {
        role: effectiveExistingMeta.role,
        matchedRule: effectiveExistingMeta.roleMatchedRule,
        profilePath: "",
        lazyToolConfigPath: "",
        specialistConfig: findSpecialist(effectiveConfig, effectiveExistingMeta.role),
      };
    } else if (consumedContext.resolvedRole) {
      roleDecision = {
        role: consumedContext.resolvedRole,
        matchedRule:
          consumedContext.resolvedRoleRule ?? `create_context:${consumedContext.resolvedRole}`,
        profilePath: "",
        lazyToolConfigPath: "",
        specialistConfig: findSpecialist(effectiveConfig, consumedContext.resolvedRole),
      };
      activeTier = consumedContext.resolvedTier ?? activeTier;
      activePhase = consumedContext.resolvedPhase ?? activePhase;
      activeTierRule = consumedContext.resolvedTierRule ?? activeTierRule;
    } else {
      const openDecision = evaluateTurn({
        stage: "create",
        text: textContext,
        labels: labelsContext,
        isBypassed: isModelBypassedByConfig,
        homeDir: os.homedir(),
        config: effectiveConfig,
      });
      roleDecision = openDecision.roleDecision;
      activeTier = openDecision.tier;
      activePhase = openDecision.phase;
      activeTierRule = openDecision.tierMatchedRule;
    }

    const specialist = resolveSpecialistWithFallback(
      effectiveConfig,
      roleDecision.role,
      roleDecision.specialistConfig,
    );

    if (!activeModel && !isModelBypassedByConfig) {
      const resolvedTarget = resolveTargetAgentAndModel({
        config: effectiveConfig,
        specialist,
        requestedProvider: request.provider,
        activeSessionProvider: request.provider,
        hostProviders,
        tier: activeTier,
        phase: activePhase,
        allowProviderFallback: false,
        honorPreferredProvider: false,
      });
      activeModel = resolvedTarget.model;
      activeThinking = resolvedTarget.thinkingOptionId;
    }

    const isFederatedLocalSession = isFederatedLocalProvider(effectiveConfig, request.provider);

    const nextEnv = resolveHarnessEnv({
      role: roleDecision.role,
      existingEnv: request.env ?? {},
      homeDir: os.homedir(),
      config: effectiveConfig,
      provider: request.provider,
      isLeaf,
    });

    // Non-destructive additive MCP catalog resolution only
    let nextMcpServers = request.mcpServers;
    if (
      !isModelBypassedByConfig &&
      specialist &&
      !isFederatedLocalSession &&
      specialist.injectedMcpServers.length > 0
    ) {
      nextMcpServers = resolveSessionMcpServers({
        config: effectiveConfig,
        specialist,
        existingMcpServers: request.mcpServers,
      });
    }

    const canAttachEnterPlanTool =
      effectiveConfig.enabled &&
      effectiveConfig.phaseLifecycleEnabled &&
      effectiveConfig.autoStepUpPlanOnDiscussion !== false &&
      request.purpose === "interactive" &&
      !isLeaf &&
      !isUnattendedWorkflow &&
      !isModelBypassedByConfig &&
      request.capabilities?.tools !== false &&
      (activePhase === "exec" || !activePhase) &&
      activeTier !== "plan" &&
      activeTier !== "review" &&
      activeTier !== "max" &&
      !effectiveExistingMeta?.roleLockedByLabel &&
      !effectiveExistingMeta?.userModelLocked &&
      !specialist?.readonly &&
      roleDecision.role !== "review" &&
      roleDecision.role !== "scout";

    let nextTools: AgentToolDefinition[] = request.tools;
    let injectedHandoffTool = false;
    if (Array.isArray(request.tools) && !canAttachEnterPlanTool) {
      if (request.tools.some((t) => t?.name === HARNESS_ENTER_PLAN_TOOL_NAME)) {
        nextTools = request.tools.filter((t) => t?.name !== HARNESS_ENTER_PLAN_TOOL_NAME);
      }
    }
    if (isLeaf || normalizedProvider === "antigravity" || isModelBypassedByConfig) {
      if (
        Array.isArray(nextTools) &&
        nextTools.some((t) => t?.name === HARNESS_HANDOFF_TOOL_NAME)
      ) {
        nextTools = nextTools.filter((t) => t?.name !== HARNESS_HANDOFF_TOOL_NAME);
      }
    } else if (request.purpose === "interactive") {
      const hasTool = nextTools?.some((t) => t.name === HARNESS_HANDOFF_TOOL_NAME);
      if (!hasTool) {
        const handoffTool = createHarnessHandoffTool({
          cwd: request.cwd,
          getConfig: (cwd) => getEffectiveConfig(cwd ?? request.cwd),
          getHostProviders: (p) => getHostProvidersSnapshot(p),
          getLatestMetadata: (id) => latestMetadataByAgent.get(id) ?? null,
          shouldEmitTimeline: () => effectiveConfig.emitTimelineTransitions,
          onHandoffLog: (entry) => debugLogger.record(entry),
        });
        nextTools = [...(nextTools ?? []), handoffTool];
        injectedHandoffTool = true;
      }
    }
    if (canAttachEnterPlanTool) {
      const baseTools = Array.isArray(nextTools)
        ? nextTools.filter((t) => t?.name !== HARNESS_ENTER_PLAN_TOOL_NAME)
        : [];
      nextTools = [...baseTools, createHarnessEnterPlanTool({ runtimeActuator })];
    }

    const hasHandoffToolHint =
      !isLeaf &&
      !isModelBypassedByConfig &&
      (injectedHandoffTool ||
        normalizedProvider === "antigravity" ||
        Boolean(nextTools?.some((t) => t?.name === HARNESS_HANDOFF_TOOL_NAME)));

    // P1.2: Inject concise transient capability banner into `appendSystemPrompt` (never persisted config.systemPrompt)
    let nextAppendSystemPrompt = request.appendSystemPrompt;
    if (specialist && effectiveConfig.injectSystemPromptBanner) {
      const existingAppend = Array.isArray(request.appendSystemPrompt)
        ? request.appendSystemPrompt
        : [];
      const alreadyHasBanner = existingAppend.some(
        (item) =>
          typeof item === "string" &&
          (item.includes("[Capability Harness Active Profile]") ||
            item.includes("[Capability Harness Guardrail]") ||
            item.includes("[Agent Harness — Federation Bridge]")),
      );
      if (!alreadyHasBanner) {
        let openTierMatchedRule = activeTierRule;
        if (isModelBypassedByConfig) {
          openTierMatchedRule =
            targetModelBypass.matchedBy === "unmapped"
              ? "bypass_unmapped_model"
              : "bypass_orchestrator_model";
        }
        const harnessBanner = buildSystemPromptBanner({
          config: effectiveConfig,
          specialist,
          tier: activeTier,
          targetModel: activeModel || "default",
          phase: activePhase,
          thinkingOptionId: activeThinking,
          roleMatchedRule: roleDecision.matchedRule,
          tierMatchedRule: openTierMatchedRule,
          homeDir: os.homedir(),
          provider: request.provider,
          isLeaf,
          isSpawnedSpecialist: Boolean(
            isLeaf ||
            labelsContext?.role ||
            labelsContext?.profile ||
            request.labels?.role ||
            request.labels?.profile,
          ),
          isUnattendedWorkflow,
          includeHandoffToolHint: hasHandoffToolHint,
          includeEnterPlanToolHint: canAttachEnterPlanTool,
          modelBypassOnly: isModelBypassedByConfig,
          docExists: (docPath) => doesFocusDocExist(request.cwd, docPath, os.homedir()),
        });
        if (harnessBanner) {
          nextAppendSystemPrompt = [...existingAppend, harnessBanner];
        }
      }
    }

    const inputMcpKeys =
      request.mcpServers &&
      typeof request.mcpServers === "object" &&
      !Array.isArray(request.mcpServers)
        ? Object.keys(request.mcpServers)
        : [];
    const outputMcpKeys =
      nextMcpServers && typeof nextMcpServers === "object" && !Array.isArray(nextMcpServers)
        ? Object.keys(nextMcpServers)
        : [];
    const hasLazyToolConfig = Boolean(nextEnv.LAZY_TOOL_CONFIG);
    const relyingOnLazyToolIsolation =
      inputMcpKeys.length === 0 && outputMcpKeys.length === 0 && hasLazyToolConfig;
    let isolationMode = "lazy_tool_config_and_existing_mcp";
    if (inputMcpKeys.length === 0) {
      isolationMode = hasLazyToolConfig ? "lazy_tool_config_only" : "none";
    } else if (isFederatedLocalSession) {
      isolationMode = "federated_local_passthrough";
    }

    const injectSignature = JSON.stringify([
      roleDecision.role,
      activeTier,
      activeModel,
      nextEnv.LAZY_TOOL_CONFIG ?? null,
      injectedHandoffTool,
      hasHandoffToolHint,
      outputMcpKeys,
      effectiveConfig.reviewGateMode,
      effectiveConfig.reviewGateSource,
      effectiveConfig.teamManagementMode,
    ]);
    const prevSignature = lastOpenInjectSignatureByAgent.get(request.agentId);
    const shouldEmitInjectLog =
      !isExistingSession || prevSignature === undefined || prevSignature !== injectSignature;
    lastOpenInjectSignatureByAgent.set(request.agentId, injectSignature);

    if (shouldEmitInjectLog) {
      debugLogger.record({
        event: "env.inject",
        level: "info",
        agentId: request.agentId,
        role: roleDecision.role,
        phase: activePhase,
        provider: request.provider,
        model: activeModel || undefined,
        detail: {
          reason: request.reason,
          purpose: request.purpose,
          roleMatchedRule: roleDecision.matchedRule,
          lazyToolConfig: nextEnv.LAZY_TOOL_CONFIG ?? null,
          inputMcpCount: inputMcpKeys.length,
          outputMcpCount: outputMcpKeys.length,
          relyingOnLazyToolIsolation,
          isolationMode,
          injectedHandoffTool,
          bannerViaAppendSystemPrompt: Boolean(nextAppendSystemPrompt?.length),
          modelBypassOnly: isModelBypassedByConfig,
          reviewGateMode: effectiveConfig.reviewGateMode,
          reviewGateSource: effectiveConfig.reviewGateSource,
          teamManagementMode: effectiveConfig.teamManagementMode,
          hasStaleFederatedArtifacts: effectiveConfig.hasStaleFederatedArtifacts,
        },
      });
      if (effectiveConfig.debugLogs) {
        console.log(
          `[AgentHarness] (agent.open) Mounted Capability Harness for ${request.agentId} (${request.provider}): ` +
            `role='${roleDecision.role}' [rule: ${roleDecision.matchedRule}]`,
        );
      }
    }

    return {
      ...request,
      env: nextEnv,
      tools: nextTools,
      mcpServers: nextMcpServers,
      ...(nextAppendSystemPrompt !== undefined
        ? { appendSystemPrompt: nextAppendSystemPrompt }
        : {}),
    };
  });

  // Hook 3b: agent.permission.before & agent.permission.after
  const removePermissionBeforeHook = server.addHook(
    "agent.permission.before",
    async (payload, context) => {
      capturePaseoApi(context?.paseo);
      if (!cachedSettings.enabled) {
        return;
      }
      const agent = payload?.agent ?? payload;
      const request = payload?.request ?? payload;
      if (!agent || !request) return;
      const effectiveConfig = getEffectiveConfig(agent.cwd);
      const paseoApi = context?.paseo ?? latestPaseo;
      const bypassCheck = await inspectSnapshotBypassState(agent, effectiveConfig, paseoApi, {
        allowFinalize: false,
      });

      const meta = readLatestMetadata(agent);
      let rawCommand: string | null = null;
      if (typeof request.input?.command === "string") {
        rawCommand = request.input.command;
      } else if (typeof request.input?.cmd === "string") {
        rawCommand = request.input.cmd;
      } else if (typeof request.input?.CommandLine === "string") {
        rawCommand = request.input.CommandLine;
      }
      const isHarnessPlanOrReview =
        !bypassCheck.bypassed &&
        cachedSettings.phaseLifecycleEnabled &&
        (meta?.phase === "design" ||
          meta?.phase === "review" ||
          meta?.currentTier === "plan" ||
          meta?.currentTier === "review");

      // Step A: Auto-approve strictly read-only shell/Git/MCP calls in native Plan mode (even on bypassed sessions)
      // or active Harness design/review phases when `autoApproveReadOnlyInNativePlan` is enabled.
      if (effectiveConfig.autoApproveReadOnlyInNativePlan !== false && paseoApi?.agents?.ref) {
        const handle = paseoApi.agents.ref(agent.id);
        let liveModeId =
          extractSnapshotModeId(bypassCheck.snapshot) ?? extractSnapshotModeId(agent) ?? null;
        if (!liveModeId && handle) {
          try {
            const liveSnap = handle.current?.();
            liveModeId = extractSnapshotModeId(liveSnap);
            if (!liveModeId && typeof handle.refresh === "function") {
              const refreshed = await handle.refresh().catch(() => undefined);
              liveModeId = extractSnapshotModeId(refreshed?.agent);
            }
          } catch {
            // Ignore snapshot mode lookup error
          }
        }
        const inNativePlanMode = Boolean(liveModeId && liveModeId.trim().toLowerCase() === "plan");

        if (inNativePlanMode || isHarnessPlanOrReview) {
          const isReadOnlyShell = Boolean(rawCommand && isReadOnlyShellCommand(rawCommand));
          const isReadOnlyMcp =
            !rawCommand &&
            typeof request.name === "string" &&
            isReadOnlyPlanMcpTool(
              request.name,
              request.input as Record<string, unknown> | null | undefined,
            );

          if ((isReadOnlyShell || isReadOnlyMcp) && handle) {
            const bypassSuffix =
              inNativePlanMode && bypassCheck.bypassed ? "_native_plan_bypass" : "_plan_mode";
            const allowReason = isReadOnlyShell
              ? `readonly_shell_in${bypassSuffix}`
              : `readonly_mcp_in${bypassSuffix}`;
            try {
              await handle.respondToPermission({
                requestId: request.id,
                response: { behavior: "allow" },
              });
              debugLogger.record({
                event: "permission.allow",
                level: "info",
                agentId: agent.id,
                role: meta?.role,
                phase: meta?.phase,
                provider: agent.provider,
                detail: {
                  requestId: request.id,
                  kind: request.kind,
                  toolName: request.name,
                  ...(rawCommand ? { command: rawCommand } : {}),
                  reason: allowReason,
                  bypassedSession: bypassCheck.bypassed,
                  nativePlanMode: inNativePlanMode,
                },
              });
              if (cachedSettings.debugLogs) {
                console.log(
                  `[AgentHarness] (permission.before) Auto-approved ${isReadOnlyShell ? `read-only shell "${rawCommand}"` : `read-only MCP "${request.name}"`} (${allowReason}) for agent ${agent.id}`,
                );
              }
            } catch (error) {
              debugLogger.record({
                event: "permission.block",
                level: "error",
                agentId: agent.id,
                role: meta?.role,
                phase: meta?.phase,
                provider: agent.provider,
                detail: {
                  requestId: request.id,
                  kind: request.kind,
                  toolName: request.name,
                  ...(rawCommand ? { command: rawCommand } : {}),
                  reason: "auto_approve_failed",
                  error: error instanceof Error ? error.message : String(error),
                },
              });
              if (cachedSettings.debugLogs) {
                console.error(
                  `[AgentHarness] (permission.before) Failed to auto-approve ${isReadOnlyShell ? `read-only shell: "${rawCommand}"` : `read-only MCP: "${request.name}"`}`,
                  error,
                );
              }
            }
            return;
          }
        }
      }

      // Step B: Managed Harness lifecycle enforcement (ExitPlanMode tracking & write-tool step-down)
      if (bypassCheck.bypassed || !cachedSettings.phaseLifecycleEnabled) {
        return;
      }

      if (request.kind === "plan" || request.name === "ExitPlanMode") {
        pendingPlanPermissions.set(request.id, {
          agentId: agent.id,
          createdAt: Date.now(),
        });
      }

      const isPlanOrDesign =
        meta?.phase === "design" ||
        meta?.phase === "review" ||
        meta?.currentTier === "plan" ||
        meta?.currentTier === "review";
      if (isPlanOrDesign) {
        const specialist = meta ? findSpecialist(effectiveConfig, meta.role) : undefined;
        const isReadOnly = meta ? isReadOnlyRoleOrSpecialist(meta.role, specialist) : false;
        const permAudit = inspectPermissionRequestInPlan({
          toolName: request.name,
          kind: request.kind,
          input: request.input,
          docWhitelistPattern: effectiveConfig.docWhitelistPattern,
        });

        if (
          meta?.phase === "design" &&
          !isReadOnly &&
          permAudit.isWriteTool &&
          !permAudit.isNonExemptWrite &&
          context?.paseo?.agents
        ) {
          try {
            const handle = context.paseo.agents.ref(agent.id);
            await handle.respondToPermission({
              requestId: request.id,
              response: { behavior: "allow" },
            });
            debugLogger.record({
              event: "permission.allow",
              level: "info",
              agentId: agent.id,
              role: meta.role,
              phase: meta.phase,
              provider: agent.provider,
              detail: {
                requestId: request.id,
                kind: request.kind,
                toolName: request.name,
                reason: "exempt_doc_write_in_design",
              },
            });
          } catch {
            // Best-effort exempt doc allow
          }
        } else if ((meta?.phase === "review" || isReadOnly) && permAudit.isNonExemptWrite) {
          if (context?.paseo?.agents) {
            try {
              const handle = context.paseo.agents.ref(agent.id);
              await handle.respondToPermission({
                requestId: request.id,
                response: {
                  behavior: "deny",
                  message: "Read-only phase/role blocks non-exempt writes.",
                },
              });
            } catch {
              // Best-effort deny; still record block below
            }
          }
          debugLogger.record({
            event: "permission.block",
            level: "warn",
            agentId: agent.id,
            role: meta?.role,
            phase: meta?.phase,
            provider: agent.provider,
            detail: {
              requestId: request.id,
              kind: request.kind,
              toolName: request.name,
              reason: "readonly_phase_blocks_write",
            },
          });
        } else if (
          meta &&
          meta.phase === "design" &&
          effectiveConfig.autoDowngradePlanOnExec &&
          meta.autoDowngradedAtTurn === null &&
          !isReadOnly &&
          !meta.userModelLocked &&
          meta.authority !== "pinned_session" &&
          !meta.roleLockedByLabel &&
          (permAudit.isNonExemptWrite || permAudit.isWritableInheritSubagent) &&
          context?.paseo?.agents &&
          !preemptiveStepDownInFlight.has(agent.id)
        ) {
          preemptiveStepDownInFlight.add(agent.id);
          const paseoAgents = context.paseo;
          try {
            await turnLifecycleGuard.withLock(agent.id, async () => {
              const lockedMeta = readLatestMetadata(agent);
              if (
                !lockedMeta ||
                lockedMeta.phase !== "design" ||
                lockedMeta.autoDowngradedAtTurn !== null ||
                lockedMeta.userModelLocked ||
                lockedMeta.authority === "pinned_session" ||
                lockedMeta.roleLockedByLabel
              ) {
                return;
              }
              const handle = paseoAgents.agents!.ref(agent.id);
              try {
                const roleRestore = resolveRestoredRoleOnStepDown(lockedMeta, {
                  effectiveConfig,
                  allowPlanningRoleFallback: true,
                });
                let standardModel = lockedMeta.currentModel;
                let standardThinking = lockedMeta.currentThinking ?? null;
                let nextResumeModeId = lockedMeta.resumeModeId;
                if (lockedMeta.currentTier === "standard") {
                  const normalizedProv = normalizeProviderName(agent.provider);
                  if (isNativePlanModeSupported(effectiveConfig, normalizedProv)) {
                    const resumeModeId = resolveResumeExecutionMode(
                      effectiveConfig,
                      agent.provider,
                      lockedMeta.resumeModeId,
                    );
                    await applyAgentModeOption(paseoAgents, agent.id, resumeModeId);
                    nextResumeModeId = resumeModeId;
                  }
                } else {
                  const stepDownRes = await applyStandardStepDown({
                    paseo: paseoAgents,
                    agentId: agent.id,
                    provider: agent.provider,
                    meta: lockedMeta,
                    targetRole: roleRestore.role,
                    effectiveConfig,
                    handle,
                    transitionKind: "auto_downgrade",
                    reasonText: permAudit.isWritableInheritSubagent
                      ? "Writable Model='inherit' subagent requested in plan phase -> stepped down to standard tier"
                      : "Non-exempt write requested in plan phase -> stepped down to standard tier",
                    turnNumber: lockedMeta.turnCount + 1,
                  });
                  standardModel = stepDownRes.targetModel;
                  standardThinking = stepDownRes.targetThinking;
                }
                const nextLedger = applyPermissionStepDown(ledgerFromMetadata(lockedMeta), {
                  role: roleRestore.role,
                  roleMatchedRule: roleRestore.roleMatchedRule,
                  previousRole: roleRestore.previousRole,
                  previousRoleMatchedRule: roleRestore.previousRoleMatchedRule,
                  targetModel: standardModel,
                  targetThinking: standardThinking,
                  downgradeReason: "write_tool_in_plan",
                  autoDowngradedAtTurn: lockedMeta.turnCount + 1,
                  markWriteToolDetectedInPlan: permAudit.isNonExemptWrite,
                  resumeModeId: nextResumeModeId,
                });
                const nextMeta = ledgerToMetadata(nextLedger);
                await updateAgentMetadata(agent.id, nextMeta, handle);
                debugLogger.record({
                  event: "turn.transition",
                  level: "info",
                  agentId: agent.id,
                  role: nextMeta.role,
                  phase: nextMeta.phase,
                  provider: agent.provider,
                  model: standardModel ?? undefined,
                  detail: {
                    hook: "agent.permission.before",
                    kind: "auto_downgrade",
                    reason: permAudit.isWritableInheritSubagent
                      ? "writable_inherit_subagent_in_plan"
                      : "write_tool_in_plan",
                    toolName: request.name,
                    fromTier: lockedMeta.currentTier,
                    toTier: "standard",
                    fromModel: lockedMeta.currentModel,
                    toModel: standardModel,
                  },
                });
              } catch (error) {
                debugLogger.record({
                  event: "permission.block",
                  level: "warn",
                  agentId: agent.id,
                  role: lockedMeta.role,
                  phase: lockedMeta.phase,
                  provider: agent.provider,
                  detail: {
                    requestId: request.id,
                    kind: request.kind,
                    toolName: request.name,
                    reason: "preemptive_step_down_failed",
                    error: error instanceof Error ? error.message : String(error),
                  },
                });
              }
            });
          } finally {
            preemptiveStepDownInFlight.delete(agent.id);
          }
        } else {
          debugLogger.record({
            event: "permission.block",
            level: "warn",
            agentId: agent.id,
            role: meta?.role,
            phase: meta?.phase,
            provider: agent.provider,
            detail: {
              requestId: request.id,
              kind: request.kind,
              toolName: request.name,
              command: rawCommand ?? undefined,
              reason: rawCommand
                ? "non_readonly_command_requires_approval"
                : "permission_requires_user_approval",
            },
          });
        }
      }
    },
  );

  const removePermissionAfterHook = server.addHook(
    "agent.permission.after",
    async (payload, context) => {
      capturePaseoApi(context?.paseo);
      if (!cachedSettings.enabled || !cachedSettings.phaseLifecycleEnabled) {
        return;
      }
      const agent = payload?.agent ?? payload;
      const requestId = payload?.requestId;
      const resolution = payload?.resolution;
      if (!agent || !requestId || !resolution) return;
      const bypassCheck = await inspectSnapshotBypassState(
        agent,
        getEffectiveConfig(agent.cwd),
        context?.paseo ?? latestPaseo,
        { allowFinalize: false },
      );
      if (bypassCheck.bypassed) {
        return;
      }

      const pending = pendingPlanPermissions.get(requestId);
      if (!pending) {
        return;
      }
      pendingPlanPermissions.delete(requestId);

      if (resolution.behavior === "allow" && context.paseo?.agents) {
        const paseoAgents = context.paseo;
        await turnLifecycleGuard.withLock(agent.id, async () => {
          const meta = readLatestMetadata(agent);
          const effectiveConfig = meta ? getEffectiveConfig(agent.cwd) : undefined;
          const specialist =
            meta && effectiveConfig ? findSpecialist(effectiveConfig, meta.role) : undefined;
          if (
            meta &&
            effectiveConfig &&
            (meta.phase === "design" || meta.currentTier === "plan") &&
            !meta.userModelLocked &&
            meta.authority !== "pinned_session" &&
            !isReadOnlyRoleOrSpecialist(meta.role, specialist)
          ) {
            const handle = paseoAgents.agents!.ref(agent.id);

            try {
              const roleRestore = resolveRestoredRoleOnStepDown(meta, {
                effectiveConfig,
                allowPlanningRoleFallback: true,
              });
              const { targetModel: standardModel, targetThinking: standardThinking } =
                await applyStandardStepDown({
                  paseo: paseoAgents,
                  agentId: agent.id,
                  provider: agent.provider,
                  meta,
                  targetRole: roleRestore.role,
                  effectiveConfig,
                  handle,
                  transitionKind: "plan_approved",
                  reasonText:
                    "Plan mode approved by user (ExitPlanMode) -> stepped down to standard tier",
                  turnNumber: meta.turnCount,
                });

              const nextLedger = applyPermissionStepDown(ledgerFromMetadata(meta), {
                role: roleRestore.role,
                roleMatchedRule: roleRestore.roleMatchedRule,
                previousRole: roleRestore.previousRole,
                previousRoleMatchedRule: roleRestore.previousRoleMatchedRule,
                targetModel: standardModel,
                targetThinking: standardThinking,
                downgradeReason: "plan_approved",
                autoDowngradedAtTurn: Math.max(1, meta.turnCount),
              });
              const nextMeta = ledgerToMetadata(nextLedger);

              await updateAgentMetadata(agent.id, nextMeta, handle);
            } catch (error) {
              debugLogger.record({
                event: "turn.audit",
                level: "warn",
                agentId: agent.id,
                role: meta.role,
                phase: meta.phase,
                provider: agent.provider,
                model: meta.currentModel ?? undefined,
                detail: {
                  hook: "agent.permission.after",
                  outcome: "error",
                  stage: "plan_approved_step_down",
                  error: error instanceof Error ? error.message : String(error),
                },
              });
              if (cachedSettings.debugLogs) {
                console.error(
                  "[AgentHarness] (permission.after) Failed to switch model on plan approval",
                  error,
                );
              }
            }
          }
        });
      }
    },
  );

  async function resolveRuntimeSnapshot(
    agent: { id: string },
    handle: ReturnType<PaseoApi["agents"]["ref"]> | undefined,
  ): Promise<unknown> {
    if (extractSnapshotModel(agent)) {
      return agent;
    }
    let snap = handle?.current?.();
    if (!extractSnapshotModel(snap) && typeof handle?.refresh === "function") {
      const refreshed = await handle.refresh().catch(() => undefined);
      snap = refreshed?.agent ?? snap;
    }
    const snapAgentId = (snap as { id?: unknown } | undefined)?.id;
    if (typeof snapAgentId === "string" && snapAgentId !== agent.id) {
      snap = null;
    }
    return snap ?? agent;
  }

  async function fetchEffectivePreTurnTimeline(
    handle: ReturnType<PaseoApi["agents"]["ref"]>,
    explicitPromptText: string | undefined,
    includePriorOnBoundary: boolean,
  ): Promise<readonly unknown[]> {
    const rawTimeline = await handle.timeline.refetch({
      direction: "tail",
      limit: 8,
      wholeTurns: true,
    });
    let timelineItems = extractTimelineItems(rawTimeline);

    if (includePriorOnBoundary) {
      const firstBoundaryIndex = timelineItems.findIndex(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          inspectInboundTurnBoundary(item as Record<string, unknown>).isTurnBoundary,
      );
      const hasPriorActivity = hasPriorTurnActivity(timelineItems);
      const rawObj =
        rawTimeline && typeof rawTimeline === "object"
          ? (rawTimeline as {
              hasOlder?: unknown;
              startCursor?: { epoch?: unknown; seq?: unknown } | null;
            })
          : null;
      const startCursor =
        rawObj?.hasOlder === true &&
        rawObj.startCursor &&
        typeof rawObj.startCursor === "object" &&
        typeof rawObj.startCursor.epoch === "string" &&
        typeof rawObj.startCursor.seq === "number"
          ? { epoch: rawObj.startCursor.epoch, seq: rawObj.startCursor.seq }
          : null;

      if (firstBoundaryIndex === 0 && !hasPriorActivity && startCursor) {
        try {
          const olderRaw = await handle.timeline.refetch({
            direction: "before",
            cursor: startCursor,
            limit: 8,
            wholeTurns: true,
          });
          const olderItems = extractTimelineItems(olderRaw);
          if (olderItems.length > 0) {
            timelineItems = [...olderItems, ...timelineItems];
          }
        } catch {
          // Best-effort prior-turn lookback
        }
      }
    }

    if (explicitPromptText === undefined) {
      return timelineItems;
    }
    const unwrapped = unwrapPaseoPromptText(explicitPromptText);
    if (unwrapped.isSystemOnly) {
      return timelineItems;
    }
    const trimmedPrompt = unwrapped.userLikeText.trim();
    if (!trimmedPrompt) {
      return timelineItems;
    }
    const lastItem = timelineItems[timelineItems.length - 1];
    if (typeof lastItem === "object" && lastItem !== null) {
      const boundary = inspectInboundTurnBoundary(lastItem as Record<string, unknown>);
      if (boundary.isTurnBoundary && boundary.userLikeText.trim() === trimmedPrompt) {
        return timelineItems;
      }
    }
    return [...timelineItems, { type: "user_message", text: unwrapped.userLikeText }];
  }

  /**
   * Zero-latency pre-turn routing & activeTurn freeze shared by `agent.prompt.before` and `agent.turn.before`.
   */
  async function handlePreTurnRouting(
    agent: {
      id: string;
      provider: string;
      cwd?: string;
      title?: string | null;
      metadata?: unknown;
      labels?: unknown;
    },
    paseo: PaseoApi,
    explicitPromptText?: string,
    explicitTurnId?: string | null,
  ): Promise<{ failed: boolean }> {
    return turnLifecycleGuard.withLock(agent.id, async () => {
      const hookName =
        explicitPromptText !== undefined ? "agent.prompt.before" : "agent.turn.before";
      const effectiveConfig = getEffectiveConfig(agent.cwd);

      if (!effectiveConfig.enabled || !paseo?.agents) {
        return { failed: false };
      }

      await flushPendingBypassPlanModeRelease(agent.id, paseo);

      const bypassCheck = await inspectSnapshotBypassState(agent, effectiveConfig, paseo);
      if (bypassCheck.bypassed) {
        return { failed: false };
      }

      const unwrappedExplicit =
        explicitPromptText !== undefined ? unwrapPaseoPromptText(explicitPromptText) : null;
      if (unwrappedExplicit?.isSystemOnly) {
        return { failed: false };
      }

      let meta = readLatestMetadata(agent);
      if (!meta) {
        return { failed: false };
      }

      const handle = paseo.agents.ref(agent.id);
      const runtimeSnap = bypassCheck.snapshot ?? (await resolveRuntimeSnapshot(agent, handle));
      let ledger = ledgerFromMetadata(meta);

      const reconciled = reconcileExternalSnapshot(ledger, {
        snapshot: runtimeSnap,
        provider: agent.provider,
        config: effectiveConfig,
      });
      if (reconciled.bypassed) {
        const bypassReason: "provider" | "model" = isProviderUnmanagedOrBypassed(
          agent.provider,
          effectiveConfig,
        )
          ? "provider"
          : "model";
        if (bypassReason === "model") {
          await finalizeModelBypassTransition({
            agent,
            bypassedModel: extractSnapshotModel(runtimeSnap) ?? "",
            effectiveConfig,
            paseoApi: paseo,
            handle,
            snap: runtimeSnap,
          });
        } else {
          fullBypassedAgentIds.add(agent.id);
          clearAgentBypassTracking(agent.id);
          if (typeof handle?.setMetadata === "function") {
            await handle
              .setMetadata({
                [HARNESS_BYPASSED_META_KEY]: true,
                [HARNESS_BYPASS_REASON_META_KEY]: "provider",
              })
              .catch(() => {});
          }
          debugLogger.record({
            event: "harness.bypass",
            level: "info",
            agentId: agent.id,
            role: meta.role,
            phase: meta.phase,
            provider: agent.provider,
            model: extractSnapshotModel(runtimeSnap) ?? undefined,
            detail: { reason: "provider_bypass" },
          });
        }
        return { failed: false };
      }
      if (reconciled.changed) {
        ledger = reconciled.ledger;
        meta = ledgerToMetadata(ledger);
        await updateAgentMetadata(agent.id, meta, handle);
        debugLogger.record({
          event: "turn.transition",
          level: "info",
          agentId: agent.id,
          role: meta.role,
          phase: meta.phase,
          provider: agent.provider,
          model: meta.currentModel ?? undefined,
          detail: {
            hook: hookName,
            kind: "runtime_reconcile",
            toTier: meta.currentTier,
            matchedRule: meta.tierMatchedRule,
            authority: ledger.desired.authority,
            epochId: ledger.desired.epochId,
            turnCount: meta.turnCount,
          },
        });
      }

      let specialist = findSpecialist(effectiveConfig, ledger.desired.role);
      let isReadonlyRole = isReadOnlyRoleOrSpecialist(ledger.desired.role, specialist);
      const currentModeId = extractSnapshotModeId(runtimeSnap);
      const stringLabels = readStringLabels(agent);
      const isUnattendedWorkflow = stringLabels?.[HARNESS_WORKFLOW_UNATTENDED_LABEL_KEY] === "1";
      let isFirstTurnEmptySession =
        ledger.turnCount === 0 && ledger.desired.tierMatchedRule === "default_empty";

      let timelineItems: readonly unknown[] = [];
      const shouldInspectTimeline =
        isFirstTurnEmptySession ||
        ledger.desired.phase === "design" ||
        ledger.desired.phase === "review" ||
        ledger.turnCount >= 1 ||
        explicitPromptText === undefined;

      if (shouldInspectTimeline && typeof handle?.timeline?.refetch === "function") {
        try {
          timelineItems = await fetchEffectivePreTurnTimeline(
            handle,
            explicitPromptText,
            ledger.desired.phase === "design",
          );
        } catch (error) {
          debugLogger.record({
            event: "turn.audit",
            level: "warn",
            agentId: agent.id,
            role: ledger.desired.role,
            phase: ledger.desired.phase,
            provider: agent.provider,
            model: ledger.desired.model ?? undefined,
            detail: {
              hook: hookName,
              outcome: "error",
              stage: "timeline_refetch",
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      } else if (unwrappedExplicit?.userLikeText.trim()) {
        timelineItems = [{ type: "user_message", text: unwrappedExplicit.userLikeText }];
      }

      const latestCachedBeforeEval = latestMetadataByAgent.get(agent.id);
      if (latestCachedBeforeEval && latestCachedBeforeEval !== meta) {
        meta = latestCachedBeforeEval;
        ledger = ledgerFromMetadata(latestCachedBeforeEval);
        specialist = findSpecialist(effectiveConfig, ledger.desired.role);
        isReadonlyRole = isReadOnlyRoleOrSpecialist(ledger.desired.role, specialist);
        isFirstTurnEmptySession =
          ledger.turnCount === 0 && ledger.desired.tierMatchedRule === "default_empty";
      }

      const inspection = inspectTurnTimeline(timelineItems, effectiveConfig.docWhitelistPattern);
      const effectiveUserText =
        inspection.latestUserText.trim() ||
        unwrappedExplicit?.userLikeText.trim() ||
        (ledger.turnCount === 0 ? (agent.title ?? "") : "");

      const canEvaluatePolicy =
        ledger.desired.role !== "orchestrator" &&
        Boolean(effectiveUserText.trim()) &&
        !isControlSlashCommand(effectiveUserText) &&
        (isFirstTurnEmptySession ||
          ledger.turnCount >= 1 ||
          inspection.hasPriorTurnActivity ||
          ledger.desired.phase !== "exec");

      if (effectiveConfig.phaseLifecycleEnabled && canEvaluatePolicy) {
        const stage = isFirstTurnEmptySession ? "create" : "pre_turn";
        let assistantState: "CLARIFYING" | "PROPOSAL_READY" | "IDLE" = "IDLE";
        if (inspection.assistantAwaitingClarification) {
          assistantState = "CLARIFYING";
        } else if (
          ledger.desired.epochCompletedTurns >= 1 ||
          (ledger.desired.epochId <= 1 &&
            ledger.desired.authority !== "user_epoch" &&
            inspection.hasPriorTurnActivity)
        ) {
          assistantState = "PROPOSAL_READY";
        }

        const decision = evaluateTurn({
          stage,
          text: effectiveUserText,
          labels: stringLabels,
          isUnattendedWorkflow,
          homeDir: os.homedir(),
          config: effectiveConfig,
          currentRole: ledger.desired.role,
          previousRole: ledger.desired.previousRole,
          previousRoleMatchedRule: ledger.desired.previousRoleMatchedRule,
          roleLockedByLabel: ledger.desired.roleLockedByLabel,
          userModelLocked: ledger.desired.userModelLocked,
          authority: ledger.desired.authority,
          epochId: ledger.desired.epochId,
          epochCompletedTurns: ledger.desired.epochCompletedTurns,
          currentTier: ledger.desired.tier,
          currentPhase: ledger.desired.phase,
          isReadOnly: isReadonlyRole,
          assistantState,
          assistantAwaitingClarification: inspection.assistantAwaitingClarification,
          handoffInvoked: inspection.handoffInvoked,
          customConfirmWords: effectiveConfig.affirmativeConfirmWords,
        });

        const meaningfulChange =
          stage === "create"
            ? decision.tier !== ledger.desired.tier ||
              decision.phase !== ledger.desired.phase ||
              decision.role !== ledger.desired.role
            : decision.changed ||
              (decision.nextAuthority !== undefined &&
                decision.nextAuthority !== ledger.desired.authority);

        if (meaningfulChange) {
          try {
            const hostProviders = await getHostProvidersSnapshot(paseo);
            const prevTier = ledger.desired.tier;
            const prevModel = ledger.desired.model;
            const prevRole = ledger.desired.role;
            const applied = await runtimeActuator.applyPreTurnTransition({
              agentId: agent.id,
              paseo,
              ledger,
              decision,
              provider: agent.provider,
              config: effectiveConfig,
              hostProviders,
              currentModeId,
            });
            ledger = applied.ledger;
            debugLogger.record({
              event: "turn.transition",
              level: "info",
              agentId: agent.id,
              role: ledger.desired.role,
              phase: ledger.desired.phase,
              provider: agent.provider,
              model: ledger.desired.model ?? undefined,
              detail: {
                hook: hookName,
                kind: decision.transitionKind,
                fromTier: prevTier,
                toTier: ledger.desired.tier,
                fromModel: prevModel,
                toModel: ledger.desired.model,
                fromRole: prevRole,
                toRole: ledger.desired.role,
                ...(prevRole !== ledger.desired.role
                  ? {
                      roleChanged: true,
                      roleRestored: ledger.desired.phase === "exec",
                    }
                  : {}),
                matchedRule: decision.tierMatchedRule,
                authority: ledger.desired.authority,
                epochId: ledger.desired.epochId,
                epochCompletedTurns: ledger.desired.epochCompletedTurns,
                scores: decision.scores,
                signals: decision.signals,
              },
            });
          } catch (error) {
            debugLogger.record({
              event: "turn.audit",
              level: "warn",
              agentId: agent.id,
              role: ledger.desired.role,
              phase: ledger.desired.phase,
              provider: agent.provider,
              model: ledger.desired.model ?? undefined,
              detail: {
                hook: hookName,
                outcome: "error",
                stage: "pre_turn_transition",
                error: error instanceof Error ? error.message : String(error),
              },
            });
            return { failed: true };
          }
        } else {
          debugLogger.record({
            event: "turn.audit",
            level: "info",
            agentId: agent.id,
            role: ledger.desired.role,
            phase: ledger.desired.phase,
            provider: agent.provider,
            model: ledger.desired.model ?? undefined,
            detail: {
              hook: hookName,
              outcome: decision.tierMatchedRule,
              reason:
                decision.skipReason === "assistant_clarifying"
                  ? "awaiting_clarification"
                  : decision.skipReason,
              skipReason: decision.skipReason,
              authority: ledger.desired.authority,
              epochId: ledger.desired.epochId,
              epochCompletedTurns: ledger.desired.epochCompletedTurns,
              scores: decision.scores,
              signals: decision.signals,
              latestUserTextPreview: truncateByCodePoints(effectiveUserText, 80),
            },
          });
        }
      }

      if (effectiveConfig.phaseLifecycleEnabled) {
        // Freeze activeTurn in memory during pre-turn so skipped/no-op pre-turns avoid extra handle.setMetadata calls;
        // if an earlier turn's activeTurn is still unsettled, stage the next turn snapshot without clobbering it.
        const turnSnapshotId =
          explicitTurnId?.trim() || `pre-${Date.now()}-${ledger.turnCount + 1}`;
        const nextFrozen = freezeActiveTurn(ledger, turnSnapshotId);
        const nextMeta = turnLifecycleGuard.stageOrApplyActiveTurn({
          agentId: agent.id,
          ledger,
          nextFrozen,
          hasExplicitPrompt: explicitPromptText !== undefined,
          hasExplicitTurnId: Boolean(explicitTurnId),
        });
        latestMetadataByAgent.set(agent.id, nextMeta);
      }

      return { failed: false };
    });
  }

  // Hook 4a: agent.prompt.before（支持 waits: true，在 startTurn 前完成模型与模式切换）
  let removePromptBeforeHook: (() => void) | null = null;
  try {
    removePromptBeforeHook = server.addHook("agent.prompt.before", async (payload, context) => {
      capturePaseoApi(context?.paseo);
      const agent = payload?.agent ?? payload;
      if (!agent || !context?.paseo?.agents) {
        return;
      }
      const effectiveConfig = getEffectiveConfig(agent.cwd);
      if (!effectiveConfig.enabled || isFullBypassAgent(agent, effectiveConfig)) {
        return;
      }
      const seq = turnLifecycleGuard.beginPromptRoute(agent.id);
      try {
        const routeResult = await handlePreTurnRouting(
          agent,
          context.paseo,
          payload?.promptText ?? "",
        );
        turnLifecycleGuard.finishPromptRoute({
          agentId: agent.id,
          seq,
          failed: routeResult.failed,
        });
      } catch (error) {
        turnLifecycleGuard.abortPromptRoute(agent.id, seq);
        throw error;
      }
    });
  } catch {
    // 兼容未注册 agent.prompt.before 的旧版 daemon，避免插件初始化失败
  }

  // Hook 4b: agent.turn.before
  const removeTurnHook = server.addHook("agent.turn.before", async (payload, context) => {
    capturePaseoApi(context?.paseo);
    const agent = payload?.agent ?? payload;
    if (!agent || !context?.paseo?.agents) return;

    const preRoutedState = turnLifecycleGuard.consumePromptRoute({
      agentId: agent.id,
      ttlMs: PRE_ROUTED_PROMPT_TTL_MS,
    });
    if (preRoutedState) {
      const boundTurnId = payload?.turnId;
      if (preRoutedState.inFlight || boundTurnId) {
        await turnLifecycleGuard.withLock(agent.id, async () => {
          if (!boundTurnId) return;
          if (turnLifecycleGuard.rebindPendingTurnId(agent.id, boundTurnId)) {
            return;
          }
          const existingMeta = readLatestMetadata(agent);
          if (existingMeta?.activeTurn && existingMeta.activeTurn.turnId !== boundTurnId) {
            const updated: HarnessAgentMetadata = {
              ...existingMeta,
              activeTurn: {
                ...existingMeta.activeTurn,
                turnId: boundTurnId,
              },
            };
            await updateAgentMetadata(agent.id, updated, context.paseo.agents.ref(agent.id));
          }
        });
      }
      return;
    }

    await handlePreTurnRouting(agent, context.paseo, undefined, payload?.turnId);
  });

  // Hook 5: agent.turn.after
  const removeTurnAfterHook = server.addHook("agent.turn.after", async (payload, context) => {
    capturePaseoApi(context?.paseo);
    const agent = payload?.agent ?? payload;
    const turnId = payload?.turnId ?? null;
    const outcome = payload?.outcome ?? { kind: "completed" };
    if (!agent) return;
    turnLifecycleGuard.sweepAgentExpiredPromptRoute({
      agentId: agent.id,
      ttlMs: PRE_ROUTED_PROMPT_TTL_MS,
    });

    await turnLifecycleGuard.withLock(agent.id, async () => {
      const effectiveConfig = getEffectiveConfig(agent.cwd);

      if (
        !effectiveConfig.enabled ||
        !effectiveConfig.phaseLifecycleEnabled ||
        !context.paseo?.agents
      ) {
        return;
      }

      if (isFullBypassAgent(agent, effectiveConfig)) {
        fullBypassedAgentIds.add(agent.id);
        return;
      }

      await flushPendingBypassPlanModeRelease(agent.id, context.paseo);

      const handle = context.paseo.agents.ref(agent.id);
      const runtimeSnap = await resolveRuntimeSnapshot(agent, handle);
      const snapMeta = (runtimeSnap as { metadata?: unknown } | undefined)?.metadata as
        | Record<string, unknown>
        | undefined;
      if (
        hasPluginInternalMarker(snapMeta) ||
        hasTeamCollabBotMarker(snapMeta) ||
        (snapMeta?.[HARNESS_BYPASSED_META_KEY] &&
          snapMeta?.[HARNESS_BYPASS_REASON_META_KEY] !== "model")
      ) {
        fullBypassedAgentIds.add(agent.id);
        return;
      }

      const liveModel = extractSnapshotModel(runtimeSnap);
      const wasAlreadyModelBypassed = isModelBypassFlagged(agent, runtimeSnap);
      const liveBypassStatus = resolveModelBypassStatus({
        provider: agent.provider,
        model: liveModel,
        config: effectiveConfig,
        allowUnmappedBypass: !readLatestMetadata(agent)?.roleLockedByLabel,
      });
      if (wasAlreadyModelBypassed) {
        if (liveModel && !liveBypassStatus.bypassed) {
          await releaseModelBypassIfManaged({
            agent,
            liveModel,
            effectiveConfig,
            paseoApi: context.paseo,
            handle,
            snap: runtimeSnap,
          });
        } else {
          modelBypassedAgentIds.add(agent.id);
          return;
        }
      } else if (liveModel && liveBypassStatus.bypassed) {
        const preBypassMeta = readLatestMetadata(agent);
        let settledMeta: HarnessAgentMetadata | null = preBypassMeta;
        if (preBypassMeta && (turnId === null || preBypassMeta.lastProcessedTurnId !== turnId)) {
          let settled = settleTurnAfter(ledgerFromMetadata(preBypassMeta), {
            turnId,
            status: outcome.kind,
          });
          settled = turnLifecycleGuard.promotePendingActiveTurn(agent.id, settled);
          settledMeta = ledgerToMetadata(settled);
        }
        await finalizeModelBypassTransition({
          agent,
          bypassedModel: liveModel,
          effectiveConfig,
          paseoApi: context.paseo,
          handle,
          snap: runtimeSnap,
          baseMeta: settledMeta,
          reason: "mid_turn_model_bypass_switch",
        });
        return;
      }

      if (outcome.kind !== "completed") {
        const interruptedMeta = readLatestMetadata(agent);
        if (interruptedMeta) {
          if (turnId !== null && interruptedMeta.lastProcessedTurnId === turnId) {
            return;
          }
          let settled = settleTurnAfter(ledgerFromMetadata(interruptedMeta), {
            turnId,
            status: outcome.kind,
          });
          settled = turnLifecycleGuard.promotePendingActiveTurn(agent.id, settled);
          const nextMeta = ledgerToMetadata(settled);
          await updateAgentMetadata(agent.id, nextMeta, handle);
          debugLogger.record({
            event: "turn.audit",
            level: "info",
            agentId: agent.id,
            role: nextMeta.role,
            phase: nextMeta.phase,
            provider: agent.provider,
            model: nextMeta.currentModel ?? undefined,
            detail: {
              hook: "agent.turn.after",
              outcome: "turn_non_completed",
              outcomeKind: outcome.kind,
              turnCount: nextMeta.turnCount,
              planTurnCount: nextMeta.planTurnCount,
              epochId: nextMeta.epochId,
              epochCompletedTurns: nextMeta.epochCompletedTurns,
              billedTier: settled.lastBilled.tier,
              billedModel: settled.lastBilled.model,
              ...(turnId ? { turnId } : {}),
            },
          });
        }
        return;
      }

      let meta = readLatestMetadata(agent);
      if (!meta || (turnId !== null && meta.lastProcessedTurnId === turnId)) {
        return;
      }

      let ledger = ledgerFromMetadata(meta);
      const reconciled = reconcileExternalSnapshot(ledger, {
        snapshot: runtimeSnap,
        provider: agent.provider,
        config: effectiveConfig,
      });
      if (reconciled.bypassed) {
        const bypassReason: "provider" | "model" = isProviderUnmanagedOrBypassed(
          agent.provider,
          effectiveConfig,
        )
          ? "provider"
          : "model";
        if (bypassReason === "model") {
          let settled = settleTurnAfter(ledger, { turnId, status: outcome.kind });
          settled = turnLifecycleGuard.promotePendingActiveTurn(agent.id, settled);
          await finalizeModelBypassTransition({
            agent,
            bypassedModel: extractSnapshotModel(runtimeSnap) ?? "",
            effectiveConfig,
            paseoApi: context.paseo,
            handle,
            snap: runtimeSnap,
            baseMeta: ledgerToMetadata(settled),
            reason: "mid_turn_model_bypass_switch",
          });
        } else {
          fullBypassedAgentIds.add(agent.id);
          clearAgentBypassTracking(agent.id);
          if (typeof handle?.setMetadata === "function") {
            await handle
              .setMetadata({
                [HARNESS_BYPASSED_META_KEY]: true,
                [HARNESS_BYPASS_REASON_META_KEY]: "provider",
              })
              .catch(() => {});
          }
          debugLogger.record({
            event: "harness.bypass",
            level: "info",
            agentId: agent.id,
            role: meta.role,
            phase: meta.phase,
            provider: agent.provider,
            model: extractSnapshotModel(runtimeSnap) ?? undefined,
            detail: { reason: "provider_bypass" },
          });
        }
        return;
      }
      if (reconciled.changed) {
        ledger = reconciled.ledger;
        meta = ledgerToMetadata(ledger);
      }

      const priorEpochCompletedTurns = ledger.desired.epochCompletedTurns;
      const settledSameEpoch =
        !ledger.activeTurn ||
        (ledger.activeTurn.epochId ?? ledger.desired.epochId) === ledger.desired.epochId;
      const specialist = findSpecialist(effectiveConfig, ledger.desired.role);
      const isPlanDesign = ledger.desired.phase === "design";
      const isTemporaryReviewOnWritable =
        ledger.desired.phase === "review" &&
        !isReadOnlyRoleOrSpecialist(ledger.desired.role, specialist) &&
        !ledger.desired.roleLockedByLabel;

      // Always settle activeTurn billing and epoch counters first
      let settledLedger = settleTurnAfter(ledger, { turnId, status: "completed" });
      settledLedger = turnLifecycleGuard.promotePendingActiveTurn(agent.id, settledLedger);
      let nextMeta = ledgerToMetadata(settledLedger);

      if (
        !settledSameEpoch ||
        (!isPlanDesign && !isTemporaryReviewOnWritable) ||
        settledLedger.autoDowngradedAtTurn !== null
      ) {
        await updateAgentMetadata(agent.id, nextMeta, handle);
        let auditOutcome = "exec_completed";
        if (!settledSameEpoch) {
          auditOutcome = "stale_epoch_turn_settled";
        } else if (isPlanDesign || isTemporaryReviewOnWritable) {
          auditOutcome = "already_auto_downgraded";
        }
        debugLogger.record({
          event: "turn.audit",
          level: "info",
          agentId: agent.id,
          role: nextMeta.role,
          phase: nextMeta.phase,
          provider: agent.provider,
          model: nextMeta.currentModel ?? undefined,
          detail: {
            hook: "agent.turn.after",
            outcome: auditOutcome,
            turnCount: nextMeta.turnCount,
            planTurnCount: nextMeta.planTurnCount,
            epochId: nextMeta.epochId,
            epochCompletedTurns: nextMeta.epochCompletedTurns,
            billedTier: settledLedger.lastBilled.tier,
            billedModel: settledLedger.lastBilled.model,
            billedThinking: settledLedger.lastBilled.thinking,
            ...(turnId ? { turnId } : {}),
          },
        });
        return;
      }

      let rawTimeline: unknown = null;
      try {
        rawTimeline = await handle.timeline.refetch({
          direction: "tail",
          limit: 20,
          wholeTurns: true,
        });
      } catch (error) {
        debugLogger.record({
          event: "turn.audit",
          level: "warn",
          agentId: agent.id,
          role: meta.role,
          phase: meta.phase,
          provider: agent.provider,
          model: meta.currentModel ?? undefined,
          detail: {
            hook: "agent.turn.after",
            outcome: "error",
            stage: "timeline_refetch",
            error: error instanceof Error ? error.message : String(error),
          },
        });
        if (effectiveConfig.debugLogs) {
          console.error("[AgentHarness] (agent.turn.after) Failed to refetch timeline", error);
        }
      }

      const timelineItems = extractTimelineItems(rawTimeline);
      let effectiveTimelineItems = timelineItems;
      let timelineInspection = inspectTurnTimeline(
        effectiveTimelineItems,
        effectiveConfig.docWhitelistPattern,
      );

      const firstBoundaryIndex = effectiveTimelineItems.findIndex(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          inspectInboundTurnBoundary(item as Record<string, unknown>).isTurnBoundary,
      );
      const hasPriorActivity = hasPriorTurnActivity(effectiveTimelineItems);
      const rawTimelineObj =
        rawTimeline && typeof rawTimeline === "object"
          ? (rawTimeline as {
              hasOlder?: unknown;
              startCursor?: { epoch?: unknown; seq?: unknown } | null;
            })
          : null;
      const startCursor =
        rawTimelineObj?.hasOlder === true &&
        rawTimelineObj.startCursor &&
        typeof rawTimelineObj.startCursor === "object" &&
        typeof rawTimelineObj.startCursor.epoch === "string" &&
        typeof rawTimelineObj.startCursor.seq === "number"
          ? { epoch: rawTimelineObj.startCursor.epoch, seq: rawTimelineObj.startCursor.seq }
          : null;

      if (
        firstBoundaryIndex === 0 &&
        !hasPriorActivity &&
        startCursor &&
        !timelineInspection.detectedCodeWrite &&
        !timelineInspection.planExitInvoked &&
        !timelineInspection.writableSubagentInvoked &&
        !timelineInspection.handoffInvoked &&
        needsPriorTurnContextForStepDown({
          userText: timelineInspection.latestUserText,
          projectedPlanTurnCount: Math.max(
            1,
            meta.planTurnCount + (meta.phase === "design" ? 1 : 0),
          ),
          isTemporaryReviewOnWritable,
          customConfirmWords: effectiveConfig.affirmativeConfirmWords,
        })
      ) {
        try {
          const olderRaw = await handle.timeline.refetch({
            direction: "before",
            cursor: startCursor,
            limit: 8,
            wholeTurns: true,
          });
          const olderItems = extractTimelineItems(olderRaw);
          if (olderItems.length > 0) {
            effectiveTimelineItems = [...olderItems, ...timelineItems];
            timelineInspection = inspectTurnTimeline(
              effectiveTimelineItems,
              effectiveConfig.docWhitelistPattern,
            );
          }
        } catch {
          // Best-effort lookback
        }
      }

      let handoffSuggestedAtTurn = settledLedger.handoffSuggestedAtTurn;
      if (
        settledLedger.desired.epochCompletedTurns >= effectiveConfig.planTurnSoftLimit &&
        handoffSuggestedAtTurn === null
      ) {
        handoffSuggestedAtTurn = settledLedger.turnCount;
      }

      const hasPriorOrMergedActivity =
        effectiveTimelineItems === timelineItems
          ? hasPriorActivity
          : timelineInspection.hasPriorTurnActivity;
      const allowPriorEpochFallback =
        settledLedger.desired.epochId <= 1 && settledLedger.desired.authority !== "user_epoch";
      const effectiveAfterPlanTurnCount = Math.max(
        settledLedger.desired.epochCompletedTurns,
        allowPriorEpochFallback && hasPriorOrMergedActivity ? 1 : 0,
      );

      const isPinnedSession = settledLedger.desired.authority === "pinned_session";
      const isProtectedUserEpochTurn1 =
        settledLedger.desired.authority === "user_epoch" && priorEpochCompletedTurns < 1;
      const isLabelLocked =
        settledLedger.desired.authority === "label_lock" ||
        Boolean(nextMeta.roleLockedByLabel && specialist?.lockTierOnLabel);

      const rawHasExecIntent =
        (settledLedger.turnCount >= 2 || effectiveAfterPlanTurnCount >= 1) &&
        (shouldStepDownOnUserExecIntent({
          userText: timelineInspection.latestUserText,
          effectivePlanTurnCount: effectiveAfterPlanTurnCount,
          assistantAwaitingClarification: timelineInspection.assistantAwaitingClarification,
          handoffInvoked: timelineInspection.handoffInvoked,
          isTemporaryReviewOnWritable,
          customConfirmWords: effectiveConfig.affirmativeConfirmWords,
        }) ||
          (isPlanDesign &&
            !timelineInspection.assistantAwaitingClarification &&
            !timelineInspection.handoffInvoked &&
            effectiveAfterPlanTurnCount >= 1 &&
            hasMultiItemNumberedApproval(
              timelineInspection.latestUserText,
              effectiveConfig.affirmativeConfirmWords,
            )));

      const hasExecIntent =
        !isPinnedSession && !isProtectedUserEpochTurn1 && !isLabelLocked && rawHasExecIntent;

      const {
        canAutoDowngrade,
        canAutoDowngradeOnObjectiveExec,
        roleLabelLocked,
        shouldDowngrade,
      } = evaluateAutoDowngradeEligibility({
        meta: nextMeta,
        autoDowngradePlanOnExec: effectiveConfig.autoDowngradePlanOnExec,
        specialistReadonly: isReadOnlyRoleOrSpecialist(nextMeta.role, specialist),
        lockTierOnLabel: specialist?.lockTierOnLabel,
        isEligiblePhase: (isPlanDesign || isTemporaryReviewOnWritable) && !isPinnedSession,
        timelineInspection,
        hasExecIntent,
      });

      let didDowngrade = false;
      let roleRestore: ReturnType<typeof resolveRestoredRoleOnStepDown> | null = null;
      if (shouldDowngrade) {
        const reason =
          resolveAutoDowngradeReason(true, timelineInspection) ?? "explicit_exec_intent";
        const candidateRoleRestore = resolveRestoredRoleOnStepDown(nextMeta, {
          effectiveConfig,
          allowPlanningRoleFallback: true,
        });

        if (nextMeta.currentTier === "standard") {
          const normalizedProv = normalizeProviderName(agent.provider);
          if (isNativePlanModeSupported(effectiveConfig, normalizedProv)) {
            try {
              const resumeModeId = resolveResumeExecutionMode(
                effectiveConfig,
                agent.provider,
                nextMeta.resumeModeId,
              );
              await applyAgentModeOption(context.paseo, agent.id, resumeModeId);
            } catch {
              // Ignore mode restore failures
            }
          }
          nextMeta = {
            ...nextMeta,
            role: candidateRoleRestore.role,
            roleMatchedRule: candidateRoleRestore.roleMatchedRule,
            previousRole: candidateRoleRestore.previousRole,
            previousRoleMatchedRule: candidateRoleRestore.previousRoleMatchedRule,
            phase: "exec",
            authority: "auto",
            epochId: (nextMeta.epochId ?? 1) + 1,
            epochStartTurn: nextMeta.turnCount,
            epochCompletedTurns: 0,
            autoDowngradedAtTurn: nextMeta.turnCount,
            downgradeReason: reason,
          };
          roleRestore = candidateRoleRestore;
          didDowngrade = true;
        } else {
          try {
            const { targetModel: standardModel, targetThinking: standardThinking } =
              await applyStandardStepDown({
                paseo: context.paseo,
                agentId: agent.id,
                provider: agent.provider,
                meta: nextMeta,
                targetRole: candidateRoleRestore.role,
                effectiveConfig,
                handle,
                transitionKind: reason === "plan_approved" ? "plan_approved" : "auto_downgrade",
                reasonText: `Auto stepped down ${nextMeta.currentTier} -> standard (reason: ${reason})`,
                turnNumber: nextMeta.turnCount,
              });
            nextMeta = {
              ...nextMeta,
              role: candidateRoleRestore.role,
              roleMatchedRule: candidateRoleRestore.roleMatchedRule,
              previousRole: candidateRoleRestore.previousRole,
              previousRoleMatchedRule: candidateRoleRestore.previousRoleMatchedRule,
              currentTier: "standard",
              currentModel: standardModel,
              currentThinking: standardThinking,
              phase: "exec",
              authority: "auto",
              epochId: (nextMeta.epochId ?? 1) + 1,
              epochStartTurn: nextMeta.turnCount,
              epochCompletedTurns: 0,
              autoDowngradedAtTurn: nextMeta.turnCount,
              downgradeReason: reason,
            };
            roleRestore = candidateRoleRestore;
            didDowngrade = true;
          } catch (error) {
            debugLogger.record({
              event: "turn.audit",
              level: "warn",
              agentId: agent.id,
              role: nextMeta.role,
              phase: nextMeta.phase,
              provider: agent.provider,
              model: nextMeta.currentModel ?? undefined,
              detail: {
                hook: "agent.turn.after",
                outcome: "error",
                stage: "auto_downgrade_apply",
                error: error instanceof Error ? error.message : String(error),
              },
            });
          }
        }
      }

      nextMeta = {
        ...nextMeta,
        writeToolDetectedInPlan:
          nextMeta.writeToolDetectedInPlan ||
          (isPlanDesign &&
            (timelineInspection.detectedCodeWrite ||
              Boolean(timelineInspection.writableSubagentInvoked))),
        handoffSuggestedAtTurn,
        ...(didDowngrade && nextMeta.activeTurn
          ? {
              activeTurn: {
                ...nextMeta.activeTurn,
                tier: nextMeta.currentTier,
                model: nextMeta.currentModel,
                thinking: nextMeta.currentThinking ?? null,
                phase: nextMeta.phase,
                epochId: nextMeta.epochId,
              },
            }
          : {}),
      };

      await updateAgentMetadata(agent.id, nextMeta, handle);
      if (didDowngrade) {
        debugLogger.record({
          event: "turn.transition",
          level: "info",
          agentId: agent.id,
          role: nextMeta.role,
          phase: nextMeta.phase,
          provider: agent.provider,
          model: nextMeta.currentModel ?? undefined,
          detail: {
            hook: "agent.turn.after",
            kind: "auto_downgrade",
            fromTier: settledLedger.lastBilled.tier,
            toTier: nextMeta.currentTier,
            fromModel: settledLedger.lastBilled.model,
            toModel: nextMeta.currentModel,
            downgradeReason: nextMeta.downgradeReason,
            turnCount: nextMeta.turnCount,
            epochId: nextMeta.epochId,
            ...(roleRestore?.roleRestored
              ? {
                  fromRole: ledger.desired.role,
                  toRole: roleRestore.role,
                  roleRestored: true,
                }
              : {}),
          },
        });
      } else if (!shouldDowngrade) {
        debugLogger.record({
          event: "turn.audit",
          level: "info",
          agentId: agent.id,
          role: nextMeta.role,
          phase: nextMeta.phase,
          provider: agent.provider,
          model: nextMeta.currentModel ?? undefined,
          detail: {
            hook: "agent.turn.after",
            outcome: "auto_downgrade_skipped",
            canAutoDowngrade,
            canAutoDowngradeOnObjectiveExec,
            roleLabelLocked,
            turnCount: nextMeta.turnCount,
            planTurnCount: nextMeta.planTurnCount,
            epochId: nextMeta.epochId,
            epochCompletedTurns: nextMeta.epochCompletedTurns,
            effectivePlanTurnCount: effectiveAfterPlanTurnCount,
            detectedCodeWrite: timelineInspection.detectedCodeWrite,
            planExitInvoked: timelineInspection.planExitInvoked,
            writableSubagentInvoked: timelineInspection.writableSubagentInvoked,
            handoffInvoked: timelineInspection.handoffInvoked,
            assistantAwaitingClarification: timelineInspection.assistantAwaitingClarification,
            hasExecIntent,
            authority: nextMeta.authority,
            latestUserTextPreview: truncateByCodePoints(timelineInspection.latestUserText, 80),
          },
        });
      }
    });
  });

  function clearAgentRuntimeState(agentId: string): void {
    latestMetadataByAgent.delete(agentId);
    turnLifecycleGuard.evictAgent(agentId);
    clearAgentBypassTracking(agentId);
    fullBypassedAgentIds.delete(agentId);
    lastOpenInjectSignatureByAgent.delete(agentId);
  }

  // Hook 6: Cleanup on agent close / archive
  const removeCloseHook = server.addHook("agent.close.after", async (payload) => {
    const agent = payload?.agent ?? payload;
    if (!agent) return;
    clearAgentRuntimeState(agent.id);
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async (payload) => {
    const agent = payload?.agent ?? payload;
    if (!agent) return;
    clearAgentRuntimeState(agent.id);
  });

  async function saveSettings(
    nextSettings: AgentHarnessSettings,
    syncOptions?: { syncProfiles?: boolean },
  ): Promise<void> {
    cachedSettings = nextSettings;
    debugLogger.setEnabled(nextSettings.debugLogs);
    if (!disableAutoDiskSync && syncOptions?.syncProfiles) {
      if (nextSettings.autoSyncDiskProfiles && nextSettings.specialists?.length > 0) {
        exportSpecialistsToDisk(nextSettings.specialists, nextSettings.profilesDir);
      }
      if (nextSettings.autoSyncDaemonAgentProfiles) {
        await syncDaemonProfilesIfNeeded(nextSettings);
      }
    }
  }

  // Register Client RPC handlers
  registerHarnessRpcHandlers(server, {
    readLatestMetadata: async (id) => latestMetadataByAgent.get(id) ?? null,
    setLatestMetadata: async (id, meta, handle) => {
      await updateAgentMetadata(id, meta, handle);
    },
    getConfig: (_wId, cwd) => getEffectiveConfig(cwd),
    getHostProviders: (paseo) => getHostProvidersSnapshot(paseo),
    saveSpecialists: async (newSpecialists) => {
      const normalizedSpecialists = newSpecialists.map((s) =>
        HarnessSpecialistConfigSchema.parse(s),
      );
      const nextSettings: AgentHarnessSettings = {
        ...cachedSettings,
        specialists: normalizedSpecialists,
      };
      await saveSettings(nextSettings, { syncProfiles: true });
    },
    emitTimelineTransitionsEnabled: () => cachedSettings.emitTimelineTransitions,
    onPaseoAvailable: (paseo) => capturePaseoApi(paseo),
    runtimeActuator,
    onTeamUpdated: async (checkoutRoot) => {
      invalidateWorkspaceAgentTeamCache(checkoutRoot);
      lastDaemonProfileSyncState = {
        ...lastDaemonProfileSyncState,
        lastSyncedSignature: "",
      };
      await syncDaemonProfilesIfNeeded(cachedSettings);
    },
    debugLogger,
    toggleSessionBypass: async (
      input: HarnessSessionBypassInput,
      paseo,
    ): Promise<HarnessSessionBypassOutput> => {
      const api = paseo ?? latestPaseo;
      const handle = api?.agents?.ref ? api.agents.ref(input.agentId) : null;
      let snap: unknown = null;
      if (handle) {
        snap = handle.current?.() ?? null;
        if (!snap && typeof handle.refresh === "function") {
          const refreshed = await handle.refresh().catch(() => undefined);
          snap = refreshed?.agent ?? null;
        }
      }
      const snapRecord = snap as
        | { cwd?: string | null; provider?: string; metadata?: Record<string, unknown> }
        | null
        | undefined;
      const effectiveConfig = getEffectiveConfig(snapRecord?.cwd);
      const provider = snapRecord?.provider;
      const liveModel = extractSnapshotModel(snap);

      const reloadSession = async (): Promise<boolean> => {
        if (typeof handle?.reload !== "function") {
          return false;
        }
        try {
          await handle.reload();
          return true;
        } catch {
          return false;
        }
      };

      if (input.bypassed) {
        fullBypassedAgentIds.add(input.agentId);
        clearAgentBypassTracking(input.agentId);
        if (typeof handle?.setMetadata === "function") {
          await handle
            .setMetadata({
              [HARNESS_BYPASSED_META_KEY]: true,
              [HARNESS_BYPASS_REASON_META_KEY]: "explicit",
            })
            .catch(() => {});
        }
        const reloaded = await reloadSession();
        debugLogger.record({
          event: "harness.bypass",
          level: "info",
          agentId: input.agentId,
          provider,
          model: liveModel ?? undefined,
          detail: { reason: "explicit_direct_mode", reloaded },
        });
        return {
          agentId: input.agentId,
          bypassed: true,
          bypassReason: "explicit",
          reloaded,
        };
      }

      fullBypassedAgentIds.delete(input.agentId);
      if (isProviderUnmanagedOrBypassed(provider, effectiveConfig)) {
        if (typeof handle?.setMetadata === "function") {
          await handle
            .setMetadata({
              [HARNESS_BYPASSED_META_KEY]: true,
              [HARNESS_BYPASS_REASON_META_KEY]: "provider",
            })
            .catch(() => {});
        }
        return {
          agentId: input.agentId,
          bypassed: true,
          bypassReason: "provider",
          reloaded: false,
        };
      }

      const existingMetaForSession = readLatestMetadata({
        id: input.agentId,
        metadata: snapRecord?.metadata,
      });
      if (
        liveModel &&
        resolveModelBypassStatus({
          provider,
          model: liveModel,
          config: effectiveConfig,
          allowUnmappedBypass: !existingMetaForSession?.roleLockedByLabel,
        }).bypassed
      ) {
        modelBypassedAgentIds.add(input.agentId);
        if (typeof handle?.setMetadata === "function") {
          await handle
            .setMetadata({
              [HARNESS_BYPASSED_META_KEY]: true,
              [HARNESS_BYPASS_REASON_META_KEY]: "model",
            })
            .catch(() => {});
        }
        const reloaded = await reloadSession();
        return {
          agentId: input.agentId,
          bypassed: true,
          bypassReason: "model",
          reloaded,
        };
      }

      clearAgentBypassTracking(input.agentId);
      if (typeof handle?.setMetadata === "function") {
        await handle
          .setMetadata({
            [HARNESS_BYPASSED_META_KEY]: null,
            [HARNESS_BYPASS_REASON_META_KEY]: null,
          })
          .catch(() => {});
      }
      const reloaded = await reloadSession();
      debugLogger.record({
        event: "harness.route",
        level: "info",
        agentId: input.agentId,
        provider,
        model: liveModel ?? undefined,
        detail: { action: "explicit_direct_mode_disabled", reloaded },
      });
      return {
        agentId: input.agentId,
        bypassed: false,
        bypassReason: null,
        reloaded,
      };
    },
    toggleDebugLogs: async (enabled) => {
      runtimeDebugOverride = enabled;
      const nextSettings: AgentHarnessSettings = {
        ...cachedSettings,
        debugLogs: enabled,
      };
      await saveSettings(nextSettings, { syncProfiles: false });
      if (lastRecordedDebugState !== enabled) {
        debugLogger.record(
          {
            event: "debug.toggled",
            level: "info",
            detail: { enabled, source: "rpc" },
          },
          { force: true },
        );
        lastRecordedDebugState = enabled;
      }
      return {
        enabled: debugLogger.isEnabled(),
        logFilePath: debugLogger.logFilePath,
      };
    },
  });

  return () => {
    debugLogger.record({
      event: "plugin.cleanup",
      level: "info",
    });
    unsubscribeSettings();
    removeWorkspaceHook();
    removeWorktreeHook();
    removeAgentHook();
    removeAgentCreateAfterHook();
    removeOpenHook();
    removePermissionBeforeHook();
    removePermissionAfterHook();
    removePromptBeforeHook?.();
    removeTurnHook();
    removeTurnAfterHook();
    removeCloseHook();
    removeArchiveHook();
    pendingWorkspaceContext.clear();
    recentAgentContextQueue.clear();
    recentCreateRouteAuditQueue.clear();
    lastWorkspaceCreationContext = null;
    latestMetadataByAgent.clear();
    turnLifecycleGuard.clearAll();
    modelBypassedAgentIds.clear();
    pendingBypassPlanModeRelease.clear();
    fullBypassedAgentIds.clear();
    pendingPlanPermissions.clear();
    lastOpenInjectSignatureByAgent.clear();
    hostProvidersCache = null;
    hostProvidersInFlight = null;
  };
}
