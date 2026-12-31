import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { DAEMON_PERMISSIONS } from "@getpaseo/protocol/messages";
import type { StoredSchedule } from "@getpaseo/protocol/schedule/types";
import pino from "pino";
import { describe, expect, test, vi } from "vitest";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import type { AgentManager } from "../agent-manager.js";
import type { AgentStorage } from "../agent-storage.js";
import {
  createToolHosts,
  HostOperationRejectedError,
  type ToolHosts,
} from "../host-operations/index.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import type { WorkspaceArchive } from "../../workspace-archive/index.js";
import type { WorkspaceScriptsService } from "../../session/workspace-scripts/workspace-scripts-service.js";
import type { ScheduleService } from "../../schedule/service.js";
import type { PersistedProjectRecord, ProjectRegistry } from "../../workspace-registry.js";
import { serializePaseoToolInputParameters } from "./paseo-tool-serialization.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./paseo-tools.js";
import { PaseoToolInputError } from "./types.js";

const NOW_ISO = "2026-12-31T08:00:00.000Z";
const AGENT_UUID = "11111111-1111-4111-8111-111111111111";

const TARGET_HOST_TOOLS = [
  "list_projects",
  "archive_workspace",
  "cancel_agent",
  "archive_agent",
  "list_workspace_scripts",
  "start_workspace_script",
  "stop_workspace_script",
  "create_schedule",
  "list_schedules",
  "inspect_schedule",
  "pause_schedule",
  "resume_schedule",
  "delete_schedule",
  "update_schedule",
  "schedule_logs",
  "run_schedule_once",
] as const;

const sampleScript = {
  name: "dev",
  type: "service" as const,
  command: "pnpm dev",
  lifecycle: "running" as const,
  servicePort: 3000,
  portSource: null,
  tunnel: null,
  health: null,
  terminalId: "term-remote-1",
  startedAt: NOW_ISO,
  stoppedAt: null,
  exitCode: null,
  error: null,
};

const sampleNewAgentSchedule: StoredSchedule = {
  id: "sch-remote-1",
  name: "Daily check",
  prompt: "Run status check",
  cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
  target: {
    type: "new-agent",
    config: { provider: "codex", model: "gpt-5.4", cwd: "/remote/repo" },
  },
  status: "active",
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
  nextRunAt: NOW_ISO,
  lastRunAt: null,
  pausedAt: null,
  expiresAt: null,
  maxRuns: 5,
  runs: [],
};

const sampleHeartbeatSchedule: StoredSchedule = {
  ...sampleNewAgentSchedule,
  id: "hb-remote-1",
  name: "Heartbeat",
  target: { type: "agent", agentId: AGENT_UUID },
};

const { runs: _runs, ...sampleScheduleSummary } = sampleNewAgentSchedule;
const { runs: _hbRuns, ...sampleHeartbeatSummary } = sampleHeartbeatSchedule;

const sampleRun = {
  id: "run-1",
  scheduledFor: NOW_ISO,
  startedAt: NOW_ISO,
  endedAt: NOW_ISO,
  status: "succeeded" as const,
  agentId: AGENT_UUID,
  workspaceId: "ws-remote-1",
  output: "ok",
  error: null,
};

function createLocalProject(
  overrides: Partial<PersistedProjectRecord> = {},
): PersistedProjectRecord {
  return {
    projectId: "prj-local-1",
    projectKey: "key-local-1",
    rootPath: "/local/repo",
    kind: "git",
    displayName: "Local Repo",
    customName: "Local Custom",
    customIconRevision: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    archivedAt: null,
    ...overrides,
  };
}

