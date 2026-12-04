import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  hasHandoffEnvelope,
  inspectPromptDomainSignals,
  sanitizePromptForRouting,
} from "../shared/intent-detector.js";
import { canonicalizeProviderName } from "../shared/config-resolver.js";
import { DEFAULT_HUB_CHAT_ENDPOINT } from "../shared/presets.js";
import type {
  DomainRole,
  EffectiveHarnessConfig,
  HarnessPhase,
  MatrixTier,
} from "../shared/types.js";
import type { HarnessDebugLogInput } from "./debug-logger.js";
import { resolveWorkspaceRepoRoots } from "./agent-team-loader.js";
import { detectRepoFingerprint, type RepoFingerprint } from "./repo-fingerprint.js";

export { DEFAULT_HUB_CHAT_ENDPOINT };
export const DEFAULT_ROUTER_MODEL = "gemini-lite";
const DEFAULT_ROUTER_TIMEOUT_MS = 6000;
const DEFAULT_ROUTER_MAX_TOKENS = 1024;
const DEFAULT_ROUTER_EFFORT = "low";
const MIN_ROUTER_TIMEOUT_MS = 500;
const MIN_COMPAT_RETRY_MS = 50;
const MAX_ROUTER_TIMEOUT_MS = 15000;
const MAX_ROUTED_PROMPT_CHARS = 1800;
const LONG_PROMPT_NO_FAST_THRESHOLD = 600;
const DEFAULT_CACHE_SIZE = 128;

export interface SemanticRouterInput {
  prompt: string;
  title?: string | null;
  cwd?: string | null;
  config: EffectiveHarnessConfig;
  candidateRoles?: string[];
}

export interface SemanticRouterDecision {
  role: DomainRole;
  tier: MatrixTier;
  phase: HarnessPhase;
  confidence: number;
  reason: string;
  matchedRule: string;
  cached: boolean;
  latencyMs: number;
  routerModel: string;
  routerEndpoint: string;
}

export interface RouterKeyCandidate {
  source: string;
  key: string;
}

export interface AgentIntentRouterOptions {
  fetchImpl?: typeof fetch;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  maxCacheSize?: number;
  onDebugLog?: (msg: string) => void;
  onRecordTrace?: (entry: HarnessDebugLogInput) => void;
}

interface CachedCredentialFile {
  mtimeMs: number;
  record: Record<string, unknown> | null;
}

const credentialFileCache = new Map<string, CachedCredentialFile>();

const ROUTER_SYSTEM_PROMPT = [
  "You are a fast semantic router for an agent orchestration system.",
  "Select the best specialist role, reasoning tier, and phase for the user task.",
  "Output ONLY a single valid JSON object with keys: role, tier, phase, confidence, reason.",
  "Do not output markdown, code fences, or explanatory prose.",
].join(" ");

export interface ResolvedRouterTarget {
  provider: string;
  endpointUrl: string;
  protocol: "openai" | "anthropic";
  candidates: RouterKeyCandidate[];
}

export interface FetchRouterModelsResult {
  ok: boolean;
  models: string[];
  source: string;
  resolvedEndpoint?: string;
  error?: string;
}

function readJsonFileRecord(filePath: string): Record<string, unknown> | null {
  try {
    const stat = fs.statSync(filePath);
    const cached = credentialFileCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.record;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const record =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    credentialFileCache.set(filePath, { mtimeMs: stat.mtimeMs, record });
    return record;
  } catch {
    credentialFileCache.set(filePath, { mtimeMs: -1, record: null });
    return null;
  }
}

