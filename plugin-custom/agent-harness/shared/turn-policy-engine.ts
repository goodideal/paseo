import { compileSafeRegex } from "./config-resolver.js";
import {
  buildRoleDecision,
  coerceAutoRoutingTier,
  defaultPhaseForTier,
  detectExplicitPathDomainPrior,
  FAST_CONVENTIONAL_PREFIX_SET,
  findSlashCommandRoute,
  isControlSlashCommand,
  lookupSpecialist,
  sanitizePromptForRouting,
  STANDARD_CONVENTIONAL_PREFIX_SET,
  stripPromptEnvelopes,
} from "./intent-detector.js";
import {
  hasStrongExecTransitionIntent,
  isDisqualifiedExecIntentText,
  matchesStrongExecPatterns,
  normalizeAffirmativePhrase,
  resolveRestoredRoleOnStepDown,
  shouldStepDownOnUserExecIntent,
} from "./lifecycle-state.js";
import type {
  DomainRole,
  DomainRoleDecision,
  EffectiveHarnessConfig,
  HarnessAuthority,
  HarnessDowngradeReason,
  HarnessPhase,
  HarnessSpecialistConfig,
  MatrixTier,
} from "./types.js";

export type TurnPolicyStage = "create" | "pre_turn";

export type AssistantConversationState = "IDLE" | "CLARIFYING" | "PROPOSAL_READY" | "EXECUTING";

export interface TurnPolicyScores {
  plan: number;
  exec: number;
  review: number;
  margin: number;
  durationMs: number;
}

export interface TurnPolicyInput {
  stage: TurnPolicyStage;
  text?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  modeId?: string | null;
  workflowPhase?: string | null;
  workflowTier?: string | null;
  isUnattendedWorkflow?: boolean;
  isBypassed?: boolean;
  config?: EffectiveHarnessConfig | null;
  homeDir?: string;
  currentRole?: DomainRole;
  previousRole?: DomainRole | null;
  previousRoleMatchedRule?: string | null;
  roleLockedByLabel?: boolean;
  userModelLocked?: boolean;
  authority?: HarnessAuthority;
  epochId?: number;
  epochCompletedTurns?: number;
  currentTier?: MatrixTier;
  currentPhase?: HarnessPhase;
  isReadOnly?: boolean;
  assistantState?: AssistantConversationState;
  assistantAwaitingClarification?: boolean;
  handoffInvoked?: boolean;
  customConfirmWords?: string[];
}

export interface TurnPolicyDecision {
  role: DomainRole;
  tier: MatrixTier;
  phase: HarnessPhase;
  roleMatchedRule: string;
  tierMatchedRule: string;
  roleLocked: boolean;
  changed: boolean;
  transitionKind: "initial_route" | "plan_approved" | "auto_downgrade" | "auto_upgrade" | "none";
  downgradeReason: HarnessDowngradeReason | null;
  skipReason: string | null;
  nextAuthority?: HarnessAuthority;
  scores: TurnPolicyScores;
  signals: string[];
  roleDecision: DomainRoleDecision;
}

const EXPLICIT_KEEP_PLAN_PATTERN =
  /(?:^|[\s，,。；;])(?:保持(?:在)?\s*plan(?:\s*模式)?(?:\s*(?:下)?(?:继续|即可|吧))?|继续(?:使用?|待在|留在)\s*plan(?:\s*模式)?|stay\s+in\s+plan|keep\s+plan)(?:[，,。!！.;；\s]|$)/i;

const EXPLICIT_SWITCH_PLAN_PATTERN =
  /(?:^|[\s，,。；;])(?:请|先|麻烦)?(?:切(?:换)?(?:回|到|至)\s*plan(?:\s*模式)?|进入(?:到)?\s*(?:plan\s*模式|规划模式)|switch\s+to\s+plan|enter\s+plan\s+mode)(?:[，,。!！.;；\s]|$)/i;

const EXPLICIT_SWITCH_STANDARD_PATTERN =
  /(?:^|[\s，,。；;])(?:请|先|麻烦)?(?:切(?:换)?(?:回|到|至)\s*standard(?:\s*模式)?|退出\s*plan(?:\s*模式)?|exit\s+plan(?:\s*mode)?|switch\s+to\s+standard)(?:[，,。!！.;；\s]|$)/i;

const EXPLICIT_SWITCH_REVIEW_PATTERN =
  /(?:^|[\s，,。；;])(?:请|先|麻烦)?(?:切(?:换)?(?:回|到|至)\s*review(?:\s*模式)?|进入\s*review(?:\s*模式)?|switch\s+to\s+review)(?:[，,。!！.;；\s]|$)/i;

const NEGATIVE_PLAN_DISCUSSION_PATTERN =
  /(?:不要|别|不用|无需|跳过|停止|拒绝|不必)\s*(?:再)?(?:讨论|规划|设计|聊|分析|出)(?:什么|任何|太多)?(?:技术|架构|产品)?(?:方案|架构|规划|设计|需求)?/i;

const DIRECT_EXEC_CN_PATTERN =
  /(?:直接(?:改|写|实现|修复|执行|动手|开始写代码|开始改代码|开干)|立刻(?:改|写|修复))/i;

const CN_PLAN_DISCUSSION_PATTERN =
  /(?:需要|想要?|打算|准备|开始|好好|深入|仔细|先|一起|咱们|我们|帮你|请你)?(?:讨论|探讨|聊一聊|梳理|规划|制定|设计|重新设计|重设|评估|对齐|构思|深挖|调研|研究|探索|提出|给出|输出|编写|撰写|起草|拟定|产出|整理|拆解|做(?:个|一个|一版|份)|出(?:个|一份|一版))[^\n。；;!?！？]{0,40}(?:产品需求|功能需求|需求|技术方案|架构方案|设计方案|实施方案|方案|计划|规划|算法|策略|规范|架构|spec|prd|plan|design)(?![^\n。；;]{0,12}(?:的时候|之时))/i;

const CN_NO_CODE_YET_PATTERN =
  /(?:暂不|先不|先别|不要|别急着|不急着)(?:改代码|写代码|修改|实现|动代码|动手|编辑)|只读不写|只分析不(?:改|写|动)|先只(?:分析|讨论|看方案)/i;

const STOP_PATCHING_REDESIGN_PATTERN =
  /(?:不(?:应该|要)?只做修修补补|不要头疼医头|彻底重新设计|系统性重构方案)/i;

