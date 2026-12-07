import type { PaseoApi } from "../server/paseo-types.js";
import { describe, expect, it, vi } from "vitest";
import { RuntimeActuator } from "../server/runtime-actuator.js";
import { resolveEffectiveHarnessConfig } from "../shared/config-resolver.js";
import { initLedger, ledgerToMetadata } from "../shared/session-state-ledger.js";
import { DEFAULT_AGENT_HARNESS_SETTINGS } from "../shared/settings.js";
import { evaluateTurn } from "../shared/turn-policy-engine.js";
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
});
