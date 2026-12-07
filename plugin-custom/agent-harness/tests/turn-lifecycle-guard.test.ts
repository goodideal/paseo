import { describe, expect, it, vi } from "vitest";
import { createTurnLifecycleGuard } from "../server/turn-lifecycle-guard.js";
import { initLedger, settleTurnAfter } from "../shared/session-state-ledger.js";
import { freezeActiveTurn } from "../shared/session-state-ledger.js";

describe("createTurnLifecycleGuard", () => {
  it("serializes per-agent FIFO lock and recovers after a rejection", async () => {
    const guard = createTurnLifecycleGuard();
    const events: string[] = [];

    let releaseFirst!: () => void;
    const first = guard.withLock("agt_fifo", async () => {
      events.push("first:start");
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      events.push("first:end");
    });

    const failing = guard
      .withLock("agt_fifo", async () => {
        events.push("failing:run");
        throw new Error("boom");
      })
      .catch((error: unknown) => {
        events.push(`failing:caught:${error instanceof Error ? error.message : String(error)}`);
      });

    const third = guard.withLock("agt_fifo", async () => {
      events.push("third:run");
      return "ok";
    });

    await vi.waitFor(() => {
      expect(events).toEqual(["first:start"]);
    });

    releaseFirst();
    await first;
    await failing;
    await expect(third).resolves.toBe("ok");

    expect(events).toEqual([
      "first:start",
      "first:end",
      "failing:run",
      "failing:caught:boom",
      "third:run",
    ]);
  });

  it("isolates stale finish/abort callbacks with monotonic seq tokens", () => {
    const guard = createTurnLifecycleGuard();
    const seq1 = guard.beginPromptRoute("agt_seq");
    const seq2 = guard.beginPromptRoute("agt_seq");

    // Stale failure or abort from seq1 must not erase active seq2
    guard.finishPromptRoute({ agentId: "agt_seq", seq: seq1, failed: true, nowMs: 100 });
    guard.abortPromptRoute("agt_seq", seq1);

    const active = guard.consumePromptRoute({ agentId: "agt_seq", ttlMs: 5000, nowMs: 200 });
    expect(active).toEqual({ seq: seq2, inFlight: true, completedAt: 0 });
  });

  it("respects completion TTL when consuming or sweeping prompt routes", () => {
    const guard = createTurnLifecycleGuard();

    const freshSeq = guard.beginPromptRoute("agt_ttl");
    guard.finishPromptRoute({ agentId: "agt_ttl", seq: freshSeq, failed: false, nowMs: 1000 });
    expect(guard.consumePromptRoute({ agentId: "agt_ttl", ttlMs: 5000, nowMs: 3000 })).toEqual({
      seq: freshSeq,
      inFlight: false,
      completedAt: 1000,
    });

    const expiredSeq = guard.beginPromptRoute("agt_ttl");
    guard.finishPromptRoute({ agentId: "agt_ttl", seq: expiredSeq, failed: false, nowMs: 1000 });
    expect(guard.consumePromptRoute({ agentId: "agt_ttl", ttlMs: 5000, nowMs: 6000 })).toBeNull();

    const sweptSeq = guard.beginPromptRoute("agt_sweep");
    guard.finishPromptRoute({ agentId: "agt_sweep", seq: sweptSeq, failed: false, nowMs: 1000 });
    guard.sweepAgentExpiredPromptRoute({ agentId: "agt_sweep", ttlMs: 5000, nowMs: 6500 });
    expect(guard.consumePromptRoute({ agentId: "agt_sweep", ttlMs: 5000, nowMs: 6500 })).toBeNull();
  });

  it("stages next activeTurn during an unsettled prior turn, rebinds turnId, and promotes on settle", () => {
    const guard = createTurnLifecycleGuard();
    const initial = initLedger({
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
    const activeTurnSix = freezeActiveTurn(initial, "turn-6");

    const upgradedDesired = {
      ...activeTurnSix,
      desired: {
        ...activeTurnSix.desired,
        role: "architect",
        tier: "plan",
        model: "gemini-4-neon",
        thinking: "xhigh",
        phase: "design",
        epochId: 2,
        epochCompletedTurns: 0,
      },
    };
    const nextFrozen = freezeActiveTurn(upgradedDesired, "pre-next-7");

    // Pre-turn while turn-6 is unsettled keeps activeTurn on turn-6 and stages pre-next-7
    const stagedMeta = guard.stageOrApplyActiveTurn({
      agentId: "agt_stage",
      ledger: upgradedDesired,
      nextFrozen,
      hasExplicitPrompt: true,
      hasExplicitTurnId: false,
    });
    expect(stagedMeta.activeTurn?.turnId).toBe("turn-6");
    expect(stagedMeta.currentTier).toBe("plan");

    expect(guard.rebindPendingTurnId("agt_stage", "turn-7")).toBe(true);
    expect(guard.rebindPendingTurnId("agt_missing", "turn-x")).toBe(false);

    const settled = settleTurnAfter(upgradedDesired, { turnId: "turn-6", status: "completed" });
    const promoted = guard.promotePendingActiveTurn("agt_stage", settled);
    expect(promoted.activeTurn).toMatchObject({
      turnId: "turn-7",
      tier: "plan",
      phase: "design",
      epochId: 2,
    });
  });
});