const EN_PLAN_PHRASE_PATTERN =
  /\b(?:let'?s\s+(?:discuss|design|plan|architect|brainstorm|think\s+through)|make\s+a\s+plan|design\s+(?:doc|proposal|spec|architecture)|product\s+requirements?|technical\s+(?:design|proposal|plan)|re-?design\s+the)\b/i;

const PLAN_DOMAIN_KEYWORD_PATTERN =
  /(?:产品需求|技术方案|架构方案|实施方案|实现计划|架构设计|设计方案|算法设计|需求分析|系统架构|权衡取舍|\b(?:prd|rfc|openspec|adr|architecture|trade-?offs?|roadmap|milestone)\b)/i;

const PM_PRODUCT_SIGNAL_PATTERN =
  /(?:产品需求|用户故事|核心痛点|验收标准|边界场景|用户旅程图|服务蓝图|故事地图|需求追溯矩阵|\b(?:user\s+stor(?:y|ies)|prd|product\s+requirements?|acceptance\s+criteria|user\s+journey|service\s+blueprint|story\s+map)\b)/i;

const EXPLICIT_PM_PERSONA_PATTERN =
  /(?:作为\s*(?:产品经理|产品负责人|产品设计|PM)(?:\s*(?:的)?(?:角度|视角|立场|身份))?|(?:站在|从)\s*(?:产品经理|产品负责人|产品设计|PM)\s*(?:的)?(?:角度|视角|立场|身份)|(?:产品经理|PM)\s*(?:角度|视角))/i;

const EXPLICIT_ARCH_PERSONA_PATTERN =
  /(?:作为\s*(?:系统架构师|架构师|技术负责人|CTO)(?:\s*(?:的)?(?:角度|视角|立场|身份))?|(?:站在|从)\s*(?:系统架构师|架构师|技术负责人|CTO)\s*(?:的)?(?:角度|视角|立场|身份)|架构师\s*(?:角度|视角))/i;

const OPEN_DESIGN_INQUIRY_PATTERN =
  /(?:有什么(?:好的?|更好的?|成熟的?|可行的?|推荐的?|现成的?|其他|别的)?(?:技术|架构|实现|设计|优化|解决)?(?:方案|方法|思路|办法|策略|建议|最佳实践)|(?:还有|有哪些)(?:什么|哪些)?(?:可以尝试|可行|更好|可选|替代)的?(?:方案|方法|思路|策略|路径)|(?:考虑|思考|构思|琢磨|想)(?:一下|一想)?(?:如何|怎么)(?:进行)?(?:优化|重构|设计|改进|改造|解耦|演进)|(?:我有一个|有个)(?:产品|架构|技术|设计)?(?:想法|设想|思路|构想)[：:，,]|(?:如何|怎么)(?:能|才能|去)?(?:做到|实现|设计|解耦|整合|演进)[^。！？\n]{0,35}[?？]\s*(?:还是说|或者说|抑或)|(?:是否可以|能不能|可不可以|有没有可能)(?:通过|采用|引入|借助|基于|利用)[^。！？\n]{2,55}(?:整合|解耦|替代|实现|重构|抽象|统一|治理))/i;

const DIAGNOSTIC_CONSULT_PREFIX_GUARD = /^\s*(?:检查最近|看看日志|看下报错|排查)/i;

const PRODUCT_DESIGN_CONSULT_PATTERN =
  /(?:(?:为何不把|为什么不把|是不是(?:应该|可以把|把))[^\n]{2,90}|如果(?:把|将|用户|后台)[^\n]{2,90}|(?:但我依然)?认为[^\n]{2,90}(?:应该|一定要)[^\n]{0,60}|还需要增加[^\n]{2,60})(?:你觉得呢|你认为呢|你怎么看|你建议(?:多少|怎么|如何)|效果会不会更好|是不是更合(?:理|适))[?？]?/i;

const GAP_ANALYSIS_PLAN_PATTERN =
  /(?:(?:与|和)\s*[\w.-]+(?:\s+[\w.-]+)?\s*相比|对比\s*[\w.-]+|审阅|走查)[^\n。；;]{0,45}(?:存在哪些缺失|有哪些缺失|分析问题和缺失|缺失和问题|功能缺失|差距和不足)|(?:存在哪些|有哪些)(?:功能)?缺失(?:和问题|与不足)?/i;

const PLAN_SKILL_MENTION_PATTERN =
  /(?<!(?:不(?:要|必|需)?|无需|别|勿)\s*)(?:使用|(?<!使)用|走|启动)\s*(?:grill[\s-]?me|grilling|deliver-prd|codebase-design|domain-modeling|improve-codebase-architecture|diagram-design)(?:\s*skill)?/i;

const AGENT_CALLBACK_NOTIFICATION_PATTERN =
  /^\s*Agent\s+[0-9a-f-]{8,}\s+\([^\n]+\)\s+(?:finished|needs permission|was closed|errored|stopped)\b/i;

const EXEC_PLAN_NOUN_GUARD = /(?:重构|修改|实现|修复|调整)(?:的)?(?:方案|计划|设计|思路|策略)/i;

const EXEC_ACTION_PATTERN =
  /(?:修复|修一下|修掉|改一下|重构|实现一下|写一个|新增一个|删掉|移除|跑一下|运行|执行测试|执行命令|排查并修复|定位并修复|\b(?:fix\s+(?:this|the|a)|implement\s+(?:this|the|a)|refactor\b|patch\b|add\s+(?:a|the)\s+(?:test|button|endpoint|field)|run\s+(?:vitest|test|build|lint)))\b/i;

const DIAGNOSTIC_INSPECT_PATTERN =
  /(?:排查|调试|复现|查一下|检查一下|检查最近|看看日志|看下报错|报错|异常|崩溃|故障|\b(?:debug|troubleshoot|stack\s*trace|exception|regression|failing\s+test|500|404)\b)/i;

const CODE_TARGET_NOUN_PATTERN =
  /(?:接口|函数|(?<!好|好的|更好|更好的|可行|可行的|推荐|推荐的|现成|现成的|有效|有效的|类似|类似的|上述|什么|哪些|这种|那种|其他|别的|解决)方法|组件|样式|按钮|单测|测试|报错|日志|构建|编译|\b(?:bug|fix|endpoint|component|test|vitest|typecheck|lint|css|tsx|sql)\b)/i;

const EXPLICIT_REVIEW_INTENT_PATTERN =
  /(?:代码审查|审查(?:代码|变更|改动|分支|PR|diff)|安全审计|做个?\s*review|帮忙?\s*review|\b(?:code\s+review|review\s+(?:this|the|my)?\s*(?:pr|branch|diff|changes|code)|security\s+audit|audit\s+the)\b)/i;

const REVIEW_KEYWORD_PATTERN = /(?:审查|审计|评审|\b(?:review|audit)\b)/i;

const NUMBERED_MARKER_SPLIT_PATTERN =
  /(?:^|[。；;\n\s])(?:[一二三四五六七八九十]+、|\d+[.)．、,，]|\(\d+\)|（[一二三四五六七八九十\d]+）)/;

const SEGMENT_AFFIRMATIVE_PATTERN =
  /(?:^|\s)(?:同意|确认|可以|没问题|按此执行|按这个来|好|好的|行|go|go ahead|let'?s go|ok|okay|yes|lgtm|approved|proceed|ship it|then go)(?:\s|$)/i;

const CONTINUING_PLAN_CAUTION_PATTERN =
  /(?:[?？]$|但是|不过|还有疑问|再讨论|再想想|重新设计|先别改|不要改|暂不|方案还需)/i;

/**
 * Checks numbered multi-clause approvals such as `"一、保持底部没有 Tab。二、同意。三、同意"`
 * without allowing open questions or disqualifying plan-discussion clauses through.
 */
export function hasMultiItemNumberedApproval(
  userText: string,
  customConfirmWords?: string[],
): boolean {
  const trimmed = userText.trim();
  if (!trimmed || trimmed.length > 200) {
    return false;
  }
  if (isDisqualifiedExecIntentText(trimmed) || CONTINUING_PLAN_CAUTION_PATTERN.test(trimmed)) {
    return false;
  }
  if (!NUMBERED_MARKER_SPLIT_PATTERN.test(trimmed)) {
    return false;
  }

  const rawClauses = trimmed
    .split(/[。；;\n]+/)
    .map((c) => c.trim())
    .filter(Boolean);
  if (rawClauses.length === 0) {
    return false;
  }

  const customNormSet = new Set(
    (customConfirmWords ?? []).map((w) => normalizeAffirmativePhrase(w)).filter(Boolean),
  );

  for (const clause of rawClauses) {
    const cleanedClause = clause
      .replace(
        /^[一二三四五六七八九十]+、|^\d+[.)．、,，]\s*|^\(\d+\)\s*|^（[一二三四五六七八九十\d]+）\s*/,
        "",
      )
      .trim();
    const normalized = normalizeAffirmativePhrase(cleanedClause);
    if (
      SEGMENT_AFFIRMATIVE_PATTERN.test(cleanedClause) ||
      (normalized && customNormSet.has(normalized)) ||
      /\b(?:then\s+)?(?:go|proceed|ship\s+it|do\s+it)\b/i.test(cleanedClause)
    ) {
      return true;
    }
  }
  return false;
}

