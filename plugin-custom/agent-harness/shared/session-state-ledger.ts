import {
  reconcileRuntimeHarnessMetadata,
  resolveRestoredRoleOnStepDown,
} from "./lifecycle-state.js";
import type { TurnPolicyDecision } from "./turn-policy-engine.js";
import {
  type DomainRole,
  type EffectiveHarnessConfig,
  HARNESS_METADATA_VERSION,
  type HarnessActiveTurnSnapshot,
  type HarnessAgentMetadata,
  type HarnessAuthority,
  type HarnessDowngradeReason,
  type HarnessPhase,
  type MatrixTier,
} from "./types.js";

export interface LedgerDesiredState {
  role: DomainRole;
  initialTier: MatrixTier;
  tier: MatrixTier;
  model: string | null;
  thinking: string | null;
  phase: HarnessPhase;
  roleMatchedRule: string;
  tierMatchedRule: string;
  authority: HarnessAuthority;
  epochId: number;
  epochStartTurn: number;
  epochCompletedTurns: number;
  userModelLocked: boolean;
  roleLockedByLabel: boolean;
  previousRole: DomainRole | null;
  previousRoleMatchedRule: string | null;
  resumeModeId: string | null;
}

export interface LedgerLastBilledState {
  tier: MatrixTier | null;
  model: string | null;
  thinking: string | null;
}

export interface SessionStateLedger {
  version: number;
  desired: LedgerDesiredState;
  activeTurn: HarnessActiveTurnSnapshot | null;
  lastBilled: LedgerLastBilledState;
  turnCount: number;
  planTurnCount: number;
  writeToolDetectedInPlan: boolean;
  handoffSuggestedAtTurn: number | null;
  autoDowngradedAtTurn: number | null;
  downgradeReason: HarnessDowngradeReason | null;
  lastProcessedTurnId: string | null;
}

export interface InitLedgerParams {
  role: DomainRole;
  tier: MatrixTier;
  model: string | null;
  thinking: string | null;
  phase: HarnessPhase;
  roleMatchedRule: string;
  tierMatchedRule: string;
  userModelLocked: boolean;
  roleLockedByLabel: boolean;
  authority?: HarnessAuthority;
  resumeModeId?: string | null;
}

/**
 * Creates a fresh tri-state session ledger on initial agent creation.
 */
export function initLedger(params: InitLedgerParams): SessionStateLedger {
  const authority: HarnessAuthority =
    params.authority ??
    (params.tier === "max" || params.userModelLocked ? "pinned_session" : "auto");

  return {
    version: HARNESS_METADATA_VERSION,
    desired: {
      role: params.role,
      initialTier: params.tier,
      tier: params.tier,
      model: params.model,
      thinking: params.thinking,
      phase: params.phase,
      roleMatchedRule: params.roleMatchedRule,
      tierMatchedRule: params.tierMatchedRule,
      authority,
      epochId: 1,
      epochStartTurn: 0,
      epochCompletedTurns: 0,
      userModelLocked: params.userModelLocked,
      roleLockedByLabel: params.roleLockedByLabel,
      previousRole: null,
      previousRoleMatchedRule: null,
      resumeModeId: params.resumeModeId ?? null,
    },
    activeTurn: null,
    lastBilled: {
      tier: null,
      model: null,
      thinking: null,
    },
    turnCount: 0,
    planTurnCount: 0,
    writeToolDetectedInPlan: false,
    handoffSuggestedAtTurn: null,
    autoDowngradedAtTurn: null,
    downgradeReason: null,
    lastProcessedTurnId: null,
  };
}

/**
 * Converts persisted `HarnessAgentMetadata` (v1 or v2) into an immutable `SessionStateLedger`.
 */