function resolveCodexBaseUrl(homeDir: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8");
    const match = raw.match(/^\s*base_url\s*=\s*["']([^"']+)["']/m);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

export function resolveModelsEndpointUrl(chatEndpointUrl: string): string {
  try {
    const parsed = new URL(chatEndpointUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return DEFAULT_HUB_CHAT_ENDPOINT.replace(/\/chat\/completions$/i, "/models");
    }
    const norm = parsed.pathname.replace(/\/+$/, "");
    if (/\/chat\/completions$/i.test(norm)) {
      parsed.pathname = norm.replace(/\/chat\/completions$/i, "/models");
      return parsed.toString();
    }
    if (/\/messages$/i.test(norm)) {
      parsed.pathname = norm.replace(/\/messages$/i, "/models");
      return parsed.toString();
    }
    if (/\/v1(?:beta\/openai)?$/i.test(norm)) {
      parsed.pathname = `${norm}/models`;
      return parsed.toString();
    }
    parsed.pathname = !norm || norm === "/" ? "/v1/models" : `${norm}/v1/models`;
    return parsed.toString();
  } catch {
    return DEFAULT_HUB_CHAT_ENDPOINT.replace(/\/chat\/completions$/i, "/models");
  }
}

function buildAnthropicAuthHeaders(candidate: RouterKeyCandidate): Record<string, string> {
  const headers: Record<string, string> = {
    "anthropic-version": "2023-06-01",
  };
  if (candidate.source.includes("API_KEY") || candidate.key.startsWith("sk-ant-")) {
    headers["x-api-key"] = candidate.key;
  } else {
    headers.Authorization = `Bearer ${candidate.key}`;
  }
  return headers;
}

export function resolveProviderRouterTarget(options: {
  provider?: string | null;
  explicitEndpoint?: string | null;
  explicitApiKey?: string | null;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}): ResolvedRouterTarget {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const rawProvider = (options.provider ?? "").trim().toLowerCase();
  const canonical = rawProvider ? canonicalizeProviderName(rawProvider) : "";
  const normProvider = canonical === "custom" ? "" : canonical;

  // Named providers must NEVER fall back to another provider's API keys or custom mode's
  // leftover routerEndpoint; only custom mode uses explicitEndpoint and cross-client keys.
  const filterForProvider = (allowedSources: string[]): RouterKeyCandidate[] =>
    discoverCandidateRouterKeys({
      config: { routerApiKey: "" },
      homeDir,
      env,
      allowedSourcePrefixes: allowedSources,
    });

  if (normProvider === "claude") {
    const claudeObj = readJsonFileRecord(path.join(homeDir, ".claude", "settings.json"));
    const claudeEnv = (claudeObj?.env as Record<string, unknown> | undefined) ?? {};
    const rawTarget =
      (typeof claudeEnv.ANTHROPIC_BASE_URL === "string" && claudeEnv.ANTHROPIC_BASE_URL.trim()) ||
      env.ANTHROPIC_BASE_URL?.trim() ||
      "https://api.anthropic.com";
    const claudeCandidates = filterForProvider(["file:claude", "env.ANTHROPIC_"]);
    const isOpenAiCompat =
      /\/chat\/completions$/i.test(rawTarget) || /\/v1beta\/openai/i.test(rawTarget);
    if (isOpenAiCompat) {
      return {
        provider: "claude",
        endpointUrl: resolveRouterEndpointUrl(rawTarget),
        protocol: "openai",
        candidates: claudeCandidates,
      };
    }
    let endpointUrl = "https://api.anthropic.com/v1/messages";
    try {
      const u = new URL(rawTarget.replace(/\/+$/, ""));
      if (u.protocol === "http:" || u.protocol === "https:") {
        const p = u.pathname.replace(/\/+$/, "");
        if (!p || p === "/") {
          u.pathname = "/v1/messages";
        } else if (/\/messages$/i.test(p)) {
          u.pathname = p;
        } else if (/\/v1$/i.test(p)) {
          u.pathname = `${p}/messages`;
        } else {
          u.pathname = `${p}/v1/messages`;
        }
        endpointUrl = u.toString();
      }
    } catch {
      endpointUrl = "https://api.anthropic.com/v1/messages";
    }
    return {
      provider: "claude",
      endpointUrl,
      protocol: "anthropic",
      candidates: claudeCandidates,
    };
  }

  if (normProvider === "codex") {
    const base = resolveCodexBaseUrl(homeDir) || "https://api.openai.com/v1";
    return {
      provider: "codex",
      endpointUrl: resolveRouterEndpointUrl(base),
      protocol: "openai",
      candidates: filterForProvider(["file:codex", "env.OPENAI_API_KEY"]),
    };
  }

  if (normProvider === "opencode") {
    const oc = readJsonFileRecord(path.join(homeDir, ".config", "opencode", "opencode.json"));
    const providerObj = oc?.provider as Record<string, unknown> | undefined;
    const customObj = providerObj?.custom as Record<string, unknown> | undefined;
    const opts = customObj?.options as Record<string, unknown> | undefined;
    const base =
      (typeof opts?.baseURL === "string" ? opts.baseURL.trim() : "") || DEFAULT_HUB_CHAT_ENDPOINT;
    return {
      provider: "opencode",
      endpointUrl: resolveRouterEndpointUrl(base),
      protocol: "openai",
      candidates: filterForProvider(["file:opencode"]),
    };
  }

  if (normProvider === "pi") {
    const piObj = readJsonFileRecord(path.join(homeDir, ".pi", "agent", "models.json"));
    const providersObj = piObj?.providers as Record<string, unknown> | undefined;
    const headroom = providersObj?.headroom as Record<string, unknown> | undefined;
    const base =
      (typeof headroom?.baseUrl === "string" ? headroom.baseUrl.trim() : "") ||
      DEFAULT_HUB_CHAT_ENDPOINT;
    return {
      provider: "pi",
      endpointUrl: resolveRouterEndpointUrl(base),
      protocol: "openai",
      candidates: filterForProvider(["file:pi"]),
    };
  }

  if (normProvider) {
    return {
      provider: normProvider,
      endpointUrl: DEFAULT_HUB_CHAT_ENDPOINT,
      protocol: "openai",
      candidates: [],
    };
  }

  const allCandidates = discoverCandidateRouterKeys({
    config: { routerApiKey: options.explicitApiKey ?? "" },
    homeDir,
    env,
  });

  return {
    provider: "custom",
    endpointUrl: resolveRouterEndpointUrl(options.explicitEndpoint),
    protocol: "openai",
    candidates: allCandidates,
  };
}

export function resolveRouterEndpointUrl(raw?: string | null): string {
  const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  if (!trimmed) {
    return DEFAULT_HUB_CHAT_ENDPOINT;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return DEFAULT_HUB_CHAT_ENDPOINT;
    }
    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    if (!normalizedPath || normalizedPath === "/") {
      parsed.pathname = "/v1/chat/completions";
      return parsed.toString();
    }
    if (/\/v1(?:beta\/openai)?$/i.test(normalizedPath)) {
      parsed.pathname = `${normalizedPath}/chat/completions`;
      return parsed.toString();
    }
    return parsed.toString();
  } catch {
    return DEFAULT_HUB_CHAT_ENDPOINT;
  }
}

