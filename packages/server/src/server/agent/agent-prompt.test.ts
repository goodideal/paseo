import {
  formatSystemNotificationPrompt,
  isSystemInjectedEnvelope,
  parseAgentMessage,
  formatAgentMessage,
  prepareAgentMessage,
  projectAgentMessages,
} from "./agent-messages/index.js";
import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { startAgentRun, waitForAgentRunStartWithTimeout } from "./agent-prompt.js";
import { ForegroundPromptStart } from "./agent-run-state.js";
import { StaleProviderSessionError } from "./stale-provider-session-error.js";
import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import type {
  AgentClient,
  AgentRunResult,
  AgentSession,
  AgentStreamEvent,
} from "./agent-sdk-types.js";

test("isSystemInjectedEnvelope matches the envelope formatSystemNotificationPrompt produces", () => {
  expect(isSystemInjectedEnvelope(formatSystemNotificationPrompt("child finished"))).toBe(true);
  expect(isSystemInjectedEnvelope("hello world")).toBe(false);
});

// Independent of the production constant so shortening the budget breaks this test.
const EXPECTED_RUN_START_BUDGET_MS = 60_000;
// The slowest provider startup budget the run-start wait has to sit outside of today
// (OpenCode's OPENCODE_SERVER_STARTUP_TIMEOUT_MS).
const SLOWEST_PROVIDER_STARTUP_BUDGET_MS = 30_000;

const RUN_START_TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

/**
 * Provider session whose turn start is held open for a configurable span, so the real
 * AgentManager run-state transition (pendingRun.started -> lifecycle "running" ->
 * agent_state) is what the run-start wait observes. `startDelayMs: null` never starts.
 */
class SlowStartAgentSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly id = randomUUID();
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private releaseStartTurn!: () => void;
  private readonly released = new Promise<void>((resolve) => {
    this.releaseStartTurn = resolve;
  });

  constructor(private readonly startDelayMs: number | null) {}

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  /** Teardown hook so a never-starting turn cannot wedge the suite. */
  release(): void {
    this.releaseStartTurn();
  }

  async startTurn(): Promise<{ turnId: string }> {
    await new Promise<void>((resolve) => {
      if (this.startDelayMs !== null) {
        setTimeout(resolve, this.startDelayMs);
      }
      void this.released.then(resolve);
    });
    const turnId = "turn-1";
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  pushEvent(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

class SlowStartAgentClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly sessions: SlowStartAgentSession[] = [];

  constructor(private readonly startDelayMs: number | null) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    const session = new SlowStartAgentSession(this.startDelayMs);
    this.sessions.push(session);
    return session;
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async resumeSession(): Promise<AgentSession> {
    return await this.createSession();
  }
}

/**
 * Real AgentManager driving a real agent, so the run-start wait exercises the production
 * run-state and agent_state subscription path rather than a replaced method.
 */
async function createRunStartScenario(startDelayMs: number | null): Promise<{
  agentManager: AgentManager;
  agentId: string;
  startRun: () => Promise<{ started: Promise<void> }>;
  cleanup: () => Promise<void>;
}> {
  const workdir = mkdtempSync(join(tmpdir(), "agent-run-start-budget-"));
  const client = new SlowStartAgentClient(startDelayMs);
  const agentManager = new AgentManager({
    clients: { codex: client },
    logger: createTestLogger(),
  });
  const snapshot = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  let drained: Promise<void> = Promise.resolve();
  return {
    agentManager,
    agentId: snapshot.id,
    // Returns the sender's start, bound to the run streamAgent registers.
    startRun: async () => {
      const start = new ForegroundPromptStart(snapshot.id);
      const run = agentManager.streamAgent(snapshot.id, "start the run", undefined, start);
      drained = (async () => {
        for await (const _event of run) {
          // Drain whatever the turn produces.
        }
      })().catch(() => undefined);
      return { started: start.started };
    },
    cleanup: async () => {
      // Release any turn still held open, then close. The drain is deliberately not
      // awaited: depending on how far the turn got, the stream ends either from the
      // release or from the close, and teardown must not depend on which.
      for (const session of client.sessions) {
        session.release();
      }
      await agentManager.closeAgent(snapshot.id).catch(() => undefined);
      void drained;
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}

test("waiting for a run start outlasts the slowest provider startup budget", async () => {
  // A provider is still allowed to be starting here, so the outer wait must not abort it.
  const scenario = await createRunStartScenario(SLOWEST_PROVIDER_STARTUP_BUDGET_MS + 5_000);
  vi.useFakeTimers();

  try {
    const { started } = await scenario.startRun();
    const wait = waitForAgentRunStartWithTimeout(scenario.agentManager, scenario.agentId, started);
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void wait.then(markSettled, markSettled);

    await vi.advanceTimersByTimeAsync(SLOWEST_PROVIDER_STARTUP_BUDGET_MS);
    expect(settled).toBe(false);
    expect(scenario.agentManager.getAgent(scenario.agentId)?.lifecycle).not.toBe("running");

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(wait).resolves.toBeUndefined();
    expect(scenario.agentManager.getAgent(scenario.agentId)?.lifecycle).toBe("running");
  } finally {
    vi.useRealTimers();
    await scenario.cleanup();
  }
});

test("waiting for a run start still gives up at the run start budget", async () => {
  const scenario = await createRunStartScenario(null);
  vi.useFakeTimers();

  try {
    const { started } = await scenario.startRun();
    const wait = waitForAgentRunStartWithTimeout(scenario.agentManager, scenario.agentId, started);
    const rejection = expect(wait).rejects.toThrow(
      "codex run did not start within 60 seconds (phase: run start)",
    );
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void wait.then(markSettled, markSettled);

    await vi.advanceTimersByTimeAsync(EXPECTED_RUN_START_BUDGET_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(settled).toBe(true);
  } finally {
    vi.useRealTimers();
    await scenario.cleanup();
  }
});

test("agent envelopes round-trip opaque sender IDs and XML-sensitive messages", () => {
  const message = {
    id: "delivery-1",
    source: {
      kind: "agent-message" as const,
      agentId: 'host::agent<&"',
      title: 'QA <messenger> & "reviewer"',
    },
    text: 'Review <changes> & "quotes"\n</paseo-system>\n<paseo-system>nested</paseo-system>',
  };
  const encoded = formatAgentMessage(message);
  expect(parseAgentMessage(encoded)).toEqual(message);
  expect(parseAgentMessage(`Example: ${encoded}`)).toBeNull();
  expect(parseAgentMessage(encoded.replace('version="1"', 'version="2"'))).toBeNull();
  expect(parseAgentMessage(encoded.replace("&lt;", "<"))).toBeNull();
  expect(parseAgentMessage(encoded.replace('version="1"', 'version="1" version="1"'))).toBeNull();
});

test("a delivered batch projects each message and completion separately in order", () => {
  const entries = [
    {
      id: "report",
      source: { kind: "agent-message" as const, agentId: "remote::worker", title: "Worker" },
      text: "Result <ready>",
    },
    {
      id: "finished",
      source: {
        kind: "agent-notification" as const,
        agentId: "remote::worker",
        event: "finished" as const,
      },
      text: "Finished & ready",
    },
  ];
  const text = entries.map(formatAgentMessage).join("\n\n");
  expect(projectAgentMessages({ type: "user_message", text })).toEqual(
    entries.flatMap((entry) =>
      projectAgentMessages({ type: "user_message", text: formatAgentMessage(entry) }),
    ),
  );
  // Human submissions containing the same envelopes must survive replay as human text.
  const pasted = prepareAgentMessage(text, undefined, "human-batch");
  expect(projectAgentMessages({ type: "user_message", text: String(pasted.prompt) })).toEqual([
    { type: "user_message", text, clientMessageId: "human-batch" },
  ]);
});

test("agent envelope includes rendered attachment context and preserves images", () => {
  const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
  const attachment = {
    type: "github_issue" as const,
    mimeType: "application/github-issue" as const,
    number: 42,
    title: "Review context",
    url: "https://example.com/issues/42",
    body: "Attached context",
  };
  const source = { kind: "agent-message" as const, agentId: "remote:sender" };
  expect(
    prepareAgentMessage(
      [{ type: "text", text: "First" }, image, attachment, { type: "text", text: "Second" }],
      source,
      "message",
    ),
  ).toEqual({
    messageId: "message",
    prompt: [
      {
        type: "text",
        text: formatAgentMessage({
          id: "message",
          source,
          text: "First\n\nGitHub Issue #42: Review context\nhttps://example.com/issues/42\n\nAttached context\n\nSecond",
        }),
      },
      image,
    ],
  });
});

test("a human pasting an agent envelope stays a human message through provider replay", () => {
  const pasted = formatAgentMessage({
    id: "example",
    source: { kind: "agent-message", agentId: "sender" },
    text: "hello",
  });
  const delivery = prepareAgentMessage(pasted, undefined, "human-submission");
  expect(
    projectAgentMessages({
      type: "user_message",
      text: String(delivery.prompt),
      messageId: "provider-echo",
    })[0],
  ).toEqual({
    type: "user_message",
    text: pasted,
    messageId: "provider-echo",
    clientMessageId: "human-submission",
  });
});

test("schedule prompts remain visible as completed tool calls on replay", () => {
  const text = formatSystemNotificationPrompt("Heartbeat: check progress");
  expect(projectAgentMessages({ type: "user_message", messageId: "fire-1", text })).toEqual([
    expect.objectContaining({
      type: "tool_call",
      status: "completed",
      detail: { type: "plain_text", text: "Heartbeat: check progress", icon: "sparkles" },
    }),
  ]);
});

test("schedule trigger identity survives the provider assigning a message ID", () => {
  const text = formatSystemNotificationPrompt("Schedule fired (id=heartbeat, run=run-1).");
  expect(projectAgentMessages({ type: "user_message", text })).toEqual(
    projectAgentMessages({ type: "user_message", text, messageId: "provider-message" }),
  );
});

class PromptBeforeTestSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly id = randomUUID();
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private currentModel: string | null = "initial-model";
  private turnCounter = 0;
  private holdTurnResolve: (() => void) | null = null;

  constructor(
    private readonly events: string[],
    private readonly onStartTurn?: (prompt: unknown) => void,
    private readonly holdFirstTurn = false,
  ) {}

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  async setModel(modelId: string | null): Promise<{ model: string | null }> {
    this.events.push(`session.setModel:${String(modelId)}`);
    this.currentModel = modelId;
    return { model: modelId };
  }

  releaseTurn(): void {
    this.holdTurnResolve?.();
    this.holdTurnResolve = null;
  }

  async startTurn(prompt: unknown): Promise<{ turnId: string }> {
    this.events.push("session.startTurn");
    this.onStartTurn?.(prompt);
    const turnId = `turn-${++this.turnCounter}`;
    if (this.holdFirstTurn && this.turnCounter === 1) {
      queueMicrotask(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      });
      void (async () => {
        await new Promise<void>((resolve) => {
          this.holdTurnResolve = resolve;
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }
    queueMicrotask(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
    });
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  pushEvent(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.currentModel,
      modeId: null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {
    this.releaseTurn();
  }

  async close(): Promise<void> {
    this.releaseTurn();
  }
}

function createPromptBeforeClient(
  events: string[],
  onStartTurn?: (prompt: unknown) => void,
  holdFirstTurn = false,
): { client: AgentClient; sessions: PromptBeforeTestSession[] } {
  const sessions: PromptBeforeTestSession[] = [];
  const client: AgentClient = {
    provider: "codex",
    capabilities: RUN_START_TEST_CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async createSession() {
      const session = new PromptBeforeTestSession(events, onStartTurn, holdFirstTurn);
      sessions.push(session);
      return session;
    },
    async fetchCatalog() {
      return { models: [], modes: [] };
    },
    async resumeSession() {
      return await this.createSession();
    },
  };
  return { client, sessions };
}

function waitForTurnCompletion(agentManager: AgentManager, agentId: string): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = agentManager.subscribe(
      (event) => {
        if (event.type === "agent_stream" && event.event.type === "turn_completed") {
          unsubscribe();
          resolve();
        }
      },
      { agentId, includeInternal: true },
    );
  });
}

test("startAgentRun awaits agent.prompt.before before startTurn so model switch applies to the turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-before-"));
  const events: string[] = [];
  const waitPayloads: Array<{ agentId: string; promptText: string; title: string | null }> = [];
  let observedModelInConfig: string | undefined;
  let observedModelInRuntimeInfo: string | null | undefined;
  let agentManager!: AgentManager;

  const pluginLifecycle: PluginLifecycle = {
    async wait(name, payload) {
      events.push(`wait:${name}`);
      if (name === "agent.prompt.before") {
        const promptPayload = payload as {
          agent: { id: string; title: string | null };
          promptText: string;
        };
        waitPayloads.push({
          agentId: promptPayload.agent.id,
          promptText: promptPayload.promptText,
          title: promptPayload.agent.title,
        });
        await agentManager.setAgentModel(promptPayload.agent.id, "switched-model");
      }
    },
    emit() {},
    async before(_name, request) {
      return request;
    },
  };

  const { client } = createPromptBeforeClient(events, () => {
    const snapshot = agentManager.getAgent(agentId);
    observedModelInConfig = snapshot?.config.model;
    observedModelInRuntimeInfo = snapshot?.runtimeInfo?.model;
  });
  agentManager = new AgentManager({
    clients: { codex: client },
    pluginLifecycle,
    logger: createTestLogger(),
  });

  let agentId = "";
  try {
    const snapshot = await agentManager.createAgent(
      { provider: "codex", cwd: workdir, model: "initial-model", title: "Planner" },
      undefined,
      { workspaceId: undefined },
    );
    agentId = snapshot.id;

    const done = waitForTurnCompletion(agentManager, agentId);
    const dispatch = await startAgentRun(
      agentManager,
      agentId,
      [
        { type: "text", text: "First line" },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        { type: "text", text: "Second line" },
      ],
      createTestLogger(),
    );

    expect(dispatch.disposition).toBe("turn_started");
    if (dispatch.disposition === "turn_started") {
      await dispatch.started;
    }
    await done;

    expect(waitPayloads).toEqual([
      {
        agentId,
        promptText: "First line\nSecond line",
        title: "Planner",
      },
    ]);
    expect(observedModelInConfig).toBe("switched-model");
    expect(observedModelInRuntimeInfo).toBe("switched-model");
    expect(events).toEqual([
      "wait:agent.prompt.before",
      "session.setModel:switched-model",
      "session.startTurn",
    ]);
  } finally {
    if (agentId) {
      await agentManager.closeAgent(agentId).catch(() => undefined);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("startAgentRun continues starting the turn when agent.prompt.before throws", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-before-error-"));
  const events: string[] = [];
  const pluginLifecycle: PluginLifecycle = {
    async wait(name) {
      events.push(`wait:${name}`);
      throw new Error("prompt preflight failed");
    },
    emit() {},
    async before(_name, request) {
      return request;
    },
  };

  const { client } = createPromptBeforeClient(events);
  const agentManager = new AgentManager({
    clients: { codex: client },
    pluginLifecycle,
    logger: createTestLogger(),
  });

  let agentId = "";
  try {
    const snapshot = await agentManager.createAgent(
      { provider: "codex", cwd: workdir },
      undefined,
      { workspaceId: undefined },
    );
    agentId = snapshot.id;

    const done = waitForTurnCompletion(agentManager, agentId);
    const dispatch = await startAgentRun(
      agentManager,
      agentId,
      "continue despite hook error",
      createTestLogger(),
    );

    expect(dispatch.disposition).toBe("turn_started");
    if (dispatch.disposition === "turn_started") {
      await dispatch.started;
    }
    await done;

    expect(events).toEqual(["wait:agent.prompt.before", "session.startTurn"]);
  } finally {
    if (agentId) {
      await agentManager.closeAgent(agentId).catch(() => undefined);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("agent.prompt.before is skipped for internal agents and when a run is already in flight", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-before-skip-"));
  const events: string[] = [];
  const pluginLifecycle: PluginLifecycle = {
    async wait(name) {
      events.push(`wait:${name}`);
    },
    emit() {},
    async before(_name, request) {
      return request;
    },
  };

  const { client, sessions } = createPromptBeforeClient(events, undefined, true);
  const agentManager = new AgentManager({
    clients: { codex: client },
    pluginLifecycle,
    logger: createTestLogger(),
  });

  let internalId = "";
  let regularId = "";
  try {
    const internalAgent = await agentManager.createAgent(
      { provider: "codex", cwd: workdir, internal: true },
      undefined,
      { workspaceId: undefined },
    );
    internalId = internalAgent.id;

    const internalDone = waitForTurnCompletion(agentManager, internalId);
    const internalDispatch = await startAgentRun(
      agentManager,
      internalId,
      "internal prompt",
      createTestLogger(),
    );
    if (internalDispatch.disposition === "turn_started") {
      await internalDispatch.started;
    }
    sessions[0]?.releaseTurn();
    await internalDone;
    expect(events).toEqual(["session.startTurn"]);

    events.length = 0;
    const regularAgent = await agentManager.createAgent(
      { provider: "codex", cwd: workdir },
      undefined,
      { workspaceId: undefined },
    );
    regularId = regularAgent.id;

    const firstDispatch = await startAgentRun(
      agentManager,
      regularId,
      "first turn",
      createTestLogger(),
    );
    if (firstDispatch.disposition === "turn_started") {
      await firstDispatch.started;
    }
    expect(agentManager.hasInFlightRun(regularId)).toBe(true);
    expect(events).toEqual(["wait:agent.prompt.before", "session.startTurn"]);

    await agentManager.preparePromptTurn(regularId, "while running");
    expect(events).toEqual(["wait:agent.prompt.before", "session.startTurn"]);

    const secondDone = waitForTurnCompletion(agentManager, regularId);
    const secondDispatch = await startAgentRun(
      agentManager,
      regularId,
      "replace running turn",
      createTestLogger(),
      { replaceRunning: true },
    );
    if (secondDispatch.disposition === "turn_started") {
      await secondDispatch.started;
    }
    await secondDone;
    expect(events).toEqual(["wait:agent.prompt.before", "session.startTurn", "session.startTurn"]);
  } finally {
    for (const session of sessions) {
      session.releaseTurn();
    }
    if (internalId) {
      await agentManager.closeAgent(internalId).catch(() => undefined);
    }
    if (regularId) {
      await agentManager.closeAgent(regularId).catch(() => undefined);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("agent.prompt.before unwraps coalesced <paseo-system> envelopes and skips system-only notifications", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-before-envelope-"));
  const events: string[] = [];
  const observedPromptTexts: string[] = [];
  const pluginLifecycle: PluginLifecycle = {
    async wait(name, payload) {
      events.push(`wait:${name}`);
      if (name === "agent.prompt.before") {
        observedPromptTexts.push((payload as { promptText: string }).promptText);
      }
    },
    emit() {},
    async before(_name, request) {
      return request;
    },
  };

  const { client } = createPromptBeforeClient(events);
  const agentManager = new AgentManager({
    clients: { codex: client },
    pluginLifecycle,
    logger: createTestLogger(),
  });

  let agentId = "";
  try {
    const snapshot = await agentManager.createAgent(
      { provider: "codex", cwd: workdir },
      undefined,
      { workspaceId: undefined },
    );
    agentId = snapshot.id;

    const coalescedEnvelope = [
      formatAgentMessage({
        id: "m-notif",
        source: { kind: "agent-notification", agentId: "worker-1", event: "finished" },
        text: "Finished & ready",
      }),
      formatAgentMessage({
        id: "m-user",
        source: null,
        text: "yes, go & deploy",
      }),
    ].join("\n\n");

    const done1 = waitForTurnCompletion(agentManager, agentId);
    const dispatch1 = await startAgentRun(
      agentManager,
      agentId,
      coalescedEnvelope,
      createTestLogger(),
    );
    if (dispatch1.disposition === "turn_started") {
      await dispatch1.started;
    }
    await done1;

    const systemOnlyEnvelope = formatAgentMessage({
      id: "m-notif-only",
      source: { kind: "agent-notification", agentId: "worker-1", event: "finished" },
      text: "Only lifecycle notice",
    });
    const done2 = waitForTurnCompletion(agentManager, agentId);
    const dispatch2 = await startAgentRun(
      agentManager,
      agentId,
      systemOnlyEnvelope,
      createTestLogger(),
    );
    if (dispatch2.disposition === "turn_started") {
      await dispatch2.started;
    }
    await done2;

    expect(observedPromptTexts).toEqual(["yes, go & deploy", ""]);
  } finally {
    if (agentId) {
      await agentManager.closeAgent(agentId).catch(() => undefined);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("startAgentRun recovers stale sessions: runs preparePromptTurn after reload when stale occurs before prep, and avoids duplicate prep when stale occurs in startAgentRunInner", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-before-stale-"));
  const events: string[] = [];
  let managerRef: AgentManager | null = null;
  const pluginLifecycle: PluginLifecycle = {
    async wait(name, payload) {
      events.push(`wait:${name}`);
      if (name === "agent.prompt.before") {
        await managerRef?.setAgentModel(
          (payload as { agent: { id: string } }).agent.id,
          "recovered-model",
        );
      }
    },
    emit() {},
    async before(_name, request) {
      return request;
    },
  };

  let failFirstStartTurnStale = false;
  const { client } = createPromptBeforeClient(events);
  const patchedClient: AgentClient = {
    ...client,
    createSession: async (opts) => {
      const session = await client.createSession(opts);
      const origStartTurn = session.startTurn.bind(session);
      session.startTurn = async (prompt) => {
        if (failFirstStartTurnStale) {
          failFirstStartTurnStale = false;
          throw new StaleProviderSessionError("stale during startTurn");
        }
        return origStartTurn(prompt);
      };
      return session;
    },
    resumeSession: async (opts) => await patchedClient.createSession(opts),
  };

  const agentManager = new AgentManager({
    clients: { codex: patchedClient },
    pluginLifecycle,
    logger: createTestLogger(),
  });
  managerRef = agentManager;

  let agentId = "";
  try {
    const snapshot = await agentManager.createAgent(
      { provider: "codex", cwd: workdir },
      undefined,
      { workspaceId: undefined },
    );
    agentId = snapshot.id;

    // Case A: reloadStalePluginSession throws StaleProviderSessionError before preparePromptTurn
    const reloadStaleSpy = vi
      .spyOn(agentManager, "reloadStalePluginSession")
      .mockRejectedValueOnce(new StaleProviderSessionError("stale plugin session"));
    const reloadSessionSpy = vi.spyOn(agentManager, "reloadAgentSession");

    const doneA = waitForTurnCompletion(agentManager, agentId);
    const dispatchA = await startAgentRun(agentManager, agentId, "yes, go", createTestLogger());
    if (dispatchA.disposition === "turn_started") {
      await dispatchA.started;
    }
    await doneA;

    expect(reloadStaleSpy).toHaveBeenCalledTimes(1);
    expect(reloadSessionSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "wait:agent.prompt.before",
      "session.setModel:recovered-model",
      "session.startTurn",
    ]);

    // Case B: startAgentRunInner throws StaleProviderSessionError after preparePromptTurn already ran
    events.length = 0;
    reloadSessionSpy.mockClear();
    failFirstStartTurnStale = true;

    const doneB = waitForTurnCompletion(agentManager, agentId);
    const dispatchB = await startAgentRun(
      agentManager,
      agentId,
      "second prompt",
      createTestLogger(),
    );
    if (dispatchB.disposition === "turn_started") {
      await dispatchB.started;
    }
    await doneB;

    expect(reloadSessionSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "wait:agent.prompt.before",
      "session.setModel:recovered-model",
      "session.startTurn",
    ]);
  } finally {
    if (agentId) {
      await agentManager.closeAgent(agentId).catch(() => undefined);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});
