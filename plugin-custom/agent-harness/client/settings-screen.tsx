import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, StyleSheet } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useSettings, useWorkspaces } from "@getpaseo/plugin/client";
import {
  FlatList,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  SettingsSelect,
  SettingsInput,
  TextInput,
  type SettingsInputHandle,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  agentHarnessSettings,
  DEFAULT_AGENT_HARNESS_SETTINGS,
  type AgentHarnessSettings,
} from "../shared/settings.js";
import {
  BUILTIN_PROVIDER_MAPPINGS,
  BUILTIN_PROVIDER_THINKING_MAPPINGS,
  BUILTIN_TIERS,
  DEFAULT_HUB_CHAT_ENDPOINT,
} from "../shared/presets.js";
import type { HarnessSpecialistConfig } from "../shared/types.js";
import {
  isModelCompatibleWithProvider,
  normalizeProviderName,
  resolveTargetModelForTier,
  resolveEffectiveHarnessConfig,
} from "../shared/config-resolver.js";
import {
  harnessDebugClearRpc,
  harnessDebugStatusRpc,
  harnessDebugToggleRpc,
  harnessInspectEnvironmentRpc,
  harnessRouterModelsRpc,
  harnessSyncProfilesRpc,
  type HarnessDebugLogEntry,
  type HarnessDebugStatusOutput,
  type HarnessInspectEnvironmentOutput,
} from "../shared/contracts.js";
import {
  buildInspectedProviderMap,
  buildOrderedProviderIds,
  DEFAULT_KNOWN_PROVIDERS,
  formatProviderDisplayLabel,
  formatProviderStatusSuffix,
  resolveActiveHostProviderId,
  resolveProviderSelectableModels,
} from "./provider-catalog.js";
import { normalizeReviewGateMode } from "../shared/types.js";
import { subscribeWorkspaceTeamUpdated } from "./team-events.js";

type AgentTeamInspectInfo = NonNullable<HarnessInspectEnvironmentOutput["agentTeam"]>;
type InspectWorkspaceEntry = NonNullable<HarnessInspectEnvironmentOutput["workspaces"]>[number];

const GLOBAL_REVIEW_GATE_OPTIONS: ReadonlyArray<{ label: string; value: string }> = [
  { label: "Risk-Based (Default)", value: "risk-based" },
  { label: "PR / Push Only", value: "pr-only" },
  { label: "Off (Self-Check Only)", value: "off" },
  { label: "Strict (>3 Files)", value: "strict" },
];

function formatAgentTeamLabel(agentTeam: AgentTeamInspectInfo): string {
  const parts = [`team-${agentTeam.projectSlug}`, `${agentTeam.rolesCount} roles`];
  // `localFederatedTargets` is populated by the loader checkout probe; skip drift check if absent.
  if (Array.isArray(agentTeam.localFederatedTargets)) {
    const federated = agentTeam.localFederatedTargets;
    if (federated.length === 0) {
      parts.push("no-local-targets");
    } else {
      parts.push(`federated=${federated.join(",")}`);
      const missing = (agentTeam.targets ?? []).filter((t) => !federated.includes(t));
      if (missing.length > 0) {
        parts.push(`missing-local=${missing.join(",")}`);
      }
    }
  }
  return `Active (${parts.join(", ")})`;
}

const CUSTOM_MODEL_OPTION_VALUE = "__custom__";

const THINKING_EFFORT_OPTIONS = [
  { label: "Default", value: "" },
  { label: "Low", value: "low" },
  { label: "Medium", value: "medium" },
  { label: "High", value: "high" },
  { label: "Extra High (xhigh)", value: "xhigh" },
] as const;

const TIER_BUDGET_HINTS: Record<string, string> = {
  fast: "0.2x routing, lookup, and low-risk quick edits",
  standard: "1x default workhorse for daily features and tests",
  plan: "3x architecture design, planning, and specification",
  review: "3x read-only dual-axis code review and security audit",
  max: "Manual peak effort (inherits Plan + xhigh when unset)",
};

const ROUTER_MODEL_PRESET_OPTIONS = [
  { label: "gemini-lite (Recommended)", value: "gemini-lite" },
  { label: "gemini-flash", value: "gemini-flash" },
] as const;

const ROUTER_CONFIDENCE_OPTIONS = [
  { label: "0.70 (Relaxed)", value: "0.70" },
  { label: "0.75 (Recommended)", value: "0.75" },
  { label: "0.80", value: "0.80" },
  { label: "0.85", value: "0.85" },
  { label: "0.90 (Strict)", value: "0.90" },
] as const;

const ROUTER_TIMEOUT_OPTIONS = [
  { label: "1500 ms (1.5s)", value: "1500" },
  { label: "3000 ms (3s)", value: "3000" },
  { label: "4500 ms (4.5s)", value: "4500" },
  { label: "6000 ms (6s · Default)", value: "6000" },
  { label: "10000 ms (10s)", value: "10000" },
] as const;

export const BUILTIN_LAZY_TOOL_SLICES = [
  "general.yaml",
  "ui.yaml",
  "backend.yaml",
  "architect.yaml",
  "pm.yaml",
  "qa.yaml",
  "review.yaml",
  "scout.yaml",
] as const;

const DEBUG_TRACE_FETCH_LIMIT = 20;

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTraceTimestamp(ts: string): string {
  const trimmed = ts.trim();
  const match = /T(\d{2}:\d{2}:\d{2}(?:\.\d{3})?)/.exec(trimmed);
  if (match?.[1]) {
    return match[1];
  }
  return trimmed;
}

function truncateDetailValue(strVal: string): string {
  if (strVal.length > 36) {
    return `${strVal.slice(0, 33)}...`;
  }
  return strVal;
}

function formatTraceEntryMeta(entry: HarnessDebugLogEntry): string {
  const parts: string[] = [];
  if (entry.role) parts.push(`role=${entry.role}`);
  if (entry.phase) parts.push(`phase=${entry.phase}`);
  if (entry.agentId) parts.push(`agent=${entry.agentId}`);
  if (entry.provider && entry.model) {
    parts.push(`${entry.provider}/${entry.model}`);
  } else if (entry.provider) {
    parts.push(entry.provider);
  } else if (entry.model) {
    parts.push(entry.model);
  }
  if (entry.detail && typeof entry.detail === "object") {
    let detailCount = 0;
    for (const [k, v] of Object.entries(entry.detail)) {
      if (v === undefined || v === null) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        parts.push(`${k}=${truncateDetailValue(String(v))}`);
        detailCount += 1;
      }
      if (detailCount >= 3) break;
    }
  }
  return parts.join(" · ");
}

function buildTraceEntryKey(entry: HarnessDebugLogEntry, seenCounts: Map<string, number>): string {
  const baseKey = [
    entry.ts,
    entry.level,
    entry.event,
    entry.agentId ?? "",
    entry.role ?? "",
    entry.phase ?? "",
  ].join("|");
  const nextCount = (seenCounts.get(baseKey) ?? 0) + 1;
  seenCounts.set(baseKey, nextCount);
  return `${baseKey}#${nextCount}`;
}

function buildNextDebugStatusOnToggle(
  prev: HarnessDebugStatusOutput | null,
  enabled: boolean,
  logFilePath?: string,
): HarnessDebugStatusOutput | null {
  if (prev) {
    return {
      ...prev,
      enabled,
      logFilePath: logFilePath || prev.logFilePath,
    };
  }
  if (logFilePath) {
    return {
      enabled,
      logFilePath,
      totalLines: 0,
      fileSizeBytes: 0,
      rotatedExists: false,
      entries: [],
    };
  }
  return null;
}

function resolveTraceStatusHint(params: {
  debugStatus: HarnessDebugStatusOutput | null;
  debugStatusError: string | null;
  isLoadingDebugStatus: boolean;
  totalTraceLines: number;
  formattedTraceSize: string;
  debugRotatedExists: boolean;
}): string {
  if (params.debugStatusError && !params.debugStatus) {
    return params.debugStatusError;
  }
  if (params.isLoadingDebugStatus && !params.debugStatus) {
    return "Loading trace status...";
  }
  const rotationLabel = params.debugRotatedExists
    ? "Rotated backup present (debug-trace.1.jsonl)"
    : "No rotated backup";
  return `${params.totalTraceLines} entries · ${params.formattedTraceSize} · ${rotationLabel}`;
}

function resolveRecentEntriesHint(entryCount: number, debugTraceEnabled: boolean): string {
  if (entryCount > 0) {
    const unit = entryCount === 1 ? "entry" : "entries";
    return `Showing latest ${entryCount} ${unit} (newest first)`;
  }
  if (debugTraceEnabled) {
    return "No trace entries recorded yet";
  }
  return "Debug trace is off";
}

function formatAvailableProvidersSummary(
  availableProviders?: HarnessInspectEnvironmentOutput["availableProviders"] | null,
): string {
  if (!Array.isArray(availableProviders) || availableProviders.length === 0) {
    return "Not inspected";
  }
  return availableProviders
    .map((p) => {
      const stateLabel = p.enabled ? "enabled" : "off";
      return `${p.provider} (${stateLabel}, ${p.models?.length ?? 0} models)`;
    })
    .join(", ");
}

function resolveLazySliceHint(lazyToolSlice?: string): string {
  if (lazyToolSlice?.trim() === "codex.yaml") {
    return "Legacy shared slice — choose a role-specific slice to migrate";
  }
  return "MCP capability slice injected via LAZY_TOOL_CONFIG";
}

function formatRepoOverrideLabel(inspectInfo: HarnessInspectEnvironmentOutput | null): string {
  if (inspectInfo?.hasRepoOverride) {
    return `Active (${inspectInfo.repoOverridePath})`;
  }
  return "None";
}

function formatWorkspaceAgentTeamLabel(
  inspectInfo: HarnessInspectEnvironmentOutput | null,
): string {
  if (inspectInfo?.agentTeam) {
    return formatAgentTeamLabel(inspectInfo.agentTeam);
  }
  return "None";
}

