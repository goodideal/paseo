import { describe, expect, it } from "vitest";
import { resolveEffectiveHarnessConfig } from "../shared/config-resolver.js";
import {
  applyManualSwitch,
  applyPermissionStepDown,
  applyPreTurnDecision,
  freezeActiveTurn,
  initLedger,
  ledgerFromMetadata,
  ledgerToMetadata,
  reconcileExternalSnapshot,
  setPinAuthority,
  settleTurnAfter,
} from "../shared/session-state-ledger.js";
import { DEFAULT_AGENT_HARNESS_SETTINGS } from "../shared/settings.js";
import { evaluateTurn } from "../shared/turn-policy-engine.js";
import type { HarnessAgentMetadata } from "../shared/types.js";

const DEFAULT_CFG = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);

describe("SessionStateLedger (tri-state ledger & authority lease)", () => {
  it("smoothly upgrades legacy v1 metadata without v2 fields and round-trips losslessly", () => {
    const legacyV1: HarnessAgentMetadata = {
      version: 1,
      role: "architect",
      initialTier: "standard",
      currentTier: "plan",
      currentModel: "gemini-4-neon",
      currentThinking: "xhigh",
      phase: "design",
      roleMatchedRule: "auto_upgrade",
      tierMatchedRule: "auto_upgrade",
      userModelLocked: false,
      roleLockedByLabel: false,
      turnCount: 4,
      planTurnCount: 2,
      writeToolDetectedInPlan: false,
      handoffSuggestedAtTurn: null,
      autoDowngradedAtTurn: null,
      downgradeReason: null,
      lastProcessedTurnId: "t-4",
      resumeModeId: "full-access",
      lastBilledTier: "standard",
      lastBilledModel: "gemini-4-hydrogen",
      lastBilledThinking: "high",
      previousRole: "general",
      previousRoleMatchedRule: "default_general",
    };

    const ledger = ledgerFromMetadata(legacyV1);
    expect(ledger.desired.authority).toBe("auto");
    expect(ledger.desired.epochId).toBe(1);
    expect(ledger.desired.epochCompletedTurns).toBe(2);
    expect(ledger.desired.epochStartTurn).toBe(2);
    expect(ledger.activeTurn).toBeNull();

    const projected = ledgerToMetadata(ledger);
    expect(projected.authority).toBe("auto");
    expect(projected.epochId).toBe(1);
    expect(projected.epochCompletedTurns).toBe(2);
    expect(projected.planTurnCount).toBe(2);
    expect(ledgerFromMetadata(projected)).toEqual(ledger);
  });

  it("isolates activeTurn billing and epoch counters when switching manually mid-turn", () => {
    let ledger = initLedger({
      role: "general",
      tier: "standard",
      model: "gemini-4-hydrogen",
      thinking: "high",
      phase: "exec",
      roleMatchedRule: "default_general",
      tierMatchedRule: "policy:create_default",
      userModelLocked: false,
      roleLockedByLabel: false,
    });

    // Start turn 1 under standard (epochId = 1)
    ledger = freezeActiveTurn(ledger, "turn-1");
    expect(ledger.activeTurn).toEqual({
      turnId: "turn-1",
      tier: "standard",
      model: "gemini-4-hydrogen",
      thinking: "high",
      phase: "exec",
      epochId: 1,
    });

    // Mid-turn manual switch to plan (starts epochId = 2, leaves activeTurn untouched!)
    ledger = applyManualSwitch(ledger, {
      targetTier: "plan",
      targetPhase: "design",
      targetModel: "gemini-4-neon",
      targetThinking: "xhigh",
      reason: "manual_switch",
      config: DEFAULT_CFG,
    });

    expect(ledger.desired.tier).toBe("plan");
    expect(ledger.desired.phase).toBe("design");
    expect(ledger.desired.role).toBe("architect");
    expect(ledger.desired.previousRole).toBe("general");
    expect(ledger.desired.epochId).toBe(2);
    expect(ledger.desired.epochCompletedTurns).toBe(0);
    expect(ledger.desired.authority).toBe("user_epoch");
    // activeTurn remains frozen at turn-1 standard!
    expect(ledger.activeTurn?.tier).toBe("standard");
    expect(ledger.activeTurn?.epochId).toBe(1);

    // Delayed completion or cancellation of turn-1 settles against epochId 1 without incrementing epoch 2!
    ledger = settleTurnAfter(ledger, { turnId: "turn-1", status: "cancelled" });
    expect(ledger.lastBilled).toEqual({
      tier: "standard",
      model: "gemini-4-hydrogen",
      thinking: "high",
    });
    expect(ledger.desired.epochId).toBe(2);
    expect(ledger.desired.epochCompletedTurns).toBe(0);
    expect(ledger.turnCount).toBe(1);
    expect(ledger.activeTurn).toBeNull();

    // Idempotent if same turnId settles twice
    expect(settleTurnAfter(ledger, { turnId: "turn-1", status: "completed" })).toEqual(ledger);

    // Now turn-2 runs and completes in epochId 2 -> increments epochCompletedTurns to 1
    ledger = freezeActiveTurn(ledger, "turn-2");
    ledger = settleTurnAfter(ledger, { turnId: "turn-2", status: "completed" });
    expect(ledger.desired.epochCompletedTurns).toBe(1);
    expect(ledger.lastBilled).toEqual({
      tier: "plan",
      model: "gemini-4-neon",
      thinking: "xhigh",
    });
  });

  it("grants user_epoch and resets epochCompletedTurns when external native model selector changes", () => {
    let ledger = initLedger({
      role: "general",
      tier: "standard",
      model: "gemini-4-hydrogen",
      thinking: "high",
      phase: "exec",
      roleMatchedRule: "default_general",
      tierMatchedRule: "policy:create_default",
      userModelLocked: false,
      roleLockedByLabel: false,
    });
    ledger = freezeActiveTurn(ledger, "turn-1");
    ledger = settleTurnAfter(ledger, { turnId: "turn-1", status: "completed" });
    expect(ledger.desired.epochCompletedTurns).toBe(1);

    const synced = reconcileExternalSnapshot(ledger, {
      provider: "antigravity",
      snapshot: {
        model: "gemini-4-neon",
        thinkingOptionId: "xhigh",
      },
      config: DEFAULT_CFG,
    });

    expect(synced.changed).toBe(true);
    expect(synced.externalModelChanged).toBe(true);
    expect(synced.ledger.desired.tier).toBe("plan");
    expect(synced.ledger.desired.phase).toBe("design");
    expect(synced.ledger.desired.authority).toBe("user_epoch");
    expect(synced.ledger.desired.epochId).toBe(2);
    expect(synced.ledger.desired.epochCompletedTurns).toBe(0);

    // Next turn "继续" is protected by Turn 1 user_epoch lease!
    const decision = evaluateTurn({
      stage: "pre_turn",
      text: "继续",
      currentTier: synced.ledger.desired.tier,
      currentPhase: synced.ledger.desired.phase,
      currentRole: synced.ledger.desired.role,
      authority: synced.ledger.desired.authority,
      epochCompletedTurns: synced.ledger.desired.epochCompletedTurns,
      config: DEFAULT_CFG,
    });
    expect(decision.changed).toBe(false);
    expect(decision.skipReason).toBe("authority:user_epoch_first_turn");
  });

  it("supports pin lock toggling and preserves role restoration across automatic phase transitions", () => {
    let ledger = initLedger({
      role: "ui",
      tier: "standard",
      model: "gemini-4-hydrogen",
      thinking: "high",
      phase: "exec",
      roleMatchedRule: "path_prior:ui",
      tierMatchedRule: "policy:create_default",
      userModelLocked: false,
      roleLockedByLabel: false,
    });

    ledger = setPinAuthority(ledger, true);
    expect(ledger.desired.authority).toBe("pinned_session");
    expect(ledger.desired.userModelLocked).toBe(true);

    ledger = setPinAuthority(ledger, false);
    expect(ledger.desired.authority).toBe("auto");
    expect(ledger.desired.userModelLocked).toBe(false);

    const upDecision = evaluateTurn({
      stage: "pre_turn",
      text: "讨论需求和技术方案并做个计划",
      currentTier: ledger.desired.tier,
      currentPhase: ledger.desired.phase,
      currentRole: ledger.desired.role,
      authority: ledger.desired.authority,
      epochCompletedTurns: ledger.desired.epochCompletedTurns,
      config: DEFAULT_CFG,
    });
    expect(upDecision.changed).toBe(true);

    ledger = applyPreTurnDecision(ledger, upDecision, {
      model: "gemini-4-neon",
      thinkingOptionId: "xhigh",
    });
    expect(ledger.desired.phase).toBe("design");
    expect(ledger.desired.role).toBe("architect");
    expect(ledger.desired.previousRole).toBe("ui");

    // Simulate 1 completed assistant turn in design epoch
    ledger = freezeActiveTurn(ledger, "t-design-1");
    ledger = settleTurnAfter(ledger, { turnId: "t-design-1", status: "completed" });
    expect(ledger.desired.epochCompletedTurns).toBe(1);

    // Approve plan -> restores previous role ("ui")
    const downDecision = evaluateTurn({
      stage: "pre_turn",
      text: "一、保持顶部风格。二、同意。三、同意",
      currentTier: ledger.desired.tier,
      currentPhase: ledger.desired.phase,
      currentRole: ledger.desired.role,
      previousRole: ledger.desired.previousRole,
      previousRoleMatchedRule: ledger.desired.previousRoleMatchedRule,
      authority: ledger.desired.authority,
      epochCompletedTurns: ledger.desired.epochCompletedTurns,
      config: DEFAULT_CFG,
    });
    expect(downDecision.changed).toBe(true);
    expect(downDecision.role).toBe("ui");

    ledger = applyPreTurnDecision(ledger, downDecision, {
      model: "gemini-4-hydrogen",
      thinkingOptionId: "high",
    });
    expect(ledger.desired.phase).toBe("exec");
    expect(ledger.desired.role).toBe("ui");
    expect(ledger.desired.previousRole).toBeNull();
    expect(ledger.desired.epochId).toBe(3);
  });

  it("handles structural pinMode toggle regardless of free-text reason and steps down cleanly via applyPermissionStepDown", () => {
    let ledger = initLedger({
      role: "backend",
      tier: "standard",
      model: "gemini-4-hydrogen",
      thinking: "high",
      phase: "exec",
      roleMatchedRule: "label:role",
      tierMatchedRule: "policy:create_default",
      userModelLocked: false,
      roleLockedByLabel: true,
      authority: "auto",
    });

    ledger = applyManualSwitch(ledger, {
      targetTier: "standard",
      targetPhase: "exec",
      targetModel: "gemini-4-hydrogen",
      pinMode: true,
      reason: "Pinned session tier lock",
    });
    expect(ledger.desired.authority).toBe("pinned_session");
    expect(ledger.desired.userModelLocked).toBe(true);
    expect(ledger.desired.epochId).toBe(1);

    ledger = applyManualSwitch(ledger, {
      targetTier: "standard",
      targetPhase: "exec",
      targetModel: "gemini-4-hydrogen",
      pinMode: false,
      reason: "Unpinned session tier lock",
    });
    expect(ledger.desired.authority).toBe("auto");
    expect(ledger.desired.userModelLocked).toBe(false);
    expect(ledger.desired.epochId).toBe(1);

    ledger = freezeActiveTurn(ledger, "t-perm-1");
    ledger = applyPermissionStepDown(ledger, {
      role: "backend",
      roleMatchedRule: "restored:backend",
      previousRole: null,
      previousRoleMatchedRule: null,
      targetModel: "gemini-4-hydrogen",
      targetThinking: "high",
      downgradeReason: "plan_approved",
      autoDowngradedAtTurn: 2,
    });
    expect(ledger.desired.phase).toBe("exec");
    expect(ledger.desired.epochId).toBe(2);
    expect(ledger.desired.epochCompletedTurns).toBe(0);
    expect(ledger.lastBilled.tier).toBeNull();
  });
});