function createRemoteClientMock() {
  const client = {
    getLastServerInfoMessage: vi.fn(() => ({
      features: { workspaceArchiveWarnings: true },
    })),
    listProjects: vi.fn(async () => ({
      requestId: "req-1",
      projects: [
        {
          projectId: "prj-remote-1",
          projectKey: "key-remote-1",
          projectDisplayName: "Remote Repo",
          projectCustomName: "Remote Custom",
          projectRootPath: "/remote/repo",
          projectKind: "git" as const,
        },
      ],
    })),
    archiveWorkspace: vi.fn(async () => ({
      requestId: "req-2",
      workspaceId: "ws-remote-1",
      archivedAt: NOW_ISO,
      error: null,
      removedDirectory: true,
    })),
    fetchAgent: vi.fn(async (id: string) => ({
      agent: {
        id: id === "1111" ? AGENT_UUID : id,
        status: "running",
      },
    })),
    cancelAgentRun: vi.fn(async () => ({ agent: null })),
    archiveAgent: vi.fn(async () => ({ archivedAt: NOW_ISO })),
    listWorkspaceScripts: vi.fn(async () => ({
      requestId: "req-3",
      workspaceId: "ws-remote-1",
      scripts: [sampleScript],
      error: null,
    })),
    startWorkspaceScriptWithStatus: vi.fn(async () => ({
      requestId: "req-4",
      workspaceId: "ws-remote-1",
      scriptName: "dev",
      script: sampleScript,
      error: null,
    })),
    stopWorkspaceScript: vi.fn(async () => ({
      requestId: "req-5",
      workspaceId: "ws-remote-1",
      scriptName: "dev",
      script: { ...sampleScript, lifecycle: "stopped" as const, terminalId: null },
      error: null,
    })),
    scheduleCreate: vi.fn(async () => ({
      requestId: "req-6",
      schedule: sampleScheduleSummary,
      error: null,
    })),
    scheduleList: vi.fn(async () => ({
      requestId: "req-7",
      schedules: [sampleScheduleSummary, sampleHeartbeatSummary],
      error: null,
    })),
    scheduleInspect: vi.fn(async ({ id }: { id: string }) => {
      let schedule: StoredSchedule | null = null;
      if (id === sampleHeartbeatSchedule.id) {
        schedule = sampleHeartbeatSchedule;
      } else if (id === sampleNewAgentSchedule.id) {
        schedule = sampleNewAgentSchedule;
      }
      return {
        requestId: "req-8",
        schedule,
        error: null,
      };
    }),
    schedulePause: vi.fn(async () => ({
      requestId: "req-9",
      schedule: { ...sampleScheduleSummary, status: "paused" as const, pausedAt: NOW_ISO },
      error: null,
    })),
    scheduleResume: vi.fn(async () => ({
      requestId: "req-10",
      schedule: sampleScheduleSummary,
      error: null,
    })),
    scheduleDelete: vi.fn(async () => ({
      requestId: "req-11",
      scheduleId: sampleNewAgentSchedule.id,
      error: null,
    })),
    scheduleUpdate: vi.fn(async () => ({
      requestId: "req-12",
      schedule: { ...sampleNewAgentSchedule, name: "Updated" },
      error: null,
    })),
    scheduleLogs: vi.fn(async () => ({
      requestId: "req-13",
      runs: [sampleRun],
      error: null,
    })),
    scheduleRunOnce: vi.fn(async () => ({
      requestId: "req-14",
      schedule: sampleNewAgentSchedule,
      error: null,
    })),
  };
  return client;
}