export function ledgerFromMetadata(meta: HarnessAgentMetadata): SessionStateLedger {
  let epochCompletedTurns: number;
  if (typeof meta.epochCompletedTurns === "number") {
    epochCompletedTurns = Math.max(0, meta.epochCompletedTurns);
  } else if (meta.phase === "design") {
    epochCompletedTurns = Math.max(0, meta.planTurnCount);
  } else {
    epochCompletedTurns = Math.max(0, meta.turnCount);
  }

  const epochId = typeof meta.epochId === "number" && meta.epochId >= 1 ? meta.epochId : 1;
  const epochStartTurn =
    typeof meta.epochStartTurn === "number"
      ? Math.max(0, meta.epochStartTurn)
      : Math.max(0, meta.turnCount - epochCompletedTurns);

  let authority: HarnessAuthority = meta.authority ?? "auto";
  if (!meta.authority) {
    if (meta.currentTier === "max" || meta.userModelLocked) {
      authority = "pinned_session";
    }
  }

  return {
    version: meta.version || HARNESS_METADATA_VERSION,
    desired: {
      role: meta.role,
      initialTier: meta.initialTier,
      tier: meta.currentTier,
      model: meta.currentModel ?? null,
      thinking: meta.currentThinking ?? null,
      phase: meta.phase,
      roleMatchedRule: meta.roleMatchedRule,
      tierMatchedRule: meta.tierMatchedRule,
      authority,
      epochId,
      epochStartTurn,
      epochCompletedTurns,
      userModelLocked: meta.userModelLocked,
      roleLockedByLabel: meta.roleLockedByLabel,
      previousRole: meta.previousRole ?? null,
      previousRoleMatchedRule: meta.previousRoleMatchedRule ?? null,
      resumeModeId: meta.resumeModeId ?? null,
    },
    activeTurn: meta.activeTurn ?? null,
    lastBilled: {
      tier: meta.lastBilledTier ?? null,
      model: meta.lastBilledModel ?? null,
      thinking: meta.lastBilledThinking ?? null,
    },
    turnCount: meta.turnCount,
    planTurnCount: meta.planTurnCount,
    writeToolDetectedInPlan: meta.writeToolDetectedInPlan,
    handoffSuggestedAtTurn: meta.handoffSuggestedAtTurn,
    autoDowngradedAtTurn: meta.autoDowngradedAtTurn,
    downgradeReason: meta.downgradeReason,
    lastProcessedTurnId: meta.lastProcessedTurnId,
  };
}

/**
 * Losslessly projects the tri-state ledger back into wire-compatible `HarnessAgentMetadata`.
 */
export function ledgerToMetadata(ledger: SessionStateLedger): HarnessAgentMetadata {
  const d = ledger.desired;
  return {
    version: ledger.version,
    role: d.role,
    initialTier: d.initialTier,
    currentTier: d.tier,
    currentModel: d.model,
    phase: d.phase,
    roleMatchedRule: d.roleMatchedRule,
    tierMatchedRule: d.tierMatchedRule,
    userModelLocked: d.userModelLocked,
    roleLockedByLabel: d.roleLockedByLabel,
    turnCount: ledger.turnCount,
    planTurnCount: ledger.planTurnCount,
    writeToolDetectedInPlan: ledger.writeToolDetectedInPlan,
    handoffSuggestedAtTurn: ledger.handoffSuggestedAtTurn,
    autoDowngradedAtTurn: ledger.autoDowngradedAtTurn,
    downgradeReason: ledger.downgradeReason,
    lastProcessedTurnId: ledger.lastProcessedTurnId,
    resumeModeId: d.resumeModeId,
    lastBilledTier: ledger.lastBilled.tier,
    lastBilledModel: ledger.lastBilled.model,
    currentThinking: d.thinking,
    lastBilledThinking: ledger.lastBilled.thinking,
    previousRole: d.previousRole,
    previousRoleMatchedRule: d.previousRoleMatchedRule,
    authority: d.authority,
    epochId: d.epochId,
    epochStartTurn: d.epochStartTurn,
    epochCompletedTurns: d.epochCompletedTurns,
    activeTurn: ledger.activeTurn,
  };
}

function resolvePreTurnPreviousRole(
  prev: LedgerDesiredState,
  nextPhase: HarnessPhase,
  phaseChanged: boolean,
): { previousRole: string | null; previousRoleMatchedRule: string | null } {
  let previousRole = prev.previousRole;
  let previousRoleMatchedRule = prev.previousRoleMatchedRule;
  if (!phaseChanged) {
    return { previousRole, previousRoleMatchedRule };
  }
  if (nextPhase === "design" || nextPhase === "review") {
    if (prev.phase === "exec" && !prev.roleLockedByLabel) {
      previousRole = prev.role;
      previousRoleMatchedRule = prev.roleMatchedRule;
    }
  } else if (nextPhase === "exec") {
    previousRole = null;
    previousRoleMatchedRule = null;
  }
  return { previousRole, previousRoleMatchedRule };
}