interface PlanAxisRule {
  pattern: RegExp;
  weight: number;
  signal: string;
  allowDuringPastBug?: boolean;
  excludeIf?: RegExp;
  addPmSignalOnMatch?: boolean | RegExp;
}

const PLAN_AXIS_RULES: readonly PlanAxisRule[] = [
  { pattern: CN_PLAN_DISCUSSION_PATTERN, weight: 0.55, signal: "cn_plan_discussion" },
  {
    pattern: CN_NO_CODE_YET_PATTERN,
    weight: 0.4,
    signal: "cn_no_code_yet",
    allowDuringPastBug: true,
  },
  {
    pattern: STOP_PATCHING_REDESIGN_PATTERN,
    weight: 0.35,
    signal: "stop_patching_redesign",
    allowDuringPastBug: true,
  },
  { pattern: EN_PLAN_PHRASE_PATTERN, weight: 0.45, signal: "en_plan_phrase" },
  { pattern: PLAN_DOMAIN_KEYWORD_PATTERN, weight: 0.25, signal: "plan_domain_keyword" },
  { pattern: PM_PRODUCT_SIGNAL_PATTERN, weight: 0.2, signal: "pm_product_signal" },
  {
    pattern: EXPLICIT_PM_PERSONA_PATTERN,
    weight: 0.6,
    signal: "explicit_pm_persona",
    addPmSignalOnMatch: true,
  },
  { pattern: EXPLICIT_ARCH_PERSONA_PATTERN, weight: 0.6, signal: "explicit_arch_persona" },
  { pattern: OPEN_DESIGN_INQUIRY_PATTERN, weight: 0.55, signal: "open_design_inquiry" },
  {
    pattern: PRODUCT_DESIGN_CONSULT_PATTERN,
    weight: 0.55,
    signal: "product_design_consult",
    excludeIf: DIAGNOSTIC_CONSULT_PREFIX_GUARD,
    addPmSignalOnMatch: /(?:产品|用户|客户|交互|体验|界面|页面)/,
  },
  { pattern: GAP_ANALYSIS_PLAN_PATTERN, weight: 0.5, signal: "gap_analysis_plan" },
  {
    pattern: PLAN_SKILL_MENTION_PATTERN,
    weight: 0.6,
    signal: "plan_skill_mention",
    addPmSignalOnMatch: /grill|prd|diagram/i,
  },
];

function scorePlanAxis(
  matchText: string,
  suppressPlanSignals: boolean,
  isNegativePlanDiscussion: boolean,
  signals: string[],
): number {
  let plan = 0;
  for (const rule of PLAN_AXIS_RULES) {
    const allowed = rule.allowDuringPastBug ? !isNegativePlanDiscussion : !suppressPlanSignals;
    if (!allowed || rule.excludeIf?.test(matchText) || !rule.pattern.test(matchText)) {
      continue;
    }
    plan += rule.weight;
    signals.push(rule.signal);
    const shouldAddPm =
      rule.addPmSignalOnMatch === true ||
      (rule.addPmSignalOnMatch instanceof RegExp && rule.addPmSignalOnMatch.test(matchText));
    if (shouldAddPm && !signals.includes("pm_product_signal")) {
      signals.push("pm_product_signal");
    }
  }
  return plan;
}

/**
 * Pure deterministic scoring of user intent into competing Plan / Exec / Review axes.
 */
