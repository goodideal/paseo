import {
  compileSafeRegex,
  inferTierFromModel,
  isNativePlanModeSupported,
  normalizeTierAlias,
  resolveTierTarget,
} from "./config-resolver.js";
import { supportsNativePlanMode } from "./contracts.js";
import {
  CONVENTIONAL_EXEC_PREFIX,
  isProviderUnmanagedOrBypassed,
  resolveModelBypassStatus,
} from "./intent-detector.js";
import {
  HARNESS_LEAF_LABEL_KEY,
  HARNESS_LEAF_USER_LABEL_KEY,
  HARNESS_METADATA_KEY,
  HARNESS_METADATA_VERSION,
  hasHarnessLeafLabel,
  type DomainRole,
  type EffectiveHarnessConfig,
  type HarnessActiveTurnSnapshot,
  type HarnessAgentMetadata,
  type HarnessAuthority,
  type HarnessDowngradeReason,
  type HarnessPhase,
  type MatrixTier,
} from "./types.js";

export { HARNESS_LEAF_LABEL_KEY, HARNESS_LEAF_USER_LABEL_KEY, hasHarnessLeafLabel };

const VALID_HARNESS_AUTHORITIES = new Set<string>([
  "auto",
  "user_epoch",
  "pinned_session",
  "label_lock",
]);

function parseActiveTurnSnapshot(raw: unknown): HarnessActiveTurnSnapshot | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.turnId !== "string" ||
    typeof obj.tier !== "string" ||
    typeof obj.phase !== "string"
  ) {
    return null;
  }
  return {
    turnId: obj.turnId,
    tier: obj.tier as MatrixTier,
    model: typeof obj.model === "string" ? obj.model : null,
    thinking: typeof obj.thinking === "string" ? obj.thinking : null,
    phase: obj.phase as HarnessPhase,
    ...(typeof obj.epochId === "number" && Number.isInteger(obj.epochId)
      ? { epochId: obj.epochId }
      : {}),
  };
}

function parseOptionalV2MetadataFields(
  obj: Record<string, unknown>,
): Partial<
  Pick<
    HarnessAgentMetadata,
    "authority" | "epochId" | "epochStartTurn" | "epochCompletedTurns" | "activeTurn"
  >
> {
  const out: Partial<
    Pick<
      HarnessAgentMetadata,
      "authority" | "epochId" | "epochStartTurn" | "epochCompletedTurns" | "activeTurn"
    >
  > = {};
  if (typeof obj.authority === "string" && VALID_HARNESS_AUTHORITIES.has(obj.authority)) {
    out.authority = obj.authority as HarnessAuthority;
  } else if (obj.authority === null) {
    out.authority = null;
  }
  if (typeof obj.epochId === "number" && Number.isInteger(obj.epochId)) {
    out.epochId = obj.epochId;
  }
  if (typeof obj.epochStartTurn === "number" && Number.isInteger(obj.epochStartTurn)) {
    out.epochStartTurn = obj.epochStartTurn;
  }
  if (typeof obj.epochCompletedTurns === "number" && Number.isInteger(obj.epochCompletedTurns)) {
    out.epochCompletedTurns = obj.epochCompletedTurns;
  }
  if (obj.activeTurn === null) {
    out.activeTurn = null;
  } else {
    const parsedActiveTurn = parseActiveTurnSnapshot(obj.activeTurn);
    if (parsedActiveTurn) {
      out.activeTurn = parsedActiveTurn;
    }
  }
  return out;
}

const WRITE_TOOL_NAME_PATTERN =
  /^(?:edit|multiedit|write|notebookedit|apply_patch|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|replace_in_files|replace_symbol_body|replace_content|patch)$/i;

const PASEO_CREATE_AGENT_TOOL_PATTERN =
  /^(?:paseo\.create_agent|mcp_+paseo_+create_agent|paseo__create_agent)$/i;

const EXIT_PLAN_MODE_TOOL_PATTERN = /^(?:exit_plan_mode|exitplanmode)$/i;
const INVOKE_SUBAGENT_TOOL_PATTERN = /^invoke_subagent$/i;

const READONLY_SUBAGENT_TYPES = new Set([
  "research",
  "spec-critic",
  "code-reviewer",
  "qa-verifier",
  "explore",
  "plan",
  "architect",
]);

const DEFAULT_DOC_WHITELIST_PATTERN = /\.(?:md|mdx|txt)$/i;
const OPENSPEC_WHITELIST_PATTERN = /(?:^|\/)openspec\//i;
const DIAGRAM_DOC_WHITELIST_PATTERN = /(?:^|\/)(?:docs\/diagrams|diagrams)\/.*\.(?:html|svg)$/i;
const ANTIGRAVITY_BRAIN_WHITELIST_PATTERN =
  /^(?:\/Users\/[^/]+|\/home\/[^/]+|~)\/\.gemini\/antigravity-cli\/brain\/.+/;