function readCachedJsonKey(
  filePath: string,
  extractor: (parsed: Record<string, unknown>) => unknown,
): string | null {
  const record = readJsonFileRecord(filePath);
  if (!record) return null;
  return normalizeCandidateKey(extractor(record));
}

function normalizeCandidateKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "***") return null;
  return trimmed;
}

export function clearCredentialFileCache(): void {
  credentialFileCache.clear();
}

export function discoverCandidateRouterKeys(options: {
  config?: Pick<EffectiveHarnessConfig, "routerApiKey">;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  allowedSourcePrefixes?: string[];
}): RouterKeyCandidate[] {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const rawCandidates: Array<{ source: string; key: string | null }> = [
    {
      source: "config.routerApiKey",
      key: normalizeCandidateKey(options.config?.routerApiKey),
    },
    {
      source: "env.HARNESS_ROUTER_API_KEY",
      key: normalizeCandidateKey(env.HARNESS_ROUTER_API_KEY),
    },
    {
      source: "env.HARNESS_LLM_API_KEY",
      key: normalizeCandidateKey(env.HARNESS_LLM_API_KEY),
    },
    {
      source: "file:claude",
      key: readCachedJsonKey(path.join(homeDir, ".claude", "settings.json"), (obj) => {
        const envObj = obj.env as Record<string, unknown> | undefined;
        return envObj?.ANTHROPIC_AUTH_TOKEN;
      }),
    },
    {
      source: "file:claude:API_KEY",
      key: readCachedJsonKey(path.join(homeDir, ".claude", "settings.json"), (obj) => {
        const envObj = obj.env as Record<string, unknown> | undefined;
        return envObj?.ANTHROPIC_API_KEY;
      }),
    },
    {
      source: "env.ANTHROPIC_AUTH_TOKEN",
      key: normalizeCandidateKey(env.ANTHROPIC_AUTH_TOKEN),
    },
    {
      source: "env.ANTHROPIC_API_KEY",
      key: normalizeCandidateKey(env.ANTHROPIC_API_KEY),
    },
    {
      source: "env.OPENAI_API_KEY",
      key: normalizeCandidateKey(env.OPENAI_API_KEY),
    },
    {
      source: "file:pi",
      key: readCachedJsonKey(path.join(homeDir, ".pi", "agent", "models.json"), (obj) => {
        const providers = obj.providers as Record<string, unknown> | undefined;
        const headroom = providers?.headroom as Record<string, unknown> | undefined;
        return headroom?.apiKey;
      }),
    },
    {
      source: "file:codex",
      key: readCachedJsonKey(path.join(homeDir, ".codex", "auth.json"), (obj) => {
        return obj.OPENAI_API_KEY;
      }),
    },
    {
      source: "file:opencode",
      key: readCachedJsonKey(path.join(homeDir, ".config", "opencode", "opencode.json"), (obj) => {
        const provider = obj.provider as Record<string, unknown> | undefined;
        const custom = provider?.custom as Record<string, unknown> | undefined;
        const opts = custom?.options as Record<string, unknown> | undefined;
        return opts?.apiKey;
      }),
    },
  ];

  const allowedPrefixes = options.allowedSourcePrefixes;
  const seenKeys = new Set<string>();
  const resolved: RouterKeyCandidate[] = [];
  for (const item of rawCandidates) {
    if (allowedPrefixes && !allowedPrefixes.some((prefix) => item.source.startsWith(prefix))) {
      continue;
    }
    if (!item.key || seenKeys.has(item.key)) continue;
    seenKeys.add(item.key);
    resolved.push({ source: item.source, key: item.key });
  }
  return resolved;
}

function tryParseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

export function extractRouterPayloadFromText(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const direct = tryParseJsonRecord(trimmed);
  if (direct) return direct;

  const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)];
  for (const match of fencedMatches) {
    if (!match[1]) continue;
    const parsed = tryParseJsonRecord(match[1].trim());
    if (parsed) return parsed;
  }

  // Scan balanced JSON objects from the outer braces
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParseJsonRecord(trimmed.slice(firstBrace, lastBrace + 1));
    if (parsed) return parsed;
  }

  return null;
}