export function computeTurnIntentScores(matchText: string): {
  plan: number;
  exec: number;
  review: number;
  signals: string[];
} {
  const trimmed = matchText.trim();
  if (AGENT_CALLBACK_NOTIFICATION_PATTERN.test(trimmed)) {
    return {
      plan: 0,
      exec: 0,
      review: 0,
      signals: ["agent_lifecycle_callback"],
    };
  }

  const signals: string[] = [];
  let exec = 0;
  let review = 0;

  const isPastBugReport =
    /(?:的时候|之时)/.test(matchText) &&
    /(?:并没有|没有从|没有自动|未自动|为什么没|总是没)/.test(matchText);
  const isNegativePlanDiscussion = NEGATIVE_PLAN_DISCUSSION_PATTERN.test(matchText);

  if (isPastBugReport) {
    exec += 0.4;
    signals.push("past_bug_report");
  }
  if (isNegativePlanDiscussion) {
    exec += 0.55;
    signals.push("negative_plan_discussion");
  }

  const suppressPlanSignals = isPastBugReport || isNegativePlanDiscussion;
  const plan = scorePlanAxis(matchText, suppressPlanSignals, isNegativePlanDiscussion, signals);

  if (!isDisqualifiedExecIntentText(trimmed) && matchesStrongExecPatterns(trimmed)) {
    exec += 0.6;
    signals.push("strong_exec_intent");
  } else if (DIRECT_EXEC_CN_PATTERN.test(matchText)) {
    exec += 0.5;
    signals.push("direct_exec_cn");
  } else if (EXEC_ACTION_PATTERN.test(matchText) && !EXEC_PLAN_NOUN_GUARD.test(matchText)) {
    exec += 0.5;
    signals.push("exec_action");
  }
  if (DIAGNOSTIC_INSPECT_PATTERN.test(matchText)) {
    exec += 0.35;
    signals.push("diagnostic_inspect");
  }
  if (CODE_TARGET_NOUN_PATTERN.test(matchText)) {
    exec += 0.25;
    signals.push("code_target_noun");
  }

  if (EXPLICIT_REVIEW_INTENT_PATTERN.test(matchText)) {
    review += 0.65;
    signals.push("explicit_review_intent");
  } else if (REVIEW_KEYWORD_PATTERN.test(matchText)) {
    review += 0.3;
    signals.push("review_keyword");
  }

  return {
    plan: Math.round(plan * 100) / 100,
    exec: Math.round(exec * 100) / 100,
    review: Math.round(review * 100) / 100,
    signals,
  };
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function buildFinalScores(
  raw: { plan: number; exec: number; review: number },
  startMs: number,
): TurnPolicyScores {
  const vals = [raw.plan, raw.exec, raw.review].sort((a, b) => b - a);
  return {
    plan: raw.plan,
    exec: raw.exec,
    review: raw.review,
    margin: Math.round((vals[0] - vals[1]) * 100) / 100,
    durationMs: Math.round((nowMs() - startMs) * 1000) / 1000,
  };
}

function resolveCandidatePlanRole(params: {
  roleLocked: boolean;
  currentRole: DomainRole;
  signals: string[];
  config?: EffectiveHarnessConfig | null;
}): { role: DomainRole; roleMatchedRule: string } {
  if (params.roleLocked) {
    return { role: params.currentRole, roleMatchedRule: "role_locked" };
  }
  if (params.signals.includes("pm_product_signal")) {
    const pmSpec = lookupSpecialist("pm", params.config);
    if (pmSpec?.enabled) {
      return { role: pmSpec.id, roleMatchedRule: "policy:plan_pm" };
    }
  }
  const archSpec = lookupSpecialist("architect", params.config);
  if (archSpec?.enabled) {
    return { role: archSpec.id, roleMatchedRule: "policy:plan_architect" };
  }
  return { role: params.currentRole, roleMatchedRule: "policy:plan_keep_role" };
}

function resolveInitialRoleForExec(params: {
  matchText: string;
  currentRole: DomainRole;
  roleMatchedRule: string;
  roleLocked: boolean;
  config?: EffectiveHarnessConfig | null;
}): { role: DomainRole; roleMatchedRule: string } {
  if (params.roleLocked || !params.matchText) {
    return { role: params.currentRole, roleMatchedRule: params.roleMatchedRule };
  }
  if (params.config?.specialists) {
    for (const specialist of params.config.specialists) {
      if (
        !specialist.enabled ||
        specialist.id === "orchestrator" ||
        !specialist.matchPatterns.length
      ) {
        continue;
      }
      for (const patternStr of specialist.matchPatterns) {
        const regex = compileSafeRegex(patternStr);
        if (regex?.test(params.matchText)) {
          return {
            role: specialist.id,
            roleMatchedRule: `custom_pattern:${specialist.id}`,
          };
        }
      }
    }
  }
  const pathPriorRole = detectExplicitPathDomainPrior(params.matchText);
  if (pathPriorRole) {
    const priorSpec = lookupSpecialist(pathPriorRole, params.config);
    if (priorSpec && priorSpec.id !== "orchestrator") {
      return {
        role: priorSpec.id,
        roleMatchedRule: `path_prior:${pathPriorRole}`,
      };
    }
  }
  return { role: params.currentRole, roleMatchedRule: params.roleMatchedRule };
}

/**
 * Zero-latency (< 0.5ms) local bidirectional turn routing policy engine.
 * Replaces external HTTP LLM classification with three deterministic layers:
 * 1) Authority lease, labels, workflow tags, slash commands, explicit switch phrases
 * 2) Competing Plan / Exec / Review scoring with hysteresis thresholds
 * 3) Epoch-isolated and assistant-state-aware design/review step-down
 */
type MakeDecisionFn = (
  overrides: Omit<Partial<TurnPolicyDecision>, "scores"> & {
    tier: MatrixTier;
    phase: HarnessPhase;
    tierMatchedRule: string;
    scores?: { plan: number; exec: number; review: number };
    signals?: string[];
  },
) => TurnPolicyDecision;

interface TurnPolicyContext {
  input: TurnPolicyInput;
  config?: EffectiveHarnessConfig;
  fallbackRole: DomainRole;
  fallbackTier: MatrixTier;
  matchText: string;
  sanitizedText: string;
  role: DomainRole;
  roleMatchedRule: string;
  roleLocked: boolean;
  matchedSpecialist: HarnessSpecialistConfig | undefined;
  currentTier: MatrixTier;
  currentPhase: HarnessPhase;
  makeDecision: MakeDecisionFn;
}

function resolveInitialLabelRole(
  input: TurnPolicyInput,
  fallbackRole: DomainRole,
): {
  role: DomainRole;
  roleMatchedRule: string;
  roleLocked: boolean;
  matchedSpecialist: HarnessSpecialistConfig | undefined;
} {
  let role: DomainRole = input.currentRole ?? fallbackRole;
  let roleMatchedRule = "default_general";
  let roleLocked = Boolean(input.roleLockedByLabel);
  let matchedSpecialist = lookupSpecialist(role, input.config);

  for (const labelKey of ["role", "profile"] as const) {
    const rawLabel = input.labels?.[labelKey]?.trim().toLowerCase();
    if (!rawLabel) continue;
    const found = lookupSpecialist(rawLabel, input.config);
    if (found) {
      matchedSpecialist = found;
      role = found.id;
      roleMatchedRule = `label:${labelKey}`;
      roleLocked = true;
      break;
    }
  }

  return { role, roleMatchedRule, roleLocked, matchedSpecialist };
}

function resolveWorkflowDefaultTier(
  rawWorkflowTier: string,
  phase: HarnessPhase,
  fallbackTier: MatrixTier,
): MatrixTier {
  if (rawWorkflowTier) {
    return coerceAutoRoutingTier(rawWorkflowTier, phase);
  }
  if (phase === "design") {
    return "plan";
  }
  if (phase === "review") {
    return "review";
  }
  return fallbackTier;
}

function resolveExplicitTransitionKind(
  stage: "create" | "pre_turn",
  changed: boolean,
  activeKind: "auto_upgrade" | "auto_downgrade",
): "initial_route" | "auto_upgrade" | "auto_downgrade" | "none" {
  if (stage === "create") {
    return "initial_route";
  }
  return changed ? activeKind : "none";
}

function resolveSlashTransitionKind(
  stage: "create" | "pre_turn",
  changed: boolean,
  nextPhase: HarnessPhase,
  currentPhase: HarnessPhase,
): "initial_route" | "auto_upgrade" | "auto_downgrade" | "none" {
  if (stage === "create") {
    return "initial_route";
  }
  if (!changed) {
    return "none";
  }
  if (nextPhase === "exec" && (currentPhase === "design" || currentPhase === "review")) {
    return "auto_downgrade";
  }
  return "auto_upgrade";
}

function evaluatePreTurnAuthorityLocks(ctx: TurnPolicyContext): TurnPolicyDecision | null {
  const { input, roleLocked, matchedSpecialist, currentTier, currentPhase, makeDecision } = ctx;
  if (input.stage !== "pre_turn") {
    return null;
  }
  if (input.authority === "pinned_session") {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "authority:pinned_session",
      skipReason: "authority:pinned_session",
    });
  }
  if (input.userModelLocked) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "model_locked_manual",
      skipReason: "model_locked_manual",
    });
  }
  if (input.authority === "label_lock" || (roleLocked && matchedSpecialist?.lockTierOnLabel)) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "authority:label_lock",
      skipReason: "authority:label_lock",
    });
  }
  if (currentTier === "max") {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "manual_max_tier",
      skipReason: "manual_max_tier",
    });
  }
  return null;
}

function evaluateWorkflowLabelGuard(ctx: TurnPolicyContext): TurnPolicyDecision | null {
  const { input, fallbackTier, currentTier, currentPhase, makeDecision } = ctx;
  const rawWorkflowPhase = (input.workflowPhase ?? input.labels?.["paseo.workflow.phase"] ?? "")
    .trim()
    .toLowerCase();
  const rawWorkflowTier = (
    input.workflowTier ??
    input.labels?.["paseo.workflow.tier"] ??
    ""
  ).trim();
  if (
    rawWorkflowPhase !== "design" &&
    rawWorkflowPhase !== "review" &&
    rawWorkflowPhase !== "exec"
  ) {
    return null;
  }
  const phase: HarnessPhase = rawWorkflowPhase;
  const tier = resolveWorkflowDefaultTier(rawWorkflowTier, phase, fallbackTier);
  const changed = input.stage === "create" || phase !== currentPhase || tier !== currentTier;
  return makeDecision({
    tier,
    phase,
    tierMatchedRule: `workflow:phase_${phase}`,
    changed,
    transitionKind: input.stage === "create" ? "initial_route" : "none",
    nextAuthority: "label_lock",
  });
}

