import type { PaseoApi } from "../server/paseo-types.js";
import { describe, expect, it, vi } from "vitest";
import { RuntimeActuator } from "../server/runtime-actuator.js";
import { resolveEffectiveHarnessConfig } from "../shared/config-resolver.js";
import { initLedger, ledgerToMetadata } from "../shared/session-state-ledger.js";
import { DEFAULT_AGENT_HARNESS_SETTINGS } from "../shared/settings.js";
import { evaluateTurn } from "../shared/turn-policy-engine.js";
import {
  HARNESS_BYPASS_REASON_META_KEY,
  HARNESS_BYPASSED_META_KEY,
} from "../shared/lifecycle-state.js";
import type { HarnessAgentMetadata } from "../shared/types.js";

const DEFAULT_CFG = resolveEffectiveHarnessConfig(DEFAULT_AGENT_HARNESS_SETTINGS);

function createActuatorHarness(options: {
  status?: "idle" | "running";
  hasReload?: boolean;
  timelineItems?: unknown[];
  initialMeta?: HarnessAgentMetadata;
}) {
  const initialMeta =
    options.initialMeta ??
    ledgerToMetadata(
      initLedger({
        role: "general",
        tier: "standard",
        model: "gemini-4-hydrogen",
        thinking: "high",
        phase: "exec",
        roleMatchedRule: "default_general",
        tierMatchedRule: "policy:create_default",
        userModelLocked: false,
        roleLockedByLabel: false,
        resumeModeId: "full-access",
      }),
    );

  let storedMeta: HarnessAgentMetadata | null = initialMeta;
  const setModel = vi.fn(async () => {});
  const setMode = vi.fn(async () => null);
  const setThinkingOption = vi.fn(async () => null);
  const setMetadata = vi.fn(async () => {});
  const reload = options.hasReload === false ? undefined : vi.fn(async () => ({}));
  const send = vi.fn(async () => {});
  const refetch = vi.fn(async () => ({ items: options.timelineItems ?? [] }));
  const emitTimelineEvent = vi.fn(async () => {});

  const handle = {
    current: () => ({
      id: "agent-1",
      provider: "antigravity",
      status: options.status ?? "idle",
      workspaceId: "ws-1",
      cwd: "/tmp/ws",
      model: storedMeta?.currentModel ?? "gemini-4-hydrogen",
      currentModeId: storedMeta?.phase === "design" ? "plan" : "full-access",
      metadata: { agentHarness: storedMeta },
    }),
    setModel,
    setMode,
    setThinkingOption,
    setMetadata,
    ...(reload ? { reload } : {}),
    send,
    timeline: {
      refetch,
      append: vi.fn(async () => {}),
    },
  };

  const paseo = {
    agents: {
      ref: () => handle,
    },
    providers: {
      snapshot: async () => ({
        entries: [
          {
            provider: "antigravity",
            enabled: true,
            status: "ready",
            models: [
              { id: "gemini-4-hydrogen", label: "Hydrogen", isDefault: true },
              { id: "gemini-4-neon", label: "Neon" },
            ],
          },
        ],
      }),
    },
  } as unknown as PaseoApi;

  const actuator = new RuntimeActuator({
    readLatestMetadata: async () => storedMeta,
    setLatestMetadata: async (_agentId, meta, h) => {
      storedMeta = meta;
      await h.setMetadata({ agentHarness: meta });
    },
    getConfig: () => DEFAULT_CFG,
    emitTimelineEvent,
  });

  return {
    actuator,
    paseo,
    getStoredMeta: () => storedMeta,
    spies: {
      setModel,
      setMode,
      setThinkingOption,
      setMetadata,
      reload,
      send,
      refetch,
      emitTimelineEvent,
    },
  };
}