export const NEGATIVE_DISCUSSION_PATTERNS: RegExp[] = [
  /不要改|先别写|别改代码|别改|先不要|再想想|再对比|再讨论|还有其他方案|还有别的方法|不急着改|暂不修改/i,
  /\b(?:no|not|don't|dont|wait|stop|hold\s+on|never|cancel)\b/i,
];

const EXPLICIT_EXEC_PATTERNS: RegExp[] = [
  // Chinese affirmative execution / implementation phrases
  /(?:好的[，, ]*)?就?按(?:这个|这套|上述|方案[a-zA-Z0-9_-]*|计划).*(?:改代码|修改|实现|落地|做|写)/i,
  /(?:直接|开始|立即|赶紧)(?:改代码|写代码|编写代码|落地实现|改|写|落地)(?:吧)?(?=[!！。\s]*$)/i,
  /(?:开始写代码|直接写代码|立即写代码|直接改代码|改代码吧|写代码吧|实施方案|开始实施|开始实现)/i,
  // Service startup / operational commands
  /(?:启动|重启|停止)(?:一下)?(?:开发|本地|前端|后端)?服务|\b(?:start|restart|stop)\s+(?:the\s+)?(?:dev\s+)?server\b/i,
  // English affirmative execution / implementation phrases (require explicit object/adverb or standalone imperative)
  /\b(?:implement\s+(?:it|this(?:\s+plan)?|now)|go\s+ahead\s+and\s+implement|start\s+implementing|proceed\s+with\s+implementation|let's\s+implement|please\s+implement)\b/i,
  /^\s*(?:ok,?\s+|yes,?\s+)?implement(?:\s+(?:it|this(?:\s+plan)?|now))?[!！.\s]*$/i,
];

const SHORT_AFFIRMATIVE_EXEC_WORDS = new Set([
  "yes",
  "yes, go",
  "yes go",
  "yes please",
  "yes, please",
  "yes proceed",
  "yes, proceed",
  "yes do it",
  "yes, continue",
  "yes continue",
  "continue",
  "ok",
  "ok go",
  "ok, go",
  "ok proceed",
  "ok, proceed",
  "ok please",
  "ok, please",
  "ok, continue",
  "ok continue",
  "okay",
  "okay go",
  "okay, go",
  "okay proceed",
  "okay, proceed",
  "okay, continue",
  "okay continue",
  "sure",
  "sure go",
  "sure, go",
  "sure proceed",
  "sure, proceed",
  "sure please",
  "sure, please",
  "sure, continue",
  "sure continue",
  "go",
  "go ahead",
  "let's go",
  "lets go",
  "proceed",
  "please proceed",
  "please go",
  "do it",
  "ship it",
  "sounds good",
  "sounds good, go",
  "sounds good go",
  "sounds good, proceed",
  "lgtm",
  "lgtm, go",
  "lgtm go",
  "好",
  "好的",
  "好，继续",
  "好的，继续",
  "好，开始",
  "好的，开始",
  "好，开始执行",
  "好的，开始执行",
  "好开始",
  "好的开始",
  "继续",
  "继续吧",
  "继续执行",
  "按方案执行",
  "改吧",
  "写吧",
  "开始",
  "开始吧",
  "开始执行",
  "动手吧",
  "可以",
  "可以，开始吧",
  "可以，动手",
  "可以动手",
  "可以，继续",
  "可以继续",
  "同意，继续",
  "同意继续",
  "同意，开始",
  "同意开始",
  "好的继续",
  "好继续",
  "行",
  "行，改吧",
  "行，开始",
  "行，继续",
  "行改吧",
  "没问题",
  "没问题，开始",
  "没问题，继续",
  "可以开始吧",
  "好改吧",
  "好的改吧",
  "按这个来",
]);

export function normalizeAffirmativePhrase(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, " ")
    .trim();
}

const NORMALIZED_SHORT_AFFIRMATIVE_EXEC_WORDS = new Set<string>();
for (const word of SHORT_AFFIRMATIVE_EXEC_WORDS) {
  NORMALIZED_SHORT_AFFIRMATIVE_EXEC_WORDS.add(normalizeAffirmativePhrase(word));
}

const MAX_SHORT_AFFIRMATIVE_CHARS = 32;
const MAX_OPTION_SELECTION_EXEC_CHARS = 80;

// 匹配「编号/方案选择 + 执行确认」复合短语，例如 "1,then go"、"option 2, proceed"、"方案1，开始"、"I choose Option 1 (推荐). Please proceed."
const OPTION_SELECTION_EXEC_PATTERN =
  /^(?:(?:(?:i\s+(?:choose|pick|select|prefer|will\s+go\s+with|ll\s+go\s+with|go\s+with)|let\s+s\s+(?:go\s+with|use|do)|go\s+with|use|choose|pick|select)\s+)|(?:我?(?:选择?|采用)\s*))?(?:(?:option|choice|plan|step|approach|方案|选项|选(?:择)?|第)\s*(?:\d+|[a-d])|\d+)(?:\s*(?:号|步|项))?(?:\s+(?:recommended|default|推荐|首选|默认))?\s+(?:(?:then|and|please|plz|就|并|请)\s+)*(?:请)?(go|go ahead|let s go|lets go|start|proceed|continue|do it|ship it|implement|开始|开始吧|开始执行|继续|继续吧|继续执行|改吧|写吧|做吧|动手|动手吧|执行|按这个来)$/i;

function matchesOptionSelectionExecPhrase(normalized: string): boolean {
  return OPTION_SELECTION_EXEC_PATTERN.test(normalized);
}

// 明确包含动作指令的短执行确认短语（经 normalizeAffirmativePhrase 归一化；不含仅表赞同的裸词）
const EXPLICIT_ACTION_EXEC_PHRASES = new Set<string>(
  [
    "yes, go",
    "yes go",
    "ok, go",
    "ok go",
    "okay, go",
    "okay go",
    "sure, go",
    "sure go",
    "sounds good, go",
    "sounds good go",
    "lgtm, go",
    "lgtm go",
    "let's go",
    "lets go",
    "go ahead",
    "do it",
    "ship it",
    "please proceed",
    "please go",
    "开始吧",
    "好，开始",
    "好开始",
    "好的，开始",
    "好的开始",
    "开始执行",
    "好，开始执行",
    "好的，开始执行",
    "继续执行",
    "按方案执行",
    "可以，开始吧",
    "可以开始吧",
    "同意，开始",
    "同意开始",
    "没问题，开始",
    "动手吧",
    "可以，动手",
    "可以动手",
    "改吧",
    "好改吧",
    "好的改吧",
    "行，改吧",
    "行改吧",
    "行，开始",
    "写吧",
    "做吧",
    "搞起",
    "干吧",
  ].map(normalizeAffirmativePhrase),
);

export function hasShortAffirmativeExecConfirmation(
  userText: string,
  planTurnCount: number,
  customWords?: string[],
): boolean {
  if (planTurnCount < 1 || !userText || !userText.trim()) {
    return false;
  }
  const trimmed = userText.trim();
  if (trimmed.length > MAX_OPTION_SELECTION_EXEC_CHARS) {
    return false;
  }
  if (/[?？]\s*$/.test(trimmed)) {
    return false;
  }
  for (const pattern of NEGATIVE_DISCUSSION_PATTERNS) {
    if (pattern.test(trimmed)) {
      return false;
    }
  }

  const lower = trimmed.toLowerCase();
  const normalized = normalizeAffirmativePhrase(lower);
  if (trimmed.length <= MAX_SHORT_AFFIRMATIVE_CHARS) {
    if (customWords && customWords.length > 0) {
      for (const w of customWords) {
        if (lower === w.toLowerCase()) return true;
        const normalizedCustom = normalizeAffirmativePhrase(w);
        if (normalizedCustom && normalizedCustom === normalized) return true;
      }
    }

    if (SHORT_AFFIRMATIVE_EXEC_WORDS.has(lower)) {
      return true;
    }
    if (
      SHORT_AFFIRMATIVE_EXEC_WORDS.has(normalized) ||
      NORMALIZED_SHORT_AFFIRMATIVE_EXEC_WORDS.has(normalized)
    ) {
      return true;
    }
  }
  return matchesOptionSelectionExecPhrase(normalized);
}

export function shouldEnforceNativePlanMode(params: {
  phaseLifecycleEnabled: boolean;
  enforceNativePlanMode: boolean;
  tier: MatrixTier;
  phase?: HarnessPhase;
  role: DomainRole;
  userModelLocked: boolean;
  roleLockedByLabel: boolean;
  hasParentAgent: boolean;
  provider: string;
  config?: EffectiveHarnessConfig | null;
}): boolean {
  const isSupported = params.config
    ? isNativePlanModeSupported(params.config, params.provider)
    : supportsNativePlanMode(params.provider);

  const isDesignPhase = params.phase
    ? params.phase === "design"
    : normalizeTierAlias(params.tier) === "plan";

  return (
    params.phaseLifecycleEnabled &&
    params.enforceNativePlanMode &&
    isDesignPhase &&
    params.role !== "orchestrator" &&
    !params.userModelLocked &&
    !params.roleLockedByLabel &&
    !params.hasParentAgent &&
    isSupported
  );
}

export function tierToPhase(
  tier: MatrixTier,
  role?: DomainRole,
  config?: EffectiveHarnessConfig | null,
  explicitPhase?: HarnessPhase,
): HarnessPhase {
  if (explicitPhase) {
    return explicitPhase;
  }
  const normRole = role?.trim().toLowerCase() ?? "";
  if (
    tier === "review" ||
    normRole === "review" ||
    normRole.endsWith("-reviewer") ||
    normRole.endsWith("-auditor")
  ) {
    return "review";
  }
  if (
    tier === "plan" ||
    tier === "deep" ||
    normRole === "pm" ||
    normRole.endsWith("-pm") ||
    normRole === "architect" ||
    normRole.endsWith("-architect")
  ) {
    return "design";
  }
  if (config) {
    const tierCfg =
      config.tiers.find((t) => t.id === tier) ??
      config.tiers.find((t) => t.id === normalizeTierAlias(tier));
    if (tierCfg?.defaultPhase) {
      return tierCfg.defaultPhase;
    }
  }
  return "exec";
}

export function createInitialHarnessMetadata(params: {
  role: DomainRole;
  tier: MatrixTier;
  phase?: HarnessPhase;
  model?: string | null;
  thinkingOptionId?: string | null;
  roleMatchedRule: string;
  tierMatchedRule: string;
  userModelLocked?: boolean;
  roleLockedByLabel?: boolean;
  resumeModeId?: string | null;
  lastBilledTier?: MatrixTier | null;
  lastBilledModel?: string | null;
  lastBilledThinking?: string | null;
  config?: EffectiveHarnessConfig | null;
}): HarnessAgentMetadata {
  return {
    version: HARNESS_METADATA_VERSION,
    role: params.role,
    initialTier: params.tier,
    currentTier: params.tier,
    currentModel: params.model ?? null,
    phase: tierToPhase(params.tier, params.role, params.config, params.phase),
    roleMatchedRule: params.roleMatchedRule,
    tierMatchedRule: params.tierMatchedRule,
    userModelLocked: Boolean(params.userModelLocked),
    roleLockedByLabel: Boolean(params.roleLockedByLabel),
    turnCount: 0,
    planTurnCount: 0,
    writeToolDetectedInPlan: false,
    handoffSuggestedAtTurn: null,
    autoDowngradedAtTurn: null,
    downgradeReason: null,
    lastProcessedTurnId: null,
    resumeModeId: params.resumeModeId ?? null,
    lastBilledTier: params.lastBilledTier ?? null,
    lastBilledModel: params.lastBilledModel ?? null,
    currentThinking: params.thinkingOptionId ?? null,
    lastBilledThinking: params.lastBilledThinking ?? null,
  };
}

export function parseHarnessMetadata(raw: unknown): HarnessAgentMetadata | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const candidate =
    HARNESS_METADATA_KEY in raw ? (raw as Record<string, unknown>)[HARNESS_METADATA_KEY] : raw;

  if (typeof candidate !== "object" || candidate === null) {
    return null;
  }

  const obj = candidate as Record<string, unknown>;
  if (typeof obj.version !== "number") {
    return null;
  }
  if (typeof obj.role !== "string" || typeof obj.currentTier !== "string") {
    return null;
  }
  if (typeof obj.phase !== "string") {
    return null;
  }

  return {
    version: obj.version,
    role: obj.role as DomainRole,
    initialTier: (obj.initialTier ?? obj.currentTier) as MatrixTier,
    currentTier: obj.currentTier as MatrixTier,
    currentModel: typeof obj.currentModel === "string" ? obj.currentModel : null,
    phase: obj.phase as HarnessPhase,
    roleMatchedRule: typeof obj.roleMatchedRule === "string" ? obj.roleMatchedRule : "",
    tierMatchedRule: typeof obj.tierMatchedRule === "string" ? obj.tierMatchedRule : "",
    userModelLocked: Boolean(obj.userModelLocked),
    roleLockedByLabel: Boolean(obj.roleLockedByLabel),
    turnCount: typeof obj.turnCount === "number" ? obj.turnCount : 0,
    planTurnCount: typeof obj.planTurnCount === "number" ? obj.planTurnCount : 0,
    writeToolDetectedInPlan: Boolean(obj.writeToolDetectedInPlan),
    handoffSuggestedAtTurn:
      typeof obj.handoffSuggestedAtTurn === "number" ? obj.handoffSuggestedAtTurn : null,
    autoDowngradedAtTurn:
      typeof obj.autoDowngradedAtTurn === "number" ? obj.autoDowngradedAtTurn : null,
    downgradeReason:
      typeof obj.downgradeReason === "string"
        ? (obj.downgradeReason as HarnessDowngradeReason)
        : null,
    lastProcessedTurnId:
      typeof obj.lastProcessedTurnId === "string" ? obj.lastProcessedTurnId : null,
    resumeModeId: typeof obj.resumeModeId === "string" ? obj.resumeModeId : null,
    lastBilledTier:
      typeof obj.lastBilledTier === "string" ? (obj.lastBilledTier as MatrixTier) : null,
    lastBilledModel: typeof obj.lastBilledModel === "string" ? obj.lastBilledModel : null,
    currentThinking: typeof obj.currentThinking === "string" ? obj.currentThinking : null,
    lastBilledThinking: typeof obj.lastBilledThinking === "string" ? obj.lastBilledThinking : null,
    ...(typeof obj.previousRole === "string" && obj.previousRole.trim()
      ? { previousRole: obj.previousRole.trim() as DomainRole }
      : {}),
    ...(typeof obj.previousRoleMatchedRule === "string" && obj.previousRoleMatchedRule.trim()
      ? { previousRoleMatchedRule: obj.previousRoleMatchedRule.trim() }
      : {}),
    ...parseOptionalV2MetadataFields(obj),
  };
}

