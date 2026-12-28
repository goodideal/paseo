import { z } from "zod";
import { findExecutable } from "../executable-resolution/executable-resolution.js";
import { CHECK_TRAIT_ACTION_REQUIRED, CHECK_TRAIT_WARNING } from "@getpaseo/protocol/check-traits";
import { mapGiteaCommitState } from "@getpaseo/protocol/gitea-status";
import pLimit from "p-limit";
import { parseGitHubRemoteIdentity, parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import { createRunGitCommand } from "../utils/run-git-command.js";
import {
  describeHeadRepository,
  buildForkLocalBranchName,
  buildPullHeadCheckoutRefs,
} from "../utils/change-request-checkout.js";
import { execCommand } from "../utils/spawn.js";
import {
  bufferOrStringToString,
  createCachedCliPathResolver,
  createForgeCliRunner,
  ForgeAuthenticationError,
  ForgeCliMissingError,
  CLI_AUTH_PROBE_TIMEOUT_MS,
  defaultResolveRemoteUrl,
  parseCliJsonOutput,
  runWithResolvedCliPath,
  ForgeCommandError,
  type ForgeCommandFailureParams,
} from "./forge-cli-command.js";
import {
  computeChecksStatus,
  compareTimelineItems,
  createUnavailableSearchResult,
  normalizeForgeSearchKinds,
  isOnDefaultBranch,
  parseOptionalTime,
  resolveForgeRemoteUrl,
  resolveForgeRemoteUrlOrLoad,
} from "./forge-service.js";
import type {
  ChangeRequestHeadTrust,
  CheckDetails,
  CreatePullRequestOptions,
  CurrentPullRequestLookup,
  CurrentPullRequestStatus,
  DisablePullRequestAutoMergeOptions,
  EnablePullRequestAutoMergeOptions,
  ForgeReadOptions,
  ForgeService,
  GetCheckDetailsOptions,
  GetPullRequestOptions,
  GetPullRequestTimelineOptions,
  IssueSummary,
  ListIssuesOptions,
  ListPullRequestsOptions,
  MergePullRequestOptions,
  PullRequestChecksStatus,
  PullRequestCreateResult,
  PullRequestMergeable,
  PullRequestMergeResult,
  PullRequestSummary,
  PullRequestTimeline,
  PullRequestTimelineCommentLocation,
  PullRequestTimelineError,
  PullRequestTimelineErrorKind,
  PullRequestTimelineItem,
  PullRequestTimelineReviewState,
  PullRequestCheck,
  PullRequestCheckoutTarget,
  SearchIssuesAndPrsOptions,
  SearchResult,
} from "./forge-service.js";
import {
  extractCandidateHost,
  getGiteaActionRunIdFromUrl,
  getGiteaActionTaskName,
  getUrlOrigin,
  GITEA_ACTION_MAX_PAGES,
  GITEA_ACTION_PAGE_LIMIT,
  GiteaActionsListResponseSchema,
  GiteaCombinedCommitStatusSchema,
  isGiteaActionShadowStatus,
  latestGiteaActionTasksByWorkflow,
  parseGiteaActionTasks,
  type GiteaActionTask,
  type GiteaCombinedCommitStatus,
  type GiteaCommitStatus,
} from "./gitea-checks.js";
import { createGiteaChangeRequestSource } from "./gitea-change-requests.js";
import {
  buildGtEnvOverlay,
  extractHttpResponseFromError,
  findGtHostForBaseUrl,
  findGtHostForHost,
  GT_AUTH_STATUS_FIELDS,
  GT_BASE_ENV,
  GT_ISSUE_LIST_FIELDS,
  GT_PR_LIST_FIELDS,
  GT_PR_VIEW_FIELDS,
  GtIssueListItemSchema,
  GtPrCreateResultSchema,
  GtPrListItemSchema,
  GtPrViewSchema,
  isGtAuthExitCode,
  isGtAuthFailureText,
  normalizeGtLabelNames,
  parseGtHttpStreams,
  redactGtArgs,
  resolveGtHostForHost,
  type GtIssueListItem,
  type GtPrListItem,
  type GtPrView,
} from "./gitea-gt-cli.js";
import { ChangeRequestRateLimitError, parseRetryAfterMs } from "./change-request-poller.js";
import { isGiteaStatusFacts, type GiteaStatusFacts } from "./gitea-facts.js";

const GT_COMMAND_TIMEOUT_MS = 30_000;
// The timeline's per-review comment fan-out spawns one `gt api` process per
// review that has comments; an unbounded Promise.allSettled over a PR with
// dozens of reviews would launch that many processes at once.
const REVIEW_COMMENTS_FAN_OUT_CONCURRENCY = 5;
const reviewCommentsLimit = pLimit(REVIEW_COMMENTS_FAN_OUT_CONCURRENCY);
// The client polls getCheckDetails every ~15s while a pipeline runs; without a
// short cache, each poll re-derives the PR head SHA from scratch (branch name +
// PR lookup + PR view). The TTL keeps a new push visible within one poll cycle.
const CURRENT_PR_HEAD_SHA_CACHE_TTL_MS = 30_000;
const RESOLVED_HOST_CACHE_TTL_MS = 60_000;
// PullRequestFlowAGit in forgejo models/issues/pull.go
const GITEA_PULL_REQUEST_FLOW_AGIT = 1;

const CURRENT_PR_LOOKUP_PAGE_SIZE = 50;
const CURRENT_PR_OPEN_LOOKUP_MAX_PAGES = 4;
// Cover shortly staggered worktree polls without carrying data into the next poll cycle.
const CURRENT_PR_LIST_SHARE_MS = 15_000;
const TIMELINE_PAGE_SIZE = 50;
const TIMELINE_MAX_PAGES_PER_BUCKET = 4;

export class GtCliMissingError extends ForgeCliMissingError {
  constructor() {
    super("Gitea CLI (gt) is not installed or not in PATH");
    this.name = "GtCliMissingError";
  }
}

export class GtAuthenticationError extends ForgeAuthenticationError {
  constructor(params: { stderr: string }) {
    super("Gitea CLI authentication failed", params);
    this.name = "GtAuthenticationError";
  }
}

export class GtCommandError extends ForgeCommandError {
  constructor(params: ForgeCommandFailureParams) {
    super({ brand: "Gitea", binary: "gt" }, params);
    this.name = "GtCommandError";
  }
}

export interface GtCommandRunnerOptions {
  cwd: string;
  envOverlay?: Record<string, string | undefined>;
  executablePath?: string;
}

interface GtStatusReadOptions extends GtCommandRunnerOptions {
  statusHost?: string;
  statusRepositoryKey?: string;
  targetHost?: string | null;
}

interface CurrentPullRequestCheckRead extends GtStatusReadOptions {
  repoOwner: string;
  repoName: string;
  sha: string;
}

interface ResolvedPrHeadSha {
  sha: string;
  targetHost: string | null;
}

interface CachedPrHeadSha extends ResolvedPrHeadSha {
  expiresAt: number;
}

export interface GtCommandResult {
  stdout: string;
  stderr: string;
}

export type GtCommandRunner = (
  args: string[],
  options: GtCommandRunnerOptions,
) => Promise<GtCommandResult>;

export interface CreateGiteaServiceOptions {
  runner?: GtCommandRunner;
  resolveGtPath?: () => Promise<string | null>;
  resolveRemoteUrl?: (cwd: string) => Promise<string | null>;
  resolveCurrentBranch?: (cwd: string) => Promise<string | null>;
  now?: () => number;
  watchPollMs?: number;
  watchInitialDelayMs?: number;
}

interface NormalizedGiteaPrItem {
  number: number;
  state: string;
  url: string;
  title: string;
  body: string;
  draft?: boolean;
  mergeable?: boolean | null;
  merged?: boolean;
  base?: string;
  head?: string;
  headRepo?: string;
  headRemoteDeleted?: boolean;
  headSha?: string;
  isCrossRepo?: boolean;
  labels: string[];
  updatedAt?: string;
}

const GiteaUserSchema = z
  .object({
    login: z.string().optional(),
    full_name: z.string().optional(),
    avatar_url: z.string().nullable().optional(),
    html_url: z.string().nullable().optional(),
  })
  .passthrough();

/**
 * Subset of the Gitea/Forgejo REST PR object (`GET repos/{owner}/{repo}/pulls/{index}`)
 * that `gt pr view --json` does not include completely: the head/base repository ids
 * and contributor push remotes. Comparing their ids tells a fork PR (cross-repo) from
 * a same-repo PR, and `head.repo` is null when the fork was deleted.
 */
const GiteaPullRequestRepoSchema = z
  .object({
    id: z.number().optional(),
    name: z.string().optional(),
    full_name: z.string().optional(),
    ssh_url: z.string().nullable().optional(),
    html_url: z.string().nullable().optional(),
    owner: z.object({ login: z.string().optional() }).passthrough().nullable().optional(),
  })
  .passthrough();

const GiteaPullRequestApiSchema = z
  .object({
    flow: z.number().optional(),
    head: z
      .object({
        ref: z.string().optional(),
        repo: GiteaPullRequestRepoSchema.nullable().optional(),
      })
      .passthrough(),
    base: z.object({ repo: GiteaPullRequestRepoSchema.required({ id: true }) }).passthrough(),
  })
  .passthrough();

// `full_name` is required so an unexpected error payload fails schema validation.
const GiteaRepositoryApiSchema = z
  .object({
    full_name: z.string(),
    default_branch: z.string().nullish(),
    parent: z.object({ full_name: z.string().optional() }).nullable().optional(),
  })
  .passthrough();

const GiteaCurrentPullRequestApiSchema = z
  .object({
    number: z.number(),
    html_url: z.string(),
    title: z.string(),
    body: z.string().nullable().optional(),
    state: z.string(),
    draft: z.boolean().optional(),
    merged: z.boolean().optional(),
    mergeable: z.boolean().nullable().optional(),
    updated_at: z.string().optional(),
    labels: z
      .array(z.object({ name: z.string() }).passthrough())
      .optional()
      .default([]),
    head: z
      .object({
        label: z.string().optional(),
        ref: z.string(),
        sha: z.string(),
        repo: GiteaPullRequestRepoSchema.nullable().optional(),
      })
      .passthrough(),
    base: z
      .object({
        ref: z.string(),
        repo: GiteaPullRequestRepoSchema.nullable().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const GiteaActionRunPullRequestRefSchema = z
  .object({
    repo: z.object({ id: z.number().optional() }).passthrough().nullable().optional(),
  })
  .passthrough();

const GiteaActionRunMetadataSchema = z
  .object({
    id: z.number().optional(),
    run_number: z.number().optional(),
    index_in_repo: z.number().optional(),
    head_sha: z.string().optional(),
    commit_sha: z.string().optional(),
    status: z.string().optional(),
    need_approval: z.boolean().optional().default(false),
    pull_requests: z
      .array(
        z
          .object({
            head: GiteaActionRunPullRequestRefSchema.optional(),
            base: GiteaActionRunPullRequestRefSchema.optional(),
          })
          .passthrough(),
      )
      .nullable()
      .optional(),
  })
  .passthrough();

const GiteaIssueCommentSchema = z
  .object({
    id: z.number(),
    html_url: z.string().optional(),
    user: GiteaUserSchema.nullable().optional(),
    body: z.string().optional().default(""),
    created_at: z.string().optional(),
    type: z.string().optional(),
  })
  .passthrough();

const GiteaReviewSchema = z
  .object({
    id: z.number(),
    user: GiteaUserSchema.nullable().optional(),
    state: z.string(),
    body: z.string().optional().default(""),
    comments_count: z.number().optional().default(0),
    submitted_at: z.string().optional(),
    updated_at: z.string().optional(),
    html_url: z.string().optional(),
  })
  .passthrough();

const GiteaReviewCommentSchema = z
  .object({
    id: z.number(),
    body: z.string().optional().default(""),
    user: GiteaUserSchema.nullable().optional(),
    pull_request_review_id: z.number().optional(),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
    path: z.string().optional(),
    position: z.number().optional(),
    original_position: z.number().optional(),
    resolver: GiteaUserSchema.nullable().optional(),
    html_url: z.string().optional(),
  })
  .passthrough();

type GiteaCurrentPullRequestApi = z.infer<typeof GiteaCurrentPullRequestApiSchema>;
type GiteaIssueComment = z.infer<typeof GiteaIssueCommentSchema>;
type GiteaReview = z.infer<typeof GiteaReviewSchema>;
type GiteaReviewComment = z.infer<typeof GiteaReviewCommentSchema>;

interface GiteaTimelineBucket<T> {
  items: T[];
  truncated: boolean;
}

async function resolveGtPath(): Promise<string | null> {
  return findExecutable("gt");
}

const gtCliRunner = createForgeCliRunner({
  binary: "gt",
  envOverlay: GT_BASE_ENV,
  timeoutMs: GT_COMMAND_TIMEOUT_MS,
  isAuthFailureText: isGtAuthFailureText,
  errorClasses: {
    isAlreadyClassified: (candidate) =>
      candidate instanceof GtAuthenticationError || candidate instanceof GtCliMissingError,
    isCommandError: (candidate): candidate is GtCommandError => candidate instanceof GtCommandError,
    createAuthError: (stderr) => new GtAuthenticationError({ stderr }),
    createMissingError: () => new GtCliMissingError(),
    createCommandError: (params) => new GtCommandError(params),
  },
});

async function runGtCommand(
  args: string[],
  options: GtCommandRunnerOptions,
): Promise<GtCommandResult> {
  return gtCliRunner.run(args, {
    ...options,
    envOverlay: buildGtEnvOverlay(process.env, options.envOverlay),
  });
}

const runGiteaBranchGit = createRunGitCommand("forge:gitea-branch");

async function defaultResolveCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runGiteaBranchGit(["branch", "--show-current"], { cwd });
    const branch = stdout.trim();
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

export function parseGiteaHostFromRemoteUrl(url: string): string | null {
  return parseGitRemoteLocation(url)?.host ?? null;
}

function formatHttpsFallbackHost(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `https://[${host}]`;
  }
  return `https://${host}`;
}

function timelineApiPath(input: GetPullRequestTimelineOptions, suffix: string): string {
  const owner = encodeURIComponent(input.repoOwner);
  const repo = encodeURIComponent(input.repoName);
  return `repos/${owner}/${repo}/${suffix}`;
}

function timelinePageQuery(page: number): string {
  return `page=${page}&limit=${TIMELINE_PAGE_SIZE}`;
}

function giteaUserLogin(user: z.infer<typeof GiteaUserSchema> | null | undefined): string {
  return user?.login ?? user?.full_name ?? "unknown";
}

function giteaUserUrl(user: z.infer<typeof GiteaUserSchema> | null | undefined): string | null {
  return user?.html_url ?? null;
}

function giteaUserAvatar(user: z.infer<typeof GiteaUserSchema> | null | undefined): string | null {
  return user?.avatar_url ?? null;
}

function isGiteaSystemComment(comment: GiteaIssueComment): boolean {
  return comment.type !== undefined && comment.type !== "comment";
}

function toGiteaReviewState(state: string): PullRequestTimelineReviewState {
  switch (state.trim().toUpperCase()) {
    case "APPROVED":
    case "APPROVE":
      return "approved";
    case "REQUEST_CHANGES":
    case "REQUESTED_CHANGES":
    case "CHANGES_REQUESTED":
      return "changes_requested";
    default:
      return "commented";
  }
}

function toGiteaTimelineComment(
  comment: GiteaIssueComment,
  pr: GtPrView,
): PullRequestTimelineItem | null {
  if (isGiteaSystemComment(comment)) {
    return null;
  }
  return {
    kind: "comment",
    id: String(comment.id),
    author: giteaUserLogin(comment.user),
    authorUrl: giteaUserUrl(comment.user),
    avatarUrl: giteaUserAvatar(comment.user),
    body: comment.body,
    createdAt: parseOptionalTime(comment.created_at),
    url: comment.html_url ?? `${pr.url}#issuecomment-${comment.id}`,
  };
}

function toGiteaTimelineReview(review: GiteaReview): PullRequestTimelineItem {
  return {
    kind: "review",
    id: String(review.id),
    author: giteaUserLogin(review.user),
    authorUrl: giteaUserUrl(review.user),
    avatarUrl: giteaUserAvatar(review.user),
    body: review.body,
    createdAt: parseOptionalTime(review.submitted_at ?? review.updated_at),
    url: review.html_url ?? "",
    reviewState: toGiteaReviewState(review.state),
  };
}

/**
 * Gitea/Forgejo expose no stable review-thread id, so distinct inline locations
 * within one review all share a single `pull_request_review_id`. Keying threads
 * on that id collapses unrelated file/line comments into one card. Instead key
 * on the diff position (path + position), which a reply to the same inline
 * thread reuses, so distinct locations stay separate while same-location replies
 * still group, matching GitHub's review-thread grouping as closely as the API
 * allows. Without a diff position (comment scrolled out of the current diff),
 * fall back to the comment's own id so unrelated comments never merge.
 */
function giteaReviewCommentThreadId(comment: GiteaReviewComment): string {
  const position = comment.position ?? comment.original_position ?? null;
  const anchor = position != null ? `pos-${position}` : `comment-${comment.id}`;
  return `${comment.path}#${anchor}`;
}

/**
 * Gitea/Forgejo set `resolver` to the user who resolved an inline review thread,
 * or null when it is still open. Older servers omit the field entirely; treat
 * absence as "unknown" and leave `isResolved` off rather than guessing unresolved.
 */
function giteaReviewCommentResolved(comment: GiteaReviewComment): boolean | undefined {
  if (!("resolver" in comment)) {
    return undefined;
  }
  return comment.resolver != null;
}

function toGiteaReviewCommentLocation(
  comment: GiteaReviewComment,
): PullRequestTimelineCommentLocation | undefined {
  if (!comment.path) {
    return undefined;
  }
  const isResolved = giteaReviewCommentResolved(comment);
  return {
    path: comment.path,
    ...(comment.position != null ? { line: comment.position } : {}),
    threadId: giteaReviewCommentThreadId(comment),
    ...(isResolved !== undefined ? { isResolved } : {}),
  };
}

function toGiteaTimelineReviewComment(comment: GiteaReviewComment): PullRequestTimelineItem {
  const location = toGiteaReviewCommentLocation(comment);
  return {
    kind: "comment",
    id: String(comment.id),
    author: giteaUserLogin(comment.user),
    authorUrl: giteaUserUrl(comment.user),
    avatarUrl: giteaUserAvatar(comment.user),
    body: comment.body,
    createdAt: parseOptionalTime(comment.created_at ?? comment.updated_at),
    url: comment.html_url ?? "",
    ...(comment.pull_request_review_id != null
      ? { reviewId: String(comment.pull_request_review_id) }
      : {}),
    ...(location ? { location } : {}),
  };
}

/**
 * Strip an optional `owner:` prefix so the neutral head ref is always just the
 * branch name (compatible with both bare `gt` heads and `owner:branch` labels).
 */
function stripHeadOwner(head: string | undefined): string {
  if (!head) {
    return "";
  }
  const colon = head.indexOf(":");
  return colon >= 0 ? head.slice(colon + 1) : head;
}

function headHasOwner(head: string | undefined): boolean {
  return head !== undefined && head.indexOf(":") >= 0;
}

function giteaHeadOwner(item: NormalizedGiteaPrItem): string | null {
  if (item.headRemoteDeleted === true && !item.headRepo) {
    return null;
  }
  if (item.headRepo) {
    const slash = item.headRepo.indexOf("/");
    return slash >= 0 ? item.headRepo.slice(0, slash) : item.headRepo;
  }
  const head = item.head;
  if (head) {
    const colon = head.indexOf(":");
    if (colon >= 0) {
      return head.slice(0, colon);
    }
  }
  return parseGiteaRepoFromUrl(item.url).owner ?? null;
}

function isCrossRepoPr(item: NormalizedGiteaPrItem): boolean {
  if (item.isCrossRepo === true) {
    return true;
  }
  if (item.headRemoteDeleted === true && !item.headRepo) {
    return true;
  }
  if (item.headRepo) {
    const { owner, name } = parseGiteaRepoFromUrl(item.url);
    if (owner && name && item.headRepo.includes("/")) {
      return item.headRepo.toLowerCase() !== `${owner}/${name}`.toLowerCase();
    }
    const headOwner = giteaHeadOwner(item);
    if (owner && headOwner) {
      return headOwner.toLowerCase() !== owner.toLowerCase();
    }
  }
  return headHasOwner(item.head);
}

/**
 * Match a PR list item to the checkout's current head using `gt`'s `head_repo`
 * and `head_remote_deleted` metadata so colliding fork branches never match a
 * same-repository branch (and deleted forks require an exact SHA match).
 */
function matchesCurrentHeadRef(
  item: NormalizedGiteaPrItem,
  headRef: string,
  expectedHeadRepo: { owner: string; name: string } | null,
): boolean {
  if (stripHeadOwner(item.head) !== headRef) {
    return false;
  }
  if (item.headRemoteDeleted === true && !item.headRepo) {
    return false;
  }
  if (expectedHeadRepo === null) {
    return !isCrossRepoPr(item);
  }
  if (item.headRepo && item.headRepo.includes("/")) {
    return (
      item.headRepo.toLowerCase() ===
      `${expectedHeadRepo.owner}/${expectedHeadRepo.name}`.toLowerCase()
    );
  }
  const baseRepo = parseGiteaRepoFromUrl(item.url);
  const sameOwnerAsBase =
    baseRepo.owner !== undefined &&
    baseRepo.owner.toLowerCase() === expectedHeadRepo.owner.toLowerCase();
  if (sameOwnerAsBase && isCrossRepoPr(item)) {
    return false;
  }
  const headOwner = giteaHeadOwner(item);
  return headOwner !== null && headOwner.toLowerCase() === expectedHeadRepo.owner.toLowerCase();
}

function mapGiteaState(state: string): string {
  const normalized = state.toLowerCase();
  if (normalized === "open") {
    return "open";
  }
  if (normalized === "merged") {
    return "merged";
  }
  return "closed";
}

const GITEA_WIP_TITLE_PREFIX_RE = /^(?:wip:|\[wip\])/i;

function isGiteaDraftPr(item: NormalizedGiteaPrItem): boolean {
  if (typeof item.draft === "boolean") {
    return item.draft;
  }
  return item.mergeable !== true && GITEA_WIP_TITLE_PREFIX_RE.test(item.title);
}

function mapGiteaMergeable(item: NormalizedGiteaPrItem, isDraft: boolean): PullRequestMergeable {
  if (item.mergeable === undefined || item.mergeable === null) {
    return "UNKNOWN";
  }
  if (item.mergeable) {
    return "MERGEABLE";
  }
  // Gitea reports mergeable=false for WIP/Draft PRs even without Git merge conflicts;
  // avoid misreporting draft PRs as CONFLICTING.
  return isDraft ? "UNKNOWN" : "CONFLICTING";
}

function mapGiteaCiStatus(ci: string | undefined): PullRequestChecksStatus {
  switch (ci?.toLowerCase()) {
    case "success":
      return "success";
    case "failure":
    case "error":
    // Gitea's "warning" is a terminal, NON-passing state: IsSuccess() is false,
    // it fails required-status checks, and Gitea itself blocks the merge on it.
    // Our neutral enum has no yellow/neutral bucket, so surface it as failure —
    // never success (misleading green) or pending (never-resolving poll).
    case "warning":
      return "failure";
    case "pending":
    case "running":
      return "pending";
    default:
      return "none";
  }
}

function mapGiteaActionTaskStatus(status: string): PullRequestCheck["status"] {
  switch (status.toLowerCase()) {
    case "success":
      return "success";
    case "failure":
    case "failed":
    case "error":
      return "failure";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "pending":
    case "queued":
    case "waiting":
    case "requested":
    case "running":
    case "in_progress":
    case "blocked":
      return "pending";
    default:
      return "pending";
  }
}

function toGiteaPullRequestCheck(
  status: GiteaCommitStatus,
  actionRequiredRunIds: ReadonlySet<number>,
): PullRequestCheck {
  const rawStatus = status.status.toLowerCase();
  const runId = getGiteaActionRunIdFromUrl(status.target_url);
  if (runId !== null && actionRequiredRunIds.has(runId)) {
    // The Actions run behind this shadow status is held awaiting approval; the
    // raw shadow reads plain pending, so surface the gate as a neutral trait.
    return {
      name: status.context || `status-${status.id}`,
      status: "pending",
      traits: [CHECK_TRAIT_ACTION_REQUIRED],
      url: status.target_url ?? null,
      checkRunId: status.id,
    };
  }
  return {
    name: status.context || `status-${status.id}`,
    status: mapGiteaCommitState(rawStatus),
    ...(rawStatus === "warning" ? { traits: [CHECK_TRAIT_WARNING] } : {}),
    url: status.target_url ?? null,
    checkRunId: status.id,
  };
}

/**
 * A Gitea Actions run is awaiting approval when it explicitly reports
 * need_approval (self-hosted instances that expose it) OR when it is held in a
 * non-terminal `waiting`/`blocked` state for a cross-repo fork PR. gitea.com
 * does not set need_approval and represents the approval gate as a `waiting`
 * run with no tasks, so the cross-repo signal is what disambiguates an approval
 * hold from a run merely queued for a runner.
 */
function isGiteaRunAwaitingApproval(run: z.infer<typeof GiteaActionRunMetadataSchema>): boolean {
  if (run.need_approval) return true;
  const status = (run.status ?? "").toLowerCase();
  if (status !== "waiting" && status !== "blocked") return false;
  const pr = run.pull_requests?.[0];
  const headRepoId = pr?.head?.repo?.id;
  const baseRepoId = pr?.base?.repo?.id;
  return headRepoId !== undefined && baseRepoId !== undefined && headRepoId !== baseRepoId;
}

function deriveGiteaActionRequiredRunIds(runs: unknown[], sha: string): Set<number> {
  const runIds = new Set<number>();
  for (const raw of runs) {
    const parsed = GiteaActionRunMetadataSchema.safeParse(raw);
    if (!parsed.success) continue;
    const run = parsed.data;
    if (run.id === undefined) continue;
    if ((run.head_sha ?? run.commit_sha) !== sha) continue;
    if (isGiteaRunAwaitingApproval(run)) runIds.add(run.id);
  }
  return runIds;
}

function toGiteaActionTaskCheck(task: GiteaActionTask): PullRequestCheck {
  const rawStatus = task.status.toLowerCase();
  return {
    name: getGiteaActionTaskName(task),
    status: mapGiteaActionTaskStatus(rawStatus),
    ...(rawStatus === "blocked" && task.need_approval
      ? { traits: [CHECK_TRAIT_ACTION_REQUIRED] }
      : {}),
    url: task.url ?? null,
    workflowRunId: task.id,
  };
}

function combineGiteaChecks(
  commitStatuses: GiteaCommitStatus[],
  actionTasks: GiteaActionTask[],
  actionRequiredRunIds: ReadonlySet<number> = new Set(),
): PullRequestCheck[] {
  const nativeOrigins = new Set(
    actionTasks
      .map((task) => getUrlOrigin(task.url))
      .filter((origin): origin is string => !!origin),
  );
  // Shadow target_urls and task urls both embed run.ID (run.Link() upstream);
  // run_number is the unrelated per-repo run.Index, so only URL-derived ids can
  // match here.
  const nativeRunIds = new Set(
    actionTasks
      .map((task) => getGiteaActionRunIdFromUrl(task.url))
      .filter((runId): runId is number => runId !== null),
  );
  const checks = commitStatuses
    .filter((status) => !isGiteaActionShadowStatus(status, nativeOrigins, nativeRunIds))
    .map((status) => toGiteaPullRequestCheck(status, actionRequiredRunIds));
  const seenTaskIds = new Set<number>();
  for (const task of actionTasks) {
    if (seenTaskIds.has(task.id)) continue;
    checks.push(toGiteaActionTaskCheck(task));
    seenTaskIds.add(task.id);
  }
  return checks;
}

function applyGiteaChecks(
  status: CurrentPullRequestStatus,
  combined: GiteaCombinedCommitStatus,
  actionTasks: GiteaActionTask[],
  actionRequiredRunIds: ReadonlySet<number> = new Set(),
): CurrentPullRequestStatus {
  const combinedState = combined.state.trim() || null;
  const forgeSpecific =
    combinedState !== null && isGiteaStatusFacts(status.forgeSpecific)
      ? { ...status.forgeSpecific, ciStatus: combinedState }
      : status.forgeSpecific;
  const checks = combineGiteaChecks(combined.statuses, actionTasks, actionRequiredRunIds);
  if (checks.length === 0) {
    if (combinedState === null) {
      return status;
    }
    return {
      ...status,
      checksStatus: mapGiteaCiStatus(combinedState),
      ...(forgeSpecific !== undefined ? { forgeSpecific } : {}),
    };
  }
  // Aggregate over the union of commit statuses AND Actions runs. Gitea's
  // combined.state summarizes commit statuses only, so trusting it would let a
  // failing/pending Actions run be reported as success. computeChecksStatus
  // applies failure > pending > success precedence across every check.
  return {
    ...status,
    checks,
    checksStatus: computeChecksStatus(checks),
    ...(forgeSpecific !== undefined ? { forgeSpecific } : {}),
  };
}

/** Parse owner/name from a Gitea PR/issue URL (including sub-path mounted instances). */
function parseGiteaRepoFromUrl(url: string): { owner?: string; name?: string } {
  try {
    const segments = new URL(url).pathname.split("/").filter((segment) => segment.length > 0);
    if (
      segments.length >= 4 &&
      (segments.at(-2) === "pulls" || segments.at(-2) === "issues") &&
      /^\d+$/.test(segments.at(-1)!)
    ) {
      return { owner: segments.at(-4), name: segments.at(-3) };
    }
    if (segments.length >= 2) {
      return { owner: segments[0], name: segments[1] };
    }
  } catch {
    // fall through
  }
  return {};
}

/**
 * Derive the Gitea instance base URL (including optional subpath mount) from a
 * PR/issue URL by stripping the trailing `/<owner>/<repo>/(pulls|issues)/<n>`.
 */
function deriveInstanceBaseUrlFromPrUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
    if (
      segments.length < 4 ||
      (segments.at(-2) !== "pulls" && segments.at(-2) !== "issues") ||
      !/^\d+$/.test(segments.at(-1)!)
    ) {
      return null;
    }
    const prefix = segments.slice(0, -4);
    return prefix.length > 0 ? `${parsed.origin}/${prefix.join("/")}` : parsed.origin;
  } catch {
    return null;
  }
}

function resolveGiteaHeadRef(head: GiteaCurrentPullRequestApi["head"], baseOwner?: string): string {
  const headOwner = head.repo?.owner?.login;
  const isFork = headOwner !== undefined && baseOwner !== undefined && headOwner !== baseOwner;

  let bareRef = head.ref;
  if (bareRef.startsWith("refs/pull/") && head.label) {
    bareRef = stripHeadOwner(head.label);
  } else if (bareRef.startsWith("refs/heads/")) {
    bareRef = bareRef.slice("refs/heads/".length);
  }

  return isFork ? `${headOwner}:${bareRef}` : bareRef;
}

function gtPrListItemToNormalized(item: GtPrListItem): NormalizedGiteaPrItem {
  return {
    number: item.number,
    state: item.merged ? "merged" : item.state,
    url: item.url,
    title: item.title,
    body: item.body ?? "",
    ...(item.draft !== undefined ? { draft: item.draft } : {}),
    ...(item.mergeable !== undefined ? { mergeable: item.mergeable } : {}),
    ...(item.merged !== undefined ? { merged: item.merged } : {}),
    ...(item.base !== undefined ? { base: item.base } : {}),
    ...(item.head !== undefined ? { head: item.head } : {}),
    ...(item.head_repo !== undefined ? { headRepo: item.head_repo } : {}),
    ...(item.head_remote_deleted !== undefined
      ? { headRemoteDeleted: item.head_remote_deleted }
      : {}),
    ...(item.head_sha !== undefined ? { headSha: item.head_sha } : {}),
    labels: normalizeGtLabelNames(item.labels),
    ...(item.updated_at ? { updatedAt: item.updated_at } : {}),
  };
}

function isCrossRepoApiPullRequest(item: GiteaCurrentPullRequestApi): boolean {
  const headRepoId = item.head.repo?.id;
  const baseRepoId = item.base.repo?.id;
  return headRepoId !== undefined && baseRepoId !== undefined && headRepoId !== baseRepoId;
}

function currentPullRequestApiToNormalized(
  item: GiteaCurrentPullRequestApi,
): NormalizedGiteaPrItem {
  const baseOwner = item.base.repo?.owner?.login;
  const head = resolveGiteaHeadRef(item.head, baseOwner);
  const headRepoOwner = item.head.repo?.owner?.login;
  const headRepoName = item.head.repo?.name;
  const headRepo =
    item.head.repo === null
      ? ""
      : item.head.repo?.full_name ||
        (headRepoOwner && headRepoName ? `${headRepoOwner}/${headRepoName}` : headRepoOwner);
  return {
    number: item.number,
    state: item.merged ? "merged" : item.state,
    url: item.html_url,
    title: item.title,
    body: item.body ?? "",
    ...(item.draft !== undefined ? { draft: item.draft } : {}),
    ...(item.mergeable !== undefined ? { mergeable: item.mergeable } : {}),
    ...(item.merged !== undefined ? { merged: item.merged } : {}),
    base: item.base.ref,
    head,
    ...(headRepo !== undefined ? { headRepo } : {}),
    ...(item.head.repo === null ? { headRemoteDeleted: true } : {}),
    ...(isCrossRepoApiPullRequest(item) ? { isCrossRepo: true } : {}),
    headSha: item.head.sha,
    labels: item.labels.map((label) => label.name),
    updatedAt: item.updated_at,
  };
}

function toPullRequestSummary(item: NormalizedGiteaPrItem): PullRequestSummary {
  const { owner, name } = parseGiteaRepoFromUrl(item.url);
  return {
    number: item.number,
    title: item.title,
    url: item.url,
    state: mapGiteaState(item.state),
    body: item.body || null,
    ...(owner && name ? { projectPath: `${owner}/${name}` } : {}),
    baseRefName: item.base ?? "",
    headRefName: stripHeadOwner(item.head),
    labels: item.labels,
    updatedAt: item.updatedAt ?? "",
  };
}

function viewToPullRequestSummary(view: GtPrView): PullRequestSummary {
  const { owner, name } = parseGiteaRepoFromUrl(view.url);
  return {
    number: view.number,
    title: view.title,
    url: view.url,
    state: view.merged ? "merged" : mapGiteaState(view.state),
    body: view.body || null,
    ...(owner && name ? { projectPath: `${owner}/${name}` } : {}),
    baseRefName: view.base ?? "",
    headRefName: stripHeadOwner(view.head),
    labels: normalizeGtLabelNames(view.labels),
    updatedAt: view.updated_at ?? "",
  };
}

function toIssueSummary(item: GtIssueListItem): IssueSummary {
  const { owner, name } = parseGiteaRepoFromUrl(item.url);
  return {
    number: item.number,
    title: item.title,
    url: item.url,
    state: mapGiteaState(item.state),
    body: item.body || null,
    ...(owner && name ? { projectPath: `${owner}/${name}` } : {}),
    labels: normalizeGtLabelNames(item.labels),
    updatedAt: item.updated_at ?? "",
  };
}

function toGiteaStatusFacts(item: NormalizedGiteaPrItem): GiteaStatusFacts {
  return {
    mergeable: item.mergeable === true,
    hasMerged: mapGiteaState(item.state) === "merged",
    ciStatus: null,
  };
}

function toCurrentPullRequestStatus(item: NormalizedGiteaPrItem): CurrentPullRequestStatus {
  const { owner, name } = parseGiteaRepoFromUrl(item.url);
  const state = mapGiteaState(item.state);
  const isDraft = state === "open" && isGiteaDraftPr(item);
  return {
    number: item.number,
    ...(owner ? { repoOwner: owner } : {}),
    ...(name ? { repoName: name } : {}),
    ...(owner && name ? { projectPath: `${owner}/${name}` } : {}),
    url: item.url,
    title: item.title,
    state,
    baseRefName: item.base ?? "",
    headRefName: stripHeadOwner(item.head),
    ...(item.headSha ? { headSha: item.headSha } : {}),
    isDraft,
    isMerged: state === "merged",
    mergeable: mapGiteaMergeable(item, isDraft),
    checks: [],
    checksStatus: "none",
    reviewDecision: null,
    // The whole Gitea family (gitea, forgejo, codeberg) tags its facts with the
    // family id "gitea" — they share one facts shape and one guard. This is the
    // facts-family tag, distinct from the workspace's brand-specific forge id.
    forgeSpecific: { forge: "gitea", ...toGiteaStatusFacts(item) },
  };
}

/**
 * Server-side guard for a Gitea direct merge, mirroring the gh/glab adapters:
 * refuse the merge unless Gitea reports the PR as mergeable. The resolved status
 * can go stale between the client check and execution, and the RPC can be called
 * directly, so the guard lives here rather than only in the UI policy.
 */
function assertGiteaDirectMergeReady(input: Pick<MergePullRequestOptions, "status">): void {
  const facts = input.status?.forgeSpecific;
  if (!isGiteaStatusFacts(facts)) {
    throw new Error("Gitea merge facts are unavailable for this pull request");
  }
  if (facts.hasMerged) {
    throw new Error("This pull request is already merged");
  }
  if (!facts.mergeable) {
    throw new Error("Gitea does not report this pull request as ready for direct merge");
  }
}

function classifyGiteaTimelineErrorKind(stderr: string): PullRequestTimelineErrorKind {
  const normalized = stderr.toLowerCase();
  if (normalized.includes("404") || normalized.includes("not found")) {
    return "not_found";
  }
  if (
    normalized.includes("403") ||
    normalized.includes("forbidden") ||
    isGtAuthFailureText(stderr)
  ) {
    return "forbidden";
  }
  return "unknown";
}

/**
 * Keep rate limits and auth failures visible through optional check reads.
 */
function rethrowGtCheckReadFailure(error: unknown): void {
  if (
    error instanceof ChangeRequestRateLimitError ||
    error instanceof GtAuthenticationError ||
    error instanceof GtCliMissingError
  ) {
    throw error;
  }
}

function mapGiteaTimelineError(error: unknown): PullRequestTimelineError {
  if (error instanceof GtAuthenticationError || error instanceof GtCliMissingError) {
    return { kind: "forbidden", message: error.message };
  }
  if (error instanceof GtCommandError) {
    return {
      kind: classifyGiteaTimelineErrorKind(error.stderr),
      message: error.stderr || error.message,
    };
  }
  return { kind: "unknown", message: error instanceof Error ? error.message : String(error) };
}

/**
 * Probe whether a host is a Gitea instance Paseo can talk to. `gt` keeps
 * per-instance accounts, so an entry with `credential_available: true` for the
 * host (or matching `ssh_host`) confirms both instance recognition and auth.
 */
async function probeGiteaHostInstanceUrl(host: string): Promise<string | null> {
  const gtPath = await findExecutable("gt");
  if (!gtPath) {
    return null;
  }
  const envOverlay = buildGtEnvOverlay();
  try {
    const { stdout } = await execCommand(
      gtPath,
      ["auth", "status", "--json", GT_AUTH_STATUS_FIELDS],
      {
        envOverlay,
        timeout: CLI_AUTH_PROBE_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
    );
    return await resolveGtHostForHost({
      host,
      authStatusStdout: stdout,
      getSshHost: async (instanceUrl) => {
        const sshResult = await execCommand(
          gtPath,
          ["config", "get", "ssh_host", "--host", instanceUrl],
          {
            envOverlay,
            timeout: CLI_AUTH_PROBE_TIMEOUT_MS,
            killSignal: "SIGKILL",
          },
        );
        return sshResult.stdout.trim() || null;
      },
    });
  } catch {
    return null;
  }
}

export async function probeGiteaHost(host: string): Promise<boolean> {
  return (await probeGiteaHostInstanceUrl(host)) !== null;
}

export { extractCandidateHost, findGtHostForHost };

export type GiteaFamilySoftware = "gitea" | "forgejo";

/**
 * The Forgejo REST namespace exists only on Forgejo; Gitea's router returns 404
 * for it. We check it only through authenticated gt so the resolver never makes
 * anonymous HTTP requests to a remote-derived host.
 */
const FORGEJO_VERSION_PATH = "/api/forgejo/v1/version";
const GITEA_SOFTWARE_PROBE_TIMEOUT_MS = 5_000;

type GtApiRunner = (args: string[]) => Promise<{ stdout: string; stderr: string }>;

export interface DetectGiteaFamilyOptions {
  /** Authenticated tier transport; defaults to spawning `gt`. */
  runGt?: GtApiRunner;
}

function createDefaultRunGt(): GtApiRunner {
  const resolveGt = createCachedCliPathResolver(resolveGtPath);
  return async (args: string[]): Promise<{ stdout: string; stderr: string }> => {
    const gtPath = await resolveGt();
    if (!gtPath) {
      throw new GtCliMissingError();
    }
    const { stdout, stderr } = await execCommand(gtPath, args, {
      envOverlay: buildGtEnvOverlay(),
      timeout: GITEA_SOFTWARE_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    return { stdout, stderr };
  };
}

/**
 * Probe the Forgejo namespace through an authenticated `gt` request.
 * `gt api -i` exits non-zero on non-2xx responses while printing the HTTP status
 * line and headers to stderr (and body to stdout), so both return and throw
 * paths are inspected. Inconclusive results leave the Gitea default in place.
 */
async function probeForgejoNamespaceByGt(
  host: string,
  runGt: GtApiRunner,
  preResolvedInstanceUrl?: string,
): Promise<boolean | null> {
  let instanceUrl: string | null = preResolvedInstanceUrl ?? null;
  if (!instanceUrl) {
    try {
      const { stdout } = await runGt(["auth", "status", "--json", GT_AUTH_STATUS_FIELDS]);
      instanceUrl = await resolveGtHostForHost({
        host,
        authStatusStdout: stdout,
        getSshHost: async (candidateInstanceUrl) => {
          const sshResult = await runGt([
            "config",
            "get",
            "ssh_host",
            "--host",
            candidateInstanceUrl,
          ]);
          return sshResult.stdout.trim() || null;
        },
      });
    } catch {
      return null;
    }
  }
  if (!instanceUrl) {
    return null;
  }
  try {
    const { stdout, stderr } = await runGt([
      "api",
      "-i",
      "--host",
      instanceUrl,
      FORGEJO_VERSION_PATH,
    ]);
    const status = parseGtHttpStreams(stdout, stderr).status;
    if (status === 404) {
      return false;
    }
    if (status !== null && status >= 200 && status < 300) {
      return true;
    }
    return null;
  } catch (error) {
    const response = extractHttpResponseFromError(error);
    if (response.status === 404) {
      return false;
    }
    if (response.status !== null && response.status >= 200 && response.status < 300) {
      return true;
    }
    return null;
  }
}

/**
 * Decide whether a Gitea-family host runs Forgejo or Gitea through authenticated
 * gt only. Inconclusive detection keeps the historical Gitea default.
 */
export async function detectGiteaFamilySoftware(
  host: string,
  options: DetectGiteaFamilyOptions = {},
): Promise<GiteaFamilySoftware> {
  const runGt = options.runGt ?? createDefaultRunGt();

  const viaGt = await probeForgejoNamespaceByGt(host, runGt);
  if (viaGt !== null) {
    return viaGt ? "forgejo" : "gitea";
  }
  return "gitea";
}

const inFlightFamilyProbes = new Map<string, Promise<GiteaFamilySoftware | null>>();

/**
 * Resolve which Gitea-family forge id a host maps to for the open registry:
 * null when there is no usable `gt` account (Paseo cannot operate the host),
 * otherwise the detected software. Concurrent calls for the same host — the
 * gitea and forgejo registrations probing in parallel — share one probe so
 * detection runs once.
 */
export function resolveGiteaFamilyForge(host: string): Promise<GiteaFamilySoftware | null> {
  const existing = inFlightFamilyProbes.get(host);
  if (existing) {
    return existing;
  }
  const pending = (async () => {
    const instanceUrl = await probeGiteaHostInstanceUrl(host);
    if (!instanceUrl) {
      return null;
    }
    const viaGt = await probeForgejoNamespaceByGt(host, createDefaultRunGt(), instanceUrl);
    return viaGt ? "forgejo" : "gitea";
  })().finally(() => {
    inFlightFamilyProbes.delete(host);
  });
  inFlightFamilyProbes.set(host, pending);
  return pending;
}

function isGtSearchAuthFailure(reason: unknown): boolean {
  return reason instanceof GtCliMissingError || reason instanceof GtAuthenticationError;
}

function getGtUnavailableSearchAuthState(
  results: PromiseSettledResult<unknown>[],
): "cli_missing" | "unauthenticated" | null {
  if (
    results.length === 0 ||
    !results.every((result) => result.status === "rejected" && isGtSearchAuthFailure(result.reason))
  ) {
    return null;
  }
  return results.some(
    (result) => result.status === "rejected" && result.reason instanceof GtCliMissingError,
  )
    ? "cli_missing"
    : "unauthenticated";
}

function throwFirstNonGtAuthSearchRejection(results: PromiseSettledResult<unknown>[]): void {
  const failed = results.find(
    (result): result is PromiseRejectedResult =>
      result.status === "rejected" && !isGtSearchAuthFailure(result.reason),
  );
  if (failed) {
    throw failed.reason;
  }
}

type GiteaHeadRepository = Pick<
  PullRequestCheckoutTarget,
  "headOwnerLogin" | "headRepositorySshUrl" | "headRepositoryUrl"
>;

export function createGiteaService(options: CreateGiteaServiceOptions = {}): ForgeService {
  const runner = options.runner ?? runGtCommand;
  const resolveGt = createCachedCliPathResolver(options.resolveGtPath ?? resolveGtPath);
  const resolveRemoteUrl = options.resolveRemoteUrl ?? defaultResolveRemoteUrl;
  const resolveCurrentBranch = options.resolveCurrentBranch ?? defaultResolveCurrentBranch;
  const now = options.now ?? Date.now;
  const statusPausedUntilByHost = new Map<string, number>();
  const sharedStatusReads = new Map<
    string,
    { repositoryKey?: string; result: Promise<string>; expiresAt: number }
  >();
  let cacheGeneration = 0;
  const currentPrHeadShaCache = new Map<string, CachedPrHeadSha>();
  const resolvedHostCache = new Map<string, { host: string; expiresAt: number }>();
  const inFlightResolvedHosts = new Map<string, Promise<string>>();

  function clearSharedStatusReadsForRepository(repositoryKey: string): void {
    for (const [readKey, entry] of sharedStatusReads) {
      if (entry.repositoryKey === repositoryKey) {
        sharedStatusReads.delete(readKey);
      }
    }
  }

  async function runRaw(
    args: string[],
    runOptions: GtCommandRunnerOptions,
  ): Promise<GtCommandResult> {
    try {
      return await runWithResolvedCliPath({
        resolvePath: resolveGt,
        createMissingError: () => new GtCliMissingError(),
        run: (gtPath) => runner(args, { ...runOptions, executablePath: gtPath }),
      });
    } catch (error) {
      if (isGtAuthExitCode(error)) {
        const stderr =
          error && typeof error === "object" && "stderr" in error
            ? bufferOrStringToString((error as { stderr?: unknown }).stderr)
            : "";
        throw new GtAuthenticationError({ stderr });
      }
      throw gtCliRunner.normalizeError(error, { args: redactGtArgs(args), cwd: runOptions.cwd });
    }
  }

  function assertStatusHostAvailable(host: string): void {
    const resetAtMs = statusPausedUntilByHost.get(host);
    if (resetAtMs === undefined) return;
    if (resetAtMs > now()) throw new ChangeRequestRateLimitError({ host, resetAtMs });
    statusPausedUntilByHost.delete(host);
  }

  function pauseStatusHost(host: string, headers: ReadonlyMap<string, string>): never {
    const resetAtMs = Math.max(
      statusPausedUntilByHost.get(host) ?? 0,
      parseRetryAfterMs(headers, now(), { forceOnMissing: true })!,
    );
    statusPausedUntilByHost.set(host, resetAtMs);
    throw new ChangeRequestRateLimitError({ host, resetAtMs });
  }

  async function runStatusRead(
    args: string[],
    runOptions: GtCommandRunnerOptions,
    host: string,
  ): Promise<string> {
    const readArgs = args[0] === "api" ? ["api", "-i", ...args.slice(1)] : args;
    const result = await runRaw(readArgs, runOptions).catch((error: unknown) => {
      if (error instanceof GtCommandError) {
        const response = parseGtHttpStreams(error.stdout ?? "", error.stderr);
        if (
          response.status === 429 ||
          /\b(Too Many Requests|rate limit exceeded)\b/i.test(error.stderr)
        ) {
          pauseStatusHost(host, response.headers);
        }
      }
      throw error;
    });
    const response = parseGtHttpStreams(result.stdout, result.stderr);
    if (response.status === 429) pauseStatusHost(host, response.headers);
    if (response.status !== null && (response.status < 200 || response.status >= 300)) {
      throw new GtCommandError({
        args: redactGtArgs(readArgs),
        cwd: runOptions.cwd,
        exitCode: 1,
        stderr: `Gitea API returned HTTP ${response.status}`,
      });
    }
    assertStatusHostAvailable(host);
    return response.body;
  }

  async function run(args: string[], runOptions: GtStatusReadOptions): Promise<string> {
    const {
      statusHost,
      statusRepositoryKey,
      targetHost: _targetHost,
      ...commandOptions
    } = runOptions;
    if (!statusHost) {
      return (await runRaw(args, commandOptions)).stdout.trim();
    }
    assertStatusHostAvailable(statusHost);
    if (!statusRepositoryKey) return runStatusRead(args, commandOptions, statusHost);

    // Share repository reads, then let each caller select its own branch.
    const key = JSON.stringify([statusRepositoryKey, args]);
    const nowMs = now();
    for (const [readKey, read] of sharedStatusReads) {
      if (read.expiresAt <= nowMs) sharedStatusReads.delete(readKey);
    }
    const shared = sharedStatusReads.get(key);
    if (shared) return shared.result;

    const read = {
      repositoryKey: statusRepositoryKey,
      result: runStatusRead(args, commandOptions, statusHost),
      expiresAt: Infinity,
    };
    sharedStatusReads.set(key, read);
    try {
      const result = await read.result;
      if (sharedStatusReads.get(key) === read) {
        read.expiresAt = now() + CURRENT_PR_LIST_SHARE_MS;
      }
      return result;
    } catch (error) {
      if (sharedStatusReads.get(key) === read) {
        sharedStatusReads.delete(key);
      }
      throw error;
    }
  }

  const changeRequests = createGiteaChangeRequestSource({
    runCommand: runRaw,
    createAuthError: (stderr) => new GtAuthenticationError({ stderr }),
    createCommandError: (params) => new GtCommandError(params),
    now,
    pollIntervalMs: options.watchPollMs,
    initialDelayMs: options.watchInitialDelayMs,
  });

  function runJsonParse<T>(
    args: string[],
    runOptions: GtCommandRunnerOptions,
    stdout: string,
    schema: z.ZodType<T>,
  ): T {
    return parseCliJsonOutput({
      commandName: "gt",
      args: redactGtArgs(args),
      cwd: runOptions.cwd,
      stdout,
      schema,
      createCommandError: (params) => new GtCommandError(params),
    });
  }

  async function runJsonArray<T>(
    args: string[],
    runOptions: GtStatusReadOptions,
    itemSchema: z.ZodType<T>,
  ): Promise<T[]> {
    const stdout = await run(args, runOptions);
    if (!stdout) {
      return [];
    }
    return runJsonParse(args, runOptions, stdout, z.array(itemSchema));
  }

  async function runJson<T>(
    args: string[],
    runOptions: GtStatusReadOptions,
    schema: z.ZodType<T>,
  ): Promise<T> {
    const stdout = await run(args, runOptions);
    return runJsonParse(args, runOptions, stdout, schema);
  }

  function resolveHeadRefKind(
    pr: z.infer<typeof GiteaPullRequestApiSchema>,
    number: number,
  ): "branch" | "pull-ref" {
    // head.ref only becomes the branch name when the branch still exists,
    // agit PRs and deleted branches keep the pull ref
    const isPullRefOnly =
      pr.flow === GITEA_PULL_REQUEST_FLOW_AGIT || pr.head.ref === `refs/pull/${number}/head`;
    return isPullRefOnly ? "pull-ref" : "branch";
  }

  async function lookupTargetHost(
    cwd: string,
    location: NonNullable<ReturnType<typeof parseGitRemoteLocation>>,
    originHost: string | null,
  ): Promise<{ host: string; cacheable: boolean }> {
    try {
      const result = await runRaw(["auth", "status", "--json", GT_AUTH_STATUS_FIELDS], { cwd });
      let resolved: string | null = null;
      if (originHost !== null) {
        const segments = location.path.split("/").filter(Boolean);
        // Check path-mounted prefixes (e.g. /gitea before root /) longest-first.
        for (let len = segments.length - 2; len >= 1; len -= 1) {
          const candidate = `${originHost}/${segments.slice(0, len).join("/")}`;
          const matched = findGtHostForBaseUrl(result.stdout, candidate);
          if (matched) {
            resolved = matched;
            break;
          }
        }
      }
      if (!resolved) {
        resolved = await resolveGtHostForHost({
          host: location.host,
          authStatusStdout: result.stdout,
          getSshHost: async (instanceUrl) => {
            try {
              const sshResult = await runRaw(["config", "get", "ssh_host", "--host", instanceUrl], {
                cwd,
              });
              return sshResult.stdout.trim() || null;
            } catch {
              return null;
            }
          },
        });
      }
      const host = resolved ?? originHost;
      if (host) {
        return { host, cacheable: true };
      }
      throw new GtAuthenticationError({
        stderr: `No authenticated gt account matches remote host ${location.host}`,
      });
    } catch (error) {
      if (error instanceof GtCliMissingError || error instanceof GtAuthenticationError) {
        throw error;
      }
      return {
        host: originHost ?? formatHttpsFallbackHost(location.host),
        cacheable: false,
      };
    }
  }

  async function resolveTargetHost(
    cwd: string,
    remoteUrlOverride?: string | null,
  ): Promise<string | null> {
    const remoteUrl =
      remoteUrlOverride !== undefined ? remoteUrlOverride : await resolveRemoteUrl(cwd);
    if (!remoteUrl) {
      return null;
    }
    const location = parseGitRemoteLocation(remoteUrl);
    if (!location) {
      return null;
    }
    const originHost =
      location.transport === "http" || location.transport === "https"
        ? `${location.transport}://${location.host}${location.port ? `:${location.port}` : ""}`
        : null;
    if (originHost !== null && parseGitHubRemoteIdentity(location.path) !== null) {
      return originHost;
    }

    const cacheKey = `${cwd}:${remoteUrl}`;
    const cached = resolvedHostCache.get(cacheKey);
    const nowMs = now();
    if (cached && cached.expiresAt > nowMs) {
      return cached.host;
    }

    const inFlight = inFlightResolvedHosts.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const generation = cacheGeneration;
    const pending: Promise<string> = lookupTargetHost(cwd, location, originHost)
      .then(({ host, cacheable }) => {
        if (
          cacheable &&
          cacheGeneration === generation &&
          inFlightResolvedHosts.get(cacheKey) === pending
        ) {
          resolvedHostCache.set(cacheKey, {
            host,
            expiresAt: nowMs + RESOLVED_HOST_CACHE_TTL_MS,
          });
        }
        return host;
      })
      .finally(() => {
        if (inFlightResolvedHosts.get(cacheKey) === pending) {
          inFlightResolvedHosts.delete(cacheKey);
        }
      });
    inFlightResolvedHosts.set(cacheKey, pending);
    return pending;
  }

  function hostArgs(host?: string | null): string[] {
    return host ? ["--host", host] : [];
  }

  function assertHostForExplicitRepo(
    targetHost: string | null | undefined,
    target: string,
  ): string {
    if (!targetHost) {
      throw new GtAuthenticationError({
        stderr: `Cannot target ${target} without a resolved Gitea host`,
      });
    }
    return targetHost;
  }

  // A pull-ref head can report the base repository without being one of its branches.
  function resolveHeadTrust(
    pr: z.infer<typeof GiteaPullRequestApiSchema>,
    headRefKind: "branch" | "pull-ref",
    headRepository: GiteaHeadRepository,
  ): ChangeRequestHeadTrust {
    const isBaseRepositoryBranch =
      pr.head.repo?.id === pr.base.repo.id &&
      headRefKind === "branch" &&
      Boolean(pr.head.ref) &&
      !pr.head.ref?.startsWith("refs/");
    if (isBaseRepositoryBranch) return { trusted: true };
    return { trusted: false, headRepository: describeHeadRepository(headRepository) };
  }

  async function resolveForkCheckoutFacts(
    cwd: string,
    summary: PullRequestSummary,
    targetHost: string | null,
  ): Promise<
    GiteaHeadRepository & {
      isCrossRepository: boolean;
      headRefKind: "branch" | "pull-ref";
      headTrust: ChangeRequestHeadTrust;
    }
  > {
    const projectRepo = summary.projectPath?.split("/");
    const hasExplicitRepo =
      targetHost !== null &&
      projectRepo !== undefined &&
      projectRepo.length === 2 &&
      Boolean(projectRepo[0]) &&
      Boolean(projectRepo[1]);
    const apiArgs = hasExplicitRepo
      ? [
          "api",
          ...hostArgs(targetHost),
          `repos/${encodeURIComponent(projectRepo[0])}/${encodeURIComponent(projectRepo[1])}/pulls/${summary.number}`,
        ]
      : ["api", `repos/{owner}/{repo}/pulls/${summary.number}`];
    const pr = await runJson(apiArgs, { cwd }, GiteaPullRequestApiSchema);
    const headRepo = pr.head.repo ?? null;
    const headRefKind = resolveHeadRefKind(pr, summary.number);
    // headRepo is null when the fork was deleted
    const headRepository: GiteaHeadRepository = {
      headOwnerLogin: headRepo?.owner?.login ?? null,
      headRepositorySshUrl: headRepo?.ssh_url ?? null,
      headRepositoryUrl: headRepo?.html_url ?? null,
    };
    const headTrust = resolveHeadTrust(pr, headRefKind, headRepository);
    if (headRepo?.id === pr.base.repo.id) {
      return {
        isCrossRepository: false,
        headRefKind,
        headOwnerLogin: null,
        headRepositorySshUrl: null,
        headRepositoryUrl: null,
        headTrust,
      };
    }
    return { isCrossRepository: true, headRefKind, ...headRepository, headTrust };
  }

  async function resolveCurrentRepoIdentity(
    cwd: string,
  ): Promise<{ owner: string; name: string } | null> {
    const remoteUrl = await resolveRemoteUrl(cwd);
    if (!remoteUrl) {
      return null;
    }
    const location = parseGitRemoteLocation(remoteUrl);
    if (!location) {
      return null;
    }
    const identity = parseGitHubRemoteIdentity(location.path);
    return identity ? { owner: identity.owner, name: identity.name } : null;
  }

  async function resolveCurrentRepoSlug(cwd: string): Promise<string | null> {
    const identity = await resolveCurrentRepoIdentity(cwd);
    return identity ? `${identity.owner}/${identity.name}` : null;
  }

  function repoArgs(repoSlug?: string | null): string[] {
    return repoSlug ? ["--repo", repoSlug] : [];
  }

  async function listPullRequestItems(input: {
    cwd: string;
    state: "open" | "closed" | "all";
    query?: string;
    limit?: number;
    page?: number;
    repo?: string | null;
    host?: string | null;
  }): Promise<NormalizedGiteaPrItem[]> {
    const repoSlug =
      input.repo !== undefined ? input.repo : await resolveCurrentRepoSlug(input.cwd);
    let targetHost: string | null = null;
    if (input.host !== undefined) {
      targetHost = input.host;
    } else if (repoSlug) {
      targetHost = await resolveTargetHost(input.cwd);
    }
    const args = ["pr", "list", "--json", GT_PR_LIST_FIELDS, "--state", input.state];
    if (typeof input.limit === "number") {
      args.push("--limit", String(input.limit));
    }
    if (typeof input.page === "number") {
      args.push("--page", String(input.page));
    }
    const effectiveHost = repoSlug ? assertHostForExplicitRepo(targetHost, repoSlug) : targetHost;
    args.push(...hostArgs(effectiveHost), ...repoArgs(repoSlug));
    const items = (await runJsonArray(args, { cwd: input.cwd }, GtPrListItemSchema)).map(
      gtPrListItemToNormalized,
    );
    const query = input.query?.trim().toLowerCase();
    if (!query) {
      return items;
    }
    return items.filter((item) => item.title.toLowerCase().includes(query));
  }

  async function runIssueList(input: {
    cwd: string;
    query?: string;
    limit?: number;
    repo?: string | null;
  }): Promise<IssueSummary[]> {
    const repoSlug =
      input.repo !== undefined ? input.repo : await resolveCurrentRepoSlug(input.cwd);
    const targetHost = repoSlug
      ? assertHostForExplicitRepo(await resolveTargetHost(input.cwd), repoSlug)
      : null;
    const args = ["issue", "list", "--state", "open", "--json", GT_ISSUE_LIST_FIELDS];
    if (typeof input.limit === "number") {
      args.push("--limit", String(input.limit));
    }
    args.push(...hostArgs(targetHost), ...repoArgs(repoSlug));
    const items = await runJsonArray(args, { cwd: input.cwd }, GtIssueListItemSchema);
    const query = input.query?.trim().toLowerCase();
    const filtered = query
      ? items.filter((item) => item.title.toLowerCase().includes(query))
      : items;
    return filtered.map(toIssueSummary);
  }

  async function listPullRequestReviewComments(input: {
    cwd: string;
    repoOwner: string;
    repoName: string;
    prNumber: number;
    reviewId: number;
    targetHost?: string | null;
  }): Promise<GiteaTimelineBucket<GiteaReviewComment>> {
    return listTimelineBucketPages(
      input,
      `pulls/${input.prNumber}/reviews/${input.reviewId}/comments`,
      GiteaReviewCommentSchema,
      input.targetHost,
    );
  }

  async function listTimelineBucketPages<T>(
    input: GetPullRequestTimelineOptions,
    suffix: string,
    itemSchema: z.ZodType<T>,
    targetHost?: string | null,
  ): Promise<GiteaTimelineBucket<T>> {
    const items: T[] = [];
    for (let page = 1; page <= TIMELINE_MAX_PAGES_PER_BUCKET; page += 1) {
      const apiPath = timelineApiPath(input, `${suffix}?${timelinePageQuery(page)}`);
      const pageItems = await runJsonArray(
        ["api", ...hostArgs(assertHostForExplicitRepo(targetHost, apiPath)), apiPath],
        { cwd: input.cwd },
        itemSchema,
      );
      items.push(...pageItems);
      if (pageItems.length < TIMELINE_PAGE_SIZE) {
        return { items, truncated: false };
      }
    }
    return { items, truncated: true };
  }

  async function loadCurrentPullRequestStatus(
    input: CurrentPullRequestLookup & ForgeReadOptions,
  ): Promise<CurrentPullRequestStatus | null> {
    const providedRemoteUrl = resolveForgeRemoteUrl(input);
    const location = providedRemoteUrl ? parseGitRemoteLocation(providedRemoteUrl) : null;
    if (providedRemoteUrl !== undefined && !location) {
      return null;
    }
    const repositoryKey = location
      ? JSON.stringify([location.host, location.port, location.path])
      : undefined;
    if (input.force && repositoryKey) {
      clearSharedStatusReadsForRepository(repositoryKey);
    }
    const targetHost = await resolveTargetHost(input.cwd, providedRemoteUrl);
    const statusRead: GtStatusReadOptions = {
      cwd: input.cwd,
      statusHost: location?.host,
      statusRepositoryKey: input.force ? undefined : repositoryKey,
      targetHost,
    };
    const match = await findCurrentPullRequestForHeadRef(input, location, statusRead);
    if (!match) {
      return null;
    }
    const status = toCurrentPullRequestStatus(match);
    return loadCurrentPullRequestChecks(match, status, statusRead);
  }

  function readRepository(cwd: string, repoPath: string, targetHost: string | null) {
    const args = repoPath.includes("{owner}")
      ? ["api", repoPath]
      : ["api", ...hostArgs(assertHostForExplicitRepo(targetHost, repoPath)), repoPath];
    return runJson(args, { cwd }, GiteaRepositoryApiSchema);
  }

  function repositoryApiPath(repo: { owner: string; name: string } | null): string {
    return repo
      ? `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
      : "repos/{owner}/{repo}";
  }

  async function findCurrentPullRequestForHeadRef(
    input: CurrentPullRequestLookup,
    location?: ReturnType<typeof parseGitRemoteLocation>,
    statusRead: GtStatusReadOptions = { cwd: input.cwd },
  ): Promise<NormalizedGiteaPrItem | null> {
    const repoIdentity = location
      ? parseGitHubRemoteIdentity(location.path)
      : await resolveCurrentRepoIdentity(input.cwd);
    const repoPath = repositoryApiPath(repoIdentity);
    const apiHostArgs = repoIdentity
      ? hostArgs(assertHostForExplicitRepo(statusRead.targetHost, repoPath))
      : [];
    const openMatch = await findOpenPullRequestForHeadRef(
      input.headRef,
      repoIdentity,
      repoPath,
      statusRead,
    );
    if (openMatch) {
      return openMatch;
    }

    const recentItems = await runJsonArray(
      [
        "api",
        ...apiHostArgs,
        `${repoPath}/pulls?state=all&sort=recentupdate&page=1&limit=${CURRENT_PR_LOOKUP_PAGE_SIZE}`,
      ],
      statusRead,
      GiteaCurrentPullRequestApiSchema,
    );
    const candidates = recentItems.filter((item) => {
      if (
        matchesCurrentHeadRef(currentPullRequestApiToNormalized(item), input.headRef, repoIdentity)
      ) {
        return true;
      }
      // A cross-fork PR carries the fork owner in its head, so the checkout-owner
      // gate excludes it even though the PR lives in this base repo. The head sha
      // is an unambiguous identity, so accept a match on it regardless of owner —
      // this mirrors the GitLab adapter, which resolves fork MRs without an
      // owner gate.
      return input.headSha !== undefined && item.head.sha === input.headSha;
    });
    const match =
      candidates.find((item) => mapGiteaState(item.state) === "open") ??
      candidates.find((item) => {
        if (mapGiteaState(item.state) === "open") {
          return false;
        }
        if (input.headSha !== undefined) {
          return item.head.sha === input.headSha;
        }
        return matchesCurrentHeadRef(
          currentPullRequestApiToNormalized(item),
          input.headRef,
          repoIdentity,
        );
      }) ??
      candidates[0] ??
      null;
    if (match && mapGiteaState(match.state) !== "open") {
      const repository = await runJson(
        ["api", ...apiHostArgs, repoPath],
        statusRead,
        GiteaRepositoryApiSchema,
      ).catch((error: unknown) => {
        if (error instanceof ChangeRequestRateLimitError) throw error;
        return null;
      });
      if (isOnDefaultBranch(input, repository?.default_branch)) {
        return null;
      }
    }
    return match ? currentPullRequestApiToNormalized(match) : null;
  }

  async function findOpenPullRequestForHeadRef(
    headRef: string,
    expectedHeadRepo: { owner: string; name: string } | null,
    repoPath: string,
    statusRead: GtStatusReadOptions,
  ): Promise<NormalizedGiteaPrItem | null> {
    const apiHostArgs = repoPath.includes("{owner}")
      ? []
      : hostArgs(assertHostForExplicitRepo(statusRead.targetHost, repoPath));
    for (let page = 1; page <= CURRENT_PR_OPEN_LOOKUP_MAX_PAGES; page += 1) {
      const items = statusRead.statusHost
        ? (
            await runJsonArray(
              [
                "api",
                ...apiHostArgs,
                `${repoPath}/pulls?state=open&limit=${CURRENT_PR_LOOKUP_PAGE_SIZE}&page=${page}`,
              ],
              statusRead,
              GiteaCurrentPullRequestApiSchema,
            )
          ).map(currentPullRequestApiToNormalized)
        : await listPullRequestItems({
            cwd: statusRead.cwd,
            state: "open",
            limit: CURRENT_PR_LOOKUP_PAGE_SIZE,
            page,
            host: statusRead.targetHost,
          });
      const match = items.find((item) => matchesCurrentHeadRef(item, headRef, expectedHeadRepo));
      if (match) {
        return match;
      }
      if (items.length < CURRENT_PR_LOOKUP_PAGE_SIZE) {
        return null;
      }
    }
    return null;
  }

  async function fetchPullRequestHeadShaFromView(input: {
    cwd: string;
    number: number;
    targetHost: string | null;
    repoSlug?: string | null;
    statusHost?: string;
    requireHostForExplicitRepo?: boolean;
  }): Promise<{ sha: string | undefined; targetHost: string | null }> {
    let targetArgs: string[] = [];
    if (input.requireHostForExplicitRepo) {
      const effectiveHost = input.repoSlug
        ? assertHostForExplicitRepo(input.targetHost, input.repoSlug)
        : input.targetHost;
      targetArgs = [...hostArgs(effectiveHost), ...repoArgs(input.repoSlug)];
    } else if (input.targetHost) {
      targetArgs = [...hostArgs(input.targetHost), ...repoArgs(input.repoSlug)];
    }
    const prView = await runJson(
      ["pr", "view", String(input.number), "--json", GT_PR_VIEW_FIELDS, ...targetArgs],
      input.statusHost !== undefined
        ? { cwd: input.cwd, statusHost: input.statusHost }
        : { cwd: input.cwd },
      GtPrViewSchema,
    );
    return {
      sha: prView.head_sha,
      targetHost: input.targetHost ?? deriveInstanceBaseUrlFromPrUrl(prView.url),
    };
  }

  async function loadCurrentPullRequestChecks(
    item: NormalizedGiteaPrItem,
    status: CurrentPullRequestStatus,
    statusRead: GtStatusReadOptions,
  ): Promise<CurrentPullRequestStatus> {
    const number = item.number;
    if (!Number.isInteger(number) || number <= 0 || !status.repoOwner || !status.repoName) {
      return status;
    }
    try {
      let effectiveTargetHost = statusRead.targetHost ?? deriveInstanceBaseUrlFromPrUrl(status.url);
      let sha = item.headSha;
      if (!sha) {
        const viewed = await fetchPullRequestHeadShaFromView({
          cwd: statusRead.cwd,
          number,
          targetHost: effectiveTargetHost,
          repoSlug: status.projectPath,
          statusHost: statusRead.statusHost,
        });
        sha = viewed.sha;
        effectiveTargetHost = viewed.targetHost;
      }
      if (!sha) {
        return status;
      }
      if (!effectiveTargetHost) {
        return { ...status, headSha: sha };
      }
      const checksInput: CurrentPullRequestCheckRead = {
        ...statusRead,
        targetHost: effectiveTargetHost,
        repoOwner: status.repoOwner,
        repoName: status.repoName,
        sha,
      };
      const [combined, actionTasks] = await Promise.all([
        loadCombinedCommitStatusBestEffort(checksInput),
        loadActionTasksBestEffort(checksInput),
      ]);
      const actionRequiredRunIds = await loadActionRequiredRunIdsBestEffort(
        checksInput,
        combined,
        actionTasks,
      );
      return applyGiteaChecks(
        { ...status, headSha: sha },
        combined,
        actionTasks,
        actionRequiredRunIds,
      );
    } catch (error) {
      if (error instanceof ChangeRequestRateLimitError) throw error;
      return status;
    }
  }

  async function loadCombinedCommitStatusBestEffort(
    input: CurrentPullRequestCheckRead,
  ): Promise<GiteaCombinedCommitStatus> {
    try {
      return await loadCombinedCommitStatus(input);
    } catch (error) {
      rethrowGtCheckReadFailure(error);
      return { state: "", statuses: [], total_count: 0 };
    }
  }

  async function loadCombinedCommitStatus(
    input: CurrentPullRequestCheckRead,
  ): Promise<GiteaCombinedCommitStatus> {
    const owner = encodeURIComponent(input.repoOwner);
    const repo = encodeURIComponent(input.repoName);
    const sha = encodeURIComponent(input.sha);
    return runJson(
      [
        "api",
        ...hostArgs(assertHostForExplicitRepo(input.targetHost, `repos/${owner}/${repo}`)),
        `repos/${owner}/${repo}/commits/${sha}/status`,
      ],
      { cwd: input.cwd, statusHost: input.statusHost },
      GiteaCombinedCommitStatusSchema,
    );
  }

  // Only fetch runs when there is a pending Actions shadow status whose run has
  // no corresponding task: that is the approval-hold signature on gitea.com
  // (waiting run, no tasks, pending shadows). Skipping the fetch otherwise keeps
  // the common running/finished path at two requests.
  async function loadActionRequiredRunIdsBestEffort(
    input: CurrentPullRequestCheckRead,
    combined: GiteaCombinedCommitStatus,
    actionTasks: GiteaActionTask[],
  ): Promise<ReadonlySet<number>> {
    const taskRunIds = new Set(
      actionTasks
        .map((task) => getGiteaActionRunIdFromUrl(task.url))
        .filter((runId): runId is number => runId !== null),
    );
    const hasUncoveredPendingShadow = combined.statuses.some((status) => {
      const runId = getGiteaActionRunIdFromUrl(status.target_url);
      return (
        runId !== null &&
        !taskRunIds.has(runId) &&
        mapGiteaCommitState(status.status.toLowerCase()) === "pending"
      );
    });
    if (!hasUncoveredPendingShadow) return new Set();
    try {
      const sha = encodeURIComponent(input.sha);
      const runs = await loadGiteaActionPages(input, "runs", `head_sha=${sha}`);
      return deriveGiteaActionRequiredRunIds(runs, input.sha);
    } catch (error) {
      rethrowGtCheckReadFailure(error);
      return new Set();
    }
  }

  async function loadActionTasksBestEffort(
    input: CurrentPullRequestCheckRead,
  ): Promise<GiteaActionTask[]> {
    try {
      const tasks = await loadActionTasks(input);
      const matchingTasks = tasks.filter((task) => task.head_sha === input.sha);
      const latestTasks = latestGiteaActionTasksByWorkflow(matchingTasks);
      return await enrichActionTaskApprovalsBestEffort(input, latestTasks);
    } catch (error) {
      rethrowGtCheckReadFailure(error);
      return [];
    }
  }

  async function enrichActionTaskApprovalsBestEffort(
    input: CurrentPullRequestCheckRead,
    tasks: GiteaActionTask[],
  ): Promise<GiteaActionTask[]> {
    if (!tasks.some((task) => task.status.toLowerCase() === "blocked")) return tasks;
    try {
      const sha = encodeURIComponent(input.sha);
      const approvalRunNumbers = new Set<number>();
      const runs = await loadGiteaActionPages(input, "runs", `head_sha=${sha}`);
      for (const rawRun of runs) {
        const parsed = GiteaActionRunMetadataSchema.safeParse(rawRun);
        if (!parsed.success || !parsed.data.need_approval) continue;
        const metadata = parsed.data;
        const runSha = metadata.head_sha ?? metadata.commit_sha;
        const runNumber = metadata.run_number ?? metadata.index_in_repo;
        if (runSha === input.sha && runNumber !== undefined) approvalRunNumbers.add(runNumber);
      }
      return tasks.map((task) =>
        task.status.toLowerCase() === "blocked" &&
        task.run_number !== undefined &&
        approvalRunNumbers.has(task.run_number)
          ? { ...task, need_approval: true }
          : task,
      );
    } catch (error) {
      rethrowGtCheckReadFailure(error);
      return tasks;
    }
  }

  // The tasks endpoint pages at a small server default (10 on gitea.com) and a
  // self-hosted cap can sit below our requested 50; it also cannot filter by ref
  // or sha server-side. A short page therefore does NOT mean the last page —
  // conflating the two drops the current PR's run on a capped instance. Page on
  // until total_count is exhausted, a page comes back empty, or the bounded
  // max-pages cap is hit. SHA matches need not be contiguous across pages.
  async function loadGiteaActionPages(
    input: CurrentPullRequestCheckRead,
    endpoint: "tasks" | "runs",
    query?: string,
  ): Promise<unknown[]> {
    const owner = encodeURIComponent(input.repoOwner);
    const repo = encodeURIComponent(input.repoName);
    const items: unknown[] = [];
    let fetched = 0;
    for (let page = 1; page <= GITEA_ACTION_MAX_PAGES; page += 1) {
      const queryPrefix = query ? `${query}&` : "";
      const response = await runJson(
        [
          "api",
          ...hostArgs(assertHostForExplicitRepo(input.targetHost, `repos/${owner}/${repo}`)),
          `repos/${owner}/${repo}/actions/${endpoint}?${queryPrefix}limit=${GITEA_ACTION_PAGE_LIMIT}&page=${page}`,
        ],
        {
          cwd: input.cwd,
          statusHost: input.statusHost,
          statusRepositoryKey: endpoint === "tasks" ? input.statusRepositoryKey : undefined,
        },
        GiteaActionsListResponseSchema,
      );
      if (response.workflow_runs.length === 0) break;
      fetched += response.workflow_runs.length;
      items.push(...response.workflow_runs);
      if (response.total_count !== undefined && fetched >= response.total_count) break;
    }
    return items;
  }

  async function loadActionTasks(input: CurrentPullRequestCheckRead): Promise<GiteaActionTask[]> {
    return parseGiteaActionTasks(await loadGiteaActionPages(input, "tasks"));
  }

  async function resolveCurrentPullRequestHeadSha(
    cwd: string,
    targetHost: string | null,
  ): Promise<ResolvedPrHeadSha> {
    const generation = cacheGeneration;
    const headRef = await resolveCurrentBranch(cwd);
    if (!headRef) {
      throw new Error("Gitea check details require a current branch");
    }
    const cacheKey = `${cwd}:branch:${headRef}`;
    const cached = currentPrHeadShaCache.get(cacheKey);
    const nowMs = now();
    if (cached && cached.expiresAt > nowMs) {
      return { sha: cached.sha, targetHost: cached.targetHost };
    }
    const match = await findCurrentPullRequestForHeadRef({ cwd, headRef }, undefined, {
      cwd,
      targetHost,
    });
    if (!match || !Number.isInteger(match.number) || match.number <= 0) {
      throw new Error(`Gitea pull request for branch ${headRef} was not found`);
    }
    let headSha = match.headSha;
    let effectiveTargetHost = targetHost ?? deriveInstanceBaseUrlFromPrUrl(match.url);
    if (!headSha) {
      const repoSlug = await resolveCurrentRepoSlug(cwd);
      const viewed = await fetchPullRequestHeadShaFromView({
        cwd,
        number: match.number,
        targetHost,
        repoSlug,
        requireHostForExplicitRepo: true,
      });
      headSha = viewed.sha;
      effectiveTargetHost = effectiveTargetHost ?? viewed.targetHost;
    }
    if (!headSha) {
      throw new Error(`Gitea pull request #${match.number} did not include a head SHA`);
    }
    if (cacheGeneration === generation) {
      currentPrHeadShaCache.set(cacheKey, {
        sha: headSha,
        targetHost: effectiveTargetHost,
        expiresAt: nowMs + CURRENT_PR_HEAD_SHA_CACHE_TTL_MS,
      });
    }
    return { sha: headSha, targetHost: effectiveTargetHost };
  }

  // Resolve the head SHA of a specific PR by its number. The current branch's
  // head can move (a push right after a run was listed), so a user-triggered
  // check-details request for a known PR must resolve against that PR's head,
  // not the branch's, or the requested run no longer maps to the SHA.
  async function resolvePullRequestHeadShaByNumber(
    cwd: string,
    number: number,
    targetHost: string | null,
  ): Promise<ResolvedPrHeadSha> {
    const cacheKey = `${cwd}:pr:${number}`;
    const cached = currentPrHeadShaCache.get(cacheKey);
    const nowMs = now();
    if (cached && cached.expiresAt > nowMs) {
      return { sha: cached.sha, targetHost: cached.targetHost };
    }
    const generation = cacheGeneration;
    const repoSlug = await resolveCurrentRepoSlug(cwd);
    const viewed = await fetchPullRequestHeadShaFromView({
      cwd,
      number,
      targetHost,
      repoSlug,
      requireHostForExplicitRepo: true,
    });
    if (!viewed.sha) {
      throw new Error(`Gitea pull request #${number} did not include a head SHA`);
    }
    if (cacheGeneration === generation) {
      currentPrHeadShaCache.set(cacheKey, {
        sha: viewed.sha,
        targetHost: viewed.targetHost,
        expiresAt: nowMs + CURRENT_PR_HEAD_SHA_CACHE_TTL_MS,
      });
    }
    return { sha: viewed.sha, targetHost: viewed.targetHost };
  }

  function toGiteaCheckDetails(status: GiteaCommitStatus): CheckDetails {
    return {
      checkRunId: status.id,
      name: status.context || `status-${status.id}`,
      status: status.status,
      conclusion: mapGiteaCommitState(status.status),
      url: status.target_url ?? null,
      detailsUrl: status.url ?? null,
      output:
        status.description != null
          ? {
              title: status.context || null,
              summary: status.description,
              text: null,
            }
          : null,
      annotations: [],
      failedJobs: [],
      truncated: false,
    };
  }

  function toGiteaActionTaskDetails(task: GiteaActionTask): CheckDetails {
    const conclusion = mapGiteaActionTaskStatus(task.status);
    return {
      checkRunId: task.id,
      workflowRunId: task.id,
      name: getGiteaActionTaskName(task),
      status: task.status,
      conclusion,
      url: task.url ?? null,
      detailsUrl: task.url ?? null,
      output: {
        title: task.display_title ?? task.name ?? task.workflow_id ?? null,
        summary: task.workflow_id ?? null,
        text: null,
      },
      annotations: [],
      failedJobs: [],
      truncated: false,
    };
  }

  function notSupported(method: string): never {
    throw new Error(`${method} is not supported on Gitea yet`);
  }

  return {
    async isAuthenticated(input: { cwd: string } & ForgeReadOptions): Promise<boolean> {
      const gtPath = await resolveGt();
      if (!gtPath) {
        return false;
      }
      const remoteUrl = await resolveForgeRemoteUrlOrLoad({
        cwd: input.cwd,
        remoteUrl: input.remoteUrl,
        loadRemoteUrl: resolveRemoteUrl,
      });
      const host = remoteUrl ? parseGiteaHostFromRemoteUrl(remoteUrl) : null;
      if (!host) {
        return false;
      }
      try {
        const stdout = await run(["auth", "status", "--json", GT_AUTH_STATUS_FIELDS], {
          cwd: input.cwd,
        });
        const matched = await resolveGtHostForHost({
          host,
          authStatusStdout: stdout,
          getSshHost: async (instanceUrl) => {
            const sshResult = await runRaw(["config", "get", "ssh_host", "--host", instanceUrl], {
              cwd: input.cwd,
            });
            return sshResult.stdout.trim() || null;
          },
        });
        return matched !== null;
      } catch {
        return false;
      }
    },

    async getReferenceRepository(input): Promise<string | null> {
      const remoteUrl = await resolveForgeRemoteUrlOrLoad({
        cwd: input.cwd,
        remoteUrl: input.remoteUrl,
        loadRemoteUrl: resolveRemoteUrl,
      });
      const location = remoteUrl ? parseGitRemoteLocation(remoteUrl) : null;
      const repo = location ? parseGitHubRemoteIdentity(location.path) : null;
      if (!repo) {
        return null;
      }
      const targetHost = await resolveTargetHost(input.cwd, remoteUrl);
      const repository = await readRepository(input.cwd, repositoryApiPath(repo), targetHost);
      return repository.parent?.full_name ?? null;
    },

    getCurrentPullRequestStatus(input): Promise<CurrentPullRequestStatus | null> {
      return loadCurrentPullRequestStatus(input);
    },

    async getPullRequest(input: GetPullRequestOptions): Promise<PullRequestSummary> {
      const repoSlug = await resolveCurrentRepoSlug(input.cwd);
      const targetHost = await resolveTargetHost(input.cwd);
      const effectiveHost = repoSlug ? assertHostForExplicitRepo(targetHost, repoSlug) : targetHost;
      const view = await runJson(
        [
          "pr",
          "view",
          String(input.number),
          "--json",
          GT_PR_VIEW_FIELDS,
          ...hostArgs(effectiveHost),
          ...repoArgs(repoSlug),
        ],
        { cwd: input.cwd },
        GtPrViewSchema,
      );
      return viewToPullRequestSummary(view);
    },

    async getPullRequestHeadRef(input: GetPullRequestOptions): Promise<string> {
      const summary = await this.getPullRequest(input);
      return summary.headRefName;
    },

    defaultCheckoutRefs({ changeRequestNumber }) {
      return buildPullHeadCheckoutRefs(changeRequestNumber);
    },

    buildPrLocalBranchName({ headRef, checkoutTarget }) {
      return buildForkLocalBranchName({ headRef, ...checkoutTarget });
    },

    async getPullRequestCheckoutTarget(
      input: GetPullRequestOptions,
    ): Promise<PullRequestCheckoutTarget> {
      const summary = await this.getPullRequest(input);
      const targetHost = await resolveTargetHost(input.cwd);
      const fork = await resolveForkCheckoutFacts(input.cwd, summary, targetHost);
      const [originPullRef, upstreamPullRef] = buildPullHeadCheckoutRefs(summary.number);
      const checkoutRefs = [originPullRef];
      // for a fork PR a branch with that name on origin belongs to the base repo
      const headBranchOnOrigin =
        !fork.isCrossRepository && fork.headRefKind === "branch" && Boolean(summary.headRefName);
      if (headBranchOnOrigin) {
        checkoutRefs.push({ remoteName: "origin", remoteRef: `refs/heads/${summary.headRefName}` });
      }
      // upstream can hold a different PR with the same number, so it goes last
      checkoutRefs.push(upstreamPullRef);
      return {
        number: summary.number,
        baseRefName: summary.baseRefName,
        headRefName: summary.headRefName,
        checkoutRefs,
        headOwnerLogin: fork.headOwnerLogin,
        headRepositorySshUrl: fork.headRepositorySshUrl,
        headRepositoryUrl: fork.headRepositoryUrl,
        isCrossRepository: fork.isCrossRepository,
        headRefKind: fork.headRefKind,
        headTrust: fork.headTrust,
      };
    },

    listPullRequests(input: ListPullRequestsOptions): Promise<PullRequestSummary[]> {
      return listPullRequestItems({
        cwd: input.cwd,
        state: "open",
        query: input.query,
        limit: input.limit,
      }).then((items) => items.map(toPullRequestSummary));
    },

    listIssues(input: ListIssuesOptions): Promise<IssueSummary[]> {
      return runIssueList(input);
    },

    async createPullRequest(input: CreatePullRequestOptions): Promise<PullRequestCreateResult> {
      const repoSlug = await resolveCurrentRepoSlug(input.cwd);
      const targetHost = await resolveTargetHost(input.cwd);
      const effectiveHost = repoSlug ? assertHostForExplicitRepo(targetHost, repoSlug) : targetHost;
      const args = [
        "pr",
        "create",
        "--no-input",
        "--title",
        input.title,
        "--body",
        input.body ?? "",
        "--head",
        input.head,
        "--base",
        input.base,
        ...hostArgs(effectiveHost),
        ...repoArgs(repoSlug),
        "--json",
        "number,url",
      ];
      const created = await runJson(args, { cwd: input.cwd }, GtPrCreateResultSchema);
      return { url: created.url, number: created.number };
    },

    async mergePullRequest(input: MergePullRequestOptions): Promise<PullRequestMergeResult> {
      assertGiteaDirectMergeReady(input);
      const repoSlug = await resolveCurrentRepoSlug(input.cwd);
      const targetHost = await resolveTargetHost(input.cwd);
      const effectiveHost = repoSlug ? assertHostForExplicitRepo(targetHost, repoSlug) : targetHost;
      const args = [
        "pr",
        "merge",
        String(input.prNumber),
        "--method",
        input.mergeMethod,
        "--yes",
        "--no-input",
        ...hostArgs(effectiveHost),
        ...repoArgs(repoSlug),
      ];
      await run(args, { cwd: input.cwd });
      return { success: true };
    },

    async getPullRequestTimeline(
      input: GetPullRequestTimelineOptions,
    ): Promise<PullRequestTimeline> {
      const identity = {
        prNumber: input.prNumber,
        repoOwner: input.repoOwner,
        repoName: input.repoName,
      };
      const repoSlug =
        input.repoOwner && input.repoName
          ? `${input.repoOwner}/${input.repoName}`
          : await resolveCurrentRepoSlug(input.cwd);
      try {
        const targetHost = await resolveTargetHost(input.cwd);
        const pr = await runJson(
          [
            "pr",
            "view",
            String(input.prNumber),
            "--json",
            GT_PR_VIEW_FIELDS,
            ...(targetHost ? [...hostArgs(targetHost), ...repoArgs(repoSlug)] : []),
          ],
          { cwd: input.cwd },
          GtPrViewSchema,
        );
        const effectiveTargetHost = targetHost ?? deriveInstanceBaseUrlFromPrUrl(pr.url);
        const [commentsResult, reviewsResult] = await Promise.allSettled([
          listTimelineBucketPages(
            input,
            `issues/${input.prNumber}/comments`,
            GiteaIssueCommentSchema,
            effectiveTargetHost,
          ),
          listTimelineBucketPages(
            input,
            `pulls/${input.prNumber}/reviews`,
            GiteaReviewSchema,
            effectiveTargetHost,
          ),
        ]);
        if (commentsResult.status === "rejected" && reviewsResult.status === "rejected") {
          return {
            ...identity,
            items: [],
            truncated: false,
            error: mapGiteaTimelineError(commentsResult.reason),
          };
        }
        const commentsBucket =
          commentsResult.status === "fulfilled"
            ? commentsResult.value
            : { items: [], truncated: false };
        const reviewsBucket =
          reviewsResult.status === "fulfilled"
            ? reviewsResult.value
            : { items: [], truncated: false };
        const comments = commentsBucket.items;
        const reviews = reviewsBucket.items;
        const reviewsWithComments = reviews.filter((review) => review.comments_count > 0);
        const reviewCommentResults = await Promise.allSettled(
          reviewsWithComments.map((review) =>
            reviewCommentsLimit(() =>
              listPullRequestReviewComments({
                cwd: input.cwd,
                repoOwner: input.repoOwner,
                repoName: input.repoName,
                prNumber: input.prNumber,
                reviewId: review.id,
                targetHost: effectiveTargetHost,
              }),
            ),
          ),
        );
        const reviewCommentGroups = reviewCommentResults.flatMap((result, index) =>
          result.status === "fulfilled"
            ? [
                {
                  reviewId: reviewsWithComments[index].id,
                  comments: result.value.items,
                  truncated: result.value.truncated,
                },
              ]
            : [],
        );
        const reviewComments = reviewCommentGroups.flatMap((group) => group.comments);
        const items = [
          ...comments.map((comment) => toGiteaTimelineComment(comment, pr)),
          ...reviews.map(toGiteaTimelineReview),
          ...reviewComments.map(toGiteaTimelineReviewComment),
        ]
          .filter((item): item is PullRequestTimelineItem => item !== null)
          .sort(compareTimelineItems);
        const truncated =
          commentsBucket.truncated ||
          reviewsBucket.truncated ||
          reviewCommentGroups.some((group) => group.truncated);
        return {
          ...identity,
          items,
          truncated,
          error: null,
        };
      } catch (error) {
        return { ...identity, items: [], truncated: false, error: mapGiteaTimelineError(error) };
      }
    },

    async getCheckDetails(input: GetCheckDetailsOptions): Promise<CheckDetails> {
      if (!input.repoOwner || !input.repoName) {
        throw new Error("Gitea getCheckDetails requires repoOwner and repoName");
      }
      if (input.checkRunId === undefined && input.workflowRunId === undefined) {
        throw new Error("Gitea getCheckDetails requires a checkRunId or workflowRunId");
      }
      const targetHost = await resolveTargetHost(input.cwd);
      const resolved =
        input.changeRequestNumber !== undefined
          ? await resolvePullRequestHeadShaByNumber(
              input.cwd,
              input.changeRequestNumber,
              targetHost,
            )
          : await resolveCurrentPullRequestHeadSha(input.cwd, targetHost);
      const combined = await loadCombinedCommitStatusBestEffort({
        cwd: input.cwd,
        repoOwner: input.repoOwner,
        repoName: input.repoName,
        sha: resolved.sha,
        targetHost: resolved.targetHost,
      });
      const status = combined.statuses.find((entry) => entry.id === input.checkRunId);
      if (status) {
        return toGiteaCheckDetails(status);
      }
      const tasks = await loadActionTasksBestEffort({
        cwd: input.cwd,
        repoOwner: input.repoOwner,
        repoName: input.repoName,
        sha: resolved.sha,
        targetHost: resolved.targetHost,
      });
      const workflowRunId = input.workflowRunId ?? input.checkRunId;
      const task = tasks.find((entry) => entry.id === workflowRunId);
      if (!task) {
        throw new Error(`Gitea check ${workflowRunId} was not found`);
      }
      return toGiteaActionTaskDetails(task);
    },

    async searchIssuesAndPrs(input: SearchIssuesAndPrsOptions): Promise<SearchResult> {
      if (input.force && !input.reason) {
        throw new Error("ForgeService forced read requires a reason");
      }

      const kinds = normalizeForgeSearchKinds(input.kinds);
      const shouldFetchIssues = kinds.includes("issue");
      const shouldFetchMergeRequests = kinds.includes("change_request");
      const [issuesResult, mergeRequestsResult] = await Promise.allSettled([
        shouldFetchIssues
          ? runIssueList({ cwd: input.cwd, query: input.query, limit: input.limit })
          : Promise.resolve(null),
        shouldFetchMergeRequests
          ? listPullRequestItems({
              cwd: input.cwd,
              state: "open",
              query: input.query,
              limit: input.limit,
            }).then((items) => items.map(toPullRequestSummary))
          : Promise.resolve(null),
      ]);

      const requestedResults = [
        shouldFetchIssues ? issuesResult : null,
        shouldFetchMergeRequests ? mergeRequestsResult : null,
      ].filter((result) => result !== null);
      const unavailableAuthState = getGtUnavailableSearchAuthState(requestedResults);
      if (unavailableAuthState) {
        return createUnavailableSearchResult(unavailableAuthState);
      }
      throwFirstNonGtAuthSearchRejection(requestedResults);

      const items: SearchResult["items"] = [];
      if (shouldFetchIssues && issuesResult.status === "fulfilled") {
        for (const issue of issuesResult.value ?? []) {
          items.push({
            kind: "issue",
            number: issue.number,
            title: issue.title,
            url: issue.url,
            state: issue.state,
            body: issue.body,
            labels: issue.labels,
            ...(issue.projectPath ? { projectPath: issue.projectPath } : {}),
            baseRefName: null,
            headRefName: null,
            updatedAt: issue.updatedAt,
          });
        }
      }
      if (shouldFetchMergeRequests && mergeRequestsResult.status === "fulfilled") {
        for (const pullRequest of mergeRequestsResult.value ?? []) {
          items.push({
            kind: "change_request",
            number: pullRequest.number,
            title: pullRequest.title,
            url: pullRequest.url,
            state: pullRequest.state,
            body: pullRequest.body,
            labels: pullRequest.labels,
            ...(pullRequest.projectPath ? { projectPath: pullRequest.projectPath } : {}),
            baseRefName: pullRequest.baseRefName,
            headRefName: pullRequest.headRefName,
            updatedAt: pullRequest.updatedAt,
          });
        }
      }
      items.sort(
        (left, right) => parseOptionalTime(right.updatedAt) - parseOptionalTime(left.updatedAt),
      );

      return {
        items,
        featuresEnabled: true,
        authState: "authenticated",
        githubFeaturesEnabled: true,
      };
    },

    enablePullRequestAutoMerge(_input: EnablePullRequestAutoMergeOptions): never {
      return notSupported("enablePullRequestAutoMerge");
    },

    disablePullRequestAutoMerge(_input: DisablePullRequestAutoMergeOptions): never {
      return notSupported("disablePullRequestAutoMerge");
    },

    changeRequests,

    invalidate(input: { cwd: string }): void {
      cacheGeneration += 1;
      const prefix = `${input.cwd}:`;
      for (const key of currentPrHeadShaCache.keys()) {
        if (key.startsWith(prefix)) {
          currentPrHeadShaCache.delete(key);
        }
      }
      for (const key of resolvedHostCache.keys()) {
        if (key.startsWith(prefix)) {
          resolvedHostCache.delete(key);
        }
      }
      for (const key of inFlightResolvedHosts.keys()) {
        if (key.startsWith(prefix)) {
          inFlightResolvedHosts.delete(key);
        }
      }
    },

    dispose(): void {
      changeRequests.dispose();
    },
  };
}