describe("RuntimeActuator (immediate manual switch & safe replay)", () => {
  it("idle cross-phase manual switch updates metadata/model/thinking/mode, reloads banner, and returns applied_idle", async () => {
    const { actuator, paseo, getStoredMeta, spies } = createActuatorHarness({
      status: "idle",
      hasReload: true,
    });

    const out = await actuator.applyManualSwitch(
      {
        agentId: "agent-1",
        targetTier: "plan",
        reason: "user_popover",
      },
      paseo,
    );

    expect(out.applyAction).toBe("applied_idle");
    expect(out.currentTier).toBe("plan");
    expect(out.phase).toBe("design");
    expect(out.currentModel).toBe("gemini-4-neon");
    expect(out.currentThinking).toBe("xhigh");
    expect(out.recommendedModeId).toBe("plan");
    expect(spies.reload).toHaveBeenCalledTimes(1);
    expect(spies.send).not.toHaveBeenCalled();
    expect(getStoredMeta()?.authority).toBe("user_epoch");
    expect(getStoredMeta()?.epochId).toBe(2);
    expect(getStoredMeta()?.epochCompletedTurns).toBe(0);
    // Metadata must be written BEFORE reload() so agent.open.before sees updated phase
    expect(spies.setMetadata.mock.invocationCallOrder[0]).toBeLessThan(
      spies.reload!.mock.invocationCallOrder[0],
    );
  });

  it("running without write side effects reloads and auto-replays latest user prompt (restarted_and_replayed)", async () => {
    const { actuator, paseo, spies } = createActuatorHarness({
      status: "running",
      hasReload: true,
      timelineItems: [
        { type: "user_message", text: "目前来看需要提升本地图像分类能力，讨论下方案" },
        { type: "tool_call", name: "read_file", detail: { type: "read", filePath: "src/a.ts" } },
      ],
    });

    const out = await actuator.applyManualSwitch(
      {
        agentId: "agent-1",
        targetTier: "plan",
        reason: "user_popover",
      },
      paseo,
    );

    expect(out.applyAction).toBe("restarted_and_replayed");
    expect(spies.reload).toHaveBeenCalledTimes(1);
    expect(spies.send).toHaveBeenCalledWith("目前来看需要提升本地图像分类能力，讨论下方案");
    expect(spies.reload!.mock.invocationCallOrder[0]).toBeLessThan(
      spies.send.mock.invocationCallOrder[0],
    );
  });

  it("running WITH non-exempt write side effects reloads to interrupt safely without replaying (interrupted_awaiting_user)", async () => {
    const { actuator, paseo, spies } = createActuatorHarness({
      status: "running",
      hasReload: true,
      timelineItems: [
        { type: "user_message", text: "帮我直接改一下 src/app.ts" },
        {
          type: "tool_call",
          name: "edit_file",
          detail: { type: "edit", filePath: "src/app.ts" },
        },
      ],
    });

    const out = await actuator.applyManualSwitch(
      {
        agentId: "agent-1",
        targetTier: "plan",
      },
      paseo,
    );

    expect(out.applyAction).toBe("interrupted_awaiting_user");
    expect(spies.reload).toHaveBeenCalledTimes(1);
    expect(spies.send).not.toHaveBeenCalled();
  });

  it("falls back gracefully to applied_next_turn_fallback when handle.reload is unavailable while running", async () => {
    const { actuator, paseo, spies } = createActuatorHarness({
      status: "running",
      hasReload: false,
      timelineItems: [{ type: "user_message", text: "讨论下方案" }],
    });

    const out = await actuator.applyManualSwitch(
      {
        agentId: "agent-1",
        targetTier: "plan",
      },
      paseo,
    );

    expect(out.applyAction).toBe("applied_next_turn_fallback");
    expect(spies.setModel).toHaveBeenCalledWith("gemini-4-neon");
    expect(spies.send).not.toHaveBeenCalled();
  });

  it("applies pre-turn transitions via ledger and toggles session pin lock cleanly", async () => {
    const { actuator, paseo, getStoredMeta, spies } = createActuatorHarness({ status: "idle" });
    const startLedger = initLedger({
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

    const decision = evaluateTurn({
      stage: "pre_turn",
      text: "我们需要重新设计一下这个模块的技术方案",
      currentTier: "standard",
      currentPhase: "exec",
      currentRole: "general",
      config: DEFAULT_CFG,
    });
    expect(decision.changed).toBe(true);

    const applied = await actuator.applyPreTurnTransition({
      agentId: "agent-1",
      paseo,
      ledger: startLedger,
      decision,
      provider: "antigravity",
      config: DEFAULT_CFG,
      hostProviders: [
        {
          provider: "antigravity",
          enabled: true,
          status: "ready",
          models: [
            { id: "gemini-4-hydrogen", label: "Hydrogen", isDefault: true },
            { id: "gemini-4-neon", label: "Neon" },
          ],
        },
      ],
    });

    expect(applied.changed).toBe(true);
    expect(applied.ledger.desired.tier).toBe("plan");
    expect(applied.ledger.desired.phase).toBe("design");
    expect(spies.setModel).toHaveBeenCalledWith("gemini-4-neon");
    expect(spies.setThinkingOption).toHaveBeenCalledWith("xhigh");
    expect(spies.setMode).toHaveBeenCalledWith("plan");

    const pinnedMeta = await actuator.setPinLock({ agentId: "agent-1", pinned: true, paseo });
    expect(pinnedMeta?.authority).toBe("pinned_session");
    expect(getStoredMeta()?.userModelLocked).toBe(true);
  });

  it("never triggers reload/send when toggling pinMode with human reason while running, and degrades send() error to interrupted_awaiting_user", async () => {
    const runningPinHarness = createActuatorHarness({
      status: "running",
      initialMeta: ledgerToMetadata(
        initLedger({
          role: "general",
          tier: "standard",
          model: "gemini-4-hydrogen",
          thinking: "high",
          phase: "exec",
          roleMatchedRule: "default_general",
          tierMatchedRule: "policy:create_default",
          userModelLocked: false,
          roleLockedByLabel: false,
          authority: "auto",
        }),
      ),
    });

    const pinRes = await runningPinHarness.actuator.applyManualSwitch(
      {
        agentId: "agent-1",
        targetTier: "standard",
        pinMode: true,
        reason: "Pinned session tier lock",
      },
      runningPinHarness.paseo,
    );
    expect(pinRes.applyAction).toBe("applied_idle");
    expect(pinRes.metadata?.authority).toBe("pinned_session");
    expect(runningPinHarness.spies.reload).not.toHaveBeenCalled();
    expect(runningPinHarness.spies.send).not.toHaveBeenCalled();

    const unpinRes = await runningPinHarness.actuator.applyManualSwitch(
      {
        agentId: "agent-1",
        targetTier: "standard",
        pinMode: false,
        reason: "Unpinned session tier lock",
      },
      runningPinHarness.paseo,
    );
    expect(unpinRes.metadata?.authority).toBe("auto");
    expect(runningPinHarness.spies.reload).not.toHaveBeenCalled();

    const sendFailHarness = createActuatorHarness({
      status: "running",
      timelineItems: [{ type: "user_message", text: "帮我设计方案" }],
    });
    sendFailHarness.spies.send.mockRejectedValueOnce(new Error("transient send failure"));

    const degraded = await sendFailHarness.actuator.applyManualSwitch(
      {
        agentId: "agent-1",
        targetTier: "plan",
      },
      sendFailHarness.paseo,
    );
    expect(degraded.applyAction).toBe("interrupted_awaiting_user");
    expect(degraded.metadata?.currentTier).toBe("plan");
    expect(sendFailHarness.getStoredMeta()?.currentTier).toBe("plan");
  });

  it("allows manual tier switch recovery when reason=model bypass switches back to a managed model, while keeping orchestrator/full-bypass locked", async () => {
    const recoveredMeta = ledgerToMetadata(
      initLedger({
        role: "general",
        tier: "standard",
        model: "gemini-4-neon",
        thinking: "high",
        phase: "exec",
        roleMatchedRule: "default_general",
        tierMatchedRule: "bypass:external_model_switch",
        userModelLocked: false,
        roleLockedByLabel: false,
        authority: "auto",
        resumeModeId: "full-access",
      }),
    );

    const setMetadata = vi.fn(async (_patch: Record<string, unknown>) => {});
    const setModel = vi.fn(async () => {});
    const setMode = vi.fn(async () => null);
    const setThinkingOption = vi.fn(async () => null);
    const onBypassReleased = vi.fn();

    let liveModel = "gemini-4-neon";
    let liveMeta: Record<string, unknown> = {
      agentHarness: recoveredMeta,
      [HARNESS_BYPASSED_META_KEY]: true,
      [HARNESS_BYPASS_REASON_META_KEY]: "model",
    };

    const handle = {
      current: () => ({
        id: "agent-recover",
        provider: "antigravity",
        status: "idle" as const,
        workspaceId: "ws-1",
        cwd: "/tmp/ws",
        model: liveModel,
        currentModeId: "full-access",
        metadata: liveMeta,
      }),
      setModel,
      setMode,
      setThinkingOption,
      setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
        await setMetadata(patch);
        liveMeta = { ...liveMeta, ...patch };
      }),
      reload: vi.fn(async () => ({})),
      send: vi.fn(async () => {}),
      timeline: { refetch: vi.fn(async () => ({ items: [] })), append: vi.fn(async () => {}) },
    };

    const paseo = {
      agents: { ref: () => handle },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [
                { id: "gemini-4-hydrogen", label: "Hydrogen", isDefault: true },
                { id: "gemini-4-neon", label: "Neon" },
              ],
            },
          ],
        }),
      },
    } as unknown as PaseoApi;

    const actuator = new RuntimeActuator({
      readLatestMetadata: async () => recoveredMeta,
      setLatestMetadata: async (_id, meta, h) => {
        await h.setMetadata({ agentHarness: meta });
      },
      getConfig: () => DEFAULT_CFG,
      onBypassReleased,
    });

    const out = await actuator.applyManualSwitch(
      { agentId: "agent-recover", targetTier: "standard" },
      paseo,
    );
    expect(out.currentTier).toBe("standard");
    expect(out.currentModel).toBe("gemini-4-hydrogen");
    expect(setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        [HARNESS_BYPASSED_META_KEY]: null,
        [HARNESS_BYPASS_REASON_META_KEY]: null,
      }),
    );
    expect(onBypassReleased).toHaveBeenCalledWith("agent-recover");

    // Still rejects when live model is bypassed
    liveModel = "gemini-pro-orchestrator-neon";
    await expect(
      actuator.applyManualSwitch({ agentId: "agent-recover", targetTier: "standard" }, paseo),
    ).rejects.toThrow(/Orchestrator/i);

    // Still rejects when bypass reason is not "model" even on managed model
    liveModel = "gemini-4-hydrogen";
    liveMeta = {
      [HARNESS_BYPASSED_META_KEY]: true,
      [HARNESS_BYPASS_REASON_META_KEY]: "explicit",
    };
    await expect(
      actuator.applyManualSwitch({ agentId: "agent-recover", targetTier: "standard" }, paseo),
    ).rejects.toThrow(/Direct Mode/i);
  });

  it("escalates cleanly via applyModelInitiatedPlanSwitch with detached reload+replay when no writes occurred", async () => {
    const { actuator, paseo, getStoredMeta, spies } = createActuatorHarness({
      status: "running",
      timelineItems: [{ type: "user_message", text: "帮我重构认证系统的模块边界" }],
    });

    const res = await actuator.applyModelInitiatedPlanSwitch({
      agentId: "agent-1",
      reason: "User pivoted to architecture redesign",
      focus: "architect",
      paseo,
    });

    expect(res.switched).toBe(true);
    expect(res.alreadyInPlan).toBe(false);
    expect(res.targetRole).toBe("architect");
    expect(res.targetTier).toBe("plan");
    expect(res.targetModel).toBe("gemini-4-neon");
    expect(res.applyAction).toBe("restarting_and_replaying");
    expect(getStoredMeta()?.phase).toBe("design");
    expect(getStoredMeta()?.tierMatchedRule).toBe("tool:harness_enter_plan");
    expect(spies.setModel).toHaveBeenCalledWith("gemini-4-neon");
    expect(spies.setMode).toHaveBeenCalledWith("plan");

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(spies.reload).toHaveBeenCalledTimes(1);
    expect(spies.send).toHaveBeenCalledWith("帮我重构认证系统的模块边界");
  });

  it("defers replay on applyModelInitiatedPlanSwitch when write side effects occurred and guards locked/already-plan sessions", async () => {
    const withWrite = createActuatorHarness({
      status: "running",
      timelineItems: [
        { type: "user_message", text: "重构模块" },
        { type: "tool_call", name: "edit_file", input: { target_file: "src/app.ts" } },
      ],
    });
    const postWriteRes = await withWrite.actuator.applyModelInitiatedPlanSwitch({
      agentId: "agent-1",
      reason: "Need architecture plan before further edits",
      focus: "pm",
      paseo: withWrite.paseo,
    });
    expect(postWriteRes.switched).toBe(true);
    expect(postWriteRes.targetRole).toBe("pm");
    expect(postWriteRes.applyAction).toBe("applied_for_next_turn");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(withWrite.spies.reload).not.toHaveBeenCalled();

    const alreadyPlanRes = await withWrite.actuator.applyModelInitiatedPlanSwitch({
      agentId: "agent-1",
      reason: "Still planning",
      paseo: withWrite.paseo,
    });
    expect(alreadyPlanRes.switched).toBe(false);
    expect(alreadyPlanRes.alreadyInPlan).toBe(true);
    expect(alreadyPlanRes.applyAction).toBe("already_in_plan");

    const lockedHarness = createActuatorHarness({
      status: "idle",
      initialMeta: {
        ...ledgerToMetadata(
          initLedger({
            role: "general",
            tier: "standard",
            model: "gemini-4-hydrogen",
            thinking: "high",
            phase: "exec",
            roleMatchedRule: "default_general",
            tierMatchedRule: "policy:create_default",
            userModelLocked: true,
            roleLockedByLabel: false,
          }),
        ),
        authority: "pinned_session",
      },
    });
    const skippedRes = await lockedHarness.actuator.applyModelInitiatedPlanSwitch({
      agentId: "agent-1",
      reason: "Try step up while pinned",
      paseo: lockedHarness.paseo,
    });
    expect(skippedRes.switched).toBe(false);
    expect(skippedRes.applyAction).toBe("skipped");
    expect(lockedHarness.spies.setModel).not.toHaveBeenCalled();
  });
});