function evaluateEmptyPromptGuard(ctx: TurnPolicyContext): TurnPolicyDecision {
  const {
    input,
    config,
    fallbackTier,
    roleLocked,
    matchedSpecialist,
    currentTier,
    currentPhase,
    makeDecision,
  } = ctx;
  if (input.stage !== "create") {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "empty_prompt",
      skipReason: "empty_prompt",
    });
  }
  const initialTier = matchedSpecialist?.preferredTier
    ? coerceAutoRoutingTier(matchedSpecialist.preferredTier)
    : fallbackTier;
  const isLabelTierLocked = Boolean(roleLocked && matchedSpecialist?.lockTierOnLabel);
  return makeDecision({
    tier: initialTier,
    phase: defaultPhaseForTier(initialTier, config),
    tierMatchedRule: isLabelTierLocked ? "label:role_tier" : "default_empty",
    changed: true,
    transitionKind: "initial_route",
    nextAuthority: isLabelTierLocked ? "label_lock" : "auto",
  });
}

interface BypassRoleResolution {
  role: DomainRole;
  roleMatchedRule: string;
  scores?: { plan: number; exec: number; review: number };
  signals?: string[];
}

function resolveBypassCommandOrSwitchRole(ctx: TurnPolicyContext): BypassRoleResolution | null {
  const { config, matchText, role } = ctx;
  if (EXPLICIT_KEEP_PLAN_PATTERN.test(matchText) || EXPLICIT_SWITCH_PLAN_PATTERN.test(matchText)) {
    const planRole = resolveCandidatePlanRole({
      roleLocked: false,
      currentRole: role,
      signals: [],
      config,
    });
    return { ...planRole, signals: ["explicit_switch_plan"] };
  }
  if (EXPLICIT_SWITCH_REVIEW_PATTERN.test(matchText)) {
    const reviewSpec = lookupSpecialist("review", config);
    if (reviewSpec?.enabled) {
      return {
        role: reviewSpec.id,
        roleMatchedRule: "explicit_switch:review",
        signals: ["explicit_switch_review"],
      };
    }
  }
  const matchedSlash = findSlashCommandRoute(matchText);
  const slashSpec = matchedSlash?.role ? lookupSpecialist(matchedSlash.role, config) : undefined;
  if (matchedSlash && slashSpec?.enabled) {
    return {
      role: slashSpec.id,
      roleMatchedRule: `slash:${matchedSlash.command}`,
      signals: [`slash:${matchedSlash.command}`],
    };
  }
  return null;
}

function resolveBypassScoredRole(
  ctx: TurnPolicyContext,
  rawScores: ReturnType<typeof computeTurnIntentScores>,
): BypassRoleResolution {
  const { config, matchText, role, roleMatchedRule, roleLocked } = ctx;
  if (
    rawScores.plan >= 0.45 &&
    rawScores.plan >= rawScores.exec + 0.15 &&
    rawScores.plan >= rawScores.review
  ) {
    const planRole = resolveCandidatePlanRole({
      roleLocked: false,
      currentRole: role,
      signals: rawScores.signals,
      config,
    });
    return { ...planRole, scores: rawScores, signals: rawScores.signals };
  }
  if (
    rawScores.review >= 0.5 &&
    rawScores.review >= rawScores.exec + 0.15 &&
    rawScores.review > rawScores.plan
  ) {
    const reviewSpec = lookupSpecialist("review", config);
    if (reviewSpec?.enabled) {
      return {
        role: reviewSpec.id,
        roleMatchedRule: "policy:create_review",
        scores: rawScores,
        signals: rawScores.signals,
      };
    }
  }
  const execRole = resolveInitialRoleForExec({
    matchText,
    currentRole: role,
    roleMatchedRule,
    roleLocked,
    config,
  });
  return { ...execRole, scores: rawScores, signals: rawScores.signals };
}

function resolveBypassRole(ctx: TurnPolicyContext): BypassRoleResolution {
  const { matchText, sanitizedText, role, roleMatchedRule, roleLocked } = ctx;
  if (roleLocked || !matchText || AGENT_CALLBACK_NOTIFICATION_PATTERN.test(matchText)) {
    return { role, roleMatchedRule };
  }
  const explicitOrSlash = resolveBypassCommandOrSwitchRole(ctx);
  if (explicitOrSlash) {
    return explicitOrSlash;
  }
  return resolveBypassScoredRole(ctx, computeTurnIntentScores(sanitizedText || matchText));
}

function evaluateLayer1HardGuards(ctx: TurnPolicyContext): TurnPolicyDecision | null {
  const { input, matchText, currentTier, currentPhase, makeDecision } = ctx;

  if (input.isBypassed) {
    const resolvedBypassRole = resolveBypassRole(ctx);
    return makeDecision({
      role: resolvedBypassRole.role,
      roleMatchedRule: resolvedBypassRole.roleMatchedRule,
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "bypass",
      skipReason: "harness_bypassed",
      scores: resolvedBypassRole.scores,
      signals: resolvedBypassRole.signals,
    });
  }

  if (isControlSlashCommand(matchText)) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "control_slash_command",
      skipReason: "control_slash_command",
    });
  }

  if (AGENT_CALLBACK_NOTIFICATION_PATTERN.test(matchText)) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "agent_lifecycle_callback",
      skipReason: "agent_lifecycle_callback",
      signals: ["agent_lifecycle_callback"],
    });
  }

  const workflowGuard = evaluateWorkflowLabelGuard(ctx);
  if (workflowGuard) {
    return workflowGuard;
  }

  const preTurnLockResult = evaluatePreTurnAuthorityLocks(ctx);
  if (preTurnLockResult) {
    return preTurnLockResult;
  }

  if (input.stage === "create" && input.modeId?.trim().toLowerCase() === "plan") {
    return makeDecision({
      tier: "plan",
      phase: "design",
      tierMatchedRule: "mode:plan",
      changed: true,
      transitionKind: "initial_route",
    });
  }

  if (!matchText) {
    return evaluateEmptyPromptGuard(ctx);
  }

  return null;
}

function evaluateExplicitStandardSwitch(ctx: TurnPolicyContext): TurnPolicyDecision {
  const {
    input,
    config,
    fallbackTier,
    role,
    roleMatchedRule,
    roleLocked,
    currentTier,
    currentPhase,
    makeDecision,
  } = ctx;
  const changed =
    input.stage === "create" || currentPhase !== "exec" || currentTier !== fallbackTier;
  const isReturningFromPlanning =
    input.stage === "pre_turn" && (currentPhase === "design" || currentPhase === "review");
  const restored = isReturningFromPlanning
    ? resolveRestoredRoleOnStepDown(
        {
          role,
          roleMatchedRule,
          previousRole: input.previousRole,
          previousRoleMatchedRule: input.previousRoleMatchedRule,
          roleLockedByLabel: roleLocked,
        },
        {
          effectiveConfig: config,
          allowPlanningRoleFallback: true,
        },
      )
    : { role, roleMatchedRule };
  return makeDecision({
    role: restored.role,
    roleMatchedRule: restored.roleMatchedRule,
    tier: fallbackTier,
    phase: "exec",
    tierMatchedRule: "explicit_switch:standard",
    changed,
    transitionKind: resolveExplicitTransitionKind(input.stage, changed, "auto_downgrade"),
    downgradeReason: changed && input.stage === "pre_turn" ? "explicit_exec_intent" : null,
    nextAuthority: "user_epoch",
    signals: ["explicit_switch_standard"],
  });
}