function extractAssistantTextFromChatResponse(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;

  const choices = Array.isArray(record.choices) ? record.choices : null;
  const firstChoice =
    choices && choices[0] && typeof choices[0] === "object"
      ? (choices[0] as Record<string, unknown>)
      : null;
  const message =
    firstChoice?.message && typeof firstChoice.message === "object"
      ? (firstChoice.message as Record<string, unknown>)
      : null;

  const content = message?.content ?? firstChoice?.text;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        chunks.push(part);
      } else if (part && typeof part === "object") {
        const textVal = (part as Record<string, unknown>).text;
        if (typeof textVal === "string") chunks.push(textVal);
      }
    }
    return chunks.join("\n");
  }

  if (typeof record.output_text === "string") {
    return record.output_text;
  }

  // Anthropic Messages API format: { content: [{ type: "text", text: "..." }] }
  if (Array.isArray(record.content)) {
    const chunks: string[] = [];
    for (const part of record.content) {
      if (part && typeof part === "object") {
        const textVal = (part as Record<string, unknown>).text;
        if (typeof textVal === "string") chunks.push(textVal);
      }
    }
    if (chunks.length > 0) {
      return chunks.join("\n");
    }
  }

  return "";
}

function normalizeRoleCandidate(
  raw: unknown,
  allowed: Set<string>,
  config: EffectiveHarnessConfig,
): DomainRole | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (allowed.has(lower) && lower !== "orchestrator") {
    return lower;
  }
  for (const spec of config.specialists) {
    if (!spec.enabled || spec.id === "orchestrator" || !allowed.has(spec.id)) continue;
    if (
      spec.id.toLowerCase() === lower ||
      spec.aliases.some((alias) => alias.toLowerCase() === lower)
    ) {
      return spec.id;
    }
  }
  return null;
}

function normalizeRouterTier(raw: unknown): MatrixTier | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "fast" || lower === "standard" || lower === "plan" || lower === "review") {
    return lower;
  }
  if (lower === "max") {
    return "plan";
  }
  return null;
}

function alignPhaseWithTier(rawPhase: unknown, tier: MatrixTier): HarnessPhase {
  if (tier === "plan") return "design";
  if (tier === "review") return "review";
  if (tier === "fast") return "exec";
  if (typeof rawPhase === "string") {
    const lower = rawPhase.trim().toLowerCase();
    if (lower === "design" || lower === "review" || lower === "exec") {
      return lower;
    }
  }
  return "exec";
}

function formatRoleCatalogForPrompt(
  config: EffectiveHarnessConfig,
  candidateRoles: string[],
): string {
  const byId = new Map(config.specialists.map((spec) => [spec.id, spec]));
  const lines: string[] = [];
  for (const roleId of candidateRoles) {
    if (roleId === "orchestrator") continue;
    const spec = byId.get(roleId);
    if (spec) {
      lines.push(`- "${spec.id}": ${spec.description || spec.name}`);
    } else if (roleId === "general") {
      lines.push(
        `- "general": General coding, debugging, refactoring, or feature tasks across files when no single specialist owns the full request.`,
      );
    } else {
      lines.push(`- "${roleId}": Domain specialist role.`);
    }
  }
  return lines.join("\n");
}

function buildClassifierUserPrompt(
  sanitizedPrompt: string,
  config: EffectiveHarnessConfig,
  candidateRoles: string[],
  fingerprint: RepoFingerprint,
): string {
  const roleCatalog = formatRoleCatalogForPrompt(config, candidateRoles);
  const stackLine = fingerprint.tags.length > 0 ? fingerprint.tags.join(", ") : "unknown / generic";

  return [
    "Classify the task below into JSON:",
    "{",
    `  "role": "<one of: ${candidateRoles.join(" | ")}>",`,
    '  "tier": "<fast | standard | plan | review>",',
    '  "phase": "<design | exec | review>",',
    '  "confidence": <number 0.0 to 1.0>,',
    '  "reason": "<max 12 words>"',
    "}",
    "",
    "Tier rules:",
    '- "fast": tiny single-file typo, doc/comment edit, rename, quick lookup, trivial question.',
    '- "standard": multi-step coding, bug fix, feature implementation, refactor, writing/running tests.',
    '- "plan" (phase="design"): architecture design, RFC/OpenSpec proposal, multi-module breakdown, deep technical tradeoff evaluation.',
    '- "review" (phase="review"): code review, PR audit, security/compliance inspection.',
    "",
    "Candidate roles:",
    roleCatalog,
    '- Pick "general" for full-stack/cross-domain tasks or [Handoff] envelopes spanning backend/infra and frontend; pick a narrow specialist role ONLY when the entire request belongs strictly to one domain.',
    "",
    `Repo stack hints: ${stackLine}`,
    "",
    "User prompt:",
    sanitizedPrompt,
  ].join("\n");
}

export class AgentIntentRouter {
  private readonly fetchImpl: typeof fetch;
  private readonly homeDir: string;
  private readonly env: Record<string, string | undefined>;
  private readonly maxCacheSize: number;
  private readonly cache = new Map<string, SemanticRouterDecision>();
  private readonly lastWorkingKeyByEndpoint = new Map<string, string>();
  private readonly onDebugLog?: (msg: string) => void;
  private readonly onRecordTrace?: (entry: HarnessDebugLogInput) => void;

