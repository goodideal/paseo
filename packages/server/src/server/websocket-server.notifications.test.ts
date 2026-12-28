import type { AgentAttentionEvent } from "./agent/agent-manager.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@getpaseo/protocol/notification-preferences";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { SessionDelivery } from "./session/owned-subscriptions/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server as HTTPServer } from "http";
import type pino from "pino";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import {
  asScheduleService,
  createProviderSnapshotManagerStub,
} from "./test-utils/session-stubs.js";
import { createPushNotifications, type PushNotifications, type PushPayload } from "./push/index.js";
import {
  OWNER_PUSH_AUTH,
  RecordingPushNotifications,
} from "./test-utils/recording-push-notifications.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "./workspace-registry.js";
import {
  ClientNotificationFilterStore,
  TEAM_COLLAB_OWNER_META_KEY,
} from "./notification-filter-store.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";

const WORKSPACE_ID = "workspace-1";

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    readonly handlers = new Map<string, (...args: unknown[]) => void>();

    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }

    close() {
      // no-op
    }
  }

  return { MockWebSocketServer };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

vi.mock("./session.js", () => ({
  Session: function Session() {
    return {};
  },
}));

import { createTestServerAuth, createTestServerResources } from "./test-utils/session-stubs.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";

interface WebSocketServerInternals {
  sessions: Map<unknown, unknown>;
  notificationFilterStore: ClientNotificationFilterStore;
  broadcastAgentAttention(params: AgentAttentionEvent): Promise<void>;
  broadcastTerminalAttention(params: {
    terminalId: string;
    cwd: string;
    workspaceId?: string;
    terminalName: string;
    reason: "finished" | "needs_input";
  }): Promise<void>;
  sendPluginNotification(params: {
    pluginId: string;
    notificationId: string;
    title: string;
    body: string;
    open?:
      | { type: "agent"; agentId: string }
      | { type: "workspace"; workspaceId: string }
      | { type: "screen"; screenId: string };
  }): Promise<unknown>;
}

function createLogger() {
  const logger = {
    child: vi.fn(() => logger),
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return logger;
}

function createWorkspaceAutoNameStub(): WorkspaceAutoName {
  return createStub<WorkspaceAutoName>({
    scheduleForWorktree: () => {},
    scheduleForDirectory: () => {},
  });
}

function createServer(
  agentManagerOverrides?: Record<string, unknown>,
  customPush?: PushNotifications,
  options?: {
    workspaceRegistry?: WorkspaceRegistry;
    paseoHome?: string;
  },
) {
  const pushNotifications = new RecordingPushNotifications();
  const agentManager = {
    subscribe: vi.fn(() => () => {}),
    onStop: () => () => {},
    setQueuedFollowUpHook: vi.fn(),
    releasePendingTurnClaim: vi.fn(),
    setAgentAttentionCallback: vi.fn(),
    getAgent: vi.fn(() => ({ workspaceId: WORKSPACE_ID, pendingPermissions: new Map() })),
    getLastAssistantMessage: vi.fn(async () => null),
    getMetricsSnapshot: vi.fn(() => ({
      total: 0,
      byLifecycle: {},
      withActiveForegroundTurn: 0,
      timelineStats: {
        totalItems: 0,
        maxItemsPerAgent: 0,
      },
    })),
    ...agentManagerOverrides,
  };
  const daemonConfigStore = {
    onApply: vi.fn(() => () => {}),
    onChange: vi.fn(() => () => {}),
  };

  const serverResources = createTestServerResources();
  const server = new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({}),
    createStub<pino.Logger>(createLogger()),
    "srv-test",
    createStub<AgentManager>(agentManager),
    createStub<AgentStorage>({ onRecordChange: () => () => {} }),
    createStub<DownloadTokenStore>({}),
    options?.paseoHome ?? "/tmp/paseo-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    { allowedOrigins: new Set(), ...serverResources },
    createWorkspaceAutoNameStub(),
    createWorkspaceRuntimeStore(),
    createTestServerAuth({ database: serverResources.database }),
    undefined,
    undefined,
    undefined,
    "1.2.3-test",
    undefined,
    undefined,
    options?.workspaceRegistry,
    asScheduleService(),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: vi.fn(),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    createProviderSnapshotManagerStub().manager,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    customPush ?? pushNotifications,
  );

  return { server, agentManager, pushNotifications };
}

