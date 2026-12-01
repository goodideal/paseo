import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  approveTaskRpc,
  bootstrapPollerRpc,
  diagnoseProjectsRpc,
  getTaskDetailRpc,
  listTasksRpc,
  pruneEvidenceRpc,
  rejectTaskRpc,
  syncGiteaIdentitiesRpc,
} from "./shared/contracts.js";
import { giteaSettingsDefinition } from "./shared/settings.js";
import { SettingsManager } from "./server/settings-manager.js";
import { DiagnosticsService } from "./server/diagnostics.js";
import { IssueRunIndexStore, TaskStore } from "./server/store.js";
import { GiteaClientPool } from "./server/client-pool.js";
import { GiteaIdentityBridge } from "./server/identity-bridge.js";
import { ProjectGiteaResolver } from "./server/resolver.js";
import { MultiProjectPoller } from "./server/poller.js";
import { createGiteaStepAdapters } from "./server/adapters/index.js";
import { giteaWorkflowPresets } from "./server/presets/issue-to-pr.js";
import { EvidenceManager } from "./server/evidence-manager.js";
import { EvidencePruner } from "./server/cleanup.js";
import { createEmbeddedWorkflowRuntime } from "./server/embedded-workflow-runtime.js";
import { WorkflowStepJobRunner } from "./server/step-job-runner.js";
import { tryRegisterLifecycleWakeupHooks } from "./server/host-capabilities.js";
import type { PaseoApi } from "./server/paseo-types.js";
import { workflowStepDispatchRpc, workflowStepPollRpc } from "./shared/workflow-types.js";

function getPaseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(giteaSettingsDefinition);
  const settingsManager = new SettingsManager(settingsHandle);
  const settingsReady = settingsManager.initialize().catch(() => {});

  const dataDir = process.env.PASEO_HOME
    ? join(process.env.PASEO_HOME, "plugins", "gitea-workflow")
    : join(tmpdir(), "paseo-gitea-workflow");
  const storePath = join(dataDir, "tasks.json");
  const store = new TaskStore(storePath);
  const indexPath = join(dataDir, "issue-index.json");
  const indexStore = new IssueRunIndexStore(indexPath);

  const clientPool = new GiteaClientPool();
  const identityBridge = new GiteaIdentityBridge({ paseoHome: getPaseoHome() });
  const resolver = new ProjectGiteaResolver({ identityBridge });
  let activePaseo: PaseoApi | null = null;
  let poller: MultiProjectPoller | null = null;
  let pollerInitPromise: Promise<boolean> | null = null;
  let isDisposed = false;

  const stopSettingsListener = settingsManager.onChange(() => {
    poller?.rescheduleIfIntervalChanged();
  });

  const ensurePollerStarted = async (): Promise<boolean> => {
    if (isDisposed || !activePaseo?.projects) return false;
    if (poller) return true;
    if (pollerInitPromise) return pollerInitPromise;

    pollerInitPromise = (async () => {
      await settingsReady;
      if (isDisposed || poller || !activePaseo?.projects) {
        return Boolean(poller);
      }
      poller = new MultiProjectPoller({
        settings: settingsManager,
        resolver,
        clientPool,
        indexStore,
        identityBridge,
        getPaseo: () => activePaseo,
        getWorkflows: () => (activePaseo ? workflowRuntime.client : undefined),
        getProjects: async () => {
          const api = activePaseo;
          if (!api) return [];
          const list = await api.projects.list();
          return list.projects;
        },
        getWorkspaces: () => activePaseo?.workspaces,
      });
      poller.start();
      console.log("[gitea-workflow] Background poller started via host PaseoApi");
      return true;
    })().finally(() => {
      pollerInitPromise = null;
    });

    return pollerInitPromise;
  };

  const capturePaseo = (api: PaseoApi | null | undefined): void => {
    if (!api) return;
    activePaseo = api;
    void ensurePollerStarted();
  };

  const diagnosticsService = new DiagnosticsService(
    resolver,
    clientPool,
    settingsManager,
    () => activePaseo,
    identityBridge,
  );

  const stepAdapters = createGiteaStepAdapters(
    clientPool,
    indexStore,
    settingsManager,
    identityBridge,
  );
  const stepJobRunner = new WorkflowStepJobRunner(stepAdapters);
  const workflowRuntime = createEmbeddedWorkflowRuntime({
    paseoHome: getPaseoHome(),
    getPaseo: () => activePaseo,
    stepAdapters,
    initialPresets: giteaWorkflowPresets,
    indexStore,
    identityBridge,
  });
  workflowRuntime.registerRpcHandlers(server, capturePaseo);

  const pruner = new EvidencePruner(EvidenceManager, workflowRuntime.client, settingsManager);

  server.handle(bootstrapPollerRpc, async (_input, context) => {
    if (context.paseo) {
      activePaseo = context.paseo;
    }
    const started = await ensurePollerStarted();
    return { started };
  });

  server.handle(workflowStepDispatchRpc, (input, context) => {
    capturePaseo(context.paseo);
    return stepJobRunner.dispatch(input, context);
  });

  server.handle(workflowStepPollRpc, ({ jobId }) => {
    return stepJobRunner.poll(jobId);
  });

  server.handle(listTasksRpc, async ({ projectId, workspaceId }, context) => {
    capturePaseo(context.paseo);
    let resolvedProjectId = projectId;
    if (!resolvedProjectId && workspaceId) {
      try {
        const wsRef = context.paseo.workspaces.ref(workspaceId);
        const ws = wsRef.current();
        if (ws?.projectId) {
          resolvedProjectId = ws.projectId;
        }
      } catch {
        // ignore workspace ref lookup error
      }
    }

    const tasks = await store.listTasks({
      projectId: resolvedProjectId,
      workspaceId,
    });
    return { tasks };
  });

  server.handle(getTaskDetailRpc, async ({ taskId }) => {
    const task = await store.getTask(taskId);
    return { task };
  });

  server.handle(approveTaskRpc, async ({ taskId }, context) => {
    capturePaseo(context.paseo);
    try {
      const task = await store.getTask(taskId);
      const projectId = task?.projectId ?? "default";
      const workspaceId = task?.workspaceId ?? "default";
      const list = await workflowRuntime.client.approvalList({
        projectId,
        workspaceId,
        runId: taskId,
      });
      const pending = (list.approvals as Array<{ status: string; approvalId: string }>).find(
        (a) => a.status === "pending",
      );
      if (pending) {
        await workflowRuntime.client.approvalApprove({
          projectId,
          workspaceId,
          runId: taskId,
          approvalId: pending.approvalId,
        });
        return { ok: true };
      }
      return { ok: false, error: `No pending approval found for task ${taskId}` };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  server.handle(rejectTaskRpc, async ({ taskId, feedback }, context) => {
    capturePaseo(context.paseo);
    try {
      const task = await store.getTask(taskId);
      const projectId = task?.projectId ?? "default";
      const workspaceId = task?.workspaceId ?? "default";
      const list = await workflowRuntime.client.approvalList({
        projectId,
        workspaceId,
        runId: taskId,
      });
      const pending = (list.approvals as Array<{ status: string; approvalId: string }>).find(
        (a) => a.status === "pending",
      );
      if (pending) {
        await workflowRuntime.client.approvalDeny({
          projectId,
          workspaceId,
          runId: taskId,
          approvalId: pending.approvalId,
          reason: feedback,
        });
        return { ok: true };
      }
      return { ok: false, error: `No pending approval found for task ${taskId}` };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  server.handle(diagnoseProjectsRpc, async (_input, context) => {
    capturePaseo(context.paseo);
    let projects: Array<{
      projectId: string;
      projectRootPath: string;
      projectDisplayName?: string;
      projectKind?: string;
    }> = [];
    try {
      const list = await context.paseo.projects.list();
      projects = list.projects.filter((p) => p.projectKind === "git");
    } catch {
      // fallback if project list is pending
    }
    const [diagnostics, harnessStatus, identityProbe] = await Promise.all([
      diagnosticsService.diagnoseProjects(projects, context.paseo),
      diagnosticsService.probeHarnessStatus(context.paseo),
      diagnosticsService.probeIdentities(context.paseo),
    ]);
    return {
      diagnostics,
      harnessStatus,
      identities: identityProbe.identities,
      teamCollabStatus: identityProbe.teamCollabStatus,
    };
  });

  server.handle(syncGiteaIdentitiesRpc, async (_input, context) => {
    capturePaseo(context.paseo);
    return await identityBridge.syncHostIdentities(context.paseo);
  });

  server.handle(pruneEvidenceRpc, async ({ olderThanDays }) => {
    const nowMs = Date.now();
    const result = await pruner.pruneExpiredEvidence(nowMs, olderThanDays);
    return result;
  });

  const stopWakeupHooks = tryRegisterLifecycleWakeupHooks(server, capturePaseo);

  const cleanupTimer = setInterval(
    () => {
      void pruner.pruneExpiredEvidence().catch(() => {});
    },
    24 * 60 * 60 * 1000,
  );

  return () => {
    isDisposed = true;
    clearInterval(cleanupTimer);
    stopWakeupHooks();
    stopSettingsListener();
    settingsManager.dispose();
    poller?.stop();
    workflowRuntime.dispose();
  };
}