function evaluateExplicitReviewSwitch(ctx: TurnPolicyContext): TurnPolicyDecision {
  const {
    input,
    config,
    role,
    roleMatchedRule,
    roleLocked,
    currentTier,
    currentPhase,
    makeDecision,
  } = ctx;
  const reviewSpec =
    !roleLocked && input.stage === "create" ? lookupSpecialist("review", config) : undefined;
  const nextRole = reviewSpec?.enabled && !reviewSpec.readonly ? reviewSpec.id : role;
  const changed = input.stage === "create" || currentPhase !== "review" || currentTier !== "review";
  return makeDecision({
    role: nextRole,
    roleMatchedRule: nextRole !== role ? "explicit_switch:review" : roleMatchedRule,
    tier: "review",
    phase: "review",
    tierMatchedRule: "explicit_switch:review",
    changed,
    transitionKind: resolveExplicitTransitionKind(input.stage, changed, "auto_upgrade"),
    nextAuthority: "user_epoch",
    signals: ["explicit_switch_review"],
  });
}

function evaluateExplicitSwitchPhrases(ctx: TurnPolicyContext): TurnPolicyDecision | null {
  const {
    input,
    config,
    matchText,
    role,
    roleMatchedRule,
    roleLocked,
    currentTier,
    currentPhase,
    makeDecision,
  } = ctx;

  if (EXPLICIT_KEEP_PLAN_PATTERN.test(matchText) || EXPLICIT_SWITCH_PLAN_PATTERN.test(matchText)) {
    const isKeep = EXPLICIT_KEEP_PLAN_PATTERN.test(matchText);
    const planRole = resolveCandidatePlanRole({
      roleLocked,
      currentRole: role,
      signals: [],
      config,
    });
    const changed = input.stage === "create" || currentPhase !== "design" || currentTier !== "plan";
    return makeDecision({
      role: planRole.role,
      roleMatchedRule: changed ? planRole.roleMatchedRule : roleMatchedRule,
      tier: "plan",
      phase: "design",
      tierMatchedRule: isKeep ? "explicit_keep:plan" : "explicit_switch:plan",
      changed,
      transitionKind: resolveExplicitTransitionKind(input.stage, changed, "auto_upgrade"),
      nextAuthority: "user_epoch",
      signals: [isKeep ? "explicit_keep_plan" : "explicit_switch_plan"],
    });
  }

  if (EXPLICIT_SWITCH_STANDARD_PATTERN.test(matchText)) {
    return evaluateExplicitStandardSwitch(ctx);
  }

  if (EXPLICIT_SWITCH_REVIEW_PATTERN.test(matchText)) {
    return evaluateExplicitReviewSwitch(ctx);
  }

  return null;
}

function evaluateLayer1CommandsAndPrefixes(ctx: TurnPolicyContext): TurnPolicyDecision | null {
  const explicitResult = evaluateExplicitSwitchPhrases(ctx);
  if (explicitResult) {
    return explicitResult;
  }

  const matchedSlash = findSlashCommandRoute(ctx.matchText);
  if (matchedSlash) {
    return evaluateSlashRoute(ctx, matchedSlash);
  }

  if (ctx.input.stage === "create") {
    return evaluateCreateConventionalCommit(ctx);
  }

  return null;
}

function resolveSlashTargetRole(
  ctx: TurnPolicyContext,
  matchedSlash: NonNullable<ReturnType<typeof findSlashCommandRoute>>,
): { role: DomainRole; roleMatchedRule: string } {
  const { input, config, role, roleMatchedRule, roleLocked, currentPhase } = ctx;
  if (roleLocked) {
    return { role, roleMatchedRule };
  }
  if (matchedSlash.role) {
    const slashSpec = lookupSpecialist(matchedSlash.role, config);
    const readonlyForbiddenOnWritable =
      input.stage === "pre_turn" &&
      !input.isReadOnly &&
      Boolean(slashSpec?.readonly || matchedSlash.phase === "review");
    if (slashSpec && !readonlyForbiddenOnWritable) {
      return { role: slashSpec.id, roleMatchedRule: `slash:${matchedSlash.command}` };
    }
    return { role, roleMatchedRule };
  }
  const shouldRestore =
    input.stage === "pre_turn" &&
    matchedSlash.phase === "exec" &&
    (currentPhase === "design" || currentPhase === "review");
  if (!shouldRestore) {
    return { role, roleMatchedRule };
  }
  return resolveRestoredRoleOnStepDown(
    {
      role,
      roleMatchedRule,
      previousRole: input.previousRole,
      previousRoleMatchedRule: input.previousRoleMatchedRule,
      roleLockedByLabel: roleLocked,
    },
    {
      effectiveConfig: config,
      allowPlanningRoleFallback: true,
    },
  );
}

function evaluateSlashRoute(
  ctx: TurnPolicyContext,
  matchedSlash: NonNullable<ReturnType<typeof findSlashCommandRoute>>,
): TurnPolicyDecision {
  const { input, config, roleLocked, matchedSpecialist, currentTier, currentPhase, makeDecision } =
    ctx;
  const resolvedRole = resolveSlashTargetRole(ctx, matchedSlash);
  const isLabelTierLocked = Boolean(roleLocked && matchedSpecialist?.lockTierOnLabel);
  const tier: MatrixTier = isLabelTierLocked
    ? coerceAutoRoutingTier(
        matchedSpecialist?.preferredTier || matchedSlash.tier,
        matchedSlash.phase,
      )
    : matchedSlash.tier;
  const phase: HarnessPhase = isLabelTierLocked
    ? defaultPhaseForTier(tier, config)
    : matchedSlash.phase;
  const changed = input.stage === "create" || phase !== currentPhase || tier !== currentTier;
  const transitionKind = resolveSlashTransitionKind(input.stage, changed, phase, currentPhase);

  return makeDecision({
    role: resolvedRole.role,
    roleMatchedRule: resolvedRole.roleMatchedRule,
    tier,
    phase,
    tierMatchedRule: `slash:${matchedSlash.command}`,
    changed,
    transitionKind,
    downgradeReason: transitionKind === "auto_downgrade" ? "explicit_exec_intent" : null,
    nextAuthority: isLabelTierLocked ? "label_lock" : "auto",
    signals: [`slash:${matchedSlash.command}`],
  });
}

function evaluateCreateConventionalCommit(ctx: TurnPolicyContext): TurnPolicyDecision | null {
  const { config, matchText, roleLocked, matchedSpecialist, makeDecision } = ctx;
  const convMatch = /^([a-z]+)(?:\([^)\n]{1,40}\))?!?\s*[:：]/i.exec(matchText);
  if (!convMatch?.[1]) {
    return null;
  }
  const prefix = convMatch[1].toLowerCase();
  const matchedFast = FAST_CONVENTIONAL_PREFIX_SET.has(prefix);
  const matchedStandard = STANDARD_CONVENTIONAL_PREFIX_SET.has(prefix);
  if (!matchedFast && !matchedStandard) {
    return null;
  }
  const convTier: MatrixTier = matchedFast ? "fast" : "standard";
  const isLabelTierLocked = Boolean(roleLocked && matchedSpecialist?.lockTierOnLabel);
  const tier = isLabelTierLocked
    ? coerceAutoRoutingTier(matchedSpecialist?.preferredTier || convTier)
    : convTier;
  const phase = isLabelTierLocked ? defaultPhaseForTier(tier, config) : "exec";
  return makeDecision({
    tier,
    phase,
    tierMatchedRule: `conventional:${prefix}`,
    changed: true,
    transitionKind: "initial_route",
    nextAuthority: isLabelTierLocked ? "label_lock" : "auto",
    signals: [`conventional:${prefix}`],
  });
}