  constructor(options?: AgentIntentRouterOptions) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.homeDir = options?.homeDir ?? os.homedir();
    this.env = options?.env ?? process.env;
    this.maxCacheSize = options?.maxCacheSize ?? DEFAULT_CACHE_SIZE;
    this.onDebugLog = options?.onDebugLog;
    this.onRecordTrace = options?.onRecordTrace;
  }

  clearCache(): void {
    this.cache.clear();
  }

  dispose(): void {
    this.cache.clear();
    this.lastWorkingKeyByEndpoint.clear();
  }

  private emitFallbackTrace(
    routerEndpoint: string,
    routerModel: string,
    message: string,
    latencyMs: number,
    detail?: Record<string, unknown>,
  ): void {
    this.onDebugLog?.(`[AgentIntentRouter] ${message}`);
    this.onRecordTrace?.({
      event: "router.fallback",
      level: "warn",
      detail: {
        hook: "agent.create",
        message,
        latencyMs,
        routerEndpoint,
        routerModel,
        ...detail,
      },
    });
  }

  async fetchModelsFromApi(options: {
    provider?: string | null;
    endpoint?: string | null;
    apiKey?: string | null;
    timeoutMs?: number;
  }): Promise<FetchRouterModelsResult> {
    const target = resolveProviderRouterTarget({
      provider: options.provider,
      explicitEndpoint: options.endpoint,
      explicitApiKey: options.apiKey,
      homeDir: this.homeDir,
      env: this.env,
    });
    const modelsUrl = resolveModelsEndpointUrl(target.endpointUrl);
    if (target.candidates.length === 0) {
      return {
        ok: false,
        models: [],
        source: target.provider,
        resolvedEndpoint: modelsUrl,
        error: "No API key discovered for selected router provider/endpoint",
      };
    }

    const waitMs = Math.min(8000, Math.max(1000, options.timeoutMs ?? 4000));
    let lastError = "Model listing failed";
    for (const candidate of target.candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), waitMs);
      try {
        const headers: Record<string, string> =
          target.protocol === "anthropic"
            ? { Accept: "application/json", ...buildAnthropicAuthHeaders(candidate) }
            : { Accept: "application/json", Authorization: `Bearer ${candidate.key}` };
        const res = await this.fetchImpl(modelsUrl, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
        if (res.status === 401 || res.status === 403) {
          void res.body?.cancel?.().catch(() => {});
          lastError = `HTTP ${res.status} (${candidate.source})`;
          continue;
        }
        if (!res.ok) {
          void res.body?.cancel?.().catch(() => {});
          return {
            ok: false,
            models: [],
            source: candidate.source,
            resolvedEndpoint: modelsUrl,
            error: `HTTP ${res.status} from ${modelsUrl}`,
          };
        }
        const payload = (await res.json()) as Record<string, unknown>;
        let rawList: unknown[] = [];
        if (Array.isArray(payload?.data)) {
          rawList = payload.data;
        } else if (Array.isArray(payload?.models)) {
          rawList = payload.models;
        }
        const modelIds = [
          ...new Set(
            rawList
              .map((item) => {
                if (typeof item === "string") return item.trim();
                if (item && typeof item === "object") {
                  const rec = item as Record<string, unknown>;
                  const id = rec.id ?? rec.name;
                  return typeof id === "string" ? id.trim() : "";
                }
                return "";
              })
              .filter(Boolean),
          ),
        ].sort((a, b) => a.localeCompare(b));
        return {
          ok: true,
          models: modelIds,
          source: candidate.source,
          resolvedEndpoint: modelsUrl,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          models: [],
          source: target.provider,
          resolvedEndpoint: modelsUrl,
          error: msg,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      ok: false,
      models: [],
      source: target.provider,
      resolvedEndpoint: modelsUrl,
      error: lastError,
    };
  }

  private async executeClassificationAttempt(params: {
    target: ResolvedRouterTarget;
    routerModel: string;
    routerEffort: string;
    userPrompt: string;
    timeoutMs: number;
    startMs: number;
    confidenceThreshold: number;
  }): Promise<{ parsedJson: Record<string, unknown>; confidence: number } | null> {
    const {
      target,
      routerModel,
      routerEffort,
      userPrompt,
      timeoutMs,
      startMs,
      confidenceThreshold,
    } = params;
    const { endpointUrl, protocol, candidates } = target;

    if (candidates.length === 0) {
      this.emitFallbackTrace(
        endpointUrl,
        routerModel,
        "No API key discovered in routerApiKey, env, or client credential files; failing open to L0 fallback",
        Date.now() - startMs,
        { reason: "missing_api_key", provider: target.provider },
      );
      return null;
    }

    const stickyKey = this.lastWorkingKeyByEndpoint.get(endpointUrl);
    const orderedCandidates = stickyKey
      ? [
          ...candidates.filter((c) => c.key === stickyKey),
          ...candidates.filter((c) => c.key !== stickyKey),
        ]
      : candidates;

    const deadlineMs = Date.now() + timeoutMs;
    let lastAuthFailure: { source: string; status: number } | null = null;
    let responsePayload: unknown = null;
    let succeeded = false;

    for (const candidate of orderedCandidates) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 20) {
        this.emitFallbackTrace(
          endpointUrl,
          routerModel,
          `Semantic router timed out after ${timeoutMs}ms`,
          Date.now() - startMs,
          { reason: "timeout", timeoutMs, source: candidate.source },
        );
        return null;
      }

      let activeTimer: ReturnType<typeof setTimeout> | null = null;
      const clearActiveTimer = () => {
        if (activeTimer !== null) {
          clearTimeout(activeTimer);
          activeTimer = null;
        }
      };

      const sendCompletionRequest = async (
        includeReasoningEffort: boolean,
        waitMs: number,
      ): Promise<Response> => {
        clearActiveTimer();
        const controller = new AbortController();
        activeTimer = setTimeout(() => controller.abort(), waitMs);

        if (protocol === "anthropic") {
          return this.fetchImpl(endpointUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...buildAnthropicAuthHeaders(candidate),
            },
            body: JSON.stringify({
              model: routerModel,
              max_tokens: DEFAULT_ROUTER_MAX_TOKENS,
              temperature: 0,
              system: ROUTER_SYSTEM_PROMPT,
              messages: [{ role: "user", content: userPrompt }],
            }),
            signal: controller.signal,
          });
        }

        return this.fetchImpl(endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${candidate.key}`,
          },
          body: JSON.stringify({
            model: routerModel,
            temperature: 0,
            max_tokens: DEFAULT_ROUTER_MAX_TOKENS,
            ...(includeReasoningEffort ? { reasoning_effort: routerEffort } : {}),
            messages: [
              { role: "system", content: ROUTER_SYSTEM_PROMPT },
              { role: "user", content: userPrompt },
            ],
          }),
          signal: controller.signal,
        });
      };

      try {
        let res = await sendCompletionRequest(true, remainingMs);
        const retryRemainingMs = deadlineMs - Date.now();
        if (
          protocol === "openai" &&
          (res.status === 400 || res.status === 422) &&
          retryRemainingMs > MIN_COMPAT_RETRY_MS
        ) {
          void res.body?.cancel?.().catch(() => {});
          this.onDebugLog?.(
            `[AgentIntentRouter] HTTP ${res.status} from semantic router with reasoning_effort; retrying once without reasoning_effort`,
          );
          res = await sendCompletionRequest(false, retryRemainingMs);
        }

        if (res.status === 401 || res.status === 403) {
          void res.body?.cancel?.().catch(() => {});
          if (this.lastWorkingKeyByEndpoint.get(endpointUrl) === candidate.key) {
            this.lastWorkingKeyByEndpoint.delete(endpointUrl);
          }
          lastAuthFailure = { source: candidate.source, status: res.status };
          this.onDebugLog?.(
            `[AgentIntentRouter] Key from ${candidate.source} rejected (HTTP ${res.status}); trying next credential`,
          );
          continue;
        }

        if (!res.ok) {
          void res.body?.cancel?.().catch(() => {});
          this.emitFallbackTrace(
            endpointUrl,
            routerModel,
            `HTTP ${res.status} from semantic router (${candidate.source})`,
            Date.now() - startMs,
            { reason: "http_error", status: res.status, source: candidate.source },
          );
          return null;
        }

        this.lastWorkingKeyByEndpoint.set(endpointUrl, candidate.key);
        responsePayload = await res.json();
        succeeded = true;
        break;
      } catch (err) {
        const isAbort = err instanceof Error && err.name === "AbortError";
        const msg = err instanceof Error ? err.message : String(err);
        this.emitFallbackTrace(
          endpointUrl,
          routerModel,
          isAbort
            ? `Semantic router timed out after ${timeoutMs}ms (${candidate.source})`
            : `Semantic router request failed (${candidate.source}): ${msg}`,
          Date.now() - startMs,
          { reason: isAbort ? "timeout" : "network_error", source: candidate.source },
        );
        return null;
      } finally {
        clearActiveTimer();
      }
    }

    if (!succeeded) {
      this.emitFallbackTrace(
        endpointUrl,
        routerModel,
        `All candidate API keys failed auth (last HTTP ${lastAuthFailure?.status ?? "unknown"} from ${lastAuthFailure?.source ?? "none"})`,
        Date.now() - startMs,
        {
          reason: "auth_failed",
          lastStatus: lastAuthFailure?.status,
          lastSource: lastAuthFailure?.source,
        },
      );
      return null;
    }

    const assistantText = extractAssistantTextFromChatResponse(responsePayload);
    const parsedJson = extractRouterPayloadFromText(assistantText);
    if (!parsedJson) {
      this.emitFallbackTrace(
        endpointUrl,
        routerModel,
        "Failed to parse structured JSON output from semantic router response",
        Date.now() - startMs,
        { reason: "invalid_json" },
      );
      return null;
    }

    const rawConfidence = parsedJson.confidence;
    if (typeof rawConfidence !== "number" || !Number.isFinite(rawConfidence)) {
      this.emitFallbackTrace(
        endpointUrl,
        routerModel,
        "Missing or non-numeric confidence in semantic router output",
        Date.now() - startMs,
        { reason: "invalid_confidence" },
      );
      return null;
    }

    const confidence = Math.max(0, Math.min(1, rawConfidence));
    if (confidence < confidenceThreshold) {
      this.emitFallbackTrace(
        endpointUrl,
        routerModel,
        `Low router confidence (${confidence.toFixed(2)} < ${confidenceThreshold}); falling back`,
        Date.now() - startMs,
        {
          reason: "low_confidence",
          confidence,
          threshold: confidenceThreshold,
        },
      );
      return null;
    }

    return { parsedJson, confidence };
  }

  async route(input: SemanticRouterInput): Promise<SemanticRouterDecision | null> {
    const startMs = Date.now();
    const { config } = input;
    if (!config.routerEnabled) {
      return null;
    }

    const primaryTarget = resolveProviderRouterTarget({
      provider: config.routerProvider,
      explicitEndpoint: config.routerEndpoint,
      explicitApiKey: config.routerApiKey,
      homeDir: this.homeDir,
      env: this.env,
    });
    const endpointUrl = primaryTarget.endpointUrl;
    const routerModel = config.routerModel?.trim() || DEFAULT_ROUTER_MODEL;
    const routerEffort = config.routerEffort || DEFAULT_ROUTER_EFFORT;
    const fallbackEnabled = Boolean(config.routerFallbackEnabled);
    const fallbackProvider = config.routerFallbackProvider?.trim() ?? "";
    const fallbackModel = config.routerFallbackModel?.trim() || routerModel;
    const fallbackEndpoint = config.routerFallbackEndpoint?.trim() || "";
    const fallbackApiKey = config.routerFallbackApiKey?.trim() || "";

    const rawSanitized = sanitizePromptForRouting(input.prompt, Number.MAX_SAFE_INTEGER);
    const sanitizedPrompt = sanitizePromptForRouting(input.prompt, MAX_ROUTED_PROMPT_CHARS);
    if (!sanitizedPrompt) {
      return null;
    }

    const { mainRepoRoot } = input.cwd
      ? resolveWorkspaceRepoRoots(input.cwd)
      : { mainRepoRoot: null };
    const effectiveRoot = mainRepoRoot || (input.cwd ? path.resolve(input.cwd) : "");
    const fingerprint = detectRepoFingerprint(mainRepoRoot ?? input.cwd);

    const specById = new Map(config.specialists.map((s) => [s.id, s]));
    const isBackendOnlyStack = Boolean(fingerprint.hasBackendOnlyStack && !fingerprint.hasFrontend);
    const isUiRole = (roleId: string): boolean => {
      const lower = roleId.toLowerCase();
      if (lower === "ui" || lower.startsWith("fe-") || lower.endsWith("-ui")) return true;
      const spec = specById.get(roleId);
      return Boolean(spec?.aliases.some((alias) => alias.trim().toLowerCase() === "ui"));
    };

    const rawCandidates =
      input.candidateRoles ??
      config.specialists.filter((s) => s.enabled && s.id !== "orchestrator").map((s) => s.id);
    const candidateRoles = [
      ...new Set(
        rawCandidates.filter((id) => {
          if (id === "orchestrator") return false;
          if (!input.candidateRoles && isBackendOnlyStack && isUiRole(id)) return false;
          return true;
        }),
      ),
    ];
    if (!candidateRoles.includes("general")) {
      candidateRoles.push("general");
    }
    const candidateSet = new Set(candidateRoles);

    const isHandoffPrompt = hasHandoffEnvelope(input.prompt, input.title);
    const isLongPrompt = rawSanitized.length > LONG_PROMPT_NO_FAST_THRESHOLD;
    const domainSignals = inspectPromptDomainSignals(rawSanitized);
    const hasBackendArchHints =
      domainSignals.hasBackend ||
      /(?<![\w./-])(?:docs\/adr|migrations?)\//i.test(rawSanitized) ||
      /\b(?:table-registry|k3s|dockerfile|control-plane)\b/i.test(rawSanitized);

    const cacheKey = [
      String(config.routerConfidenceThreshold),
      effectiveRoot,
      primaryTarget.provider,
      endpointUrl,
      routerModel,
      routerEffort,
      String(fallbackEnabled),
      fallbackProvider,
      fallbackModel,
      fallbackEndpoint,
      [...candidateRoles].sort().join(","),
      String(Boolean(input.candidateRoles)),
      String(isHandoffPrompt),
      String(isLongPrompt),
      `${domainSignals.hasUi}:${domainSignals.hasBackend}:${hasBackendArchHints}`,
      sanitizedPrompt,
    ].join("::");

    const cached = this.cache.get(cacheKey);
    if (cached) {
      // LRU refresh
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return {
        ...cached,
        cached: true,
        latencyMs: Math.max(0, Date.now() - startMs),
      };
    }

    const rawTimeout = config.routerTimeoutMs || DEFAULT_ROUTER_TIMEOUT_MS;
    const timeoutMs = Math.min(MAX_ROUTER_TIMEOUT_MS, Math.max(MIN_ROUTER_TIMEOUT_MS, rawTimeout));
    const userPrompt = buildClassifierUserPrompt(
      sanitizedPrompt,
      config,
      candidateRoles,
      fingerprint,
    );

    let activeEndpointUrl = endpointUrl;
    let activeModel = routerModel;
    let usedFallback = false;

    let attemptResult = await this.executeClassificationAttempt({
      target: primaryTarget,
      routerModel,
      routerEffort,
      userPrompt,
      timeoutMs,
      startMs,
      confidenceThreshold: config.routerConfidenceThreshold,
    });

    if (
      !attemptResult &&
      fallbackEnabled &&
      (fallbackProvider || fallbackEndpoint || config.routerFallbackModel?.trim())
    ) {
      const remainingBudgetMs = startMs + timeoutMs - Date.now();
      const fallbackTimeoutMs = Math.max(Math.min(2500, timeoutMs), remainingBudgetMs);
      const fallbackTarget = resolveProviderRouterTarget({
        provider: fallbackProvider || undefined,
        explicitEndpoint: fallbackEndpoint || undefined,
        explicitApiKey: fallbackApiKey || undefined,
        homeDir: this.homeDir,
        env: this.env,
      });
      this.onDebugLog?.(
        `[AgentIntentRouter] Primary router (${primaryTarget.provider}/${routerModel}) failed; trying 1-level fallback (${fallbackTarget.provider}/${fallbackModel})`,
      );
      attemptResult = await this.executeClassificationAttempt({
        target: fallbackTarget,
        routerModel: fallbackModel,
        routerEffort,
        userPrompt,
        timeoutMs: fallbackTimeoutMs,
        startMs,
        confidenceThreshold: config.routerConfidenceThreshold,
      });
      if (attemptResult) {
        activeEndpointUrl = fallbackTarget.endpointUrl;
        activeModel = fallbackModel;
        usedFallback = true;
      }
    }

    if (!attemptResult) {
      return null;
    }

    const { parsedJson, confidence } = attemptResult;

    let role =
      normalizeRoleCandidate(parsedJson.role, candidateSet, config) ??
      (candidateSet.has("general") ? "general" : (candidateRoles[0] ?? "general"));

    const isUiImplRole = (roleId: string): boolean => {
      const lower = roleId.toLowerCase();
      const spec = specById.get(roleId);
      if (spec?.readonly) return false;
      if (
        lower === "ui" ||
        lower === "fe-developer" ||
        lower === "fe-uiux" ||
        lower.endsWith("-ui")
      ) {
        return true;
      }
      return Boolean(
        spec?.aliases.some((alias) => {
          const norm = alias.trim().toLowerCase();
          return norm === "ui" || norm === "frontend";
        }),
      );
    };

    const isBackendImplRole = (roleId: string): boolean => {
      const lower = roleId.toLowerCase();
      const spec = specById.get(roleId);
      if (spec?.readonly) return false;
      if (lower === "backend" || lower === "be-developer") return true;
      return Boolean(spec?.aliases.some((alias) => alias.trim().toLowerCase() === "backend"));
    };

    // Guardrail: cross-domain full-stack prompts or multi-layer handoff envelopes must not be
    // locked into a single narrow writable FE/BE specialist when `general` is available.
    if (!input.candidateRoles && candidateSet.has("general") && role !== "general") {
      const isCrossDomainMixed =
        !isBackendOnlyStack &&
        domainSignals.hasUi &&
        domainSignals.hasBackend &&
        (isUiImplRole(role) || isBackendImplRole(role));
      const isHandoffMisroutedToUi = isHandoffPrompt && isUiImplRole(role) && hasBackendArchHints;
      if (isCrossDomainMixed || isHandoffMisroutedToUi) {
        role = "general";
      }
    }

    let tier = normalizeRouterTier(parsedJson.tier) ?? "standard";
    let phase = alignPhaseWithTier(parsedJson.phase, tier);

    // Guardrail: handoff envelopes or detailed multi-constraint prompts must not drop to `fast`
    if (tier === "fast" && (isHandoffPrompt || isLongPrompt)) {
      tier = "standard";
      phase = "exec";
    }

    const reasonText =
      typeof parsedJson.reason === "string" && parsedJson.reason.trim()
        ? parsedJson.reason.trim().slice(0, 140)
        : "semantic_http_route";

    const latencyMs = Math.max(0, Date.now() - startMs);
    const decision: SemanticRouterDecision = {
      role,
      tier,
      phase,
      confidence,
      reason: reasonText,
      matchedRule: `${usedFallback ? "semantic_http_fallback" : "semantic_http"}:${activeModel}:${confidence.toFixed(2)}`,
      cached: false,
      latencyMs,
      routerModel: activeModel,
      routerEndpoint: activeEndpointUrl,
    };

    if (this.cache.size >= this.maxCacheSize) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(cacheKey, decision);

    return decision;
  }
}
