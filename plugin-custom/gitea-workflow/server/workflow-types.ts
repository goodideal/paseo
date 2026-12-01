import type { z } from "zod";
import type { PaseoApi } from "./paseo-types.js";

export interface PluginWorkflowPreset {
  workflowId: string;
  name: string;
  sourcePreset?: string;
  definition: Record<string, unknown>;
}

export interface PluginWorkflowStepAdapterContext {
  paseo: PaseoApi;
  run: {
    projectId: string;
    workspaceId: string;
    runId: string;
    workspaceRoot?: string;
    runInput?: Record<string, unknown>;
    stepOutputs?: Record<string, Record<string, unknown>>;
  };
  stepOutputs?: Record<string, Record<string, unknown>>;
}

export interface PluginWorkflowStepAdapterRegistration {
  type: string;
  version: string;
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  executionRisk: "read" | "workspace_observe" | "workspace_write" | "external_write" | "privileged";
  requiredPermissions: string[];
  repositoryCallable: boolean;
  idempotency: "none" | "required";
  cancellation: "unsupported" | "supported" | "best_effort";
  recovery: "not_resumable" | "resumable" | "inspect_before_retry";
  supportedPlatforms: Array<"darwin" | "linux" | "win32">;
  resourceConflictKey: string;
  execute(
    input: unknown,
    context: PluginWorkflowStepAdapterContext,
  ): Promise<Record<string, unknown>>;
}

export interface WorkflowRunSnapshot {
  runId?: string;
  workflowId?: string;
  status: string;
  createdAt?: string;
  stepAttempts?: Array<{
    stepId?: string;
    declaredOutputs?: Record<string, unknown>;
  }>;
  [key: string]: unknown;
}

export interface WorkflowApprovalSnapshot {
  approvalId: string;
  stepId: string;
  status: string;
  policyReason?: string;
  createdAt: string;
  [key: string]: unknown;
}

export interface WorkflowRunsClient {
  runCreate(input: {
    projectId: string;
    workspaceId: string;
    workflowId: string;
    input?: Record<string, unknown>;
  }): Promise<{ runId: string | null; run: WorkflowRunSnapshot | null; error: string | null }>;
  runInspect(input: {
    projectId: string;
    workspaceId: string;
    runId: string;
  }): Promise<{ runId: string | null; run: WorkflowRunSnapshot | null; error: string | null }>;
  runCancel(input: {
    projectId: string;
    workspaceId: string;
    runId: string;
    reason?: string;
  }): Promise<{ runId: string | null; run: WorkflowRunSnapshot | null; error: string | null }>;
  approvalList(input: { projectId: string; workspaceId: string; runId?: string }): Promise<{
    runId: string | null;
    approvals: WorkflowApprovalSnapshot[];
    error: string | null;
  }>;
  approvalApprove(input: {
    projectId: string;
    workspaceId: string;
    runId: string;
    approvalId: string;
  }): Promise<{
    runId: string | null;
    approval: WorkflowApprovalSnapshot | null;
    run: WorkflowRunSnapshot | null;
    error: string | null;
  }>;
  approvalDeny(input: {
    projectId: string;
    workspaceId: string;
    runId: string;
    approvalId: string;
    reason?: string;
  }): Promise<{
    runId: string | null;
    approval: WorkflowApprovalSnapshot | null;
    run: WorkflowRunSnapshot | null;
    error: string | null;
  }>;
}
