import { EventEmitter } from "node:events";
import type { Server as HTTPServer } from "node:http";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { ScheduleService } from "./schedule/service.js";
import { createStub } from "./test-utils/class-mocks.js";
import {
  createProviderSnapshotManagerStub,
  createTestServerAuth,
  createTestServerResources,
} from "./test-utils/session-stubs.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    on() {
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

import { VoiceAssistantWebSocketServer, type WebSocketLike } from "./websocket-server.js";

interface CapturedLog {
  level: number;
  msg: string;
  clientId?: string;
  resumed?: boolean;
}

class FakeWebSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];

  send(data: unknown): void {
    if (typeof data === "string") this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.emit("close", code ?? 1000, Buffer.from(reason ?? ""));
  }
}

function createServerHarness() {
  const logs: CapturedLog[] = [];
  const logger = pino(
    { level: "debug" },
    {
      write(line: string) {
        logs.push(JSON.parse(line) as CapturedLog);
      },
    },
  );
  const serverResources = createTestServerResources();
  const server = new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({}),
    logger,
    "srv-hello-test",
    createStub<AgentManager>({
      subscribe: vi.fn(() => () => {}),
      onStop: () => () => {},
      setQueuedFollowUpHook: vi.fn(),
      releasePendingTurnClaim: vi.fn(),
      setAgentAttentionCallback: vi.fn(),
      getMetricsSnapshot: vi.fn(() => ({
        total: 0,
        byLifecycle: {},
        withActiveForegroundTurn: 0,
        timelineStats: { totalItems: 0, maxItemsPerAgent: 0 },
      })),
    }),
    createStub<AgentStorage>({ onRecordChange: () => () => {} }),
    createStub<DownloadTokenStore>({}),
    "/tmp/paseo-hello-test",
    createStub<DaemonConfigStore>({
      onApply: vi.fn(() => () => {}),
      onChange: vi.fn(() => () => {}),
    }),
    null,
    {
      allowedOrigins: new Set(),
      ...serverResources,
    } as never,
    createStub<WorkspaceAutoName>({
      scheduleForWorktree: () => {},
      scheduleForDirectory: () => {},
    }),
    createWorkspaceRuntimeStore(),
    createTestServerAuth({ database: serverResources.database }),
    undefined,
    undefined,
    undefined,
    "1.2.3-test",
    undefined,
    undefined,
    undefined,
    createStub<ScheduleService>({
      onLiveHeartbeatsChanged: () => () => {},
      listLiveAgentHeartbeats: vi.fn(async () => []),
    }),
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
  );

  const sendHello = (ws: FakeWebSocket, clientId: string, clientType: "cli" | "web" | "mobile") => {
    ws.emit(
      "message",
      JSON.stringify({
        type: "hello",
        clientId,
        clientType,
        protocolVersion: 1,
        appVersion: "1.2.3-test",
      }),
    );
  };

  return { server, logs, sendHello };
}

const PINO_LEVEL_DEBUG = 20;
const PINO_LEVEL_INFO = 30;

describe("websocket-server hello log level", () => {
  const servers: VoiceAssistantWebSocketServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it("downgrades plugin:*:scope:* and resumed CLI hello logs to debug while keeping initial CLI, service plugin, and resumed non-CLI at info", async () => {
    const { server, logs, sendHello } = createServerHarness();
    servers.push(server);

    const ownerAdmission = {
      principalId: "owner",
      permissions: OWNER_PERMISSIONS,
      authMethod: "local_credential" as const,
    };

    // 1. Scoped caller plugin (`plugin:*:scope:*`) -> debug
    const scopedPluginWs = new FakeWebSocket();
    await server.attachPluginScopedSocket(
      "agent-harness",
      {
        principalId: "owner",
        permissions: OWNER_PERMISSIONS,
        authMethod: "local_credential",
        parentSessionId: "sess_parent",
        permissionCeiling: OWNER_PERMISSIONS,
      },
      scopedPluginWs as unknown as WebSocketLike,
    );
    const findHelloLog = (clientId: string, resumed?: boolean) =>
      logs.find(
        (entry) =>
          entry.msg === "Client connected via hello" &&
          entry.clientId === clientId &&
          (resumed === undefined || entry.resumed === resumed),
      );

    sendHello(scopedPluginWs, "plugin:agent-harness:scope:call_1", "cli");
    await expect
      .poll(() => findHelloLog("plugin:agent-harness:scope:call_1"), { timeout: 10_000 })
      .toMatchObject({ level: PINO_LEVEL_DEBUG, resumed: false });

    // 2. Service plugin (`kind === "service"`) -> info
    const servicePluginWs = new FakeWebSocket();
    await server.attachPluginSocket("agent-harness", servicePluginWs as unknown as WebSocketLike);
    sendHello(servicePluginWs, "plugin:agent-harness", "cli");
    await expect
      .poll(() => findHelloLog("plugin:agent-harness"), { timeout: 10_000 })
      .toMatchObject({ level: PINO_LEVEL_INFO, resumed: false });

    // 3. Initial CLI (`resumed: false`) -> info; resumed CLI (`resumed: true`) -> debug
    const cliWs1 = new FakeWebSocket();
    await server.attachExternalSocket(
      cliWs1 as unknown as WebSocketLike,
      undefined,
      ownerAdmission,
      {
        type: "hello",
        clientId: "cli_session_1",
        clientType: "cli",
        protocolVersion: 1,
        appVersion: "1.2.3-test",
      },
    );
    await expect
      .poll(() => findHelloLog("cli_session_1", false), { timeout: 10_000 })
      .toMatchObject({ level: PINO_LEVEL_INFO, resumed: false });

    cliWs1.close(1000, "cli command finished");

    const cliWs2 = new FakeWebSocket();
    await server.attachExternalSocket(
      cliWs2 as unknown as WebSocketLike,
      undefined,
      ownerAdmission,
      {
        type: "hello",
        clientId: "cli_session_1",
        clientType: "cli",
        protocolVersion: 1,
        appVersion: "1.2.3-test",
      },
    );
    await expect
      .poll(() => findHelloLog("cli_session_1", true), { timeout: 10_000 })
      .toMatchObject({ level: PINO_LEVEL_DEBUG, resumed: true });

    // 4. Non-CLI resumed client (`clientType: "web"`, `resumed: true`) -> info
    const webWs1 = new FakeWebSocket();
    await server.attachExternalSocket(
      webWs1 as unknown as WebSocketLike,
      undefined,
      ownerAdmission,
      {
        type: "hello",
        clientId: "web_session_1",
        clientType: "web",
        protocolVersion: 1,
        appVersion: "1.2.3-test",
      },
    );
    await expect
      .poll(() => findHelloLog("web_session_1", false), { timeout: 10_000 })
      .toMatchObject({ level: PINO_LEVEL_INFO, resumed: false });

    webWs1.close(1000, "reload");

    const webWs2 = new FakeWebSocket();
    await server.attachExternalSocket(
      webWs2 as unknown as WebSocketLike,
      undefined,
      ownerAdmission,
      {
        type: "hello",
        clientId: "web_session_1",
        clientType: "web",
        protocolVersion: 1,
        appVersion: "1.2.3-test",
      },
    );
    await expect
      .poll(() => findHelloLog("web_session_1", true), { timeout: 10_000 })
      .toMatchObject({ level: PINO_LEVEL_INFO, resumed: true });
  });
});