function resolveTraceLevelBadgeStyle<T>(
  level: HarnessDebugLogEntry["level"],
  styles: { traceLevelInfo: T; traceLevelWarn: T; traceLevelError: T },
): T {
  if (level === "error") {
    return styles.traceLevelError;
  }
  if (level === "warn") {
    return styles.traceLevelWarn;
  }
  return styles.traceLevelInfo;
}

function normalizeDebugStatusResponse(
  raw: unknown,
  fallbackEnabled: boolean,
): HarnessDebugStatusOutput | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Partial<HarnessDebugStatusOutput>;
  if (
    typeof obj.logFilePath !== "string" &&
    typeof obj.totalLines !== "number" &&
    typeof obj.fileSizeBytes !== "number" &&
    !Array.isArray(obj.entries)
  ) {
    return null;
  }
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : fallbackEnabled,
    logFilePath: typeof obj.logFilePath === "string" ? obj.logFilePath : "",
    totalLines:
      typeof obj.totalLines === "number" && Number.isFinite(obj.totalLines) ? obj.totalLines : 0,
    fileSizeBytes:
      typeof obj.fileSizeBytes === "number" && Number.isFinite(obj.fileSizeBytes)
        ? obj.fileSizeBytes
        : 0,
    rotatedExists: Boolean(obj.rotatedExists),
    entries: Array.isArray(obj.entries) ? obj.entries : [],
  };
}

const INPUT_SAVE_DEBOUNCE_MS = 300;

function mergeNestedStringMaps(
  prev: Record<string, Record<string, string>> | undefined,
  next: Record<string, Record<string, string>> | undefined,
): Record<string, Record<string, string>> | undefined {
  if (!prev) return next;
  if (!next) return prev;
  const merged = { ...prev };
  for (const [provider, tierMap] of Object.entries(next)) {
    merged[provider] = {
      ...merged[provider],
      ...tierMap,
    };
  }
  return merged;
}

