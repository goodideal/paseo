import { z } from "zod";

export const TaskStateSchema = z.enum([
  "queued",
  "worktree_creating",
  "coding",
  "static_reviewing",
  "sandbox_provisioning",
  "dynamic_reviewing",
  "shipping",
  "self_review",
  "screenshotting",
  "pr_creating",
  "pending_human_review",
  "done",
  "failed",
]);

export type TaskState = z.infer<typeof TaskStateSchema>;

// 触发模式由 Issue 标签决定：`auto` 全自动交付，`plan` 先出方案并等待人工审批。

export const GiteaTriggerModeSchema = z.enum(["auto", "plan"]);

export type GiteaTriggerMode = z.infer<typeof GiteaTriggerModeSchema>;

export const GiteaHarnessModeSchema = z.enum(["auto", "provider_locked", "disabled"]);

export type GiteaHarnessMode = z.infer<typeof GiteaHarnessModeSchema>;

export const WorkflowHarnessExecutionInfoSchema = z.object({
  enabled: z.boolean(),
  mode: GiteaHarnessModeSchema,
  role: z.string(),
  tier: z.string(),
  phase: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  thinkingOptionId: z.string().nullable().optional(),
  lazyToolSlice: z.string().nullable().optional(),
  agentTeamPreset: z.string().nullable().optional(),
});

export type WorkflowHarnessExecutionInfo = z.infer<typeof WorkflowHarnessExecutionInfoSchema>;

// 触发标签同时支持连字符与冒号两种写法。
// 标签匹配按小写归一化后比较，这里的常量必须保持小写。
export const TRIGGER_LABELS = {
  AUTO: ["agent-auto", "agent:auto"],
  PLAN: ["agent-plan", "agent:plan"],
} as const;

// 工作流写回 Issue 的生命周期标签。
export const LIFECYCLE_LABELS = {
  IN_PROGRESS: "agent-in-progress",
  WAITING_APPROVAL: "agent-waiting-approval",
  DELIVERED: "agent-delivered",
  FAILED: "agent-failed",
} as const;

export const ScreenshotMetadataSchema = z.object({
  id: z.string(),
  label: z.string(),
  viewport: z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  relativePath: z.string(),
  capturedAt: z.string(),
  dataUri: z.string().optional(),
});

export type ScreenshotMetadata = z.infer<typeof ScreenshotMetadataSchema>;

export const TestCaseResultSchema = z.object({
  name: z.string(),
  input: z.string().default("-"),
  expected: z.string().default("-"),
  actual: z.string().default("-"),
  status: z.enum(["PASS", "FAIL"]),
  durationMs: z.number().optional(),
});

export type TestCaseResult = z.infer<typeof TestCaseResultSchema>;

export const TestMatrixEvidenceSchema = z.object({
  command: z.string().default("npm test"),
  exitCode: z.number().int().default(0),
  totalPassed: z.number().int().default(0),
  totalFailed: z.number().int().default(0),
  durationMs: z.number().default(0),
  cases: z.array(TestCaseResultSchema).default([]),
});

export type TestMatrixEvidence = z.infer<typeof TestMatrixEvidenceSchema>;

export const ReviewSignOffSchema = z.object({
  staticReview: z
    .object({
      passed: z.boolean(),
      model: z.string().optional(),
      role: z.string().optional(),
      tier: z.string().optional(),
      lazyToolSlice: z.string().optional(),
      summary: z.string().optional(),
      reviewedAt: z.string().optional(),
    })
    .optional(),
  dynamicReview: z
    .object({
      passed: z.boolean(),
      previewUrl: z.string().optional(),
      screenshotsCount: z.number().optional(),
      reviewedAt: z.string().optional(),
    })
    .optional(),
});

export type ReviewSignOff = z.infer<typeof ReviewSignOffSchema>;