function resolvePreTurnDowngradeFields(
  ledger: SessionStateLedger,
  decision: TurnPolicyDecision,
  enteringDesign: boolean,
): { autoDowngradedAtTurn: number | null; downgradeReason: HarnessDowngradeReason | null } {
  if (decision.downgradeReason !== null) {
    return {
      autoDowngradedAtTurn: ledger.turnCount,
      downgradeReason: decision.downgradeReason,
    };
  }
  if (enteringDesign) {
    return { autoDowngradedAtTurn: null, downgradeReason: null };
  }
  return {
    autoDowngradedAtTurn: ledger.autoDowngradedAtTurn,
    downgradeReason: ledger.downgradeReason,
  };
}

/**
 * Applies a pre-turn policy decision to `desired` without mutating any frozen `activeTurn`.
 * Phase transitions increment `epochId` and reset `epochCompletedTurns` to `0`.
 */
export function applyPreTurnDecision(
  ledger: SessionStateLedger,
  decision: TurnPolicyDecision,
  resolvedTarget: {
    model: string | null;
    thinkingOptionId: string | null;
    resumeModeId?: string | null;
  },
): SessionStateLedger {
  const prev = ledger.desired;
  const phaseChanged = decision.phase !== prev.phase;
  const preserveAuthority = prev.authority === "label_lock" || prev.authority === "pinned_session";
  const nextAuthority: HarnessAuthority = preserveAuthority
    ? prev.authority
    : (decision.nextAuthority ?? prev.authority);

  if (!decision.changed && nextAuthority === prev.authority) {
    return ledger;
  }

  const { previousRole, previousRoleMatchedRule } = resolvePreTurnPreviousRole(
    prev,
    decision.phase,
    phaseChanged,
  );
  const enteringDesign = phaseChanged && decision.phase === "design";
  const downgradeFields = resolvePreTurnDowngradeFields(ledger, decision, enteringDesign);
  const resumeModeId =
    resolvedTarget.resumeModeId === undefined ? prev.resumeModeId : resolvedTarget.resumeModeId;

  return {
    ...ledger,
    desired: {
      ...prev,
      role: decision.role,
      tier: decision.tier,
      model: resolvedTarget.model ?? prev.model,
      thinking: resolvedTarget.thinkingOptionId ?? prev.thinking,
      phase: decision.phase,
      roleMatchedRule: decision.roleMatchedRule,
      tierMatchedRule: decision.tierMatchedRule,
      authority: nextAuthority,
      epochId: phaseChanged ? prev.epochId + 1 : prev.epochId,
      epochStartTurn: phaseChanged ? ledger.turnCount : prev.epochStartTurn,
      epochCompletedTurns: phaseChanged ? 0 : prev.epochCompletedTurns,
      previousRole,
      previousRoleMatchedRule,
      resumeModeId,
    },
    planTurnCount: enteringDesign ? 0 : ledger.planTurnCount,
    autoDowngradedAtTurn: downgradeFields.autoDowngradedAtTurn,
    downgradeReason: downgradeFields.downgradeReason,
    writeToolDetectedInPlan: enteringDesign ? false : ledger.writeToolDetectedInPlan,
  };
}

/**
 * Freezes billing/model state for the currently executing turn inside `activeTurn`.
 * Never touches `desired` so concurrent mid-turn manual switches remain isolated.
 */
export function freezeActiveTurn(
  ledger: SessionStateLedger,
  turnId: string,
  override?: Partial<Omit<HarnessActiveTurnSnapshot, "turnId">>,
): SessionStateLedger {
  const d = ledger.desired;
  return {
    ...ledger,
    activeTurn: {
      turnId,
      tier: override?.tier ?? d.tier,
      model: override?.model !== undefined ? override.model : d.model,
      thinking: override?.thinking !== undefined ? override.thinking : d.thinking,
      phase: override?.phase ?? d.phase,
      epochId: override?.epochId !== undefined ? override.epochId : d.epochId,
    },
  };
}

export interface SettleTurnAfterParams {
  turnId?: string | null;
  status?: string | null;
  detectedCodeWrite?: boolean;
}