function isPlanningOnlyRole(role: string): boolean {
  const norm = role.trim().toLowerCase();
  return (
    norm === "pm" || norm.endsWith("-pm") || norm === "architect" || norm.endsWith("-architect")
  );
}

/**
 * Resolves the role to restore when stepping down from `design`/`plan` to `exec`/`standard`.
 * Respects `roleLockedByLabel`, restores recorded `previousRole` from mid-turn step-up,
 * and optionally falls back to `defaultFallbackRole` for unlocked planning-only roles.
 */
export function resolveRestoredRoleOnStepDown(
  meta: Pick<
    HarnessAgentMetadata,
    "role" | "roleMatchedRule" | "roleLockedByLabel" | "previousRole" | "previousRoleMatchedRule"
  >,
  options?: {
    effectiveConfig?: EffectiveHarnessConfig | null;
    allowPlanningRoleFallback?: boolean;
  },
): {
  role: DomainRole;
  roleMatchedRule: string;
  previousRole: DomainRole | null;
  previousRoleMatchedRule: string | null;
  roleRestored: boolean;
} {
  if (meta.roleLockedByLabel) {
    return {
      role: meta.role,
      roleMatchedRule: meta.roleMatchedRule,
      previousRole: meta.previousRole ?? null,
      previousRoleMatchedRule: meta.previousRoleMatchedRule ?? null,
      roleRestored: false,
    };
  }

  const previousRole = meta.previousRole?.trim();
  if (previousRole && previousRole !== meta.role) {
    return {
      role: previousRole as DomainRole,
      roleMatchedRule: meta.previousRoleMatchedRule?.trim() || "step_down:restore_role",
      previousRole: null,
      previousRoleMatchedRule: null,
      roleRestored: true,
    };
  }

  const fallbackRole = options?.effectiveConfig?.defaultFallbackRole?.trim();
  if (
    options?.allowPlanningRoleFallback === true &&
    !previousRole &&
    isPlanningOnlyRole(meta.role) &&
    fallbackRole &&
    fallbackRole !== meta.role
  ) {
    return {
      role: fallbackRole as DomainRole,
      roleMatchedRule: "step_down:fallback_default_role",
      previousRole: null,
      previousRoleMatchedRule: null,
      roleRestored: true,
    };
  }

  return {
    role: meta.role,
    roleMatchedRule: meta.roleMatchedRule,
    previousRole: null,
    previousRoleMatchedRule: null,
    roleRestored: false,
  };
}

export function extractTimelineItems(raw: unknown): readonly unknown[] {
  if (Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw === "object" && raw !== null) {
    if ("items" in raw && Array.isArray((raw as { items: unknown }).items)) {
      return (raw as { items: unknown[] }).items;
    }
    if ("entries" in raw && Array.isArray((raw as { entries: unknown }).entries)) {
      return (raw as { entries: unknown[] }).entries.map((entry) =>
        typeof entry === "object" && entry !== null && "item" in entry
          ? (entry as { item: unknown }).item
          : entry,
      );
    }
  }
  return [];
}

function isExemptDocPath(p: string, docPatternRegex?: RegExp | null): boolean {
  const trimmed = p.trim();
  if (!trimmed) {
    return false;
  }
  const slashNormalized = trimmed.replace(/\\/g, "/");
  if (slashNormalized.split("/").includes("..")) {
    return false;
  }
  const normalized = slashNormalized.replace(/\/+/g, "/");
  if (docPatternRegex && docPatternRegex.test(normalized)) {
    return true;
  }
  return (
    DEFAULT_DOC_WHITELIST_PATTERN.test(normalized) ||
    OPENSPEC_WHITELIST_PATTERN.test(normalized) ||
    DIAGRAM_DOC_WHITELIST_PATTERN.test(normalized) ||
    ANTIGRAVITY_BRAIN_WHITELIST_PATTERN.test(normalized)
  );
}