function createHarness(options?: { callerAgentId?: string; lockedCwd?: string }) {
  const remoteClient = createRemoteClientMock();
  const hostsUse = vi.fn(
    async <T>(serverId: string, action: (client: DaemonClient) => Promise<T>) => {
      if (serverId !== "srv_remote") {
        throw new HostOperationRejectedError(new Error(`Unknown or offline host: ${serverId}`));
      }
      return action(remoteClient as unknown as DaemonClient);
    },
  );
  const toolHosts: ToolHosts = {
    directory: async () => ({
      self: { serverId: "srv_local", label: "Local" },
      hosts: [{ serverId: "srv_remote", label: "Remote", status: "connected" }],
    }),
    use: hostsUse,
  };

  const localProjectsList = vi.fn(async () => [
    createLocalProject(),
    createLocalProject({ projectId: "prj-archived", archivedAt: NOW_ISO }),
  ]);
  const projectRegistry: Pick<ProjectRegistry, "get" | "list"> = {
    get: async () => null,
    list: localProjectsList,
  };

  const localArchive = vi.fn(async () => ({
    status: "archived" as const,
    archivedAgentIds: ["local-agent-1"],
    removedDirectory: false,
  }));
  const listActiveWorkspaces = vi.fn(async () => [
    {
      workspaceId: "ws-local-1",
      cwd: "/local/repo",
      kind: "directory" as const,
      displayName: "Local WS",
      projectId: "prj-local-1",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      archivedAt: null,
      metadata: {},
    },
  ]);

  const localScripts = {
    list: vi.fn(async () => [{ ...sampleScript, terminalId: "term-local-1" }]),
    launch: vi.fn(async () => ({ ...sampleScript, terminalId: "term-local-1" })),
    stop: vi.fn(async () => ({ ...sampleScript, lifecycle: "stopped" as const, terminalId: null })),
  };

  const localSchedules = {
    list: vi.fn(async () => [
      { ...sampleNewAgentSchedule, id: "sch-local-1" },
      { ...sampleHeartbeatSchedule, id: "hb-local-1" },
    ]),
    inspect: vi.fn(async () => ({ ...sampleNewAgentSchedule, id: "sch-local-1" })),
    createOrReplace: vi.fn(async () => ({ ...sampleNewAgentSchedule, id: "sch-local-1" })),
    pause: vi.fn(async () => ({
      ...sampleNewAgentSchedule,
      id: "sch-local-1",
      status: "paused" as const,
    })),
    resume: vi.fn(async () => ({ ...sampleNewAgentSchedule, id: "sch-local-1" })),
    delete: vi.fn(async () => undefined),
    update: vi.fn(async () => ({ ...sampleNewAgentSchedule, id: "sch-local-1" })),
    logs: vi.fn(async () => [sampleRun]),
    runOnce: vi.fn(async () => ({ ...sampleNewAgentSchedule, id: "sch-local-1" })),
  };

  const localCancelAgentRun = vi.fn(async () => ({ status: "settled" as const }));
  const localArchiveAgentForClient = vi.fn(async () => ({ archivedAt: NOW_ISO }));

  const localAgent = {
    id: AGENT_UUID,
    internal: false,
    provider: "codex",
    cwd: "/local/repo",
    workspaceId: "ws-local-1",
    lifecycle: "running",
    config: { title: "Local Agent" },
  };
  const agentManager = {
    listAgents: () => [localAgent],
    getAgent: (id: string) => (id === AGENT_UUID ? localAgent : null),
    getActiveCaller: () => null,
    stopPendingResume: async () => undefined,
    hasInFlightRun: () => true,
    cancelAgentRun: localCancelAgentRun,
    archiveAgentForClient: localArchiveAgentForClient,
    getPluginTools: () => [],
  } as unknown as AgentManager;

  const agentStorage = {
    get: async () => null,
    getAgent: async () => null,
    listAgents: async () => [],
    listIdsByPrefix: async () => [],
  } as unknown as AgentStorage;

  const deps: PaseoToolHostDependencies = {
    serverId: "srv_local",
    callerAgentId: options?.callerAgentId,
    resolveCallerContext: options?.lockedCwd
      ? () => ({ lockedCwd: options.lockedCwd, allowCustomCwd: false })
      : undefined,
    hosts: () => toolHosts,
    agentManager,
    agentStorage,
    providerSnapshotManager: { getSnapshot: () => [] } as unknown as ProviderSnapshotManager,
    projectConfigStore: createTestProjectConfigStore(),
    projectRegistry,
    listActiveWorkspaces: listActiveWorkspaces as PaseoToolHostDependencies["listActiveWorkspaces"],
    createWorkspaceArchive: () => ({ archive: localArchive }) as unknown as WorkspaceArchive,
    workspaceScripts: localScripts as unknown as Pick<
      WorkspaceScriptsService,
      "list" | "launch" | "stop"
    >,
    scheduleService: localSchedules as unknown as ScheduleService,
    toolsConfig: {
      enabled: true,
      groups: {
        orchestration: true,
        schedules: true,
        changeRequests: false,
        browser: false,
      },
    },
    logger: pino({ level: "silent" }),
  };

  const catalog = createPaseoToolCatalog(deps);
  return {
    catalog,
    remoteClient,
    hostsUse,
    localProjectsList,
    localArchive,
    localScripts,
    localSchedules,
    localCancelAgentRun,
    localArchiveAgentForClient,
  };
}