const FAILED_OR_CANCELLED_STATUSES = new Set([
  "cancelled",
  "canceled",
  "aborted",
  "error",
  "failed",
  "interrupted",
]);

/**
 * Settles billing and epoch progress when a turn finishes or is interrupted.
 * Always bills strictly from `activeTurn`, and only increments `epochCompletedTurns`
 * when the turn succeeded in the exact same `epochId` as `desired`.
 */
export function settleTurnAfter(
  ledger: SessionStateLedger,
  params: SettleTurnAfterParams,
): SessionStateLedger {
  const normalizedTurnId = params.turnId?.trim() || null;
  if (normalizedTurnId && ledger.lastProcessedTurnId === normalizedTurnId) {
    return ledger;
  }

  const billingSnapshot: HarnessActiveTurnSnapshot = ledger.activeTurn ?? {
    turnId: normalizedTurnId ?? `turn-${ledger.turnCount + 1}`,
    tier: ledger.desired.tier,
    model: ledger.desired.model,
    thinking: ledger.desired.thinking,
    phase: ledger.desired.phase,
    epochId: ledger.desired.epochId,
  };

  const normalizedStatus = params.status?.trim().toLowerCase() ?? "";
  const isSuccessfulCompletion =
    !normalizedStatus || !FAILED_OR_CANCELLED_STATUSES.has(normalizedStatus);
  const sameEpoch = (billingSnapshot.epochId ?? ledger.desired.epochId) === ledger.desired.epochId;

  const nextEpochCompletedTurns =
    isSuccessfulCompletion && sameEpoch
      ? ledger.desired.epochCompletedTurns + 1
      : ledger.desired.epochCompletedTurns;

  return {
    ...ledger,
    desired: {
      ...ledger.desired,
      epochCompletedTurns: nextEpochCompletedTurns,
    },
    activeTurn: null,
    lastBilled: {
      tier: billingSnapshot.tier,
      model: billingSnapshot.model,
      thinking: billingSnapshot.thinking,
    },
    turnCount: ledger.turnCount + 1,
    planTurnCount:
      isSuccessfulCompletion && sameEpoch && ledger.desired.phase === "design"
        ? ledger.planTurnCount + 1
        : ledger.planTurnCount,
    writeToolDetectedInPlan:
      ledger.writeToolDetectedInPlan ||
      Boolean(params.detectedCodeWrite && ledger.desired.phase === "design"),
    lastProcessedTurnId: normalizedTurnId ?? ledger.lastProcessedTurnId,
  };
}

export interface ApplyManualSwitchParams {
  targetTier: MatrixTier;
  targetPhase: HarnessPhase;
  targetModel: string;
  targetThinking?: string | null;
  reason?: string;
  pinMode?: boolean;
  resumeModeId?: string | null;
  config?: EffectiveHarnessConfig | null;
}

function resolveManualSwitchRoles(
  prev: LedgerDesiredState,
  targetPhase: HarnessPhase,
  phaseChanged: boolean,
  config?: EffectiveHarnessConfig,
): {
  nextRole: string;
  nextRoleMatchedRule: string;
  previousRole: string | null;
  previousRoleMatchedRule: string | null;
} {
  if (!phaseChanged || prev.roleLockedByLabel) {
    return {
      nextRole: prev.role,
      nextRoleMatchedRule: prev.roleMatchedRule,
      previousRole: prev.previousRole,
      previousRoleMatchedRule: prev.previousRoleMatchedRule,
    };
  }

  if (targetPhase === "design" || targetPhase === "review") {
    const previousRole = prev.phase === "exec" ? prev.role : prev.previousRole;
    const previousRoleMatchedRule =
      prev.phase === "exec" ? prev.roleMatchedRule : prev.previousRoleMatchedRule;
    const targetSpecId = targetPhase === "design" ? "architect" : "review";
    const matchedSpec = config?.specialists.find((s) => s.id === targetSpecId && s.enabled);
    return {
      nextRole: matchedSpec ? matchedSpec.id : prev.role,
      nextRoleMatchedRule: matchedSpec ? `manual_switch:${targetPhase}` : prev.roleMatchedRule,
      previousRole,
      previousRoleMatchedRule,
    };
  }

  const restored = resolveRestoredRoleOnStepDown(
    {
      role: prev.role,
      roleMatchedRule: prev.roleMatchedRule,
      previousRole: prev.previousRole,
      previousRoleMatchedRule: prev.previousRoleMatchedRule,
      roleLockedByLabel: prev.roleLockedByLabel,
    },
    {
      effectiveConfig: config,
      allowPlanningRoleFallback: false,
    },
  );
  return {
    nextRole: restored.role,
    nextRoleMatchedRule: restored.roleMatchedRule,
    previousRole: null,
    previousRoleMatchedRule: null,
  };
}