const PATH_STRING_KEYS = new Set([
  "file_path",
  "filepath",
  "path",
  "relative_path",
  "relativepath",
  "target_file",
  "targetfile",
  "destination",
  "dest",
  "target_dir",
  "targetdir",
  "target_path",
  "targetpath",
  "file",
]);

const PATH_ARRAY_KEYS = new Set([
  "paths",
  "files",
  "target_files",
  "targetfiles",
  "file_paths",
  "filepaths",
]);

function parseJsonRecord(val: unknown): Record<string, unknown> | null {
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function collectPathsFromRecord(src: Record<string, unknown> | null, out: string[]): void {
  if (!src) {
    return;
  }
  for (const [key, val] of Object.entries(src)) {
    const lowerKey = key.toLowerCase();
    if (typeof val === "string" && PATH_STRING_KEYS.has(lowerKey) && val.trim()) {
      out.push(val);
    } else if (Array.isArray(val) && PATH_ARRAY_KEYS.has(lowerKey)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          out.push(item);
        }
      }
    }
  }
}

function extractPathsFromTool(item: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const detail = parseJsonRecord(item.detail);
  const detailInput = detail ? parseJsonRecord(detail.input) : null;
  const input = parseJsonRecord(item.input);
  const args = parseJsonRecord(item.args) ?? parseJsonRecord(item.arguments);

  collectPathsFromRecord(detail, paths);
  collectPathsFromRecord(detailInput, paths);
  collectPathsFromRecord(input, paths);
  collectPathsFromRecord(args, paths);

  return paths;
}

function resolveFallbackToolName(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function isReadOnlyRoleOrSpecialist(
  role?: string | null,
  specialist?: { readonly?: boolean } | null,
): boolean {
  return Boolean(specialist?.readonly || role?.trim().toLowerCase() === "review");
}

export function resolveAutoDowngradeReason(
  shouldDowngrade: boolean,
  inspection: {
    detectedCodeWrite: boolean;
    planExitInvoked?: boolean;
    writableSubagentInvoked?: boolean;
  },
): HarnessDowngradeReason | null {
  if (!shouldDowngrade) {
    return null;
  }
  if (inspection.detectedCodeWrite || inspection.writableSubagentInvoked) {
    return "write_tool_in_plan";
  }
  if (inspection.planExitInvoked) {
    return "plan_approved";
  }
  return "explicit_exec_intent";
}

function extractSubagentTypeName(records: ReadonlyArray<Record<string, unknown> | null>): string {
  for (const rec of records) {
    if (!rec) continue;
    for (const [key, val] of Object.entries(rec)) {
      const lower = key.toLowerCase();
      if (
        (lower === "typename" ||
          lower === "type_name" ||
          lower === "subagent_type" ||
          lower === "agenttype" ||
          lower === "agent_type") &&
        typeof val === "string" &&
        val.trim()
      ) {
        return val.trim().toLowerCase();
      }
    }
  }
  return "";
}

function isReadOnlySubagentType(typeName: string): boolean {
  if (!typeName) {
    return true;
  }
  if (READONLY_SUBAGENT_TYPES.has(typeName)) {
    return true;
  }
  return (
    typeName.endsWith("-reviewer") ||
    typeName.endsWith("-auditor") ||
    typeName.endsWith("-critic") ||
    typeName.endsWith("-verifier")
  );
}

const AWAITING_CLARIFICATION_TOOL_PATTERN = /^(?:ask_question|askuserquestion)$/i;
const AWAITING_CLARIFICATION_TEXT_PATTERNS: RegExp[] = [
  /❓\s*\*{0,2}Q\d+/i,
  /(?:Round|第[一二三四五六七八九十\d]+轮)[^\n]{0,30}(?:决策|问题|Clarification)/i,
  /(?<!(?:无需|不用|不必|不再|不会|不)\s*)(?<!\b(?:no\s+need\s+to|without|skip|don't|do\s+not)\s+)(?:进入|proceed\s+to|move\s+to)\s*\*{0,2}(?:Round\s*\d+|第[一二三四五六七八九十\d]+轮|(?:the\s+)?next\s+round|下一轮)/i,
  /(?:回复|reply)\s*[`"'“]?yes[`"'”]?\s*(?:即|即可|表示|采纳|to\s+accept|to\s+confirm)/i,
];
const EXEC_READY_QUESTION_SUFFIX_PATTERN =
  /(?:(?:shall|should|can|may)\s+(?:i|we)\s+(?:proceed|start|implement|apply|begin)|ready\s+to\s+(?:proceed|start|implement|begin)|proceed\s+with\s+(?:this|the)\b|(?:是否|要不要|需要我?|可以)(?:现在|立即)?(?:按[^\n?？]{0,20})?(?:开始|进入|继续)?(?:实现|执行|修改|落地|动手))[^?？\n]{0,24}[?？]\s*$/i;

function extractTimelineItemText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") return item.text;
  if (typeof item.content === "string") return item.content;
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const part of item.content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === "string") parts.push(text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

const PASEO_CONTROL_ENVELOPE_PREFIX = /^\[PASEO_[A-Z0-9_]+\]/i;
const RAW_SYSTEM_ENVELOPE_PATTERN = /^<paseo-system>\n[\s\S]*\n<\/paseo-system>$/;
const VERSIONED_ENVELOPE_SPLIT_PATTERN = /(?<=<\/paseo-system>)\n+(?=<paseo-system\s)/;
const VERSIONED_ENVELOPE_PATTERN =
  /^<paseo-system((?:\s+[a-z-]+="[^"<>]*")+)>\n([\s\S]*)\n<\/paseo-system>$/;

function unescapeEnvelopeXml(value: string): string | null {
  if (/[<>]|&(?!amp;|lt;|gt;|quot;|apos;)/.test(value)) {
    return null;
  }
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      default:
        return "'";
    }
  });
}

interface ParsedPaseoEnvelopeSegment {
  kind: string;
  event: string;
  body: string;
}

function parseSinglePaseoEnvelope(raw: string): ParsedPaseoEnvelopeSegment | null {
  const match = VERSIONED_ENVELOPE_PATTERN.exec(raw);
  if (!match) {
    return null;
  }
  const attributes = new Map<string, string>();
  for (const attrMatch of match[1].matchAll(/\s+([a-z-]+)="([^"<>]*)"/g)) {
    const value = unescapeEnvelopeXml(attrMatch[2]);
    if (value === null || attributes.has(attrMatch[1])) {
      return null;
    }
    attributes.set(attrMatch[1], value);
  }
  if (attributes.get("version") !== "1" || !attributes.get("message-id")) {
    return null;
  }
  const body = unescapeEnvelopeXml(match[2]);
  const kind = attributes.get("kind") ?? "";
  if (body === null || !kind) {
    return null;
  }
  if (kind === "user-message" && (attributes.has("source-agent-id") || attributes.has("event"))) {
    return null;
  }
  return {
    kind,
    event: attributes.get("event") ?? "",
    body,
  };
}

/**
 * 解包 `<paseo-system>` 信封与系统控制前缀。
 * 仅当全部内容均为系统或非消息类生命周期通知时返回 `isSystemOnly: true`；合流场景优先提取 `kind="user-message"` 文本。
 */
export function unwrapPaseoPromptText(text: string): {
  userLikeText: string;
  isSystemOnly: boolean;
} {
  const trimmed = text.trim();
  if (!trimmed) {
    return { userLikeText: text, isSystemOnly: false };
  }
  if (PASEO_CONTROL_ENVELOPE_PREFIX.test(trimmed) || RAW_SYSTEM_ENVELOPE_PATTERN.test(trimmed)) {
    return { userLikeText: "", isSystemOnly: true };
  }

  const rawSegments = trimmed.split(VERSIONED_ENVELOPE_SPLIT_PATTERN);
  const segments: ParsedPaseoEnvelopeSegment[] = [];
  for (const segment of rawSegments) {
    const parsed = parseSinglePaseoEnvelope(segment);
    if (!parsed) {
      return { userLikeText: text, isSystemOnly: false };
    }
    segments.push(parsed);
  }

  const userTexts = segments
    .filter((segment) => segment.kind === "user-message")
    .map((segment) => segment.body);
  if (userTexts.length > 0) {
    return { userLikeText: userTexts.join("\n"), isSystemOnly: false };
  }

  const agentMessageTexts = segments
    .filter(
      (segment) =>
        segment.kind === "agent-message" ||
        (segment.kind === "agent-notification" && segment.event === "message"),
    )
    .map((segment) => segment.body);
  if (agentMessageTexts.length > 0) {
    return { userLikeText: agentMessageTexts.join("\n"), isSystemOnly: false };
  }

  return { userLikeText: "", isSystemOnly: true };
}

export function inspectInboundTurnBoundary(item: Record<string, unknown>): {
  isTurnBoundary: boolean;
  userLikeText: string;
} {
  if (item.type === "user_message" || (item.type === "message" && item.role === "user")) {
    const unwrapped = unwrapPaseoPromptText(extractTimelineItemText(item));
    return {
      isTurnBoundary: true,
      userLikeText: unwrapped.isSystemOnly ? "" : unwrapped.userLikeText,
    };
  }

  if (item.type === "tool_call") {
    const callId = typeof item.callId === "string" ? item.callId : "";
    const toolName =
      typeof item.name === "string" ? item.name : resolveFallbackToolName(item.toolName);

    if (callId.startsWith("paseo-agent-message:") || toolName === "agent_message") {
      const agentMsg = parseJsonRecord(item.agentMessage);
      const detail = parseJsonRecord(item.detail);
      let event = "";
      if (typeof agentMsg?.event === "string") {
        event = agentMsg.event;
      } else if (!agentMsg) {
        event = "message";
      }
      if (event === "message") {
        let msgText = "";
        if (typeof agentMsg?.text === "string") {
          msgText = agentMsg.text;
        } else if (typeof detail?.text === "string") {
          msgText = detail.text;
        }
        return { isTurnBoundary: true, userLikeText: msgText };
      }
      return { isTurnBoundary: true, userLikeText: "" };
    }

    if (
      callId.startsWith("paseo-system:") ||
      callId.startsWith("paseo-change-request:") ||
      toolName === "heartbeat" ||
      toolName === "change_request_update"
    ) {
      return { isTurnBoundary: true, userLikeText: "" };
    }
  }

  return { isTurnBoundary: false, userLikeText: "" };
}

function isAssistantTimelineItem(item: Record<string, unknown>): boolean {
  return (
    item.type === "assistant_message" ||
    (item.type === "message" && item.role === "assistant") ||
    item.role === "assistant"
  );
}

function findLastTurnBoundary(items: readonly unknown[]): {
  lastUserIndex: number;
  latestUserText: string;
} {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (typeof item === "object" && item !== null) {
      const boundary = inspectInboundTurnBoundary(item as Record<string, unknown>);
      if (boundary.isTurnBoundary) {
        return { lastUserIndex: i, latestUserText: boundary.userLikeText };
      }
    }
  }
  return { lastUserIndex: -1, latestUserText: "" };
}