function evaluateCreateCompetitiveRouting(
  ctx: TurnPolicyContext,
  rawScores: ReturnType<typeof computeTurnIntentScores>,
): TurnPolicyDecision {
  const {
    config,
    fallbackTier,
    matchText,
    role,
    roleMatchedRule,
    roleLocked,
    matchedSpecialist,
    makeDecision,
  } = ctx;

  if (roleLocked && matchedSpecialist?.lockTierOnLabel) {
    const tier = coerceAutoRoutingTier(matchedSpecialist.preferredTier || fallbackTier);
    return makeDecision({
      tier,
      phase: defaultPhaseForTier(tier, config),
      tierMatchedRule: "label:role_tier",
      changed: true,
      transitionKind: "initial_route",
      nextAuthority: "label_lock",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }

  if (
    rawScores.plan >= 0.45 &&
    rawScores.plan >= rawScores.exec + 0.15 &&
    rawScores.plan >= rawScores.review
  ) {
    const planRole = resolveCandidatePlanRole({
      roleLocked,
      currentRole: role,
      signals: rawScores.signals,
      config,
    });
    return makeDecision({
      role: planRole.role,
      roleMatchedRule: planRole.roleMatchedRule,
      tier: "plan",
      phase: "design",
      tierMatchedRule: "policy:create_plan",
      changed: true,
      transitionKind: "initial_route",
      nextAuthority: "auto",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }

  if (
    rawScores.review >= 0.5 &&
    rawScores.review >= rawScores.exec + 0.15 &&
    rawScores.review > rawScores.plan
  ) {
    const reviewSpec = !roleLocked ? lookupSpecialist("review", config) : undefined;
    return makeDecision({
      role: reviewSpec?.enabled ? reviewSpec.id : role,
      roleMatchedRule: reviewSpec?.enabled ? "policy:create_review" : roleMatchedRule,
      tier: "review",
      phase: "review",
      tierMatchedRule: "policy:create_review",
      changed: true,
      transitionKind: "initial_route",
      nextAuthority: "auto",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }

  const initialTier = matchedSpecialist?.preferredTier
    ? coerceAutoRoutingTier(matchedSpecialist.preferredTier)
    : fallbackTier;
  const resolvedExecRole = resolveInitialRoleForExec({
    matchText,
    currentRole: role,
    roleMatchedRule,
    roleLocked,
    config,
  });
  return makeDecision({
    role: resolvedExecRole.role,
    roleMatchedRule: resolvedExecRole.roleMatchedRule,
    tier: initialTier,
    phase: defaultPhaseForTier(initialTier, config),
    tierMatchedRule: "policy:create_default",
    changed: true,
    transitionKind: "initial_route",
    nextAuthority: "auto",
    scores: rawScores,
    signals: rawScores.signals,
  });
}

function evaluateExecStepUp(
  ctx: TurnPolicyContext,
  rawScores: ReturnType<typeof computeTurnIntentScores>,
  isUserEpochFirstTurn: boolean,
): TurnPolicyDecision {
  const {
    input,
    config,
    fallbackTier,
    matchText,
    role,
    roleLocked,
    currentTier,
    currentPhase,
    makeDecision,
  } = ctx;

  if (input.isReadOnly || input.isUnattendedWorkflow) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "step_up_skipped",
      skipReason: input.isReadOnly ? "readonly_role" : "unattended_workflow",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }
  if (config?.autoStepUpPlanOnDiscussion === false) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "step_up_skipped",
      skipReason: "auto_step_up_disabled",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }
  if (isUserEpochFirstTurn) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "step_up_skipped",
      skipReason: "authority:user_epoch_first_turn",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }

  if (
    rawScores.plan >= 0.55 &&
    rawScores.plan - rawScores.exec >= 0.2 &&
    rawScores.plan >= rawScores.review
  ) {
    const planRole = resolveCandidatePlanRole({
      roleLocked,
      currentRole: role,
      signals: rawScores.signals,
      config,
    });
    return makeDecision({
      role: planRole.role,
      roleMatchedRule: planRole.roleMatchedRule,
      tier: "plan",
      phase: "design",
      tierMatchedRule: "policy:discussion_step_up",
      changed: true,
      transitionKind: "auto_upgrade",
      nextAuthority: "auto",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }

  if (
    rawScores.review >= 0.65 &&
    rawScores.review - rawScores.exec >= 0.25 &&
    rawScores.review > rawScores.plan
  ) {
    return makeDecision({
      tier: "review",
      phase: "review",
      tierMatchedRule: "policy:review_step_up",
      changed: true,
      transitionKind: "auto_upgrade",
      nextAuthority: "auto",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }

  // Turn 2+ mid-turn recovery when an unlocked interactive session drifted to `fast`
  if (currentTier === "fast" && fallbackTier !== "fast" && matchText.length >= 18) {
    return makeDecision({
      tier: fallbackTier,
      phase: "exec",
      tierMatchedRule: "policy:mid_turn_fast_recovery",
      changed: true,
      transitionKind: "auto_upgrade",
      nextAuthority: "auto",
      scores: rawScores,
      signals: [...rawScores.signals, "mid_turn_fast_recovery"],
    });
  }

  return makeDecision({
    tier: currentTier,
    phase: currentPhase,
    tierMatchedRule: "step_up_skipped",
    skipReason:
      rawScores.plan > 0 || rawScores.review > 0
        ? "hysteresis:below_step_up_threshold"
        : "no_step_up_signal",
    scores: rawScores,
    signals: rawScores.signals,
  });
}

function resolveStepDownGuardSkipReason(
  ctx: TurnPolicyContext,
  rawScores: ReturnType<typeof computeTurnIntentScores>,
): TurnPolicyDecision | null {
  const { input, config, currentTier, currentPhase, makeDecision } = ctx;
  const lifecycleDisabled =
    input.isReadOnly ||
    config?.phaseLifecycleEnabled === false ||
    config?.autoDowngradePlanOnExec === false;
  if (lifecycleDisabled) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "step_down_skipped",
      skipReason: input.isReadOnly ? "readonly_role" : "phase_lifecycle_disabled",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }
  if (input.handoffInvoked) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "step_down_skipped",
      skipReason: "handoff_invoked",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }
  return null;
}

function buildApprovedStepDownDecision(
  ctx: TurnPolicyContext,
  rawScores: ReturnType<typeof computeTurnIntentScores>,
  strongExec: boolean,
): TurnPolicyDecision {
  const {
    input,
    config,
    fallbackTier,
    role,
    roleMatchedRule,
    roleLocked,
    currentPhase,
    makeDecision,
  } = ctx;
  const restored = resolveRestoredRoleOnStepDown(
    {
      role,
      roleMatchedRule,
      previousRole: input.previousRole,
      previousRoleMatchedRule: input.previousRoleMatchedRule,
      roleLockedByLabel: roleLocked,
    },
    {
      effectiveConfig: config,
      allowPlanningRoleFallback: true,
    },
  );
  const isPlanApproval = !strongExec && currentPhase === "design";
  return makeDecision({
    role: restored.role,
    roleMatchedRule: restored.roleMatchedRule,
    tier: fallbackTier,
    phase: "exec",
    tierMatchedRule: strongExec ? "policy:strong_exec_step_down" : "policy:plan_approved_step_down",
    changed: true,
    transitionKind: isPlanApproval ? "plan_approved" : "auto_downgrade",
    downgradeReason: isPlanApproval ? "plan_approved" : "explicit_exec_intent",
    nextAuthority: "auto",
    scores: rawScores,
    signals: [...rawScores.signals, isPlanApproval ? "plan_approved" : "strong_exec"],
  });
}

function evaluateDesignReviewStepDown(
  ctx: TurnPolicyContext,
  rawScores: ReturnType<typeof computeTurnIntentScores>,
  isUserEpochFirstTurn: boolean,
): TurnPolicyDecision {
  const guardResult = resolveStepDownGuardSkipReason(ctx, rawScores);
  if (guardResult) {
    return guardResult;
  }

  const { input, matchText, currentTier, currentPhase, makeDecision } = ctx;
  const strongExec = hasStrongExecTransitionIntent(matchText);

  // Protect Turn 1 of a manual/external user epoch against non-strong confirmations like "继续"
  if (isUserEpochFirstTurn && !strongExec) {
    return makeDecision({
      tier: currentTier,
      phase: currentPhase,
      tierMatchedRule: "step_down_skipped",
      skipReason: "authority:user_epoch_first_turn",
      scores: rawScores,
      signals: rawScores.signals,
    });
  }

  const isClarifying =
    input.assistantState === "CLARIFYING" || Boolean(input.assistantAwaitingClarification);
  const canUseProposalFallback = (input.epochId ?? 1) <= 1 && input.authority !== "user_epoch";
  const proposalTurnBoost =
    canUseProposalFallback && input.assistantState === "PROPOSAL_READY" ? 1 : 0;
  const effectiveEpochTurns = Math.max(input.epochCompletedTurns ?? 0, proposalTurnBoost);
  const isTemporaryReviewOnWritable = currentPhase === "review" && !input.isReadOnly;

  const approvedByIntent = shouldStepDownOnUserExecIntent({
    userText: matchText,
    effectivePlanTurnCount: effectiveEpochTurns,
    assistantAwaitingClarification: isClarifying,
    handoffInvoked: Boolean(input.handoffInvoked),
    isTemporaryReviewOnWritable,
    customConfirmWords: input.customConfirmWords,
  });
  const approvedByNumberedItems =
    currentPhase === "design" &&
    !isClarifying &&
    effectiveEpochTurns >= 1 &&
    hasMultiItemNumberedApproval(matchText, input.customConfirmWords);

  if (approvedByIntent || approvedByNumberedItems) {
    return buildApprovedStepDownDecision(ctx, rawScores, strongExec);
  }

  let skipReason = "no_exec_approval_signal";
  if (isClarifying) {
    skipReason = "assistant_clarifying";
  } else if (effectiveEpochTurns < 1) {
    skipReason = "design_epoch_no_assistant_output";
  } else if (isTemporaryReviewOnWritable) {
    skipReason = "review_phase_requires_strong_exec";
  }

  return makeDecision({
    tier: currentTier,
    phase: currentPhase,
    tierMatchedRule: "step_down_skipped",
    skipReason,
    scores: rawScores,
    signals: rawScores.signals,
  });
}

/**
 * Evaluates turn policy decisions synchronously (< 0.5ms, zero external I/O):
 * 1) Hard guardrails, workflow labels, authority locks, slash commands, explicit commands
 * 2) Zero-latency competitive scoring (`exec -> design` discussion step-up)
 * 3) Epoch-isolated and assistant-state-aware design/review step-down
 */
export function evaluateTurn(input: TurnPolicyInput): TurnPolicyDecision {
  const startMs = nowMs();
  const config = input.config ?? undefined;
  const { homeDir } = input;
  const fallbackRole = config?.defaultFallbackRole ?? "general";
  const fallbackTier = coerceAutoRoutingTier(config?.defaultFallbackTier ?? "standard");
  const matchText = stripPromptEnvelopes(input.text);
  const sanitized = sanitizePromptForRouting(input.text);

  const labelRole = resolveInitialLabelRole(input, fallbackRole);
  const currentTier: MatrixTier = input.currentTier ?? fallbackTier;
  const currentPhase: HarnessPhase = input.currentPhase ?? defaultPhaseForTier(currentTier, config);

  const makeDecision: MakeDecisionFn = (overrides) => {
    const finalRole = overrides.role ?? labelRole.role;
    const finalRoleMatchedRule = overrides.roleMatchedRule ?? labelRole.roleMatchedRule;
    const finalScores = buildFinalScores(
      overrides.scores ?? { plan: 0, exec: 0, review: 0 },
      startMs,
    );
    return {
      role: finalRole,
      tier: overrides.tier,
      phase: overrides.phase,
      roleMatchedRule: finalRoleMatchedRule,
      tierMatchedRule: overrides.tierMatchedRule,
      roleLocked: overrides.roleLocked ?? labelRole.roleLocked,
      changed: overrides.changed ?? false,
      transitionKind: overrides.transitionKind ?? "none",
      downgradeReason: overrides.downgradeReason ?? null,
      skipReason: overrides.skipReason ?? null,
      nextAuthority: overrides.nextAuthority,
      scores: finalScores,
      signals: overrides.signals ?? [],
      roleDecision: buildRoleDecision(finalRole, finalRoleMatchedRule, homeDir, config),
    };
  };

  const ctx: TurnPolicyContext = {
    input,
    config,
    fallbackRole,
    fallbackTier,
    matchText,
    sanitizedText: sanitized,
    role: labelRole.role,
    roleMatchedRule: labelRole.roleMatchedRule,
    roleLocked: labelRole.roleLocked,
    matchedSpecialist: labelRole.matchedSpecialist,
    currentTier,
    currentPhase,
    makeDecision,
  };

  const hardGuardResult = evaluateLayer1HardGuards(ctx);
  if (hardGuardResult) {
    return hardGuardResult;
  }

  const commandOrPrefixResult = evaluateLayer1CommandsAndPrefixes(ctx);
  if (commandOrPrefixResult) {
    return commandOrPrefixResult;
  }

  const rawScores = computeTurnIntentScores(sanitized || matchText);
  if (input.stage === "create") {
    return evaluateCreateCompetitiveRouting(ctx, rawScores);
  }

  const isUserEpochFirstTurn =
    input.authority === "user_epoch" && (input.epochCompletedTurns ?? 0) < 1;

  if (currentPhase === "exec") {
    return evaluateExecStepUp(ctx, rawScores, isUserEpochFirstTurn);
  }

  if (currentPhase === "design" || currentPhase === "review") {
    return evaluateDesignReviewStepDown(ctx, rawScores, isUserEpochFirstTurn);
  }

  return makeDecision({
    tier: currentTier,
    phase: currentPhase,
    tierMatchedRule: "policy:unchanged",
    skipReason: "phase_unchanged",
    scores: rawScores,
    signals: rawScores.signals,
  });
}