function createOpenSocket() {
  return {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
  };
}

function createSessionWithActivity(
  activity: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    lastActivityAt: Date;
    appVisible: boolean;
    appVisibilityChangedAt?: Date;
  } | null,
  subscribed = true,
  supportsAgentWorkspace = true,
) {
  return {
    getClientActivity: vi.fn(() => activity),
    supports: () => false,
    supportsForSource: () => false,
    supportsAgentWorkspaceForSource: vi.fn(async () => supportsAgentWorkspace),
    subscribesToAgent: vi.fn(async () => subscribed),
    subscribesToTerminalDirectory: vi.fn(async () => subscribed),
  };
}

function connectClient(
  server: VoiceAssistantWebSocketServer,
  activity: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    lastActivityAt: Date;
    appVisible: boolean;
    appVisibilityChangedAt?: Date;
  } | null,
  options: {
    subscribed?: boolean;
    supportsAgentWorkspace?: boolean;
    mayReceive?: boolean;
    actsFor?: Record<string, unknown>;
    clientId?: string;
  } = {},
) {
  const ws = createOpenSocket();
  const delivery = new SessionDelivery(() => {});
  delivery.attach(ws, false);
  asInternals<WebSocketServerInternals>(server).sessions.set(ws, {
    kind: "trusted",
    accountId: "owner",
    viaSessionId: null,
    session: {
      ...createSessionWithActivity(
        activity,
        options.subscribed ?? true,
        options.supportsAgentWorkspace ?? true,
      ),
      delivery,
      wantsSourceEvent: () => true,
      getSessionId: () => "session-test",
      wantsSourceNotification: () => true,
      mayReceive: () => options.mayReceive ?? true,
    },
    clientId: options.clientId ?? "client-test",
    appVersion: null,
    connectionLogger: createLogger(),
    sockets: new Set([ws]),
    externalDisconnectCleanupTimeout: null,
    ...options.actsFor,
  });
  return ws;
}

function readAttentionRequiredMessage(ws: ReturnType<typeof createOpenSocket>) {
  const rawMessage = ws.send.mock.calls[0]?.[0];
  expect(typeof rawMessage).toBe("string");
  if (typeof rawMessage !== "string") throw new Error("Expected string WebSocket frame");
  const message = JSON.parse(rawMessage);
  expect(message.type).toBe("session");
  expect(message.message.type).toBe("agent_stream");
  expect(message.message.payload.event.type).toBe("attention_required");
  return message.message.payload.event;
}