function hasPriorTurnActivityBeforeIndex(
  items: readonly unknown[],
  lastUserIndex: number,
): boolean {
  if (lastUserIndex <= 0) {
    return false;
  }

  for (let i = 0; i < lastUserIndex; i++) {
    const raw = items[i];
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (inspectInboundTurnBoundary(item).isTurnBoundary) {
      continue;
    }
    if (isAssistantTimelineItem(item) || item.type === "tool_call") {
      return true;
    }
  }
  return false;
}

/**
 * 判断最近一条入站轮次边界之前是否存在有效的前序轮次活动（助手回复或非边界工具调用）。
 */
export function hasPriorTurnActivity(items: readonly unknown[]): boolean {
  const { lastUserIndex } = findLastTurnBoundary(items);
  return hasPriorTurnActivityBeforeIndex(items, lastUserIndex);
}

function detectAssistantAwaitingClarification(
  items: readonly unknown[],
  lastUserIndex: number,
): boolean {
  if (lastUserIndex <= 0) {
    return false;
  }

  let latestAssistantText = "";
  let sawCompletedClarificationTool = false;
  for (let i = lastUserIndex - 1; i >= 0; i--) {
    const raw = items[i];
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (inspectInboundTurnBoundary(item).isTurnBoundary) {
      break;
    }

    const toolName =
      typeof item.name === "string" ? item.name : resolveFallbackToolName(item.toolName);
    if (toolName && AWAITING_CLARIFICATION_TOOL_PATTERN.test(toolName)) {
      let rawStatus = "";
      if (typeof item.status === "string") {
        rawStatus = item.status;
      } else if (typeof item.state === "string") {
        rawStatus = item.state;
      }
      const toolStatus = rawStatus.trim().toLowerCase();
      const isToolInFlight =
        toolStatus === "running" || toolStatus === "pending" || toolStatus === "in_progress";
      // 仅当提问工具仍在进行中，或其后尚无任何助手回复文本时判定为等待澄清
      if (isToolInFlight || !latestAssistantText) {
        return true;
      }
      sawCompletedClarificationTool = true;
    }

    if (isAssistantTimelineItem(item) && !latestAssistantText) {
      const txt = extractTimelineItemText(item).trim();
      if (txt) {
        latestAssistantText = txt;
      }
    }
  }

  if (!latestAssistantText) {
    return false;
  }
  if (EXEC_READY_QUESTION_SUFFIX_PATTERN.test(latestAssistantText)) {
    return false;
  }
  if (AWAITING_CLARIFICATION_TEXT_PATTERNS.some((pattern) => pattern.test(latestAssistantText))) {
    return true;
  }
  if (sawCompletedClarificationTool && /[?？]\s*$/.test(latestAssistantText)) {
    return true;
  }
  return false;
}