function resolveManualSwitchAuthority(
  prevAuthority: HarnessAuthority,
  params: ApplyManualSwitchParams,
): HarnessAuthority {
  if (params.pinMode === true || params.targetTier === "max") {
    return "pinned_session";
  }
  if (prevAuthority === "label_lock") {
    return "label_lock";
  }
  return "user_epoch";
}

function resolveManualSwitchDowngradeFields(
  ledger: SessionStateLedger,
  targetPhase: HarnessPhase,
  isManualStepDown: boolean,
): { autoDowngradedAtTurn: number | null; downgradeReason: HarnessDowngradeReason | null } {
  if (targetPhase === "design") {
    return { autoDowngradedAtTurn: null, downgradeReason: null };
  }
  if (isManualStepDown) {
    return { autoDowngradedAtTurn: ledger.turnCount, downgradeReason: "manual_switch" };
  }
  return {
    autoDowngradedAtTurn: ledger.autoDowngradedAtTurn,
    downgradeReason: ledger.downgradeReason,
  };
}

/**
 * Applies a manual user switch (from Harness Popover or RPC).
 * Starts a fresh `epochId`, grants `user_epoch` or `pinned_session` authority,
 * and intentionally leaves any running `activeTurn` untouched so its delayed
 * completion/cancellation never corrupts the newly started epoch.
 */
export function applyManualSwitch(
  ledger: SessionStateLedger,
  params: ApplyManualSwitchParams,
): SessionStateLedger {
  const prev = ledger.desired;
  const phaseChanged = params.targetPhase !== prev.phase;
  const tierChanged = params.targetTier !== prev.tier;
  const isPurePinToggle = typeof params.pinMode === "boolean" && !phaseChanged && !tierChanged;
  if (isPurePinToggle) {
    return setPinAuthority(ledger, params.pinMode!);
  }
  const advanceEpoch = phaseChanged || tierChanged;

  const roles = resolveManualSwitchRoles(
    prev,
    params.targetPhase,
    phaseChanged,
    params.config ?? undefined,
  );
  const nextAuthority = resolveManualSwitchAuthority(prev.authority, params);
  const wasPlanning = prev.phase === "design" || prev.tier === "plan" || prev.tier === "deep";
  const isExecTier = params.targetTier === "fast" || params.targetTier === "standard";
  const isManualStepDown = params.targetPhase === "exec" && wasPlanning && isExecTier;
  const downgradeFields = resolveManualSwitchDowngradeFields(
    ledger,
    params.targetPhase,
    isManualStepDown,
  );
  const resumeModeId = params.resumeModeId === undefined ? prev.resumeModeId : params.resumeModeId;

  return {
    ...ledger,
    desired: {
      ...prev,
      role: roles.nextRole,
      roleMatchedRule: roles.nextRoleMatchedRule,
      tier: params.targetTier,
      model: params.targetModel,
      thinking: params.targetThinking ?? prev.thinking,
      phase: params.targetPhase,
      tierMatchedRule: "rpc:manual_switch",
      authority: nextAuthority,
      epochId: advanceEpoch ? prev.epochId + 1 : prev.epochId,
      epochStartTurn: advanceEpoch ? ledger.turnCount : prev.epochStartTurn,
      epochCompletedTurns: advanceEpoch ? 0 : prev.epochCompletedTurns,
      userModelLocked: nextAuthority === "pinned_session",
      previousRole: roles.previousRole,
      previousRoleMatchedRule: roles.previousRoleMatchedRule,
      resumeModeId,
    },
    autoDowngradedAtTurn: downgradeFields.autoDowngradedAtTurn,
    downgradeReason: downgradeFields.downgradeReason,
    writeToolDetectedInPlan:
      params.targetPhase === "design" ? false : ledger.writeToolDetectedInPlan,
  };
}