export const GiteaWorkflowTaskSchema = z.object({
  id: z.string(),
  projectId: z.string().default("default-project"),
  projectPath: z.string().default(""),
  issueNumber: z.number().int(),
  issueTitle: z.string(),
  issueUrl: z.string(),
  issueBody: z.string(),
  giteaBaseUrl: z.string().default(""),
  giteaToken: z.string().optional(),
  repoOwner: z.string(),
  repoName: z.string(),
  branchName: z.string(),
  workspaceId: z.string().nullable(),
  agentId: z.string().nullable(),
  state: TaskStateSchema,
  screenshots: z.array(ScreenshotMetadataSchema),
  testMatrix: TestMatrixEvidenceSchema.nullable().optional(),
  reviewSignOff: ReviewSignOffSchema.nullable().optional(),
  previewUrl: z.string().nullable().optional(),
  sandboxHibernated: z.boolean().optional(),
  diffSummary: z
    .object({
      additions: z.number().int(),
      deletions: z.number().int(),
      filesChanged: z.number().int(),
    })
    .nullable(),
  prUrl: z.string().optional(),
  prNumber: z.number().int().optional(),
  reviewFeedback: z.array(z.string()).optional(),
  error: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type GiteaWorkflowTask = z.infer<typeof GiteaWorkflowTaskSchema>;

export const GiteaIdentitySummarySchema = z.object({
  id: z.string(),
  source: z.enum(["team-collab", "tea"]),
  name: z.string(),
  email: z.string(),
  giteaUsername: z.string().nullable().optional(),
  giteaUrl: z.string().nullable().optional(),
  hasToken: z.boolean(),
  tokenPreview: z.string().nullable().optional(),
  hasSshKey: z.boolean(),
  sshKeyPathPreview: z.string().nullable().optional(),
  isDefault: z.boolean().optional(),
});

export type GiteaIdentitySummary = z.infer<typeof GiteaIdentitySummarySchema>;

export const ActiveGiteaIdentitySchema = z.object({
  id: z.string(),
  source: z.enum(["team-collab", "tea", "env"]),
  name: z.string(),
  email: z.string().optional(),
  giteaUsername: z.string().optional(),
});

export type ActiveGiteaIdentity = z.infer<typeof ActiveGiteaIdentitySchema>;

export const ResolvedProjectGiteaSchema = z.object({
  projectId: z.string(),
  projectPath: z.string(),
  projectName: z.string(),
  host: z.string(),
  baseUrl: z.url(),
  token: z.string(),
  repoOwner: z.string(),
  repoName: z.string(),
  authSource: z.enum(["team-collab", "tea", "env", "anonymous"]),
  activeIdentity: ActiveGiteaIdentitySchema.nullable().optional(),
  sshKeyPath: z.string().optional(),
  errorMessage: z.string().optional(),
});

export type ResolvedProjectGitea = z.infer<typeof ResolvedProjectGiteaSchema>;

export const GiteaSettingsSchema = z.object({
  listenLabel: z.string().default("agent-ready"),
  inProgressLabel: z.string().default("agent-in-progress"),
  reviewedLabel: z.string().default("agent-reviewed"),
  pollIntervalSeconds: z.number().int().min(10).default(60),
  maxConcurrentWorktrees: z.number().int().min(1).max(10).default(3),
  sandboxIdleTimeoutHours: z.number().int().min(1).default(24),
});

export type GiteaSettings = z.infer<typeof GiteaSettingsSchema>;

export const GiteaWorkflowPolicySchema = z.enum([
  "direct_pr",
  "grill_plan",
  "full_superpowers",
  "issue_preapproved",
  "unattended",
]);

export type GiteaWorkflowPolicy = z.infer<typeof GiteaWorkflowPolicySchema>;

export const GiteaProjectSettingsSchema = z.object({
  enabled: z.boolean().catch(false).default(false),
  readyLabel: z.string().catch("agent-ready").default("agent-ready"),
  baseBranch: z.string().trim().min(1).max(256).optional().catch(undefined),
  workflowPolicyOverride: GiteaWorkflowPolicySchema.optional().catch(undefined),
  harnessModeOverride: GiteaHarnessModeSchema.optional().catch(undefined),
  giteaIdentityOverride: z.string().optional().catch(undefined),
  preferIssueAssigneeOverride: z.boolean().optional().catch(undefined),
  agentProviderOverride: z.string().optional().catch(undefined),
  reviewProviderOverride: z.string().optional().catch(undefined),
  agentModelOverride: z.string().optional().catch(undefined),
  agentChangeModeOverride: z.string().optional().catch(undefined),
  agentAutoPromptOverride: z.string().optional().catch(undefined),
  agentPlanPromptOverride: z.string().optional().catch(undefined),
  agentReviewPromptOverride: z.string().optional().catch(undefined),
});

export type GiteaProjectSettings = z.infer<typeof GiteaProjectSettingsSchema>;

export const GiteaHostSettingsSchema = z.object({
  enabled: z.boolean().catch(false).default(false),
  pollIntervalSeconds: z.number().int().min(10).catch(60).default(60),
  maxConcurrentRuns: z.number().int().min(1).max(10).catch(3).default(3),
  maxAutomaticRepairCycles: z.number().int().min(0).max(5).catch(2).default(2),
  automationProfile: z.string().catch("claude-code").default("claude-code"),
  harnessMode: GiteaHarnessModeSchema.catch("auto").default("auto"),
  giteaIdentityId: z.string().optional().catch(undefined),
  preferIssueAssignee: z.boolean().catch(true).default(true),
  agentProvider: z.string().catch("claude").default("claude"),
  agentModel: z.string().catch("").default(""),
  agentChangeMode: z.string().catch("auto").default("auto"),
  defaultBaseBranch: z.string().trim().min(1).max(256).optional().catch(undefined),
  workflowPolicy: GiteaWorkflowPolicySchema.catch("direct_pr").default("direct_pr"),
  projects: z
    .record(
      z.string(),
      GiteaProjectSettingsSchema.catch(() => GiteaProjectSettingsSchema.parse({})),
    )
    .catch({})
    .default({}),
  inProgressLabel: z.string().catch("agent-in-progress").default("agent-in-progress"),
  reviewedLabel: z.string().catch("agent-reviewed").default("agent-reviewed"),
  evidenceRetentionDays: z.number().int().min(1).catch(90).default(90),
  agentAutoPrompt: z.string().optional().catch(undefined),
  agentPlanPrompt: z.string().optional().catch(undefined),
  agentReviewPrompt: z.string().optional().catch(undefined),
});

export type GiteaHostSettings = z.infer<typeof GiteaHostSettingsSchema>;

export const IssueRunIndexEntrySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  repoOwner: z.string(),
  repoName: z.string(),
  issueNumber: z.number().int(),
  issueTitle: z.string().optional(),
  issueBody: z.string().optional(),
  runId: z.string(),
  baseUrl: z.string().optional(),
  token: z.string().optional(),
  identityId: z.string().optional(),
  identitySource: z.enum(["team-collab", "tea", "env"]).optional(),
  authorName: z.string().optional(),
  authorEmail: z.string().optional(),
  giteaUsername: z.string().optional(),
  sshKeyPath: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type IssueRunIndexEntry = z.infer<typeof IssueRunIndexEntrySchema>;

export const GiteaProjectDiagnosticSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  host: z.string(),
  baseUrl: z.string(),
  repoOwner: z.string(),
  repoName: z.string(),
  connectionStatus: z.enum(["connected", "unauthorized", "unreachable", "not_gitea"]),
  authSource: z.enum(["team-collab", "tea", "env", "anonymous", "none"]),
  activeIdentity: ActiveGiteaIdentitySchema.nullable().optional(),
  authorized: z.boolean(),
  readyLabel: z.string(),
  pendingIssueCount: z.number().int().nonnegative().optional(),
  errorMessage: z.string().optional(),
  agentTeam: z
    .object({
      projectSlug: z.string(),
      preset: z.string(),
      rolesCount: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
});

export type GiteaProjectDiagnostic = z.infer<typeof GiteaProjectDiagnosticSchema>;