export function inspectTurnTimeline(
  items: readonly unknown[],
  docWhitelistPattern?: string,
): {
  latestUserText: string;
  detectedCodeWrite: boolean;
  handoffInvoked: boolean;
  planExitInvoked: boolean;
  writableSubagentInvoked: boolean;
  assistantAwaitingClarification: boolean;
  hasPriorTurnActivity: boolean;
} {
  const { lastUserIndex, latestUserText } = findLastTurnBoundary(items);

  const assistantAwaitingClarification = detectAssistantAwaitingClarification(items, lastUserIndex);
  const priorTurnActivity = hasPriorTurnActivityBeforeIndex(items, lastUserIndex);
  const currentTurnItems = lastUserIndex >= 0 ? items.slice(lastUserIndex + 1) : items;

  let detectedCodeWrite = false;
  let handoffInvoked = false;
  let planExitInvoked = false;
  let writableSubagentInvoked = false;
  const docRegex = docWhitelistPattern ? compileSafeRegex(docWhitelistPattern) : null;

  for (const rawItem of currentTurnItems) {
    if (typeof rawItem !== "object" || rawItem === null) {
      continue;
    }
    const item = rawItem as Record<string, unknown>;
    const detail = parseJsonRecord(item.detail);
    const detailInputObj = detail ? parseJsonRecord(detail.input) : null;

    const toolName =
      typeof item.name === "string" ? item.name : resolveFallbackToolName(item.toolName);
    const detailType = detail && typeof detail.type === "string" ? detail.type : "";
    const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
    const isFailedCall =
      status === "error" || status === "failed" || status === "denied" || status === "rejected";

    // 1. Check handoff invocation & plan exit / writable subagent calls
    const isSkillCall = /^(?:skill)$/i.test(toolName);
    const inputObj = parseJsonRecord(item.input);
    const argsObj = parseJsonRecord(item.args) ?? parseJsonRecord(item.arguments);
    const skillName =
      (inputObj && typeof inputObj.skill === "string" ? inputObj.skill : "") ||
      (argsObj && typeof argsObj.skill === "string" ? argsObj.skill : "") ||
      toolName;

    if (
      toolName === "harness_handoff" ||
      toolName.endsWith("__harness_handoff") ||
      toolName.includes("paseo-handoff") ||
      (isSkillCall && skillName.includes("paseo-handoff"))
    ) {
      handoffInvoked = true;
    }

    if (PASEO_CREATE_AGENT_TOOL_PATTERN.test(toolName)) {
      const candidateInput = detailInputObj ?? inputObj ?? argsObj;
      const labelsObj = candidateInput ? parseJsonRecord(candidateInput.labels) : null;
      if (
        !candidateInput ||
        Boolean(labelsObj?.role) ||
        Boolean(labelsObj?.profile) ||
        hasHarnessLeafLabel(labelsObj)
      ) {
        handoffInvoked = true;
      }
    }

    if (
      !isFailedCall &&
      (EXIT_PLAN_MODE_TOOL_PATTERN.test(toolName) || detailType === "exit_plan_mode")
    ) {
      planExitInvoked = true;
    }

    if (!isFailedCall && INVOKE_SUBAGENT_TOOL_PATTERN.test(toolName)) {
      const subagentType = extractSubagentTypeName([detailInputObj, detail, inputObj, argsObj]);
      if (!isReadOnlySubagentType(subagentType)) {
        writableSubagentInvoked = true;
      }
    }

    const command =
      (detail && typeof detail.command === "string" ? detail.command : "") ||
      (inputObj && typeof inputObj.command === "string" ? inputObj.command : "") ||
      (argsObj && typeof argsObj.command === "string" ? argsObj.command : "") ||
      (typeof item.input === "string" ? item.input : "") ||
      (typeof item.arguments === "string" ? item.arguments : "");

    if (command && (/\bpaseo\s+run\b/.test(command) || command.includes("paseo-handoff"))) {
      handoffInvoked = true;
    }

    // 2. Check code write tools
    const isWriteTool =
      WRITE_TOOL_NAME_PATTERN.test(toolName) || detailType === "edit" || detailType === "write";

    if (isWriteTool) {
      const paths = extractPathsFromTool(item);
      if (paths.length === 0) {
        detectedCodeWrite = true;
      } else {
        const allExempt = paths.every((p) => isExemptDocPath(p, docRegex));
        if (!allExempt) {
          detectedCodeWrite = true;
        }
      }
    }
  }

  return {
    latestUserText,
    detectedCodeWrite,
    handoffInvoked,
    planExitInvoked,
    writableSubagentInvoked,
    assistantAwaitingClarification,
    hasPriorTurnActivity: priorTurnActivity,
  };
}

export function isDisqualifiedExecIntentText(trimmed: string): boolean {
  if (!trimmed || /[?？]\s*$/.test(trimmed)) {
    return true;
  }
  for (const pattern of NEGATIVE_DISCUSSION_PATTERNS) {
    if (pattern.test(trimmed)) {
      return true;
    }
  }
  return false;
}