describe("VoiceAssistantWebSocketServer notification payloads", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("does not emit attention or include presence without an agent-directory subscription", async () => {
    const { server, pushNotifications } = createServer();
    const now = new Date();
    const unsubscribed = connectClient(
      server,
      {
        deviceType: "web",
        appVisible: true,
        focusedAgentId: "agent-1",
        lastActivityAt: now,
      },
      { subscribed: false },
    );

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(unsubscribed.send).not.toHaveBeenCalled();
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("does not emit agent_attention_required when session suppresses the agent workspace", async () => {
    const { server } = createServer();
    const unsupported = connectClient(
      server,
      {
        deviceType: "web",
        appVisible: true,
        focusedAgentId: "agent-1",
        lastActivityAt: new Date(),
      },
      { supportsAgentWorkspace: false },
    );

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(unsupported.send).not.toHaveBeenCalled();
  });

  it("ignores a legacy client whose session may not receive the event, though it has the agent focused", async () => {
    const { server, pushNotifications } = createServer();
    const outsider = connectClient(
      server,
      {
        deviceType: "web",
        appVisible: true,
        focusedAgentId: "agent-1",
        lastActivityAt: new Date(),
      },
      { mayReceive: false },
    );

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(outsider.send).not.toHaveBeenCalled();
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it.each([
    ["a routed client", { viaSessionId: "session-that-ended" }],
    [
      "a plugin's client",
      {
        lifecycle: "ephemeral-plugin",
        pluginScope: "caller",
        parentSessionId: "session-that-ended",
      },
    ],
    [
      "a plugin's client that never said whom it acts for",
      { lifecycle: "ephemeral-plugin", pluginScope: "caller" },
    ],
  ])("tells nothing to %s once the login it acts with is gone", async (_name, actsFor) => {
    const { server, pushNotifications } = createServer();
    const orphan = connectClient(
      server,
      {
        deviceType: "web",
        appVisible: true,
        focusedAgentId: "agent-1",
        lastActivityAt: new Date(),
      },
      { actsFor },
    );

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(orphan.send).not.toHaveBeenCalled();
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("uses assistant preview text for push notifications with markdown removed", async () => {
    const getLastAssistantMessage = vi.fn(
      async () => "**Done**. Updated `README.md` and [link](https://example.com).",
    );
    const { server, pushNotifications } = createServer({
      getAgent: vi.fn(() => ({
        config: { title: null },
        cwd: "/tmp/worktree",
        workspaceId: WORKSPACE_ID,
        pendingPermissions: new Map(),
      })),
      getLastAssistantMessage,
    });

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      finishedTurnId: "turn-1",
      attentionTimestamp: new Date(),
    });

    expect(pushNotifications.sent).toEqual([
      {
        title: "Agent finished",
        body: "Done. Updated README.md and link.",
        data: {
          serverId: "srv-test",
          workspaceId: WORKSPACE_ID,
          agentId: "agent-1",
          reason: "finished",
        },
      },
    ]);
    expect(getLastAssistantMessage).toHaveBeenCalledWith("agent-1", "turn-1");
  });

  it("sends push notifications regardless of UI label presence", async () => {
    const getLastAssistantMessage = vi.fn(async () => "Done.");
    const { server, pushNotifications } = createServer({
      getAgent: vi.fn(() => ({
        config: { title: null },
        cwd: "/tmp/worktree",
        workspaceId: WORKSPACE_ID,
        labels: {},
        pendingPermissions: new Map(),
      })),
      getLastAssistantMessage,
    });

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-2",
      provider: "claude",
      reason: "finished",
      finishedTurnId: "turn-2",
      attentionTimestamp: new Date(),
    });

    expect(pushNotifications.sent).toHaveLength(1);
    expect(getLastAssistantMessage).toHaveBeenCalledWith("agent-2", "turn-2");
  });

  it("routes a hidden stale focused browser tab's notification to the present Electron web client", async () => {
    const { server, pushNotifications } = createServer();
    const nowMs = Date.now();
    const electronWs = connectClient(server, {
      deviceType: "web",
      appVisible: false,
      focusedAgentId: "agent-Y",
      lastActivityAt: new Date(nowMs - 5_000),
    });
    const firefoxWs = connectClient(server, {
      deviceType: "web",
      appVisible: false,
      focusedAgentId: "agent-X",
      lastActivityAt: new Date(nowMs - 300_000),
    });

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-X",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(electronWs).shouldNotify).toBe(true);
    expect(readAttentionRequiredMessage(firefoxWs).shouldNotify).toBe(false);
    expect(pushNotifications.sent).toEqual([]);
  });

  it("pushes non-error attention when the only connected client has never sent a heartbeat", async () => {
    const { server, pushNotifications } = createServer();
    const ws = connectClient(server, null);

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-no-heartbeat",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(ws).shouldNotify).toBe(false);
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("pushes error attention with agent error NotificationKind when the only connected client has never sent a heartbeat", async () => {
    const { server, pushNotifications } = createServer();
    const ws = connectClient(server, null);

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-no-heartbeat",
      provider: "claude",
      reason: "error",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(ws).shouldNotify).toBe(false);
    expect(pushNotifications.sentWithKind).toEqual([
      {
        payload: {
          title: "Agent needs attention",
          body: "Encountered an error.",
          data: {
            serverId: "srv-test",
            workspaceId: WORKSPACE_ID,
            agentId: "agent-no-heartbeat",
            reason: "error",
          },
        },
        kind: { kind: "agent", reason: "error" },
      },
    ]);
  });

  it("filters agent finished, permission, and error pushes per token preferences", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-ws-agent-prefs-"));
    try {
      const deliveries: Array<{ tokens: string[]; payload: PushPayload }> = [];
      const realPush = createPushNotifications({
        logger: createStub<pino.Logger>(createLogger()),
        filePath: path.join(home, "push-tokens.json"),
        deliver: async (tokens, payload) => {
          deliveries.push({ tokens, payload });
        },
      });
      // Phone A: explicit default preferences (permission: true, error: true, finished: false)
      realPush.renew({
        token: "ExponentPushToken[phone-default]",
        auth: OWNER_PUSH_AUTH,
        preferences: DEFAULT_NOTIFICATION_PREFERENCES,
      });
      // Phone B: finished enabled, error disabled
      realPush.renew({
        token: "ExponentPushToken[phone-finished-only]",
        auth: OWNER_PUSH_AUTH,
        preferences: {
          ...DEFAULT_NOTIFICATION_PREFERENCES,
          events: {
            ...DEFAULT_NOTIFICATION_PREFERENCES.events,
            agentPermission: false,
            agentError: false,
            agentFinished: true,
          },
        },
      });

      const { server } = createServer(undefined, realPush);

      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(1_000),
      });
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "permission",
        attentionTimestamp: new Date(2_000),
      });
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "error",
        attentionTimestamp: new Date(3_000),
      });

      expect(deliveries.map((d) => ({ tokens: d.tokens, reason: d.payload.data.reason }))).toEqual([
        { tokens: ["ExponentPushToken[phone-finished-only]"], reason: "finished" },
        { tokens: ["ExponentPushToken[phone-default]"], reason: "permission" },
        { tokens: ["ExponentPushToken[phone-default]"], reason: "error" },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("notifies once while an agent's finish stays unread", async () => {
    const { server, pushNotifications } = createServer();
    const broadcast = (attentionTimestamp: Date) =>
      asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp,
      });
    const firstUnreadFinish = new Date(1_000);

    await broadcast(firstUnreadFinish);
    await broadcast(firstUnreadFinish);
    await broadcast(firstUnreadFinish);
    expect(pushNotifications.sent).toHaveLength(1);

    // After the user reads the agent (or marks it unread), its next unread finish is new.
    await broadcast(new Date(2_000));
    expect(pushNotifications.sent).toHaveLength(2);
  });

  it("notifies a repeated finish when the user had the agent on screen for the first one", async () => {
    const { server, pushNotifications } = createServer();
    const activity = {
      deviceType: "web" as const,
      appVisible: true,
      focusedAgentId: "agent-1" as string | null,
      lastActivityAt: new Date(),
    };
    connectClient(server, activity);
    const unreadFinish = new Date(1_000);
    const broadcast = () =>
      asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: unreadFinish,
      });

    await broadcast();
    expect(pushNotifications.sent).toEqual([]);

    // The user leaves; the agent keeps finishing turns it starts on its own.
    activity.appVisible = false;
    activity.focusedAgentId = null;
    activity.lastActivityAt = new Date(Date.now() - 600_000);
    await broadcast();
    await broadcast();
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("isolates in-app and Expo push notifications across member presence groups without teammate preemption", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-ws-member-filter-"));
    try {
      const deliveries: Array<{ tokens: string[]; payload: PushPayload }> = [];
      const realPush = createPushNotifications({
        logger: createStub<pino.Logger>(createLogger()),
        filePath: path.join(home, "push-tokens.json"),
        deliver: async (tokens, payload) => {
          deliveries.push({ tokens, payload });
        },
      });
      const phonePrefs = {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        events: {
          ...DEFAULT_NOTIFICATION_PREFERENCES.events,
          agentFinished: true,
        },
      };
      realPush.renew({
        token: "ExponentPushToken[phone-jerry]",
        auth: OWNER_PUSH_AUTH,
        preferences: phonePrefs,
        clientId: "iphone-jerry",
      });
      realPush.renew({
        token: "ExponentPushToken[phone-bob]",
        auth: OWNER_PUSH_AUTH,
        preferences: phonePrefs,
        clientId: "iphone-bob",
      });

      const workspaceOwners: Record<string, PersistedWorkspaceRecord> = {
        "ws-jerry": {
          workspaceId: "ws-jerry",
          projectId: "proj-1",
          cwd: "/tmp/jerry",
          kind: "worktree",
          displayName: "Jerry WT",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          archivedAt: null,
          worktreeRoot: "/tmp/jerry",
          isPaseoOwnedWorktree: true,
          mainRepoRoot: "/tmp/repo",
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "jerry",
              name: "Jerry",
              email: "jerry@team.local",
              kind: "member",
              assignedAt: "2026-01-01T00:00:00.000Z",
            },
          },
          background: false,
        },
        "ws-unclaimed": {
          workspaceId: "ws-unclaimed",
          projectId: "proj-1",
          cwd: "/tmp/unclaimed",
          kind: "directory",
          displayName: "Unclaimed",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          archivedAt: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
          metadata: {},
          background: false,
        },
      };

      const workspaceRegistry = createStub<WorkspaceRegistry>({
        get: vi.fn(async (id: string) => workspaceOwners[id] ?? null),
        subscribeToMutations: vi.fn(() => () => {}),
      });
      const agentsById: Record<string, Record<string, unknown>> = {
        "agent-jerry": {
          workspaceId: "ws-jerry",
          pendingPermissions: new Map(),
          metadata: {},
        },
        "agent-bot": {
          workspaceId: "ws-unclaimed",
          pendingPermissions: new Map(),
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "system-bot",
              name: "System Bot",
              email: "system-bot@paseo.local",
              kind: "bot",
              assignedAt: "2026-01-01T00:00:00.000Z",
            },
          },
        },
      };

      const { server } = createServer(
        {
          getAgent: vi.fn((id: string) => agentsById[id] ?? null),
        },
        realPush,
        { workspaceRegistry, paseoHome: home },
      );

      const internals = asInternals<WebSocketServerInternals>(server);
      await internals.notificationFilterStore.set("desktop-bob", {
        mode: "selected",
        ownerIds: ["bob"],
      });
      await internals.notificationFilterStore.set("iphone-jerry", {
        mode: "selected",
        ownerIds: ["jerry"],
      });
      await internals.notificationFilterStore.set("iphone-bob", {
        mode: "selected",
        ownerIds: ["bob"],
      });

      const now = new Date();
      // Bob is active at his desk; Alice (unfiltered default) is also active at her desk; Jerry is away (only mobile token)
      const bobWs = connectClient(
        server,
        {
          deviceType: "web",
          appVisible: true,
          focusedAgentId: "agent-other",
          lastActivityAt: now,
        },
        { clientId: "desktop-bob" },
      );
      const aliceWs = connectClient(
        server,
        {
          deviceType: "web",
          appVisible: false,
          focusedAgentId: null,
          lastActivityAt: new Date(now.getTime() - 2_000),
        },
        { clientId: "desktop-alice" },
      );

      await internals.broadcastAgentAttention({
        agentId: "agent-jerry",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(10_000),
      });

      // Bob ignores Jerry's event; Alice (all) gets desktop notification; Jerry (offline desktop) gets mobile push
      expect(readAttentionRequiredMessage(bobWs).shouldNotify).toBe(false);
      expect(readAttentionRequiredMessage(aliceWs).shouldNotify).toBe(true);
      expect(deliveries).toEqual([
        {
          tokens: ["ExponentPushToken[phone-jerry]"],
          payload: expect.objectContaining({
            data: expect.objectContaining({ agentId: "agent-jerry", reason: "finished" }),
          }),
        },
      ]);

      // Now Jerry's desktop connects and is active -> desktop Jerry gets notification, Bob does not, no mobile push
      await internals.notificationFilterStore.set("desktop-jerry", {
        mode: "selected",
        ownerIds: ["jerry"],
      });
      const jerryWs = connectClient(
        server,
        {
          deviceType: "web",
          appVisible: false,
          focusedAgentId: null,
          lastActivityAt: now,
        },
        { clientId: "desktop-jerry" },
      );

      deliveries.length = 0;
      await internals.broadcastAgentAttention({
        agentId: "agent-jerry",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(20_000),
      });
      expect(jerryWs.send).toHaveBeenCalledTimes(1);
      expect(readAttentionRequiredMessage(jerryWs).shouldNotify).toBe(true);
      expect(
        JSON.parse(String(bobWs.send.mock.calls[1]?.[0])).message.payload.event.shouldNotify,
      ).toBe(false);
      expect(deliveries).toEqual([]);

      // Unclaimed workspace falls back to agent metadata (system-bot): blocked unless includeSystemBot is true
      deliveries.length = 0;
      await internals.broadcastAgentAttention({
        agentId: "agent-bot",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(30_000),
      });
      expect(deliveries).toEqual([]);

      await internals.notificationFilterStore.set("iphone-jerry", {
        mode: "selected",
        ownerIds: ["jerry"],
        includeSystemBot: true,
      });
      await internals.broadcastAgentAttention({
        agentId: "agent-bot",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(40_000),
      });
      expect(deliveries).toEqual([
        {
          tokens: ["ExponentPushToken[phone-jerry]"],
          payload: expect.objectContaining({
            data: expect.objectContaining({ agentId: "agent-bot", reason: "finished" }),
          }),
        },
      ]);

      // Plugin notifications: workspace-scoped obeys owner filter; screen-scoped delivers globally
      deliveries.length = 0;
      await internals.sendPluginNotification({
        pluginId: "ci-alerts",
        notificationId: "n-1",
        title: "Build",
        body: "Jerry workspace build",
        open: { type: "workspace", workspaceId: "ws-jerry" },
      });
      // Bob's desktop ignores it; Jerry's desktop is active so Jerry receives in-app instead of push
      expect(deliveries).toEqual([]);
      const jerryPluginFrame = JSON.parse(String(jerryWs.send.mock.calls.at(-1)?.[0]));
      expect(jerryPluginFrame.message.payload).toMatchObject({
        pluginId: "ci-alerts",
        notificationId: "n-1",
        shouldNotify: true,
      });
      const bobPluginFrame = JSON.parse(String(bobWs.send.mock.calls.at(-1)?.[0]));
      expect(bobPluginFrame.message.payload).toMatchObject({
        pluginId: "ci-alerts",
        notificationId: "n-1",
        shouldNotify: false,
      });

      // Screen-scoped plugin notification has no owner scope -> reaches Bob too when plugin events enabled
      await internals.sendPluginNotification({
        pluginId: "ci-alerts",
        notificationId: "n-2",
        title: "System",
        body: "Global screen alert",
        open: { type: "screen", screenId: "main" },
      });
      const bobGlobalFrame = JSON.parse(String(bobWs.send.mock.calls.at(-1)?.[0]));
      expect(bobGlobalFrame.message.payload).toMatchObject({
        pluginId: "ci-alerts",
        notificationId: "n-2",
        shouldNotify: true,
      });

      // Terminal attention respects owner filter as well
      await internals.broadcastTerminalAttention({
        terminalId: "term-jerry",
        cwd: "/tmp/jerry",
        workspaceId: "ws-jerry",
        terminalName: "tests",
        reason: "finished",
      });
      const jerryTermFrame = JSON.parse(String(jerryWs.send.mock.calls.at(-1)?.[0]));
      expect(jerryTermFrame.message.type).toBe("terminal_attention_required");
      expect(jerryTermFrame.message.payload.shouldNotify).toBe(true);
      const bobTermFrame = JSON.parse(String(bobWs.send.mock.calls.at(-1)?.[0]));
      expect(bobTermFrame.message.type).toBe("terminal_attention_required");
      expect(bobTermFrame.message.payload.shouldNotify).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("deduplicates unread finishes independently per presence group and honors event switches", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-ws-group-dedup-"));
    try {
      const deliveries: Array<{ tokens: string[]; payload: PushPayload }> = [];
      const realPush = createPushNotifications({
        logger: createStub<pino.Logger>(createLogger()),
        filePath: path.join(home, "push-tokens.json"),
        deliver: async (tokens, payload) => {
          deliveries.push({ tokens, payload });
        },
      });
      const phonePrefs = {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        events: {
          ...DEFAULT_NOTIFICATION_PREFERENCES.events,
          agentFinished: true,
          agentPermission: true,
        },
      };
      realPush.renew({
        token: "ExponentPushToken[phone-jerry]",
        auth: OWNER_PUSH_AUTH,
        preferences: phonePrefs,
        clientId: "iphone-jerry",
      });
      realPush.renew({
        token: "ExponentPushToken[phone-alice]",
        auth: OWNER_PUSH_AUTH,
        preferences: phonePrefs,
        clientId: "iphone-alice",
      });

      const workspaceRegistry = createStub<WorkspaceRegistry>({
        subscribeToMutations: vi.fn(() => () => {}),
        get: vi.fn(async () => ({
          workspaceId: "ws-jerry",
          projectId: "proj-1",
          cwd: "/tmp/jerry",
          kind: "worktree" as const,
          displayName: "Jerry WT",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          archivedAt: null,
          worktreeRoot: "/tmp/jerry",
          isPaseoOwnedWorktree: true,
          mainRepoRoot: "/tmp/repo",
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "jerry",
              name: "Jerry",
              email: "jerry@team.local",
              kind: "member",
              assignedAt: "2026-01-01T00:00:00.000Z",
            },
          },
          background: false,
        })),
      });

      const { server } = createServer(
        {
          getAgent: vi.fn(() => ({
            workspaceId: "ws-jerry",
            pendingPermissions: new Map(),
            metadata: {},
          })),
        },
        realPush,
        { workspaceRegistry, paseoHome: home },
      );

      const internals = asInternals<WebSocketServerInternals>(server);
      await internals.notificationFilterStore.set("desktop-alice", { mode: "all" });
      await internals.notificationFilterStore.set("iphone-alice", { mode: "all" });
      await internals.notificationFilterStore.set("iphone-jerry", {
        mode: "selected",
        ownerIds: ["jerry"],
        events: {
          agentFinished: false,
          agentPermission: true,
          agentError: true,
          terminal: true,
          plugin: true,
        },
      });

      // Alice (default group) is watching agent-1 on screen; Jerry has agentFinished disabled
      const aliceActivity = {
        deviceType: "web" as const,
        appVisible: true,
        focusedAgentId: "agent-1" as string | null,
        lastActivityAt: new Date(),
      };
      connectClient(server, aliceActivity, { clientId: "desktop-alice" });

      const finishTimestamp = new Date(50_000);
      await internals.broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: finishTimestamp,
      });
      // Alice focused on agent-1 (suppressed); Jerry disabled agentFinished -> no push
      expect(deliveries).toEqual([]);

      // Alice navigates away -> default group did not consume its unread-finish slot yet, so Alice phone pushes
      aliceActivity.appVisible = false;
      aliceActivity.focusedAgentId = null;
      aliceActivity.lastActivityAt = new Date(Date.now() - 600_000);
      await internals.broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: finishTimestamp,
      });
      expect(deliveries).toEqual([
        {
          tokens: ["ExponentPushToken[phone-alice]"],
          payload: expect.objectContaining({
            data: expect.objectContaining({ agentId: "agent-1", reason: "finished" }),
          }),
        },
      ]);

      // Permission prompt still reaches Jerry's phone even when agentFinished is off
      deliveries.length = 0;
      await internals.broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "permission",
        attentionTimestamp: new Date(60_000),
      });
      expect(deliveries).toEqual([
        {
          tokens: ["ExponentPushToken[phone-jerry]", "ExponentPushToken[phone-alice]"],
          payload: expect.objectContaining({
            data: expect.objectContaining({ agentId: "agent-1", reason: "permission" }),
          }),
        },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