/**
 * Transitions the session cleanly into `exec` (`standard`) from `agent.permission.before`
 * or `agent.permission.after` (`ExitPlanMode`), advancing `epochId`, resetting `epochCompletedTurns`,
 * and keeping `lastBilled` / `activeTurn` strictly isolated.
 */
export function applyPermissionStepDown(
  ledger: SessionStateLedger,
  params: {
    role: string;
    roleMatchedRule: string;
    previousRole: string | null;
    previousRoleMatchedRule: string | null;
    targetModel: string | null;
    targetThinking: string | null;
    downgradeReason: "write_tool_in_plan" | "plan_approved";
    autoDowngradedAtTurn: number;
    markWriteToolDetectedInPlan?: boolean;
    resumeModeId?: string | null;
  },
): SessionStateLedger {
  const prev = ledger.desired;
  return {
    ...ledger,
    desired: {
      ...prev,
      role: params.role,
      roleMatchedRule: params.roleMatchedRule,
      previousRole: params.previousRole,
      previousRoleMatchedRule: params.previousRoleMatchedRule,
      tier: "standard",
      model: params.targetModel ?? prev.model,
      thinking: params.targetThinking ?? prev.thinking,
      phase: "exec",
      authority: prev.authority === "label_lock" ? "label_lock" : "auto",
      epochId: prev.epochId + 1,
      epochStartTurn: ledger.turnCount,
      epochCompletedTurns: 0,
      resumeModeId: params.resumeModeId !== undefined ? params.resumeModeId : prev.resumeModeId,
    },
    writeToolDetectedInPlan: params.markWriteToolDetectedInPlan
      ? true
      : ledger.writeToolDetectedInPlan,
    autoDowngradedAtTurn: params.autoDowngradedAtTurn,
    downgradeReason: params.downgradeReason,
  };
}

/**
 * Toggles explicit session pin lock without mutating current tier, model, or epoch counters.
 */
export function setPinAuthority(ledger: SessionStateLedger, pinned: boolean): SessionStateLedger {
  const prev = ledger.desired;
  if (prev.authority === "label_lock") {
    return ledger;
  }
  const nextAuthority: HarnessAuthority = pinned ? "pinned_session" : "auto";
  return {
    ...ledger,
    desired: {
      ...prev,
      authority: nextAuthority,
      userModelLocked: pinned,
    },
  };
}

/**
 * Reconciles external native model selector changes or legacy tier aliases (`flash | deep | lite`)
 * against the runtime agent snapshot, granting a protected `user_epoch` when the model changed externally.
 */
export function reconcileExternalSnapshot(
  ledger: SessionStateLedger,
  params: {
    snapshot: unknown;
    provider: string;
    config: EffectiveHarnessConfig;
  },
): {
  ledger: SessionStateLedger;
  changed: boolean;
  bypassed: boolean;
  externalModelChanged: boolean;
} {
  const currentMeta = ledgerToMetadata(ledger);
  const reconciled = reconcileRuntimeHarnessMetadata({
    meta: currentMeta,
    snapshot: params.snapshot,
    provider: params.provider,
    config: params.config,
  });

  if (reconciled.bypassed || !reconciled.changed) {
    return {
      ledger,
      changed: reconciled.changed,
      bypassed: reconciled.bypassed,
      externalModelChanged: false,
    };
  }

  const nextLedger = ledgerFromMetadata(reconciled.meta);
  const externalModelChanged =
    reconciled.meta.tierMatchedRule === "runtime_sync:external_model_change" &&
    reconciled.meta.currentModel !== currentMeta.currentModel;

  if (!externalModelChanged) {
    return {
      ledger: nextLedger,
      changed: true,
      bypassed: false,
      externalModelChanged: false,
    };
  }

  let nextAuthority: HarnessAuthority = "user_epoch";
  if (nextLedger.desired.authority === "label_lock") {
    nextAuthority = "label_lock";
  } else if (nextLedger.desired.tier === "max") {
    nextAuthority = "pinned_session";
  }

  return {
    ledger: {
      ...nextLedger,
      desired: {
        ...nextLedger.desired,
        authority: nextAuthority,
        epochId: ledger.desired.epochId + 1,
        epochStartTurn: ledger.turnCount,
        epochCompletedTurns: 0,
      },
    },
    changed: true,
    bypassed: false,
    externalModelChanged: true,
  };
}