export function matchesStrongExecPatterns(trimmed: string): boolean {
  if (CONVENTIONAL_EXEC_PREFIX.test(trimmed)) {
    return true;
  }
  for (const pattern of EXPLICIT_EXEC_PATTERNS) {
    if (pattern.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function hasShortActionExecPhrase(trimmed: string): boolean {
  if (trimmed.length > MAX_OPTION_SELECTION_EXEC_CHARS) {
    return false;
  }
  const normalized = normalizeAffirmativePhrase(trimmed);
  if (
    trimmed.length <= MAX_SHORT_AFFIRMATIVE_CHARS &&
    EXPLICIT_ACTION_EXEC_PHRASES.has(normalized)
  ) {
    return true;
  }
  return matchesOptionSelectionExecPhrase(normalized);
}

/**
 * 强显式执行/实现意图判定：仅匹配包含明确代码修改、实现、服务启停或 Conventional Commit 前缀的指令，
 * 不含“yes, go / let's go / 好，开始”等在多轮追问中也可能表示“继续下一轮”的通用短动作确认词。
 */
export function hasStrongExecTransitionIntent(userText: string): boolean {
  const trimmed = userText?.trim() ?? "";
  if (isDisqualifiedExecIntentText(trimmed)) {
    return false;
  }
  return matchesStrongExecPatterns(trimmed);
}

export function hasExplicitExecTransitionIntent(userText: string): boolean {
  const trimmed = userText?.trim() ?? "";
  if (isDisqualifiedExecIntentText(trimmed)) {
    return false;
  }
  return matchesStrongExecPatterns(trimmed) || hasShortActionExecPhrase(trimmed);
}

export interface StepDownExecIntentParams {
  userText: string;
  effectivePlanTurnCount: number;
  assistantAwaitingClarification: boolean;
  handoffInvoked: boolean;
  isTemporaryReviewOnWritable?: boolean;
  customConfirmWords?: string[];
}

/**
 * 统一判定当前用户输入是否应触发 design/review -> exec 步降：
 * - 强显式代码实现指令（hasStrongExecTransitionIntent）允许打断澄清追问直接进入执行；
 * - 通用短动作确认词（如 "yes, go" / "let's go" / "好，开始"）与裸确认词（"yes" / "好"）
 *   必须受 !assistantAwaitingClarification 与 !isTemporaryReviewOnWritable 守卫保护，
 *   防止多轮 /grilling 或 Q&A 澄清中途被提前降档。
 */
export function shouldStepDownOnUserExecIntent(params: StepDownExecIntentParams): boolean {
  if (params.handoffInvoked) {
    return false;
  }
  const trimmed = params.userText?.trim() ?? "";
  if (isDisqualifiedExecIntentText(trimmed)) {
    return false;
  }
  if (matchesStrongExecPatterns(trimmed)) {
    return true;
  }
  if (params.isTemporaryReviewOnWritable || params.assistantAwaitingClarification) {
    return false;
  }
  if (hasShortActionExecPhrase(trimmed)) {
    return true;
  }
  return hasShortAffirmativeExecConfirmation(
    trimmed,
    params.effectivePlanTurnCount,
    params.customConfirmWords,
  );
}

/**
 * 判断当 tail(wholeTurns=true) 窗口起点恰好落在当前轮次时，是否需要向前回溯前序轮次以补齐
 * 澄清上下文（`assistantAwaitingClarification`）与前序活动状态：
 * 仅对非强显式执行指令、且在非澄清态下会触发步降的短确认/通用动作词执行回溯。
 */
export function needsPriorTurnContextForStepDown(params: {
  userText: string;
  projectedPlanTurnCount: number;
  isTemporaryReviewOnWritable?: boolean;
  customConfirmWords?: string[];
}): boolean {
  if (params.isTemporaryReviewOnWritable) {
    return false;
  }
  const trimmed = params.userText?.trim() ?? "";
  if (isDisqualifiedExecIntentText(trimmed) || matchesStrongExecPatterns(trimmed)) {
    return false;
  }
  return (
    hasShortActionExecPhrase(trimmed) ||
    hasShortAffirmativeExecConfirmation(
      trimmed,
      params.projectedPlanTurnCount,
      params.customConfirmWords,
    )
  );
}

export interface EvaluateTurnAfterTransitionParams {
  meta: HarnessAgentMetadata;
  turnId: string | null;
  settings: {
    planTurnSoftLimit: number;
    autoDowngradePlanOnExec: boolean;
  };
  timelineInspection: {
    latestUserText: string;
    detectedCodeWrite: boolean;
    handoffInvoked: boolean;
    planExitInvoked?: boolean;
    writableSubagentInvoked?: boolean;
    assistantAwaitingClarification?: boolean;
    hasPriorTurnActivity?: boolean;
  };
  providerStandardModel?: string;
  providerStandardThinking?: string | null;
  /** @deprecated Legacy alias for `providerStandardModel`. */
  providerFlashModel?: string;
  lockTierOnLabel?: boolean;
  specialistReadonly?: boolean;
}

export interface EvaluateTurnAfterTransitionResult {
  nextMeta: HarnessAgentMetadata;
  shouldDowngrade: boolean;
  standardModel: string;
  standardThinking: string | null;
  /** @deprecated Legacy alias for `standardModel`. */
  flashModel: string;
  downgradeReason: HarnessDowngradeReason | null;
  canAutoDowngrade: boolean;
}

export interface AutoDowngradeEligibility {
  /** Base eligibility excluding role-label lock (used for objective write/writable-subagent/plan-exit triggers). */
  canAutoDowngradeOnObjectiveExec: boolean;
  /** Full eligibility including role-label lock exemption (used for natural-language exec-intent triggers). */
  canAutoDowngrade: boolean;
  isRoleProtected: boolean;
  roleLabelLocked: boolean;
  shouldDowngrade: boolean;
}

/**
 * Evaluates whether a `design`/`review` turn may automatically step down to `standard`/`exec`.
 * `roleLockedByLabel` (for `architect`/`pm` or `lockTierOnLabel` roles) still exempts natural-language
 * `hasExecIntent`, but MUST NOT block step-down when non-readonly agents perform actual code writes,
 * spawn writable subagents, or invoke `ExitPlanMode`.
 */
export function evaluateAutoDowngradeEligibility(params: {
  meta: Pick<
    HarnessAgentMetadata,
    "role" | "autoDowngradedAtTurn" | "userModelLocked" | "roleLockedByLabel"
  >;
  autoDowngradePlanOnExec: boolean;
  specialistReadonly?: boolean;
  lockTierOnLabel?: boolean;
  isEligiblePhase: boolean;
  timelineInspection: {
    detectedCodeWrite: boolean;
    planExitInvoked?: boolean;
    writableSubagentInvoked?: boolean;
  };
  hasExecIntent: boolean;
}): AutoDowngradeEligibility {
  const {
    meta,
    autoDowngradePlanOnExec,
    specialistReadonly = false,
    lockTierOnLabel,
    isEligiblePhase,
    timelineInspection,
    hasExecIntent,
  } = params;

  const isReadonly = isReadOnlyRoleOrSpecialist(meta.role, { readonly: specialistReadonly });
  const isRoleProtected =
    isReadonly ||
    (lockTierOnLabel !== undefined
      ? lockTierOnLabel
      : meta.role === "pm" || meta.role === "architect");
  const roleLabelLocked = Boolean(meta.roleLockedByLabel && isRoleProtected);

  const canAutoDowngradeOnObjectiveExec =
    autoDowngradePlanOnExec &&
    meta.autoDowngradedAtTurn === null &&
    !isReadonly &&
    !meta.userModelLocked;

  const canAutoDowngrade = canAutoDowngradeOnObjectiveExec && (!roleLabelLocked || hasExecIntent);

  const hasObjectiveExecTrigger = Boolean(
    timelineInspection.detectedCodeWrite ||
    timelineInspection.planExitInvoked ||
    timelineInspection.writableSubagentInvoked,
  );

  const shouldDowngrade =
    isEligiblePhase &&
    ((canAutoDowngradeOnObjectiveExec && hasObjectiveExecTrigger) ||
      (canAutoDowngrade && hasExecIntent));

  return {
    canAutoDowngradeOnObjectiveExec,
    canAutoDowngrade,
    isRoleProtected,
    roleLabelLocked,
    shouldDowngrade,
  };
}

export function evaluateTurnAfterTransition(
  params: EvaluateTurnAfterTransitionParams,
): EvaluateTurnAfterTransitionResult {
  const {
    meta,
    turnId,
    settings,
    timelineInspection,
    providerStandardModel,
    providerStandardThinking,
    providerFlashModel,
    lockTierOnLabel,
    specialistReadonly,
  } = params;
  const nextTurnCount = meta.turnCount + 1;
  const isPlanDesign = meta.phase === "design";
  const nextPlanTurnCount = isPlanDesign ? meta.planTurnCount + 1 : meta.planTurnCount;

  // Snapshot the billed configuration for the turn that just ran
  const billedTier = meta.currentTier;
  const billedModel = meta.currentModel;
  const billedThinking = meta.currentThinking ?? null;

  let handoffSuggestedAtTurn = meta.handoffSuggestedAtTurn;
  if (
    isPlanDesign &&
    nextPlanTurnCount >= settings.planTurnSoftLimit &&
    handoffSuggestedAtTurn === null
  ) {
    handoffSuggestedAtTurn = nextTurnCount;
  }

  const effectivePlanTurnCount = Math.max(
    meta.planTurnCount,
    timelineInspection.hasPriorTurnActivity ? 1 : 0,
  );

  const hasExecIntent =
    (nextTurnCount >= 2 || effectivePlanTurnCount >= 1) &&
    shouldStepDownOnUserExecIntent({
      userText: timelineInspection.latestUserText,
      effectivePlanTurnCount,
      assistantAwaitingClarification: Boolean(timelineInspection.assistantAwaitingClarification),
      handoffInvoked: timelineInspection.handoffInvoked,
    });

  const { canAutoDowngrade, shouldDowngrade } = evaluateAutoDowngradeEligibility({
    meta,
    autoDowngradePlanOnExec: settings.autoDowngradePlanOnExec,
    specialistReadonly,
    lockTierOnLabel,
    isEligiblePhase: isPlanDesign,
    timelineInspection,
    hasExecIntent,
  });

  const downgradeReason: HarnessDowngradeReason | null = resolveAutoDowngradeReason(
    shouldDowngrade,
    timelineInspection,
  );

  const standardModel = providerStandardModel ?? providerFlashModel ?? "flash";
  const standardThinking = providerStandardThinking ?? null;
  const roleRestore = shouldDowngrade ? resolveRestoredRoleOnStepDown(meta) : null;

  const nextMeta: HarnessAgentMetadata = {
    ...meta,
    ...(roleRestore
      ? {
          role: roleRestore.role,
          roleMatchedRule: roleRestore.roleMatchedRule,
          previousRole: roleRestore.previousRole,
          previousRoleMatchedRule: roleRestore.previousRoleMatchedRule,
        }
      : {}),
    turnCount: nextTurnCount,
    planTurnCount: nextPlanTurnCount,
    writeToolDetectedInPlan:
      meta.writeToolDetectedInPlan ||
      (isPlanDesign &&
        (timelineInspection.detectedCodeWrite ||
          Boolean(timelineInspection.writableSubagentInvoked))),
    handoffSuggestedAtTurn,
    currentTier: shouldDowngrade ? "standard" : meta.currentTier,
    currentModel: shouldDowngrade ? standardModel : meta.currentModel,
    currentThinking: shouldDowngrade ? standardThinking : (meta.currentThinking ?? null),
    phase: shouldDowngrade ? "exec" : meta.phase,
    autoDowngradedAtTurn: shouldDowngrade ? nextTurnCount : meta.autoDowngradedAtTurn,
    downgradeReason: shouldDowngrade ? downgradeReason : meta.downgradeReason,
    lastProcessedTurnId: turnId,
    lastBilledTier: billedTier,
    lastBilledModel: billedModel,
    lastBilledThinking: billedThinking,
  };

  return {
    nextMeta,
    shouldDowngrade,
    standardModel,
    standardThinking,
    flashModel: standardModel,
    downgradeReason,
    canAutoDowngrade,
  };
}

export const HARNESS_BYPASSED_META_KEY = "agentHarnessBypassed" as const;
export const HARNESS_BYPASS_REASON_META_KEY = "agentHarnessBypassReason" as const;
export const HARNESS_LEAF_META_KEY = "agentHarnessLeaf" as const;
export const HARNESS_WORKFLOW_UNATTENDED_LABEL_KEY = "paseo.workflow.unattended" as const;
export const HARNESS_WORKFLOW_PHASE_LABEL_KEY = "paseo.workflow.phase" as const;
export const HARNESS_WORKFLOW_TIER_LABEL_KEY = "paseo.workflow.tier" as const;

export function extractSnapshotModel(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object") {
    return null;
  }
  const candidate = snapshot as {
    runtimeInfo?: { model?: unknown } | null;
    model?: unknown;
    options?: { model?: unknown } | null;
  };
  for (const val of [candidate.runtimeInfo?.model, candidate.model, candidate.options?.model]) {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

/** Extracts the active thinking option from a live agent snapshot. */
export function extractSnapshotThinking(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object") {
    return null;
  }
  const candidate = snapshot as {
    runtimeInfo?: { thinkingOptionId?: unknown } | null;
    effectiveThinkingOptionId?: unknown;
    thinkingOptionId?: unknown;
    options?: { thinkingOptionId?: unknown } | null;
  };
  for (const val of [
    candidate.runtimeInfo?.thinkingOptionId,
    candidate.effectiveThinkingOptionId,
    candidate.thinkingOptionId,
    candidate.options?.thinkingOptionId,
  ]) {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

export function extractSnapshotModeId(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== "object") {
    return null;
  }
  const candidate = snapshot as {
    runtimeInfo?: { modeId?: unknown } | null;
    effectiveModeId?: unknown;
    modeId?: unknown;
    options?: { modeId?: unknown } | null;
  };
  for (const val of [
    candidate.runtimeInfo?.modeId,
    candidate.effectiveModeId,
    candidate.modeId,
    candidate.options?.modeId,
  ]) {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Reconciles persisted `agentHarness` metadata against a live runtime snapshot
 * when the user changes models externally or resumes a legacy metadata record.
 * Signals `bypassed: true` if provider or live snapshot model matches bypass rules.
 * Returns `{ meta, changed: false, bypassed: false }` untouched when snapshot model is unavailable.
 */
export function reconcileRuntimeHarnessMetadata(params: {
  meta: HarnessAgentMetadata;
  snapshot: unknown;
  provider: string;
  config: EffectiveHarnessConfig;
  allowUnmappedBypass?: boolean;
}): { meta: HarnessAgentMetadata; changed: boolean; bypassed: boolean } {
  const { meta, snapshot, provider, config } = params;
  if (isProviderUnmanagedOrBypassed(provider, config)) {
    return { meta, changed: false, bypassed: true };
  }

  const snapModel = extractSnapshotModel(snapshot);
  if (
    snapModel &&
    resolveModelBypassStatus({
      provider,
      model: snapModel,
      config,
      allowUnmappedBypass: params.allowUnmappedBypass ?? !meta.roleLockedByLabel,
    }).bypassed
  ) {
    return { meta, changed: false, bypassed: true };
  }

  if (!snapModel) {
    return { meta, changed: false, bypassed: false };
  }

  const snapThinking = extractSnapshotThinking(snapshot);
  const tierHint = meta.phase === "review" ? "review" : meta.currentTier;
  const inferred = inferTierFromModel(config, provider, snapModel, tierHint);
  const canonicalInitialTier = normalizeTierAlias(meta.initialTier, meta.phase);
  const canonicalLastBilledTier = meta.lastBilledTier
    ? normalizeTierAlias(meta.lastBilledTier, meta.phase)
    : null;

  if (snapModel !== meta.currentModel) {
    const resolvedThinking =
      snapThinking ??
      resolveTierTarget(config, provider, inferred.tier, meta.phase).thinkingOptionId ??
      meta.currentThinking ??
      null;
    const specialist = config.specialists.find((s) => s.id === meta.role);
    let nextPhase: HarnessPhase = meta.phase;
    if (inferred.isKnownTierModel && !isReadOnlyRoleOrSpecialist(meta.role, specialist)) {
      if (inferred.tier === "plan" || inferred.tier === "deep") {
        nextPhase = "design";
      } else if (inferred.tier === "review") {
        nextPhase = "review";
      } else {
        nextPhase = "exec";
      }
    }
    const enteringDesign = nextPhase === "design" && meta.phase !== "design";
    return {
      meta: {
        ...meta,
        initialTier: canonicalInitialTier,
        currentTier: inferred.tier,
        currentModel: snapModel,
        currentThinking: resolvedThinking,
        phase: nextPhase,
        autoDowngradedAtTurn: enteringDesign ? null : meta.autoDowngradedAtTurn,
        downgradeReason: enteringDesign ? null : meta.downgradeReason,
        lastBilledTier: canonicalLastBilledTier,
        userModelLocked: !inferred.isRouterManagedNonMax,
        tierMatchedRule: "runtime_sync:external_model_change",
      },
      changed: true,
      bypassed: false,
    };
  }

  const canonicalCurrentTier = normalizeTierAlias(meta.currentTier, meta.phase);
  const isLegacyTier = canonicalCurrentTier !== meta.currentTier;
  let nextCurrentTier = meta.currentTier;
  if (isLegacyTier) {
    nextCurrentTier = inferred.isKnownTierModel ? inferred.tier : canonicalCurrentTier;
  }
  const baseThinking = meta.currentThinking ?? null;
  const nextThinking = snapThinking ?? baseThinking;

  if (
    nextCurrentTier !== meta.currentTier ||
    canonicalInitialTier !== meta.initialTier ||
    canonicalLastBilledTier !== meta.lastBilledTier ||
    nextThinking !== baseThinking
  ) {
    return {
      meta: {
        ...meta,
        initialTier: canonicalInitialTier,
        currentTier: nextCurrentTier,
        currentThinking: nextThinking,
        lastBilledTier: canonicalLastBilledTier,
      },
      changed: true,
      bypassed: false,
    };
  }

  return { meta, changed: false, bypassed: false };
}

export interface PlanPermissionInspection {
  isNonExemptWrite: boolean;
  isWritableInheritSubagent: boolean;
  isWriteTool?: boolean;
}

/**
 * Inspects a pending permission request during design/review phases to detect
 * non-exempt code writes or writable `Model="inherit"` subagent delegations.
 */
export function inspectPermissionRequestInPlan(params: {
  toolName?: string | null;
  kind?: string | null;
  input?: Record<string, unknown> | null;
  docWhitelistPattern?: string;
}): PlanPermissionInspection {
  const toolName = String(params.toolName || "").trim();
  const kind = String(params.kind || "")
    .trim()
    .toLowerCase();

  if (EXIT_PLAN_MODE_TOOL_PATTERN.test(toolName) || kind === "plan") {
    return { isNonExemptWrite: false, isWritableInheritSubagent: false, isWriteTool: false };
  }

  if (INVOKE_SUBAGENT_TOOL_PATTERN.test(toolName)) {
    const typeName = extractSubagentTypeName([params.input ?? null]);
    const rawModel = String(params.input?.Model ?? params.input?.model ?? "")
      .trim()
      .toLowerCase();
    const modelParam = rawModel || "inherit";
    const isWritableInheritSubagent =
      Boolean(typeName) && !isReadOnlySubagentType(typeName) && modelParam === "inherit";
    return { isNonExemptWrite: false, isWritableInheritSubagent, isWriteTool: false };
  }

  const isWriteTool = WRITE_TOOL_NAME_PATTERN.test(toolName) || kind === "edit" || kind === "write";
  if (!isWriteTool) {
    return { isNonExemptWrite: false, isWritableInheritSubagent: false, isWriteTool: false };
  }

  const docRegex = params.docWhitelistPattern ? compileSafeRegex(params.docWhitelistPattern) : null;
  const paths = extractPathsFromTool({ input: params.input ?? {} });
  const isNonExemptWrite = paths.length === 0 || !paths.every((p) => isExemptDocPath(p, docRegex));
  return { isNonExemptWrite, isWritableInheritSubagent: false, isWriteTool: true };
}
