import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  GiteaIdentitySummarySchema,
  GiteaProjectDiagnosticSchema,
  GiteaWorkflowTaskSchema,
} from "./types.js";

export const listTasksRpc = defineRpc({
  name: "gitea.tasks.list",
  input: z.object({
    projectId: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    tasks: z.array(GiteaWorkflowTaskSchema),
  }),
});

export const getTaskDetailRpc = defineRpc({
  name: "gitea.tasks.get",
  input: z.object({
    taskId: z.string(),
  }),
  output: z.object({
    task: GiteaWorkflowTaskSchema.nullable(),
  }),
});

export const approveTaskRpc = defineRpc({
  name: "gitea.tasks.approve",
  input: z.object({
    taskId: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
    prUrl: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const rejectTaskRpc = defineRpc({
  name: "gitea.tasks.reject",
  input: z.object({
    taskId: z.string(),
    feedback: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

export const diagnoseProjectsRpc = defineRpc({
  name: "gitea.diagnostics.list",
  input: z.object({}),
  output: z.object({
    diagnostics: z.array(GiteaProjectDiagnosticSchema),
    identities: z.array(GiteaIdentitySummarySchema).optional(),
    teamCollabStatus: z
      .object({
        available: z.boolean(),
        membersCount: z.number().int().nonnegative(),
      })
      .optional(),
    harnessStatus: z
      .object({
        available: z.boolean(),
        enabled: z.boolean(),
        specialistsCount: z.number().int().nonnegative().optional(),
      })
      .optional(),
  }),
});

export const syncGiteaIdentitiesRpc = defineRpc({
  name: "gitea.identities.sync",
  input: z.object({}),
  output: z.object({
    syncedCount: z.number().int().nonnegative(),
    identities: z.array(GiteaIdentitySummarySchema),
  }),
});

export const pruneEvidenceRpc = defineRpc({
  name: "gitea.evidence.prune",
  input: z.object({
    olderThanDays: z.number().int().positive().optional(),
  }),
  output: z.object({
    prunedCount: z.number().int(),
    freedBytes: z.number().int(),
  }),
});

export const bootstrapPollerRpc = defineRpc({
  name: "gitea.poller.bootstrap",
  input: z.object({}),
  output: z.object({
    started: z.boolean(),
  }),
});