describe("hostTools cross-host serverId passthrough MVP", () => {
  test("all target tools expose optional serverId in serialized input schema", () => {
    const { catalog } = createHarness();
    for (const name of TARGET_HOST_TOOLS) {
      const tool = catalog.getTool(name);
      expect(tool, `${name} should be registered`).toBeDefined();
      const jsonSchema = serializePaseoToolInputParameters(tool!) as {
        properties?: Record<string, unknown>;
      };
      expect(jsonSchema.properties, `${name} properties`).toHaveProperty("serverId");
    }
  });

  test("omitting serverId keeps local behavior unchanged and never opens a remote route", async () => {
    const h = createHarness();

    const projects = await h.catalog.executeTool("list_projects", {});
    expect(projects.isError).toBeUndefined();
    expect(projects.structuredContent).toEqual({
      projects: [
        {
          projectId: "prj-local-1",
          projectKey: "key-local-1",
          displayName: "Local Custom",
          customName: "Local Custom",
          rootPath: "/local/repo",
          kind: "git",
        },
      ],
      totalCount: 1,
    });
    expect(h.localProjectsList).toHaveBeenCalledTimes(1);

    const archived = await h.catalog.executeTool("archive_workspace", {
      workspaceId: "ws-local-1",
    });
    expect(archived.isError).toBeUndefined();
    expect(archived.structuredContent).toEqual({
      workspaceId: "ws-local-1",
      archivedAgentIds: ["local-agent-1"],
      removedDirectory: false,
    });
    expect(h.localArchive).toHaveBeenCalledTimes(1);

    const scripts = await h.catalog.executeTool("list_workspace_scripts", {
      workspaceId: "ws-local-1",
    });
    expect(scripts.isError).toBeUndefined();
    expect(scripts.structuredContent).not.toHaveProperty("serverId");
    expect(h.localScripts.list).toHaveBeenCalledWith("ws-local-1");

    const started = await h.catalog.executeTool("start_workspace_script", {
      workspaceId: "ws-local-1",
      scriptName: "dev",
    });
    expect(started.isError).toBeUndefined();
    expect(started.structuredContent).not.toHaveProperty("serverId");
    expect(h.localScripts.launch).toHaveBeenCalledTimes(1);

    const stopped = await h.catalog.executeTool("stop_workspace_script", {
      workspaceId: "ws-local-1",
      scriptName: "dev",
    });
    expect(stopped.isError).toBeUndefined();
    expect(stopped.structuredContent).not.toHaveProperty("serverId");
    expect(h.localScripts.stop).toHaveBeenCalledTimes(1);

    const cancelled = await h.catalog.executeTool("cancel_agent", { agentId: AGENT_UUID });
    expect(cancelled.isError).toBeUndefined();
    expect(cancelled.structuredContent).toEqual({ success: true });
    expect(h.localCancelAgentRun).toHaveBeenCalledTimes(1);

    const archivedAgent = await h.catalog.executeTool("archive_agent", { agentId: AGENT_UUID });
    expect(archivedAgent.isError).toBeUndefined();
    expect(archivedAgent.structuredContent).toEqual({ success: true });
    expect(h.localArchiveAgentForClient).toHaveBeenCalledTimes(1);

    const archivedAgentExplicitLocal = await h.catalog.executeTool("archive_agent", {
      agentId: AGENT_UUID,
      serverId: "srv_local",
    });
    expect(archivedAgentExplicitLocal.isError).toBeUndefined();
    expect(archivedAgentExplicitLocal.structuredContent).toEqual({
      success: true,
      serverId: "srv_local",
    });
    expect(h.localArchiveAgentForClient).toHaveBeenCalledTimes(2);

    const schedules = await h.catalog.executeTool("list_schedules", {});
    expect(schedules.isError).toBeUndefined();
    expect(schedules.structuredContent).not.toHaveProperty("serverId");
    expect((schedules.structuredContent as { schedules: Array<{ id: string }> }).schedules).toEqual(
      [expect.objectContaining({ id: "sch-local-1" })],
    );

    const explicitUndefined = await h.catalog.executeTool("list_schedules", {
      serverId: undefined,
    });
    expect(explicitUndefined.structuredContent).not.toHaveProperty("serverId");
    expect(h.hostsUse).not.toHaveBeenCalled();

    h.localProjectsList.mockRejectedValueOnce(new Error("local registry down"));
    const localFailure = await h.catalog.executeTool("list_projects", {});
    expect(localFailure.isError).toBe(true);
    expect(localFailure.structuredContent).toEqual({ error: "local registry down" });

    // Existing hostTools continue to echo options.serverId on local calls (success path covered by output-schema-conformance.test.ts).
    const localAgents = await h.catalog.executeTool("list_agents", {});
    expect(localAgents.isError).toBe(true);
    expect(localAgents.structuredContent).toEqual({
      serverId: "srv_local",
      error: "Workspace registry is not configured",
    });
  });

  test("explicit serverId routes list_projects, archive_workspace, cancel_agent, archive_agent, and workspace scripts remotely", async () => {
    const h = createHarness();

    const projects = await h.catalog.executeTool("list_projects", { serverId: "srv_remote" });
    expect(projects.isError).toBeUndefined();
    expect(projects.structuredContent).toEqual({
      projects: [
        {
          projectId: "prj-remote-1",
          projectKey: "key-remote-1",
          displayName: "Remote Repo",
          customName: "Remote Custom",
          rootPath: "/remote/repo",
          kind: "git",
        },
      ],
      totalCount: 1,
      serverId: "srv_remote",
    });
    expect(h.localProjectsList).not.toHaveBeenCalled();
    expect(h.remoteClient.listProjects).toHaveBeenCalledTimes(1);

    const archived = await h.catalog.executeTool("archive_workspace", {
      serverId: "srv_remote",
      workspaceId: "ws-remote-1",
      force: true,
    });
    expect(archived.isError).toBeUndefined();
    expect(archived.structuredContent).toEqual({
      workspaceId: "ws-remote-1",
      removedDirectory: true,
      serverId: "srv_remote",
    });
    expect(h.remoteClient.archiveWorkspace).toHaveBeenCalledWith("ws-remote-1", undefined, {
      force: true,
    });
    expect(h.localArchive).not.toHaveBeenCalled();

    const cancelled = await h.catalog.executeTool("cancel_agent", {
      serverId: "srv_remote",
      agentId: "1111",
    });
    expect(cancelled.isError).toBeUndefined();
    expect(cancelled.structuredContent).toEqual({ success: true, serverId: "srv_remote" });
    expect(h.remoteClient.cancelAgentRun).toHaveBeenCalledWith(AGENT_UUID);
    expect(h.localCancelAgentRun).not.toHaveBeenCalled();

    const archivedAgent = await h.catalog.executeTool("archive_agent", {
      serverId: "srv_remote",
      agentId: "1111",
    });
    expect(archivedAgent.isError).toBeUndefined();
    expect(archivedAgent.structuredContent).toEqual({ success: true, serverId: "srv_remote" });
    expect(h.remoteClient.archiveAgent).toHaveBeenCalledWith(AGENT_UUID);
    expect(h.localArchiveAgentForClient).not.toHaveBeenCalled();

    const scripts = await h.catalog.executeTool("list_workspace_scripts", {
      serverId: "srv_remote",
      workspaceId: "ws-remote-1",
    });
    expect(scripts.structuredContent).toEqual({ scripts: [sampleScript], serverId: "srv_remote" });
    expect(h.localScripts.list).not.toHaveBeenCalled();

    const started = await h.catalog.executeTool("start_workspace_script", {
      serverId: "srv_remote",
      workspaceId: "ws-remote-1",
      scriptName: "dev",
    });
    expect(started.isError).toBeUndefined();
    expect(h.remoteClient.startWorkspaceScriptWithStatus).toHaveBeenCalledWith(
      "ws-remote-1",
      "dev",
    );
    expect(h.localScripts.launch).not.toHaveBeenCalled();

    const stopped = await h.catalog.executeTool("stop_workspace_script", {
      serverId: "srv_remote",
      workspaceId: "ws-remote-1",
      scriptName: "dev",
    });
    expect(stopped.isError).toBeUndefined();
    expect(h.remoteClient.stopWorkspaceScript).toHaveBeenCalledWith("ws-remote-1", "dev");
    expect(h.localScripts.stop).not.toHaveBeenCalled();
  });

  test("remote archive_workspace surfaces blocked warnings without mutating", async () => {
    const h = createHarness();
    h.remoteClient.archiveWorkspace.mockResolvedValueOnce({
      requestId: "req-warn",
      workspaceId: "ws-remote-1",
      archivedAt: null,
      error: "Archive blocked",
      warnings: [{ code: "untracked_files", message: "2 untracked files would be deleted" }],
    } as never);

    const blocked = await h.catalog.executeTool("archive_workspace", {
      serverId: "srv_remote",
      workspaceId: "ws-remote-1",
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({
      workspaceId: "ws-remote-1",
      blocked: true,
      serverId: "srv_remote",
      warnings: [{ code: "untracked_files", message: "2 untracked files would be deleted" }],
    });
    expect(h.remoteClient.archiveWorkspace).toHaveBeenCalledWith(
      "ws-remote-1",
      undefined,
      undefined,
    );
  });

  test("remote archive_workspace fails closed on legacy hosts without workspaceArchiveWarnings unless force is true", async () => {
    const h = createHarness();
    h.remoteClient.getLastServerInfoMessage.mockReturnValue({ features: {} } as never);

    const blocked = await h.catalog.executeTool("archive_workspace", {
      serverId: "srv_remote",
      workspaceId: "ws-remote-1",
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error:
        "Target host does not support workspace archive safety warnings; upgrade the host or pass force: true to archive anyway.",
    });
    expect(h.remoteClient.archiveWorkspace).not.toHaveBeenCalled();

    const forced = await h.catalog.executeTool("archive_workspace", {
      serverId: "srv_remote",
      workspaceId: "ws-remote-1",
      force: true,
    });
    expect(forced.isError).toBeUndefined();
    expect(h.remoteClient.archiveWorkspace).toHaveBeenCalledWith("ws-remote-1", undefined, {
      force: true,
    });
  });

  test("remote cancel_agent and archive_agent fail explicitly on missing agent and ambiguous prefix", async () => {
    const h = createHarness();

    h.remoteClient.fetchAgent.mockResolvedValueOnce(null as never);
    const missingCancel = await h.catalog.executeTool("cancel_agent", {
      serverId: "srv_remote",
      agentId: "missing-id",
    });
    expect(missingCancel.isError).toBe(true);
    expect(missingCancel.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "Agent missing-id not found",
    });
    expect(h.remoteClient.cancelAgentRun).not.toHaveBeenCalled();

    h.remoteClient.fetchAgent.mockResolvedValueOnce(null as never);
    const missingArchive = await h.catalog.executeTool("archive_agent", {
      serverId: "srv_remote",
      agentId: "missing-id",
    });
    expect(missingArchive.isError).toBe(true);
    expect(missingArchive.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "Agent missing-id not found",
    });
    expect(h.remoteClient.archiveAgent).not.toHaveBeenCalled();

    h.remoteClient.fetchAgent.mockRejectedValueOnce(
      new Error('Agent ID prefix "ab" is ambiguous (ab1, ab2)'),
    );
    const ambiguousCancel = await h.catalog.executeTool("cancel_agent", {
      serverId: "srv_remote",
      agentId: "ab",
    });
    expect(ambiguousCancel.isError).toBe(true);
    expect(ambiguousCancel.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: 'Agent ID prefix "ab" is ambiguous (ab1, ab2)',
    });
    expect(h.remoteClient.cancelAgentRun).not.toHaveBeenCalled();

    h.remoteClient.fetchAgent.mockRejectedValueOnce(
      new Error('Agent ID prefix "ab" is ambiguous (ab1, ab2)'),
    );
    const ambiguousArchive = await h.catalog.executeTool("archive_agent", {
      serverId: "srv_remote",
      agentId: "ab",
    });
    expect(ambiguousArchive.isError).toBe(true);
    expect(ambiguousArchive.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: 'Agent ID prefix "ab" is ambiguous (ab1, ab2)',
    });
    expect(h.remoteClient.archiveAgent).not.toHaveBeenCalled();
  });

  test("all remaining remote schedule/* operations reject heartbeat IDs", async () => {
    const h = createHarness();
    const hbId = sampleHeartbeatSchedule.id;

    for (const [toolName, args] of [
      ["inspect_schedule", { serverId: "srv_remote", id: hbId }],
      ["pause_schedule", { serverId: "srv_remote", id: hbId }],
      ["resume_schedule", { serverId: "srv_remote", id: hbId }],
      ["update_schedule", { serverId: "srv_remote", id: hbId, name: "No" }],
      ["schedule_logs", { serverId: "srv_remote", id: hbId }],
      ["run_schedule_once", { serverId: "srv_remote", id: hbId }],
    ] as const) {
      const response = await h.catalog.executeTool(toolName, args);
      expect(response.isError, toolName).toBe(true);
      expect(response.structuredContent, toolName).toMatchObject({
        serverId: "srv_remote",
        error: `Schedule not found: ${hbId}`,
      });
    }

    expect(h.remoteClient.schedulePause).not.toHaveBeenCalled();
    expect(h.remoteClient.scheduleResume).not.toHaveBeenCalled();
    expect(h.remoteClient.scheduleUpdate).not.toHaveBeenCalled();
    expect(h.remoteClient.scheduleLogs).not.toHaveBeenCalled();
    expect(h.remoteClient.scheduleRunOnce).not.toHaveBeenCalled();
  });

  test("agent-scoped remote create_schedule requires provider and cwd without inheriting local caller context", async () => {
    const h = createHarness({ callerAgentId: AGENT_UUID });

    const missingProvider = await h.catalog.executeTool("create_schedule", {
      serverId: "srv_remote",
      prompt: "Check status",
      cron: "0 9 * * *",
      cwd: "/remote/repo",
    });
    expect(missingProvider.isError).toBe(true);
    expect(missingProvider.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "provider is required when targeting a remote host",
    });

    const missingCwd = await h.catalog.executeTool("create_schedule", {
      serverId: "srv_remote",
      prompt: "Check status",
      cron: "0 9 * * *",
      provider: "codex/gpt-5.4",
    });
    expect(missingCwd.isError).toBe(true);
    expect(missingCwd.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "cwd is required when targeting a remote host",
    });

    expect(h.remoteClient.scheduleCreate).not.toHaveBeenCalled();
    expect(h.localSchedules.createOrReplace).not.toHaveBeenCalled();
  });

  test("remote update_schedule validates conflict branches and canonicalizes compat every", async () => {
    const h = createHarness();
    const id = sampleNewAgentSchedule.id;

    const expiresConflict = await h.catalog.executeTool("update_schedule", {
      serverId: "srv_remote",
      id,
      expiresIn: "2h",
      clearExpires: true,
    });
    expect(expiresConflict.isError).toBe(true);
    expect(expiresConflict.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "Specify at most one of expiresIn or clearExpires",
    });

    const cadenceConflict = await h.catalog.executeTool("update_schedule", {
      serverId: "srv_remote",
      id,
      every: "15m",
      cron: "0 9 * * *",
    });
    expect(cadenceConflict.isError).toBe(true);
    expect(cadenceConflict.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "Specify at most one of every or cron",
    });

    const orphanTimezone = await h.catalog.executeTool("update_schedule", {
      serverId: "srv_remote",
      id,
      timezone: "UTC",
    });
    expect(orphanTimezone.isError).toBe(true);
    expect(orphanTimezone.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "timezone can only be used with cron",
    });

    const modelConflict = await h.catalog.executeTool("update_schedule", {
      serverId: "srv_remote",
      id,
      provider: "codex/gpt-5.4",
      model: "gpt-5.1",
    });
    expect(modelConflict.isError).toBe(true);
    expect(modelConflict.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "Conflicting model values provided",
    });

    const nullModelConflict = await h.catalog.executeTool("update_schedule", {
      serverId: "srv_remote",
      id,
      provider: "codex/gpt-5.4",
      model: null,
    });
    expect(nullModelConflict.isError).toBe(true);
    expect(nullModelConflict.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "provider specifies a model but model is null",
    });

    const nonStringEvery = await h.catalog.executeTool("update_schedule", {
      serverId: "srv_remote",
      id,
      every: 15,
    });
    expect(nonStringEvery.isError).toBe(true);
    expect(nonStringEvery.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: "every must be a string",
    });

    expect(h.remoteClient.scheduleUpdate).not.toHaveBeenCalled();

    const compatEvery = await h.catalog.executeTool("update_schedule", {
      serverId: "srv_remote",
      id,
      every: "15m",
    });
    expect(compatEvery.isError).toBeUndefined();
    expect(h.remoteClient.scheduleUpdate).toHaveBeenCalledWith({
      id,
      cadence: { type: "cron", expression: "*/15 * * * *" },
    });
  });

  test("lockedCwd caller is blocked from calling newly added remote tools", async () => {
    const h = createHarness({ callerAgentId: AGENT_UUID, lockedCwd: "/local/repo" });

    for (const [toolName, args] of [
      ["list_projects", { serverId: "srv_remote" }],
      ["archive_workspace", { serverId: "srv_remote", workspaceId: "ws-remote-1" }],
      ["cancel_agent", { serverId: "srv_remote", agentId: AGENT_UUID }],
      ["archive_agent", { serverId: "srv_remote", agentId: AGENT_UUID }],
      ["list_workspace_scripts", { serverId: "srv_remote", workspaceId: "ws-remote-1" }],
      [
        "start_workspace_script",
        { serverId: "srv_remote", workspaceId: "ws-remote-1", scriptName: "dev" },
      ],
      [
        "stop_workspace_script",
        { serverId: "srv_remote", workspaceId: "ws-remote-1", scriptName: "dev" },
      ],
      ["list_schedules", { serverId: "srv_remote" }],
      ["delete_schedule", { serverId: "srv_remote", id: sampleNewAgentSchedule.id }],
    ] as const) {
      const response = await h.catalog.executeTool(toolName, args);
      expect(response.isError, toolName).toBe(true);
      expect(response.structuredContent, toolName).toMatchObject({
        serverId: "srv_remote",
        error: "This caller is restricted to its local working directory",
      });
    }

    expect(h.hostsUse).not.toHaveBeenCalled();
  });

  test("explicit serverId routes schedule/* tools and filters out remote heartbeats", async () => {
    const h = createHarness();

    const created = await h.catalog.executeTool("create_schedule", {
      serverId: "srv_remote",
      prompt: "Run status check",
      cron: "0 9 * * *",
      timezone: "UTC",
      provider: "codex/gpt-5.4",
      cwd: "/remote/repo",
      name: "Daily check",
      maxRuns: 5,
      expiresIn: "2h",
    });
    expect(created.isError).toBeUndefined();
    expect(h.remoteClient.scheduleCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "Run status check",
        name: "Daily check",
        maxRuns: 5,
        cadence: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
        target: {
          type: "new-agent",
          config: { provider: "codex", model: "gpt-5.4", cwd: "/remote/repo" },
        },
        expiresAt: expect.any(String),
      }),
    );
    expect(h.localSchedules.createOrReplace).not.toHaveBeenCalled();

    const listed = await h.catalog.executeTool("list_schedules", { serverId: "srv_remote" });
    expect(listed.structuredContent).toEqual({
      schedules: [sampleScheduleSummary],
      serverId: "srv_remote",
    });

    const inspected = await h.catalog.executeTool("inspect_schedule", {
      serverId: "srv_remote",
      id: sampleNewAgentSchedule.id,
    });
    expect(inspected.structuredContent).toMatchObject({
      id: sampleNewAgentSchedule.id,
      serverId: "srv_remote",
    });

    const paused = await h.catalog.executeTool("pause_schedule", {
      serverId: "srv_remote",
      id: sampleNewAgentSchedule.id,
    });
    expect(paused.structuredContent).toEqual({ success: true, serverId: "srv_remote" });
    expect(h.remoteClient.schedulePause).toHaveBeenCalledWith({ id: sampleNewAgentSchedule.id });

    const resumed = await h.catalog.executeTool("resume_schedule", {
      serverId: "srv_remote",
      id: sampleNewAgentSchedule.id,
    });
    expect(resumed.structuredContent).toEqual({ success: true, serverId: "srv_remote" });
    expect(h.remoteClient.scheduleResume).toHaveBeenCalledWith({ id: sampleNewAgentSchedule.id });

    const updated = await h.catalog.executeTool("update_schedule", {
      serverId: "srv_remote",
      id: sampleNewAgentSchedule.id,
      name: "Updated",
      cwd: "/remote/other",
    });
    expect(updated.structuredContent).toMatchObject({ name: "Updated", serverId: "srv_remote" });
    expect(h.remoteClient.scheduleUpdate).toHaveBeenCalledWith({
      id: sampleNewAgentSchedule.id,
      name: "Updated",
      newAgentConfig: { cwd: "/remote/other" },
    });

    const logs = await h.catalog.executeTool("schedule_logs", {
      serverId: "srv_remote",
      id: sampleNewAgentSchedule.id,
    });
    expect(logs.structuredContent).toEqual({ runs: [sampleRun], serverId: "srv_remote" });

    const ran = await h.catalog.executeTool("run_schedule_once", {
      serverId: "srv_remote",
      id: sampleNewAgentSchedule.id,
    });
    expect(ran.structuredContent).toMatchObject({
      id: sampleNewAgentSchedule.id,
      serverId: "srv_remote",
    });

    const deleted = await h.catalog.executeTool("delete_schedule", {
      serverId: "srv_remote",
      id: sampleNewAgentSchedule.id,
    });
    expect(deleted.structuredContent).toEqual({ success: true, serverId: "srv_remote" });
    expect(h.remoteClient.scheduleDelete).toHaveBeenCalledWith({ id: sampleNewAgentSchedule.id });

    // Heartbeat IDs must not be mutated through schedule/* tools.
    const blockedDelete = await h.catalog.executeTool("delete_schedule", {
      serverId: "srv_remote",
      id: sampleHeartbeatSchedule.id,
    });
    expect(blockedDelete.isError).toBe(true);
    expect(blockedDelete.structuredContent).toMatchObject({
      serverId: "srv_remote",
      error: `Schedule not found: ${sampleHeartbeatSchedule.id}`,
    });
    expect(h.remoteClient.scheduleDelete).toHaveBeenCalledTimes(1);
    expect(h.localSchedules.delete).not.toHaveBeenCalled();
  });

  test("invalid or unreachable serverId fails explicitly without falling back to local host", async () => {
    const h = createHarness();

    await expect(h.catalog.executeTool("list_projects", { serverId: "" })).rejects.toBeInstanceOf(
      PaseoToolInputError,
    );
    expect(h.localProjectsList).not.toHaveBeenCalled();

    const missingProjects = await h.catalog.executeTool("list_projects", {
      serverId: "srv_missing",
    });
    expect(missingProjects.isError).toBe(true);
    expect(missingProjects.structuredContent).toMatchObject({
      serverId: "srv_missing",
      error: "Unknown or offline host: srv_missing",
    });
    expect(h.localProjectsList).not.toHaveBeenCalled();

    const missingArchive = await h.catalog.executeTool("archive_workspace", {
      serverId: "srv_missing",
      workspaceId: "ws-local-1",
    });
    expect(missingArchive.isError).toBe(true);
    expect(missingArchive.structuredContent).toMatchObject({
      serverId: "srv_missing",
      error: "Unknown or offline host: srv_missing",
    });
    expect(h.localArchive).not.toHaveBeenCalled();

    const missingStop = await h.catalog.executeTool("stop_workspace_script", {
      serverId: "srv_missing",
      workspaceId: "ws-local-1",
      scriptName: "dev",
    });
    expect(missingStop.isError).toBe(true);
    expect(h.localScripts.stop).not.toHaveBeenCalled();

    const missingDelete = await h.catalog.executeTool("delete_schedule", {
      serverId: "srv_missing",
      id: "sch-local-1",
    });
    expect(missingDelete.isError).toBe(true);
    expect(h.localSchedules.delete).not.toHaveBeenCalled();
  });

  test("createToolHosts advertises workspaceArchiveWarnings capability on routed tool clients", async () => {
    let helloCapabilities: Record<string, unknown> | undefined;
    const hosts = createToolHosts(
      {
        list: async () => ({
          self: { serverId: "srv_local", label: "Local" },
          hosts: [{ serverId: "srv_remote", label: "Remote", status: "connected" }],
        }),
        openRoute: async ({ frame }) => ({
          send(data: string | Uint8Array) {
            const envelope = JSON.parse(
              typeof data === "string" ? data : new TextDecoder().decode(data),
            ) as {
              type: string;
              capabilities?: Record<string, unknown>;
              message?: Record<string, unknown>;
            };
            const reply = (message: object) =>
              void frame(JSON.stringify({ type: "session", message }));
            if (envelope.type === "hello") {
              helloCapabilities = envelope.capabilities;
              reply({
                type: "status",
                payload: {
                  status: "server_info",
                  serverId: "srv_remote",
                  hostname: null,
                  version: null,
                  features: { workspaceArchiveWarnings: true },
                },
              });
              return;
            }
            if (envelope.message?.type === "archive_workspace_request") {
              reply({
                type: "archive_workspace_response",
                payload: {
                  requestId: envelope.message.requestId,
                  workspaceId: envelope.message.workspaceId,
                  archivedAt: NOW_ISO,
                  error: null,
                  removedDirectory: false,
                },
              });
            }
          },
          close() {},
        }),
      },
      DAEMON_PERMISSIONS,
    );

    const response = await hosts.use("srv_remote", (client) =>
      client.archiveWorkspace("ws-remote-1"),
    );
    expect(response.archivedAt).toBe(NOW_ISO);
    expect(helloCapabilities?.[CLIENT_CAPS.workspaceArchiveWarnings]).toBe(true);
  });
});