function mergeSettingsPatches(
  prev: Partial<AgentHarnessSettings>,
  next: Partial<AgentHarnessSettings>,
): Partial<AgentHarnessSettings> {
  const mergedProviderMappings = mergeNestedStringMaps(
    prev.providerMappings,
    next.providerMappings,
  );
  const mergedThinkingMappings = mergeNestedStringMaps(
    prev.providerThinkingMappings,
    next.providerThinkingMappings,
  );
  return {
    ...prev,
    ...next,
    ...(mergedProviderMappings ? { providerMappings: mergedProviderMappings } : {}),
    ...(mergedThinkingMappings ? { providerThinkingMappings: mergedThinkingMappings } : {}),
  };
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export type HarnessSettingsOverride = (
  | { status: "loading" }
  | { status: "error"; error?: string }
  | { status: "invalid"; error?: string; revision?: string }
  | { status: "ready"; values: AgentHarnessSettings; revision?: string }
) & {
  saving?: boolean;
  saveError?: string | null;
  save?: (values: AgentHarnessSettings, revision: string) => Promise<boolean>;
  reset?: () => Promise<boolean>;
  reload?: () => Promise<void>;
};

export interface HarnessSettingsScreenProps extends PluginSurfaceProps {
  settingsOverride?: HarnessSettingsOverride;
  onOpenWorkspaceTeam?: (workspaceId: string) => void;
}

export function HarnessSettingsScreen({
  theme,
  layout,
  settingsOverride,
  onOpenWorkspaceTeam,
}: HarnessSettingsScreenProps) {
  const defaultSettings = useSettings(agentHarnessSettings);
  const settings: HarnessSettingsOverride = settingsOverride ?? defaultSettings;
  const toast = useToast();
  const inspectRpc = useRpc(harnessInspectEnvironmentRpc);
  const routerModelsRpc = useRpc(harnessRouterModelsRpc);
  const syncProfilesRpc = useRpc(harnessSyncProfilesRpc);
  const debugStatusRpc = useRpc(harnessDebugStatusRpc);
  const debugToggleRpc = useRpc(harnessDebugToggleRpc);
  const debugClearRpc = useRpc(harnessDebugClearRpc);
  const workspaceRefs = useWorkspaces();
  const paseo = usePaseo();

  const [inspectInfo, setInspectInfo] = useState<HarnessInspectEnvironmentOutput | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>("");
  const [isSyncing, setIsSyncing] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<string>("antigravity");
  const hasManualProviderSelectionRef = useRef(false);
  const [selectedSpecialistId, setSelectedSpecialistId] = useState<string>("ui");
  const [customModelOpenByTier, setCustomModelOpenByTier] = useState<Record<string, boolean>>({});
  const [debugStatus, setDebugStatus] = useState<HarnessDebugStatusOutput | null>(null);
  const [debugStatusError, setDebugStatusError] = useState<string | null>(null);
  const [isLoadingDebugStatus, setIsLoadingDebugStatus] = useState(false);
  const [isDebugToggling, setIsDebugToggling] = useState(false);
  const [isClearingDebugLogs, setIsClearingDebugLogs] = useState(false);

  const latestSettingsRef = useRef(settings);
  const toastRef = useRef(toast);
  const pendingPatchRef = useRef<Partial<AgentHarnessSettings>>({});
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRefs = useRef<Record<string, SettingsInputHandle | null>>({});
  const inspectRpcRef = useRef(inspectRpc);
  const debugStatusRpcRef = useRef(debugStatusRpc);
  const debugToggleRpcRef = useRef(debugToggleRpc);
  const debugClearRpcRef = useRef(debugClearRpc);
  const debugToggleLockRef = useRef(false);
  const debugClearLockRef = useRef(false);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const routerModelsRpcRef = useRef(routerModelsRpc);
  useEffect(() => {
    latestSettingsRef.current = settings;
    toastRef.current = toast;
    inspectRpcRef.current = inspectRpc;
    debugStatusRpcRef.current = debugStatusRpc;
    debugToggleRpcRef.current = debugToggleRpc;
    debugClearRpcRef.current = debugClearRpc;
    routerModelsRpcRef.current = routerModelsRpc;
  }, [debugClearRpc, debugStatusRpc, debugToggleRpc, inspectRpc, routerModelsRpc, settings, toast]);
  const inspectSeqRef = useRef(0);
  const debugStatusSeqRef = useRef(0);
  const routerModelsSeqRef = useRef({ primary: 0, fallback: 0 });

  const [fetchedRouterModels, setFetchedRouterModels] = useState<string[]>([]);
  const [routerModelsHint, setRouterModelsHint] = useState<string | null>(null);
  const [isFetchingRouterModels, setIsFetchingRouterModels] = useState(false);
  const [fetchedFallbackModels, setFetchedFallbackModels] = useState<string[]>([]);
  const [fallbackModelsHint, setFallbackModelsHint] = useState<string | null>(null);
  const [isFetchingFallbackModels, setIsFetchingFallbackModels] = useState(false);
  const [modelPickerSlot, setModelPickerSlot] = useState<"primary" | "fallback" | null>(null);
  const [modelPickerQuery, setModelPickerQuery] = useState("");

  const setRouterSlotState = useCallback(
    (
      slot: "primary" | "fallback",
      update: { models?: string[]; hint?: string | null; loading?: boolean },
    ) => {
      if (slot === "primary") {
        if (update.models !== undefined) setFetchedRouterModels(update.models);
        if (update.hint !== undefined) setRouterModelsHint(update.hint);
        if (update.loading !== undefined) setIsFetchingRouterModels(update.loading);
      } else {
        if (update.models !== undefined) setFetchedFallbackModels(update.models);
        if (update.hint !== undefined) setFallbackModelsHint(update.hint);
        if (update.loading !== undefined) setIsFetchingFallbackModels(update.loading);
      }
    },
    [],
  );

  const fetchModelsForRouterSlot = useCallback(
    async (slot: "primary" | "fallback") => {
      const seq = ++routerModelsSeqRef.current[slot];
      const cur = latestSettingsRef.current;
      const baseValues =
        cur?.status === "ready"
          ? (cur.values ?? DEFAULT_AGENT_HARNESS_SETTINGS)
          : DEFAULT_AGENT_HARNESS_SETTINGS;
      const currentValues = { ...baseValues, ...pendingPatchRef.current };
      const isPrimary = slot === "primary";
      const provider = (
        isPrimary ? currentValues.routerProvider : currentValues.routerFallbackProvider
      )?.trim();
      const endpoint = (
        isPrimary ? currentValues.routerEndpoint : currentValues.routerFallbackEndpoint
      )?.trim();
      const apiKey = (
        isPrimary ? currentValues.routerApiKey : currentValues.routerFallbackApiKey
      )?.trim();

      setRouterSlotState(slot, { loading: true, models: [] });
      try {
        const res = await routerModelsRpcRef.current({
          provider: provider || undefined,
          endpoint: provider ? undefined : endpoint || undefined,
          apiKey: provider ? undefined : apiKey || undefined,
        });
        if (!isMountedRef.current || seq !== routerModelsSeqRef.current[slot]) return;
        const models = res.models ?? [];
        setRouterSlotState(slot, {
          models,
          hint: res.ok
            ? `Loaded ${models.length} models (${res.source})`
            : res.error || "Failed to fetch models from API",
        });
      } catch (err) {
        if (!isMountedRef.current || seq !== routerModelsSeqRef.current[slot]) return;
        const msg = err instanceof Error ? err.message : String(err);
        setRouterSlotState(slot, { models: [], hint: `Model API error: ${msg}` });
      } finally {
        if (isMountedRef.current && seq === routerModelsSeqRef.current[slot]) {
          setRouterSlotState(slot, { loading: false });
        }
      }
    },
    [setRouterSlotState],
  );

  const loadedRouterEnabled =
    settings.status === "ready" ? Boolean(settings.values?.routerEnabled) : false;
  const loadedRouterProvider =
    settings.status === "ready" ? (settings.values?.routerProvider ?? "").trim() : "";
  const loadedRouterEndpoint =
    settings.status === "ready" ? (settings.values?.routerEndpoint ?? "").trim() : "";
  const loadedFallbackEnabled =
    settings.status === "ready" ? Boolean(settings.values?.routerFallbackEnabled) : false;
  const loadedFallbackProvider =
    settings.status === "ready" ? (settings.values?.routerFallbackProvider ?? "").trim() : "";
  const loadedFallbackEndpoint =
    settings.status === "ready" ? (settings.values?.routerFallbackEndpoint ?? "").trim() : "";

  useEffect(() => {
    if (settings.status !== "ready" || !loadedRouterEnabled) {
      ++routerModelsSeqRef.current.primary;
      setRouterSlotState("primary", { loading: false });
      return;
    }
    void fetchModelsForRouterSlot("primary");
  }, [
    settings.status,
    loadedRouterEnabled,
    loadedRouterProvider,
    loadedRouterEndpoint,
    fetchModelsForRouterSlot,
    setRouterSlotState,
  ]);

  useEffect(() => {
    if (settings.status !== "ready" || !loadedRouterEnabled || !loadedFallbackEnabled) {
      ++routerModelsSeqRef.current.fallback;
      setRouterSlotState("fallback", { loading: false });
      return;
    }
    void fetchModelsForRouterSlot("fallback");
  }, [
    settings.status,
    loadedRouterEnabled,
    loadedFallbackEnabled,
    loadedFallbackProvider,
    loadedFallbackEndpoint,
    fetchModelsForRouterSlot,
    setRouterSlotState,
  ]);

  const refreshDebugStatus = useCallback(async (options?: { showErrorToast?: boolean }) => {
    const seq = ++debugStatusSeqRef.current;
    if (isMountedRef.current) {
      setIsLoadingDebugStatus(true);
      setDebugStatusError(null);
    }
    try {
      const raw = await debugStatusRpcRef.current({ limit: DEBUG_TRACE_FETCH_LIMIT });
      if (!isMountedRef.current || seq !== debugStatusSeqRef.current) {
        return null;
      }
      const cur = latestSettingsRef.current;
      const fallbackEnabled = cur?.status === "ready" ? Boolean(cur.values?.debugLogs) : false;
      const normalized = normalizeDebugStatusResponse(raw, fallbackEnabled);
      if (normalized) {
        setDebugStatus(normalized);
        return normalized;
      }
      const invalidMsg = "Invalid debug trace status response";
      setDebugStatusError(invalidMsg);
      if (options?.showErrorToast) {
        toastRef.current.error(invalidMsg);
      }
      return null;
    } catch (err) {
      if (!isMountedRef.current || seq !== debugStatusSeqRef.current) {
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setDebugStatusError(`Unable to load debug trace: ${msg}`);
      if (options?.showErrorToast) {
        toastRef.current.error(`Failed to load debug trace: ${msg}`);
      }
      return null;
    } finally {
      if (isMountedRef.current && seq === debugStatusSeqRef.current) {
        setIsLoadingDebugStatus(false);
      }
    }
  }, []);

  const runInspect = useCallback(
    (params: { workspaceId?: string; cwd?: string }, options?: { throwOnError?: boolean }) => {
      const seq = ++inspectSeqRef.current;
      return inspectRpcRef
        .current(params)
        .then((res) => {
          if (seq === inspectSeqRef.current) {
            setInspectInfo(res);
          }
          return res;
        })
        .catch((err) => {
          if (options?.throwOnError) {
            throw err;
          }
          if (seq === inspectSeqRef.current) {
            toastRef.current.error(
              `Environment inspect failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          return null;
        });
    },
    [],
  );

  const setInputRef = useCallback(
    (id: string) => (handle: SettingsInputHandle | null) => {
      inputRefs.current[id] = handle;
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    void runInspect({});
  }, [runInspect]);

  const settingsReady = settings.status === "ready";
  const settingsDebugLogs = settingsReady ? Boolean(settings.values?.debugLogs) : false;
  const prevSettingsDebugLogsRef = useRef(settingsDebugLogs);

  useEffect(() => {
    if (settingsReady) {
      void refreshDebugStatus();
    }
  }, [refreshDebugStatus, settingsReady]);

  useEffect(() => {
    if (settingsReady && prevSettingsDebugLogsRef.current !== settingsDebugLogs) {
      prevSettingsDebugLogsRef.current = settingsDebugLogs;
      void refreshDebugStatus();
    }
  }, [refreshDebugStatus, settingsDebugLogs, settingsReady]);

  const workspaceOptions = useMemo(() => {
    const byId = new Map<string, { label: string; value: string; cwd?: string }>();
    const serverWorkspaces = Array.isArray(inspectInfo?.workspaces)
      ? (inspectInfo.workspaces as InspectWorkspaceEntry[])
      : [];
    for (const ws of serverWorkspaces) {
      if (!ws?.id) continue;
      const display = ws.title?.trim() || ws.name?.trim() || ws.id;
      byId.set(ws.id, {
        value: ws.id,
        label: ws.cwd ? `${display} (${ws.cwd})` : display,
        cwd: ws.cwd,
      });
    }
    for (const ref of workspaceRefs ?? []) {
      if (!ref?.id || byId.has(ref.id)) continue;
      const snap = paseo?.workspaces?.ref?.(ref)?.current?.();
      const display = snap?.title?.trim() || snap?.name?.trim() || ref.id;
      const cwd = snap?.workspaceDirectory;
      byId.set(ref.id, {
        value: ref.id,
        label: cwd ? `${display} (${cwd})` : display,
        cwd,
      });
    }
    return Array.from(byId.values());
  }, [inspectInfo?.workspaces, paseo?.workspaces, workspaceRefs]);

  const workspaceOptionsRef = useRef(workspaceOptions);
  useEffect(() => {
    workspaceOptionsRef.current = workspaceOptions;
  }, [workspaceOptions]);

  const inspectSelectedWorkspace = useCallback(
    (options?: { throwOnError?: boolean }) => {
      if (!selectedWorkspaceId) {
        return runInspect({}, options);
      }
      const match = workspaceOptionsRef.current.find((o) => o.value === selectedWorkspaceId);
      return runInspect(
        { workspaceId: selectedWorkspaceId, ...(match?.cwd ? { cwd: match.cwd } : {}) },
        options,
      );
    },
    [runInspect, selectedWorkspaceId],
  );

  useEffect(() => {
    if (!selectedWorkspaceId && workspaceOptions.length > 0) {
      setSelectedWorkspaceId(workspaceOptions[0].value);
    }
  }, [selectedWorkspaceId, workspaceOptions]);

  const inspectedWorkspaceRef = useRef<string>("");
  useEffect(() => {
    if (!selectedWorkspaceId || inspectedWorkspaceRef.current === selectedWorkspaceId) {
      return;
    }
    inspectedWorkspaceRef.current = selectedWorkspaceId;
    void inspectSelectedWorkspace();
  }, [inspectSelectedWorkspace, selectedWorkspaceId]);

  useEffect(() => {
    if (!selectedWorkspaceId) return;
    return subscribeWorkspaceTeamUpdated(selectedWorkspaceId, () => {
      void inspectSelectedWorkspace();
    });
  }, [inspectSelectedWorkspace, selectedWorkspaceId]);

  const flushPatch = useCallback(async (patchToSave: Partial<AgentHarnessSettings>) => {
    const cur = latestSettingsRef.current;
    if (cur?.status !== "ready" || typeof cur.save !== "function") {
      return;
    }
    const baseValues: AgentHarnessSettings = cur.values ?? DEFAULT_AGENT_HARNESS_SETTINGS;
    const nextValues = {
      ...baseValues,
      ...patchToSave,
      ...(patchToSave.providerMappings
        ? {
            providerMappings: mergeNestedStringMaps(
              baseValues.providerMappings,
              patchToSave.providerMappings,
            ),
          }
        : {}),
      ...(patchToSave.providerThinkingMappings
        ? {
            providerThinkingMappings: mergeNestedStringMaps(
              baseValues.providerThinkingMappings,
              patchToSave.providerThinkingMappings,
            ),
          }
        : {}),
    };
    try {
      const ok = await cur.save(nextValues, cur.revision ?? "");
      if (ok === false) {
        toastRef.current.error("Failed to save Agent Harness settings.");
      }
    } catch (err) {
      toastRef.current.error(
        `Failed to save Agent Harness settings: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, []);

  const handleSync = useCallback(
    async (action: "import_from_disk" | "export_to_disk" | "sync_daemon_profiles") => {
      if (isSyncing) return;
      setIsSyncing(true);
      try {
        const res = await syncProfilesRpc({ action });
        if (action === "import_from_disk" && res.success && Array.isArray(res.specialists)) {
          await flushPatch({ specialists: res.specialists });
        }
        await inspectSelectedWorkspace({ throwOnError: true });
        toast.show(res.message, { variant: res.success ? "success" : "error" });
      } catch (err) {
        toast.error(`Sync failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setIsSyncing(false);
      }
    },
    [flushPatch, inspectSelectedWorkspace, isSyncing, syncProfilesRpc, toast],
  );

  const handleToggleDebugTrace = useCallback(
    async (nextEnabled: boolean) => {
      if (debugToggleLockRef.current || isDebugToggling) return;
      const cur = latestSettingsRef.current;
      if (cur?.status !== "ready") {
        toastRef.current.error("Agent Harness settings are not ready");
        return;
      }
      if (cur.saving) return;

      debugToggleLockRef.current = true;
      setIsDebugToggling(true);
      try {
        const baseValues: AgentHarnessSettings = cur.values ?? DEFAULT_AGENT_HARNESS_SETTINGS;
        if (typeof cur.save === "function") {
          const ok = await cur.save({ ...baseValues, debugLogs: nextEnabled }, cur.revision ?? "");
          if (ok === false) {
            toastRef.current.error(cur.saveError || "Failed to save debug trace setting");
            return;
          }
        }
        prevSettingsDebugLogsRef.current = nextEnabled;
        const res = await debugToggleRpcRef.current({ enabled: nextEnabled });
        const confirmedEnabled = typeof res?.enabled === "boolean" ? res.enabled : nextEnabled;
        if (isMountedRef.current) {
          setDebugStatusError(null);
          setDebugStatus((prev) =>
            buildNextDebugStatusOnToggle(prev, confirmedEnabled, res?.logFilePath),
          );
        }
        await refreshDebugStatus();
        toastRef.current.show(confirmedEnabled ? "Debug trace enabled" : "Debug trace disabled", {
          variant: "success",
        });
      } catch (err) {
        toastRef.current.error(
          `Failed to toggle debug trace: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        debugToggleLockRef.current = false;
        if (isMountedRef.current) {
          setIsDebugToggling(false);
        }
      }
    },
    [isDebugToggling, refreshDebugStatus],
  );

  const handleClearDebugTrace = useCallback(async () => {
    if (debugClearLockRef.current || isClearingDebugLogs) return;
    debugClearLockRef.current = true;
    setIsClearingDebugLogs(true);
    try {
      const res = await debugClearRpcRef.current({});
      await refreshDebugStatus();
      if (res?.cleared === false) {
        toastRef.current.error("Failed to remove all debug trace files");
      } else {
        const removedLabel = formatByteSize(
          typeof res?.removedBytes === "number" ? res.removedBytes : 0,
        );
        toastRef.current.show(`Cleared debug trace (${removedLabel} removed)`, {
          variant: "success",
        });
      }
    } catch (err) {
      toastRef.current.error(
        `Failed to clear debug trace: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      debugClearLockRef.current = false;
      if (isMountedRef.current) {
        setIsClearingDebugLogs(false);
      }
    }
  }, [isClearingDebugLogs, refreshDebugStatus]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        content: {
          gap: 16,
        },
        loadingContainer: {
          padding: 24,
          alignItems: "center",
          justifyContent: "center",
        },
        loadingText: {
          fontSize: 13,
          color: theme.colors.foregroundMuted,
        },
        infoText: {
          fontSize: 12,
          color: theme.colors.foreground,
          lineHeight: 18,
        },
        traceStatusBadge: {
          fontSize: 12,
          fontWeight: "500",
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          overflow: "hidden",
        },
        traceStatusActive: {
          color: theme.colors.accent ?? theme.colors.foreground,
          borderColor: theme.colors.accent ?? theme.colors.border,
        },
        traceStatusIdle: {
          color: theme.colors.foregroundMuted,
        },
        traceEntryRow: {
          paddingHorizontal: 16,
          paddingVertical: 12,
          gap: 4,
        },
        traceEntryHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        traceEntryEventGroup: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flex: 1,
          minWidth: 0,
        },
        traceLevelBadge: {
          fontSize: 11,
          fontWeight: "500",
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          flexShrink: 0,
        },
        traceLevelInfo: {
          color: theme.colors.foregroundMuted,
        },
        traceLevelWarn: {
          color: theme.colors.statusWarning ?? theme.colors.foreground,
        },
        traceLevelError: {
          color: theme.colors.statusDanger ?? theme.colors.foreground,
        },
        traceEventText: {
          fontSize: 13,
          fontWeight: "500",
          color: theme.colors.foreground,
          flexShrink: 1,
          minWidth: 0,
        },
        traceTimestamp: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
          fontFamily: layout?.platform === "ios" ? "Menlo" : "monospace",
          fontVariant: ["tabular-nums"],
          flexShrink: 0,
        },
        traceMetaText: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          lineHeight: 16,
          fontFamily: layout?.platform === "ios" ? "Menlo" : "monospace",
        },
        pickerBody: {
          gap: 12,
          flex: 1,
          minHeight: 360,
        },
        pickerSearchInput: {
          height: 36,
          paddingHorizontal: 12,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          color: theme.colors.foreground,
          fontSize: 13,
        },
        pickerList: {
          flex: 1,
        },
        pickerOptionRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 6,
          gap: 8,
        },
        pickerOptionRowActive: {
          backgroundColor: theme.colors.surface2,
        },
        pickerOptionText: {
          fontSize: 13,
          color: theme.colors.foreground,
          flex: 1,
        },
        pickerOptionBadge: {
          fontSize: 11,
          color: theme.colors.accent ?? theme.colors.foregroundMuted,
          fontWeight: "500",
        },
        pickerEmptyText: {
          fontSize: 13,
          color: theme.colors.foregroundMuted,
          textAlign: "center",
          paddingVertical: 20,
        },
      }),
    [layout?.platform, theme],
  );

  const commitPatch = useCallback(
    (patch: Partial<AgentHarnessSettings>) => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      const combined = mergeSettingsPatches(pendingPatchRef.current, patch);
      pendingPatchRef.current = {};
      void flushPatch(combined);
    },
    [flushPatch],
  );

  const scheduleDebouncedSave = useCallback(
    (patch: Partial<AgentHarnessSettings>) => {
      pendingPatchRef.current = mergeSettingsPatches(pendingPatchRef.current, patch);
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        const buffered = pendingPatchRef.current;
        pendingPatchRef.current = {};
        void flushPatch(buffered);
      }, INPUT_SAVE_DEBOUNCE_MS);
    },
    [flushPatch],
  );

  const handleToggle = useCallback(
    (key: keyof AgentHarnessSettings) => (value: boolean) => {
      commitPatch({ [key]: value } as Partial<AgentHarnessSettings>);
    },
    [commitPatch],
  );

  const handleSelect = useCallback(
    <K extends keyof AgentHarnessSettings>(key: K) =>
      (value: AgentHarnessSettings[K]) => {
        commitPatch({ [key]: value } as Partial<AgentHarnessSettings>);
      },
    [commitPatch],
  );

  const handleRetry = useCallback(() => {
    if (typeof settings.reload === "function") {
      void settings.reload();
    }
  }, [settings]);

  const handleReset = useCallback(async () => {
    if (typeof settings.reset === "function") {
      const ok = await settings.reset();
      if (ok) return;
    }
    if (typeof settings.save === "function") {
      const revision =
        "revision" in settings && typeof settings.revision === "string" ? settings.revision : "";
      await settings.save(DEFAULT_AGENT_HARNESS_SETTINGS, revision);
    }
  }, [settings]);

  const values: AgentHarnessSettings =
    settings.status === "ready" ? settings.values : DEFAULT_AGENT_HARNESS_SETTINGS;

  const inspectedProviderMap = useMemo(
    () => buildInspectedProviderMap(inspectInfo?.availableProviders),
    [inspectInfo],
  );

  const activeHostProviderId = useMemo(
    () => resolveActiveHostProviderId(inspectInfo?.availableProviders),
    [inspectInfo],
  );

  useEffect(() => {
    if (hasManualProviderSelectionRef.current) return;
    const list = inspectInfo?.availableProviders;
    if (!Array.isArray(list) || list.length === 0) return;
    setSelectedProvider(activeHostProviderId);
  }, [activeHostProviderId, inspectInfo]);

  const providerIds = useMemo(
    () =>
      buildOrderedProviderIds(inspectInfo?.availableProviders, [
        ...DEFAULT_KNOWN_PROVIDERS,
        ...Object.keys(values.providerMappings ?? {}),
      ]),
    [inspectInfo, values.providerMappings],
  );

  const getModelsForProvider = useCallback(
    (providerId: string): string[] =>
      resolveProviderSelectableModels({
        providerId,
        inspectedProviderMap,
        bypassModels: values.bypassModels,
        configuredMappings: values.providerMappings,
      }),
    [inspectedProviderMap, values.bypassModels, values.providerMappings],
  );

  const getThinkingOptionsForModel = useCallback(
    (providerId: string, modelId: string): ReadonlyArray<{ label: string; value: string }> => {
      const norm = normalizeProviderName(providerId);
      const inspected = inspectedProviderMap.get(norm);
      const trimmedModel = modelId.trim().toLowerCase();
      if (inspected && trimmedModel) {
        const matched = inspected.modelDetails.find(
          (detail) => detail.id.trim().toLowerCase() === trimmedModel,
        );
        if (matched?.thinkingOptions && matched.thinkingOptions.length > 0) {
          return [
            { label: "Default", value: "" },
            ...matched.thinkingOptions.map((opt) => ({
              label: opt.label?.trim() || opt.id,
              value: opt.id,
            })),
          ];
        }
      }
      return THINKING_EFFORT_OPTIONS;
    },
    [inspectedProviderMap],
  );

  const specialistsList =
    values.specialists?.length > 0
      ? values.specialists
      : DEFAULT_AGENT_HARNESS_SETTINGS.specialists;
  const activeSpecialist =
    specialistsList.find((s) => s.id === selectedSpecialistId) ?? specialistsList[0] ?? null;

  useEffect(() => {
    const map = values.providerMappings?.[selectedProvider] ?? {};
    const tierIds = (values.tiers?.length ? values.tiers : BUILTIN_TIERS).map((t) => t.id);
    for (const tierId of tierIds) {
      inputRefs.current[`tier-input-${tierId}`]?.replaceText(map[tierId] ?? "");
    }
    setCustomModelOpenByTier({});
    // Sync displayed tier input values only when selectedProvider changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProvider]);

  useEffect(() => {
    inputRefs.current["spec-model-override"]?.replaceText(activeSpecialist?.modelOverride ?? "");
    // Sync displayed specialist override input only when selectedSpecialistId changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSpecialistId]);

  const updateActiveSpecialist = useCallback(
    (patch: Partial<HarnessSpecialistConfig>, debounce = false) => {
      const cur = latestSettingsRef.current;
      const currentSpecialists: AgentHarnessSettings["specialists"] =
        pendingPatchRef.current.specialists ??
        (cur?.status === "ready" ? cur.values?.specialists : undefined) ??
        specialistsList;
      const target =
        currentSpecialists.find((s) => s.id === (activeSpecialist?.id ?? selectedSpecialistId)) ??
        activeSpecialist;
      if (!target) return;
      const nextSpecialists: AgentHarnessSettings["specialists"] = [];
      for (const s of currentSpecialists) {
        nextSpecialists.push(s.id === target.id ? { ...s, ...patch } : s);
      }
      if (debounce) {
        scheduleDebouncedSave({ specialists: nextSpecialists });
      } else {
        commitPatch({ specialists: nextSpecialists });
      }
    },
    [activeSpecialist, commitPatch, scheduleDebouncedSave, selectedSpecialistId, specialistsList],
  );

  const updateProviderTierModel = useCallback(
    (providerId: string, tierId: string, modelId: string, debounce = false) => {
      const norm = normalizeProviderName(providerId);
      const cur = latestSettingsRef.current;
      const baseMappings =
        (cur?.status === "ready" ? cur.values?.providerMappings : undefined) ??
        values.providerMappings ??
        {};
      const pendingProviderMap = pendingPatchRef.current.providerMappings?.[norm];
      const trimmedModel = modelId.trim();
      const nextProviderMap = {
        ...baseMappings[norm],
        ...pendingProviderMap,
        [tierId]: trimmedModel,
        ...(tierId === "plan" ? { deep: trimmedModel } : {}),
      };
      const patch: Partial<AgentHarnessSettings> = {
        providerMappings: {
          [norm]: nextProviderMap,
        },
      };
      if (debounce) {
        scheduleDebouncedSave(patch);
      } else {
        commitPatch(patch);
      }
    },
    [commitPatch, scheduleDebouncedSave, values.providerMappings],
  );

  const updateProviderTierThinking = useCallback(
    (providerId: string, tierId: string, thinkingOptionId: string) => {
      const norm = normalizeProviderName(providerId);
      const cur = latestSettingsRef.current;
      const baseThinking =
        (cur?.status === "ready" ? cur.values?.providerThinkingMappings : undefined) ??
        values.providerThinkingMappings ??
        {};
      const pendingProviderMap = pendingPatchRef.current.providerThinkingMappings?.[norm];
      const trimmedThinking = thinkingOptionId.trim();
      const nextProviderMap = {
        ...baseThinking[norm],
        ...pendingProviderMap,
        [tierId]: trimmedThinking,
        ...(tierId === "plan" ? { deep: trimmedThinking } : {}),
      };
      commitPatch({
        providerThinkingMappings: {
          [norm]: nextProviderMap,
        },
      });
    },
    [commitPatch, values.providerThinkingMappings],
  );

  const resetSelectedProviderMappings = useCallback(() => {
    const norm = normalizeProviderName(selectedProvider);
    const defaultModels = BUILTIN_PROVIDER_MAPPINGS[norm] ?? BUILTIN_PROVIDER_MAPPINGS.claude ?? {};
    const defaultThinking =
      BUILTIN_PROVIDER_THINKING_MAPPINGS[norm] ?? BUILTIN_PROVIDER_THINKING_MAPPINGS.claude ?? {};
    setCustomModelOpenByTier({});
    for (const [tierKey, modelVal] of Object.entries(defaultModels)) {
      inputRefs.current[`tier-input-${tierKey}`]?.replaceText(modelVal);
    }
    commitPatch({
      providerMappings: {
        [norm]: { ...defaultModels },
      },
      providerThinkingMappings: {
        [norm]: { ...defaultThinking },
      },
    });
    toastRef.current.show(
      `Restored recommended tier defaults for ${formatProviderDisplayLabel(selectedProvider)}`,
      { variant: "success" },
    );
  }, [commitPatch, selectedProvider]);

  if (settings.status === "loading") {
    return (
      <View style={styles.loadingContainer}>
        <Text style={styles.loadingText}>Loading Agent Harness settings…</Text>
      </View>
    );
  }

  if (settings.status !== "ready") {
    const isInvalid = settings.status === "invalid";
    const errorMessage =
      settings.error ??
      (isInvalid ? "Settings configuration is invalid." : "Failed to load settings.");

    return (
      <View style={styles.content}>
        <SettingsSection
          title="Configuration Status"
          info={isInvalid ? "Invalid Configuration" : "Load Error"}
        >
          <SettingsCard>
            <SettingsAction
              label={isInvalid ? "Invalid Settings Schema" : "Error Loading Settings"}
              hint={errorMessage}
              actionLabel="Retry"
              disabled={settings.saving}
              onPress={handleRetry}
            />
            <SettingsAction
              label="Reset to Defaults"
              hint="Restore default Agent Harness configuration"
              actionLabel="Reset"
              disabled={settings.saving}
              onPress={handleReset}
            />
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  }

  const isSaving = Boolean(settings.saving);
  const tiers = values.tiers?.length ? values.tiers : BUILTIN_TIERS;
  const effectiveConfig = resolveEffectiveHarnessConfig(values);

  const targetProviderOptions = providerIds.map((pid) => {
    const status = inspectedProviderMap.get(pid);
    const suffix = formatProviderStatusSuffix(status);
    return {
      label: `${formatProviderDisplayLabel(pid)}${suffix}`,
      value: pid,
    };
  });

  const SUPPORTED_ROUTER_PROVIDERS = new Set(["claude", "codex", "opencode", "pi"]);
  const activeRouterProvider = (values.routerProvider ?? "").trim();
  const activeRouterModel = (values.routerModel ?? "").trim();
  // Only expose providers with dedicated local credential/endpoint resolution plus Custom Endpoint.
  const routerProviderOptions = [
    { label: "Custom Endpoint (OpenAI-Compatible)", value: "" },
    ...targetProviderOptions.filter((opt) =>
      SUPPORTED_ROUTER_PROVIDERS.has(normalizeProviderName(opt.value)),
    ),
  ];
  const buildRouterModelOptions = (
    providerId: string,
    apiModels: string[],
    currentModel: string,
    allowEmptyPlaceholder?: boolean,
  ): ReadonlyArray<{ label: string; value: string }> => {
    const providerModels = providerId ? getModelsForProvider(providerId) : [];
    const presetValues = providerId ? [] : ROUTER_MODEL_PRESET_OPTIONS.map((opt) => opt.value);
    const merged = [...new Set([...apiModels, ...providerModels, ...presetValues, currentModel])]
      .map((m) => m.trim())
      .filter(Boolean);
    const options = merged.map((m) => {
      const preset = ROUTER_MODEL_PRESET_OPTIONS.find((opt) => opt.value === m);
      return { label: preset ? preset.label : m, value: m };
    });
    if (allowEmptyPlaceholder && !currentModel) {
      return [{ label: "Select fallback model...", value: "" }, ...options];
    }
    return options;
  };
  const routerModelOptions = buildRouterModelOptions(
    activeRouterProvider,
    fetchedRouterModels,
    activeRouterModel,
  );

  const activeFallbackProvider = (values.routerFallbackProvider ?? "").trim();
  const activeFallbackModel = (values.routerFallbackModel ?? "").trim();
  const fallbackModelOptions = buildRouterModelOptions(
    activeFallbackProvider,
    fetchedFallbackModels,
    activeFallbackModel,
    true,
  );

  const renderRouterSlotFields = (slot: "primary" | "fallback") => {
    const isPrimary = slot === "primary";
    const providerValue = isPrimary ? activeRouterProvider : activeFallbackProvider;
    const modelValue = isPrimary ? activeRouterModel : activeFallbackModel;
    const hintText = isPrimary
      ? (routerModelsHint ??
        "Fast classification model (fetched from Model API and Provider catalog)")
      : (fallbackModelsHint ??
        "Classification model for 1-level fallback (fetched from Model API)");
    const isFetching = isPrimary ? isFetchingRouterModels : isFetchingFallbackModels;
    const providerField = isPrimary ? "routerProvider" : "routerFallbackProvider";
    const endpointField = isPrimary ? "routerEndpoint" : "routerFallbackEndpoint";
    const apiKeyField = isPrimary ? "routerApiKey" : "routerFallbackApiKey";
    const endpointValue = isPrimary
      ? (values.routerEndpoint ?? DEFAULT_HUB_CHAT_ENDPOINT)
      : (values.routerFallbackEndpoint ?? "");
    const apiKeyValue = isPrimary
      ? (values.routerApiKey ?? "")
      : (values.routerFallbackApiKey ?? "");

    return (
      <>
        <SettingsSelect
          label={isPrimary ? "Router Provider" : "Fallback Provider"}
          hint={
            isPrimary
              ? "Select a configured Provider (auto-resolves local credentials) or Custom Endpoint"
              : "Secondary Provider (or Custom Endpoint) used when Primary Router fails"
          }
          value={providerValue}
          options={routerProviderOptions}
          disabled={isSaving}
          onValueChange={(nextProvider) => {
            setRouterSlotState(slot, { models: [], hint: null });
            void commitPatch({ [providerField]: nextProvider });
          }}
        />
        {!providerValue ? (
          <>
            <SettingsInput
              ref={setInputRef(`${slot}-endpoint-input`)}
              key={`${slot}-endpoint-input`}
              label={isPrimary ? "Router Endpoint URL" : "Fallback Endpoint URL"}
              hint="OpenAI-compatible chat completions URL"
              initialValue={endpointValue}
              placeholder={
                isPrimary
                  ? DEFAULT_HUB_CHAT_ENDPOINT
                  : "https://api.example.com/v1/chat/completions"
              }
              disabled={isSaving}
              onChangeText={(text) => scheduleDebouncedSave({ [endpointField]: text.trim() })}
            />
            <SettingsInput
              ref={setInputRef(`${slot}-api-key-input`)}
              key={`${slot}-api-key-input`}
              label={isPrimary ? "Router API Key" : "Fallback API Key"}
              hint="Optional explicit bearer token; auto-discovers local credentials when empty"
              initialValue={apiKeyValue}
              placeholder="Auto-discovered when empty"
              secureTextEntry
              disabled={isSaving}
              onChangeText={(text) => scheduleDebouncedSave({ [apiKeyField]: text.trim() })}
            />
          </>
        ) : null}
        <SettingsAction
          label={isPrimary ? "Router Model" : "Fallback Model"}
          actionLabel={modelValue ? `Change (${modelValue})` : "Select Model"}
          hint={hintText}
          disabled={isSaving}
          onPress={() => {
            setModelPickerQuery("");
            setModelPickerSlot(slot);
          }}
        />
        <SettingsAction
          label={isPrimary ? "Model API" : "Fallback Model API"}
          actionLabel={isFetching ? "Fetching..." : "Refresh Models"}
          hint="Fetch available models from the selected Provider/Endpoint /v1/models API"
          disabled={isSaving || isFetching}
          onPress={() => void fetchModelsForRouterSlot(slot)}
        />
      </>
    );
  };

  const routerConfidenceValue = (values.routerConfidenceThreshold ?? 0.75).toFixed(2);
  const routerConfidenceOptions = ROUTER_CONFIDENCE_OPTIONS.some(
    (opt) => opt.value === routerConfidenceValue,
  )
    ? ROUTER_CONFIDENCE_OPTIONS
    : [
        ...ROUTER_CONFIDENCE_OPTIONS,
        { label: routerConfidenceValue, value: routerConfidenceValue },
      ];

  const routerTimeoutValue = String(values.routerTimeoutMs ?? 6000);
  const routerTimeoutOptions = ROUTER_TIMEOUT_OPTIONS.some(
    (opt) => opt.value === routerTimeoutValue,
  )
    ? ROUTER_TIMEOUT_OPTIONS
    : [...ROUTER_TIMEOUT_OPTIONS, { label: `${routerTimeoutValue} ms`, value: routerTimeoutValue }];

  const activeProviderModels = getModelsForProvider(selectedProvider);

  const specialistSelectOptions = specialistsList.map((s) => ({
    label: `${s.name} (${s.preferredProvider || "inherit"} · ${s.modelOverride || s.preferredTier || "standard"})`,
    value: s.id,
  }));

  const specialistProviderOptions = [
    {
      label: `Inherit (Active: ${formatProviderDisplayLabel(activeHostProviderId)})`,
      value: "",
    },
    ...targetProviderOptions,
  ];

  const tierSelectOptions = tiers.map((t) => ({
    label: `${t.name} (${t.id})`,
    value: t.id,
  }));

  const activeSpecialistProvider =
    activeSpecialist?.preferredProvider?.trim() || activeHostProviderId;
  const resolvedTierModel = activeSpecialist
    ? resolveTargetModelForTier(
        effectiveConfig,
        activeSpecialistProvider,
        activeSpecialist.preferredTier || "standard",
      )
    : "flash";
  const activeSpecialistModels = activeSpecialist
    ? getModelsForProvider(activeSpecialistProvider)
    : [];
  const modelOverrideOptions = [
    { label: `Use Tier Mapping (${resolvedTierModel})`, value: "" },
    ...activeSpecialistModels.map((m) => ({ label: m, value: m })),
    ...(activeSpecialist?.modelOverride &&
    !activeSpecialistModels.includes(activeSpecialist.modelOverride)
      ? [{ label: activeSpecialist.modelOverride, value: activeSpecialist.modelOverride }]
      : []),
  ];

  const lazySliceSet = new Set<string>(BUILTIN_LAZY_TOOL_SLICES);
  if (Array.isArray(inspectInfo?.lazyToolSlices)) {
    for (const s of inspectInfo.lazyToolSlices) {
      if (typeof s === "string" && s.trim()) {
        lazySliceSet.add(s.trim());
      }
    }
  }
  if (activeSpecialist?.lazyToolSlice?.trim()) {
    lazySliceSet.add(activeSpecialist.lazyToolSlice.trim());
  }
  const lazySliceOptions = [
    { label: "Default (None)", value: "" },
    ...Array.from(lazySliceSet)
      .sort()
      .map((s) => ({
        label: s === "codex.yaml" ? "codex.yaml (legacy)" : s,
        value: s,
      })),
  ];

  const debugTraceEnabled = debugStatus ? debugStatus.enabled : Boolean(values.debugLogs);
  const resolvedLogPath = debugStatus?.logFilePath || "Resolving daemon log path...";
  const totalTraceLines = debugStatus?.totalLines ?? 0;
  const formattedTraceSize = formatByteSize(debugStatus?.fileSizeBytes ?? 0);
  const debugRotatedExists = Boolean(debugStatus?.rotatedExists);
  const debugEntries = debugStatus?.entries ?? [];
  const traceStatusHint = resolveTraceStatusHint({
    debugStatus,
    debugStatusError,
    isLoadingDebugStatus,
    totalTraceLines,
    formattedTraceSize,
    debugRotatedExists,
  });
  const recentEntriesHint = resolveRecentEntriesHint(debugEntries.length, debugTraceEnabled);
  const seenTraceKeys = new Map<string, number>();
  const hasTraceData = Boolean(
    debugStatus &&
    (debugStatus.totalLines > 0 ||
      debugStatus.fileSizeBytes > 0 ||
      debugStatus.rotatedExists ||
      debugStatus.entries.length > 0),
  );

  const availableProvidersSummary = formatAvailableProvidersSummary(
    inspectInfo?.availableProviders,
  );
  const lazySliceHint = resolveLazySliceHint(activeSpecialist?.lazyToolSlice);
  const repoOverrideLabel = formatRepoOverrideLabel(inspectInfo);
  const workspaceAgentTeamLabel = formatWorkspaceAgentTeamLabel(inspectInfo);

  return (
    <View style={styles.content}>
      <SettingsSection title="Core Orchestration">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Agent Harness"
            hint="Dynamic domain role routing and tier lifecycle management"
            value={values.enabled}
            disabled={isSaving}
            onValueChange={handleToggle("enabled")}
          />
          <SettingsSwitch
            label="Override Default Model Only"
            hint="Only optimize model tiers when the user has not locked a specific model"
            value={values.overrideIfDefaultOnly}
            disabled={isSaving}
            onValueChange={handleToggle("overrideIfDefaultOnly")}
          />
          <SettingsSwitch
            label="Honor Specialist Provider"
            hint="Use each specialist's configured Preferred Provider during handoff"
            value={values.honorSpecialistPreferredProvider}
            disabled={isSaving}
            onValueChange={handleToggle("honorSpecialistPreferredProvider")}
          />
          <SettingsSwitch
            label="Enable Repo-level Overrides"
            hint="Allow loading .paseo/agent-harness.json from workspace root"
            value={values.enableRepoConfigOverride}
            disabled={isSaving}
            onValueChange={handleToggle("enableRepoConfigOverride")}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Provider Tier Mappings & Bypass">
        <SettingsCard>
          <SettingsSelect
            label="Target Provider"
            hint="Select a provider to configure Fast, Standard, Plan, Review, and Max models"
            value={selectedProvider}
            options={targetProviderOptions}
            disabled={isSaving}
            onValueChange={(pid) => {
              hasManualProviderSelectionRef.current = true;
              setSelectedProvider(pid);
            }}
          />
          {tiers.map((tier) => {
            const currentValue = values.providerMappings?.[selectedProvider]?.[tier.id] ?? "";
            const currentThinking =
              values.providerThinkingMappings?.[selectedProvider]?.[tier.id] ?? "";
            const tierKey = `${selectedProvider}:${tier.id}`;
            const isKnownModel = !currentValue || activeProviderModels.includes(currentValue);
            const isCustomOpen = Boolean(customModelOpenByTier[tierKey]) || !isKnownModel;
            const selectValue = isCustomOpen ? CUSTOM_MODEL_OPTION_VALUE : currentValue;
            const presetOptions = [
              {
                label: tier.id === "max" ? "Inherit Plan (Fallback)" : "Unset / Default",
                value: "",
              },
              ...activeProviderModels.map((m) => ({ label: m, value: m })),
              { label: "Custom Model ID...", value: CUSTOM_MODEL_OPTION_VALUE },
            ];
            const modelForThinking =
              currentValue || resolveTargetModelForTier(effectiveConfig, selectedProvider, tier.id);
            const baseThinkingOptions = getThinkingOptionsForModel(
              selectedProvider,
              modelForThinking,
            );
            const thinkingOptions =
              currentThinking && !baseThinkingOptions.some((opt) => opt.value === currentThinking)
                ? [...baseThinkingOptions, { label: currentThinking, value: currentThinking }]
                : baseThinkingOptions;

            return (
              <React.Fragment key={tierKey}>
                <SettingsSelect
                  label={`${tier.name} Model`}
                  hint={TIER_BUDGET_HINTS[tier.id] ?? tier.description ?? `Tier: ${tier.id}`}
                  value={selectValue}
                  options={presetOptions}
                  disabled={isSaving}
                  onValueChange={(nextModel) => {
                    if (nextModel === CUSTOM_MODEL_OPTION_VALUE) {
                      setCustomModelOpenByTier((prev) => ({ ...prev, [tierKey]: true }));
                      return;
                    }
                    setCustomModelOpenByTier((prev) => ({ ...prev, [tierKey]: false }));
                    inputRefs.current[`tier-input-${tier.id}`]?.replaceText(nextModel);
                    updateProviderTierModel(selectedProvider, tier.id, nextModel, false);
                  }}
                />
                {isCustomOpen ? (
                  <SettingsInput
                    ref={setInputRef(`tier-input-${tier.id}`)}
                    key={`tier-input-${selectedProvider}-${tier.id}`}
                    label={`${tier.name} Custom Model ID`}
                    hint={`Custom model identifier for ${selectedProvider} (${tier.id})`}
                    initialValue={currentValue}
                    placeholder={tier.id}
                    onChangeText={(text) =>
                      updateProviderTierModel(selectedProvider, tier.id, text, true)
                    }
                  />
                ) : null}
                <SettingsSelect
                  label={`${tier.name} Thinking`}
                  hint={`Reasoning effort for ${tier.name} tier`}
                  value={currentThinking}
                  options={thinkingOptions}
                  disabled={isSaving}
                  onValueChange={(nextThinking) =>
                    updateProviderTierThinking(selectedProvider, tier.id, nextThinking)
                  }
                />
              </React.Fragment>
            );
          })}
          <SettingsAction
            label="Reset Provider Mappings"
            hint={`Restore recommended tier defaults for ${formatProviderDisplayLabel(selectedProvider)}`}
            actionLabel="Reset defaults"
            disabled={isSaving}
            onPress={resetSelectedProviderMappings}
          />
          <SettingsInput
            ref={setInputRef("bypass-models-input")}
            key="bypass-models-input"
            label="Bypass Model Patterns"
            hint="Comma-separated model regexes excluded from Harness (e.g. ^gemini-pro-orchestrator)"
            initialValue={(values.bypassModels ?? []).join(", ")}
            placeholder="^gemini-pro-orchestrator"
            onChangeText={(text) => scheduleDebouncedSave({ bypassModels: parseCommaList(text) })}
          />
          <SettingsInput
            ref={setInputRef("bypass-providers-input")}
            key="bypass-providers-input"
            label="Bypass Providers"
            hint="Comma-separated provider IDs excluded entirely from Harness routing"
            initialValue={(values.bypassProviders ?? []).join(", ")}
            placeholder="Optional provider IDs"
            onChangeText={(text) =>
              scheduleDebouncedSave({ bypassProviders: parseCommaList(text) })
            }
          />
        </SettingsCard>
      </SettingsSection>

      {activeSpecialist ? (
        <SettingsSection title="Specialist Roles Matrix">
          <SettingsCard>
            <SettingsSelect
              label="Active Specialist"
              hint="Choose a specialist role to customize its Agent, tier, model, and tool slice"
              value={activeSpecialist.id}
              options={specialistSelectOptions}
              disabled={isSaving}
              onValueChange={(id) => setSelectedSpecialistId(id)}
            />
            <SettingsSwitch
              label="Enable Specialist"
              hint={activeSpecialist.description || `Enable routing for ${activeSpecialist.id}`}
              value={activeSpecialist.enabled}
              disabled={isSaving}
              onValueChange={(enabled) => updateActiveSpecialist({ enabled })}
            />
            <SettingsSelect
              label="Preferred Provider"
              hint="Target coding agent when spawning or handing off to this specialist"
              value={activeSpecialist.preferredProvider ?? ""}
              options={specialistProviderOptions}
              disabled={isSaving}
              onValueChange={(preferredProvider) => {
                const resolvedTarget = preferredProvider.trim() || activeHostProviderId;
                const targetHostEntry = inspectedProviderMap.get(
                  normalizeProviderName(resolvedTarget),
                )?.hostRuntimeInfo;
                const pendingOverride = pendingPatchRef.current.specialists?.find(
                  (s) => s.id === activeSpecialist.id,
                )?.modelOverride;
                const existingOverride = (
                  pendingOverride ??
                  activeSpecialist.modelOverride ??
                  ""
                ).trim();
                const shouldClearOverride =
                  Boolean(existingOverride) &&
                  !isModelCompatibleWithProvider(resolvedTarget, existingOverride, targetHostEntry);
                if (shouldClearOverride) {
                  inputRefs.current["spec-model-override"]?.replaceText("");
                }
                updateActiveSpecialist(
                  {
                    preferredProvider,
                    ...(shouldClearOverride ? { modelOverride: "" } : {}),
                  },
                  false,
                );
              }}
            />
            <SettingsSelect
              label="Preferred Tier"
              hint="Default capability tier mapped to the target provider's model"
              value={activeSpecialist.preferredTier ?? "standard"}
              options={tierSelectOptions}
              disabled={isSaving}
              onValueChange={(preferredTier) => updateActiveSpecialist({ preferredTier })}
            />
            <SettingsSelect
              label="Model Override Preset"
              hint="Pin a specific model ID or use the provider's tier mapping"
              value={activeSpecialist.modelOverride ?? ""}
              options={modelOverrideOptions}
              disabled={isSaving}
              onValueChange={(modelOverride) => {
                inputRefs.current["spec-model-override"]?.replaceText(modelOverride);
                updateActiveSpecialist({ modelOverride }, false);
              }}
            />
            <SettingsInput
              ref={setInputRef("spec-model-override")}
              key={`spec-model-override-${activeSpecialist.id}`}
              label="Model Override ID"
              hint="Leave empty to follow Preferred Tier mapping"
              initialValue={activeSpecialist.modelOverride ?? ""}
              placeholder={resolvedTierModel}
              onChangeText={(modelOverride) =>
                updateActiveSpecialist({ modelOverride: modelOverride.trim() }, true)
              }
            />
            <SettingsSwitch
              label="Lock Tier on Role Label"
              hint="Keep assigned tier locked across turns when invoked via role label"
              value={Boolean(activeSpecialist.lockTierOnLabel)}
              disabled={isSaving}
              onValueChange={(lockTierOnLabel) => updateActiveSpecialist({ lockTierOnLabel })}
            />
            <SettingsSwitch
              label="Show in Handoff Popover"
              hint="Display this specialist in the Composer Harness handoff menu"
              value={activeSpecialist.handoffEnabled}
              disabled={isSaving}
              onValueChange={(handoffEnabled) => updateActiveSpecialist({ handoffEnabled })}
            />
            <SettingsSelect
              label="Lazy-Tool Slice"
              hint={lazySliceHint}
              value={activeSpecialist.lazyToolSlice ?? ""}
              options={lazySliceOptions}
              disabled={isSaving}
              onValueChange={(lazyToolSlice) => updateActiveSpecialist({ lazyToolSlice })}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title="Phase Lifecycle & Gates">
        <SettingsCard>
          <SettingsSelect
            label="Global Review Gate Mode"
            hint="Default review enforcement across workspaces (.paseo/agent-harness.json or .agents/agent-team.json overrides this)"
            value={values.reviewGateMode ?? "risk-based"}
            options={GLOBAL_REVIEW_GATE_OPTIONS}
            disabled={isSaving}
            onValueChange={(v) =>
              handleSelect("reviewGateMode")(normalizeReviewGateMode(v) ?? "risk-based")
            }
          />
          <SettingsSwitch
            label="Phase Lifecycle State Machine"
            hint="Track turns and detect transitions between design, execution, and review"
            value={values.phaseLifecycleEnabled}
            disabled={isSaving}
            onValueChange={handleToggle("phaseLifecycleEnabled")}
          />
          <SettingsSwitch
            label="Enforce Native Plan Mode"
            hint="Lock provider plan mode during design phase for Claude and OpenCode"
            value={values.enforceNativePlanMode}
            disabled={isSaving}
            onValueChange={handleToggle("enforceNativePlanMode")}
          />
          <SettingsSwitch
            label="Auto Step Down Plan to Standard"
            hint="Automatically step down from Plan phase to Standard when modification tools or execution intents occur"
            value={values.autoDowngradePlanOnExec}
            disabled={isSaving}
            onValueChange={handleToggle("autoDowngradePlanOnExec")}
          />
          <SettingsSwitch
            label="Emit Timeline Transitions"
            hint="Render transition milestone cards in the agent chat timeline"
            value={values.emitTimelineTransitions}
            disabled={isSaving}
            onValueChange={handleToggle("emitTimelineTransitions")}
          />
          <SettingsSelect
            label="Plan Turn Soft Limit"
            hint="Turn count before suggesting handoff to execution specialist"
            value={String(values.planTurnSoftLimit)}
            options={[
              { label: "2 Turns", value: "2" },
              { label: "3 Turns (Default)", value: "3" },
              { label: "5 Turns", value: "5" },
              { label: "10 Turns", value: "10" },
            ]}
            disabled={isSaving}
            onValueChange={(v) => handleSelect("planTurnSoftLimit")(Number(v))}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Semantic Intent Router">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Semantic Intent Router"
            hint="Classify ambiguous natural-language prompts via selected Provider or HTTP endpoint"
            value={values.routerEnabled}
            disabled={isSaving}
            onValueChange={handleToggle("routerEnabled")}
          />
          {renderRouterSlotFields("primary")}
          <SettingsSelect
            label="Confidence Threshold"
            hint="Minimum confidence required before overriding default role and tier"
            value={routerConfidenceValue}
            options={routerConfidenceOptions}
            disabled={isSaving}
            onValueChange={(v) => handleSelect("routerConfidenceThreshold")(Number(v))}
          />
          <SettingsSelect
            label="Router Timeout"
            hint="Maximum HTTP wait time before falling back"
            value={routerTimeoutValue}
            options={routerTimeoutOptions}
            disabled={isSaving}
            onValueChange={(v) => handleSelect("routerTimeoutMs")(Number(v))}
          />
          <SettingsSwitch
            label="Enable 1-Level Fallback"
            hint="Retry classification once via a secondary Provider/Model when primary fails or hits 429"
            value={Boolean(values.routerFallbackEnabled)}
            disabled={isSaving}
            onValueChange={(enabled) => {
              void commitPatch({
                routerFallbackEnabled: enabled,
                ...(enabled && !(values.routerFallbackModel ?? "").trim()
                  ? { routerFallbackModel: "gemini-lite" }
                  : {}),
              });
            }}
          />
          {values.routerFallbackEnabled ? renderRouterSlotFields("fallback") : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Profile Synchronization & Environment">
        <SettingsCard>
          <SettingsSwitch
            label="Auto-Sync Disk Profiles"
            hint="Automatically write specialist profiles to ~/.agents/profiles/*.json on save"
            value={values.autoSyncDiskProfiles}
            disabled={isSaving}
            onValueChange={handleToggle("autoSyncDiskProfiles")}
          />
          <SettingsSwitch
            label="Auto-Sync Paseo Agent Profiles"
            hint="Synchronize enabled specialists to Paseo native agentProfiles selector"
            value={values.autoSyncDaemonAgentProfiles}
            disabled={isSaving}
            onValueChange={handleToggle("autoSyncDaemonAgentProfiles")}
          />
          <SettingsAction
            label="Import Profiles from Disk"
            hint={`Scan ${values.profilesDir} and merge custom profiles`}
            actionLabel="Import"
            disabled={isSyncing}
            onPress={() => handleSync("import_from_disk")}
          />
          <SettingsAction
            label="Export Profiles to Disk"
            hint={`Write all specialists to ${values.profilesDir}`}
            actionLabel="Export"
            disabled={isSyncing}
            onPress={() => handleSync("export_to_disk")}
          />
          <SettingsAction
            label="Sync Daemon Agent Profiles"
            hint="Update Paseo native agentProfiles from active specialists"
            actionLabel="Sync Profiles"
            disabled={isSyncing}
            onPress={() => handleSync("sync_daemon_profiles")}
          />
        </SettingsCard>
        <SettingsCard>
          <SettingsSelect
            label="Workspace"
            hint={
              workspaceOptions.length > 0
                ? "Select a workspace to inspect status and edit its agent team"
                : "No registered workspaces available on this host"
            }
            value={selectedWorkspaceId}
            options={
              workspaceOptions.length > 0
                ? workspaceOptions.map(({ label, value }) => ({ label, value }))
                : [{ label: "No workspace selected", value: "" }]
            }
            disabled={workspaceOptions.length === 0}
            onValueChange={(nextId) => setSelectedWorkspaceId(nextId)}
          />
          <SettingsAction
            label="Workspace Agent Team"
            hint="Edit roles, native targets, safety guards, and role bindings for this workspace"
            actionLabel="Open workspace team editor"
            disabled={!selectedWorkspaceId || !onOpenWorkspaceTeam}
            onPress={() => {
              if (selectedWorkspaceId && onOpenWorkspaceTeam) {
                try {
                  onOpenWorkspaceTeam(selectedWorkspaceId);
                } catch (err) {
                  toast.error(
                    `Unable to open workspace team editor: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              }
            }}
          />
        </SettingsCard>
        {inspectInfo ? (
          <SettingsCard>
            <Text style={styles.infoText}>
              Host Environment Status:{"\n"}• Available Providers: {availableProvidersSummary}
              {"\n"}• Disk Profiles Found: {inspectInfo.diskProfiles?.length ?? 0}
              {"\n"}• Lazy-Tool Slices Found: {inspectInfo.lazyToolSlices?.length ?? 0}
              {"\n"}• Workspace Repo Override: {repoOverrideLabel}
              {"\n"}• Workspace Agent Team: {workspaceAgentTeamLabel}
            </Text>
          </SettingsCard>
        ) : null}
      </SettingsSection>

      <SettingsSection title="Debug Trace & Diagnostics">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Debug Trace"
            hint="Record redacted routing, permission, and turn events to debug-trace.jsonl"
            value={debugTraceEnabled}
            disabled={isDebugToggling || isSaving || !settingsReady}
            onValueChange={(next) => void handleToggleDebugTrace(next)}
          />
          <SettingsRow label="Log File Path" hint={resolvedLogPath} />
          <SettingsRow label="Trace Status" hint={traceStatusHint}>
            <Text
              style={[
                styles.traceStatusBadge,
                debugTraceEnabled ? styles.traceStatusActive : styles.traceStatusIdle,
              ]}
              numberOfLines={1}
            >
              {debugTraceEnabled ? "Active" : "Off"}
            </Text>
          </SettingsRow>
          <SettingsAction
            label="Refresh Logs"
            hint="Reload debug trace status and recent entries"
            actionLabel={isLoadingDebugStatus ? "Refreshing..." : "Refresh Logs"}
            disabled={isLoadingDebugStatus || isClearingDebugLogs}
            onPress={() => void refreshDebugStatus({ showErrorToast: true })}
          />
          <SettingsAction
            label="Clear Trace"
            hint={
              hasTraceData
                ? "Delete active and rotated debug trace files"
                : "No debug trace files to clear"
            }
            actionLabel={isClearingDebugLogs ? "Clearing..." : "Clear Trace"}
            disabled={isClearingDebugLogs || isLoadingDebugStatus || !hasTraceData}
            onPress={() => void handleClearDebugTrace()}
          />
        </SettingsCard>

        <SettingsCard>
          <SettingsRow label="Recent Trace Entries" hint={recentEntriesHint} />
          {debugEntries.map((entry) => {
            const entryKey = buildTraceEntryKey(entry, seenTraceKeys);
            const metaSummary = formatTraceEntryMeta(entry);
            const levelStyle = resolveTraceLevelBadgeStyle(entry.level, styles);
            return (
              <View key={entryKey} style={styles.traceEntryRow}>
                <View style={styles.traceEntryHeader}>
                  <View style={styles.traceEntryEventGroup}>
                    <Text style={[styles.traceLevelBadge, levelStyle]} numberOfLines={1}>
                      {entry.level}
                    </Text>
                    <Text style={styles.traceEventText} numberOfLines={1}>
                      {entry.event}
                    </Text>
                  </View>
                  <Text style={styles.traceTimestamp} numberOfLines={1}>
                    {formatTraceTimestamp(entry.ts)}
                  </Text>
                </View>
                {metaSummary ? (
                  <Text style={styles.traceMetaText} numberOfLines={2}>
                    {metaSummary}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </SettingsCard>
      </SettingsSection>

      <Modal
        open={modelPickerSlot !== null}
        title={modelPickerSlot === "fallback" ? "Select Fallback Model" : "Select Router Model"}
        onOpenChange={(open) => {
          if (!open) {
            setModelPickerSlot(null);
            setModelPickerQuery("");
          }
        }}
      >
        <Modal.Content scrollable={false}>
          {(() => {
            const slot = modelPickerSlot ?? "primary";
            const isPrimary = slot === "primary";
            const currentModel = isPrimary ? activeRouterModel : activeFallbackModel;
            const rawOptions = isPrimary ? routerModelOptions : fallbackModelOptions;
            const nonEmptyOptions = rawOptions.filter((opt) => Boolean(opt.value));
            const isLightClassifierModel = (id: string): boolean =>
              /(?:^|[-_/:])(lite|mini|nano|flash|haiku|3b|4b|7b|8b)(?:$|[-_/:.])/i.test(id);
            const sortedOptions = [...nonEmptyOptions].sort((a, b) => {
              const aActive = a.value === currentModel ? 0 : 1;
              const bActive = b.value === currentModel ? 0 : 1;
              if (aActive !== bActive) return aActive - bActive;
              const aRec = isLightClassifierModel(a.value) ? 0 : 1;
              const bRec = isLightClassifierModel(b.value) ? 0 : 1;
              if (aRec !== bRec) return aRec - bRec;
              return a.value.localeCompare(b.value);
            });
            const trimmedQuery = modelPickerQuery.trim();
            const lowerQuery = trimmedQuery.toLowerCase();
            const filtered = lowerQuery
              ? sortedOptions.filter(
                  (opt) =>
                    opt.value.toLowerCase().includes(lowerQuery) ||
                    opt.label.toLowerCase().includes(lowerQuery),
                )
              : sortedOptions;
            const hasExactMatch = trimmedQuery
              ? sortedOptions.some((opt) => opt.value.toLowerCase() === lowerQuery)
              : true;
            const pickerItems =
              trimmedQuery && !hasExactMatch
                ? [
                    { label: `Use custom: ${trimmedQuery}`, value: trimmedQuery, isCustom: true },
                    ...filtered,
                  ]
                : filtered;
            const modelField = isPrimary ? "routerModel" : "routerFallbackModel";

            const renderPickerEmpty = () => (
              <Text style={styles.pickerEmptyText}>
                No matching models. Type a custom model ID above.
              </Text>
            );

            return (
              <View style={styles.pickerBody}>
                <TextInput
                  style={styles.pickerSearchInput}
                  value={modelPickerQuery}
                  onChangeText={setModelPickerQuery}
                  placeholder="Search model ID (e.g. lite, mini, haiku) or type custom ID..."
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <FlatList
                  style={styles.pickerList}
                  data={pickerItems}
                  keyExtractor={(item) => `${item.value}:${"isCustom" in item ? "custom" : "list"}`}
                  keyboardShouldPersistTaps="handled"
                  ListEmptyComponent={renderPickerEmpty}
                  renderItem={({ item }) => {
                    const selected = item.value === currentModel;
                    const recommended = !("isCustom" in item) && isLightClassifierModel(item.value);
                    let badgeText: string | null = null;
                    if (selected) {
                      badgeText = "Active";
                    } else if (recommended) {
                      badgeText = "Recommended";
                    }
                    return (
                      <Pressable
                        style={[
                          styles.pickerOptionRow,
                          selected ? styles.pickerOptionRowActive : null,
                        ]}
                        onPress={() => {
                          void commitPatch({ [modelField]: item.value });
                          setModelPickerSlot(null);
                          setModelPickerQuery("");
                        }}
                      >
                        <Text style={styles.pickerOptionText} numberOfLines={1}>
                          {item.label}
                        </Text>
                        {badgeText ? (
                          <Text style={styles.pickerOptionBadge}>{badgeText}</Text>
                        ) : null}
                      </Pressable>
                    );
                  }}
                />
              </View>
            );
          })()}
        </Modal.Content>
      </Modal>
    </View>
  );
}
