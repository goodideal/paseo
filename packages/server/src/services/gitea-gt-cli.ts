import { z } from "zod";
import { normalizeHost } from "@getpaseo/protocol/git-remote";
import { parseCliHttpResponse } from "./change-request-poller.js";
import { bufferOrStringToString } from "./forge-cli-command.js";
import { extractCandidateHost, normalizeIpv6Literal, unwrapIpv6Brackets } from "./gitea-checks.js";

export const GT_BASE_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GITEA_CLI_NO_UPDATE_NOTIFIER: "1",
} as const;

export const GT_AUTH_STATUS_FIELDS = "active,credential_available,host,user,error";

export const GT_PR_LIST_FIELDS =
  "number,state,merged,draft,mergeable,base,head,head_repo,head_remote_deleted,head_sha,url,title,body,labels,updated_at,created_at,comments,author";

export const GT_PR_VIEW_FIELDS =
  "number,state,merged,draft,mergeable,base,head,head_repo,head_remote_deleted,head_sha,url,title,body,labels,updated_at";

export const GT_ISSUE_LIST_FIELDS =
  "number,state,url,title,body,labels,updated_at,created_at,comments,author";

const GT_SENSITIVE_FLAGS = new Set(["--title", "--body", "--description"]);
const GT_REDACTED_VALUE = "<redacted>";

export const GtAuthStatusEntrySchema = z
  .object({
    active: z.boolean().optional(),
    credential_available: z.boolean().optional(),
    host: z.string().optional(),
    user: z.string().optional(),
    error: z.string().nullable().optional(),
  })
  .passthrough();

export const GtLabelSchema = z.union([z.string(), z.object({ name: z.string() }).passthrough()]);

export const GtPrListItemSchema = z
  .object({
    number: z.number(),
    state: z.string(),
    merged: z.boolean().optional(),
    draft: z.boolean().optional(),
    mergeable: z.boolean().nullable().optional(),
    base: z.string().optional(),
    head: z.string().optional(),
    head_repo: z.string().optional(),
    head_remote_deleted: z.boolean().optional(),
    head_sha: z.string().optional(),
    url: z.string(),
    title: z.string(),
    body: z.string().nullable().optional(),
    labels: z.array(GtLabelSchema).optional(),
    updated_at: z.string().nullable().optional(),
    created_at: z.string().nullable().optional(),
  })
  .passthrough();

export const GtPrViewSchema = z
  .object({
    number: z.number(),
    state: z.string().optional().default("open"),
    merged: z.boolean().optional(),
    draft: z.boolean().optional(),
    mergeable: z.boolean().nullable().optional(),
    base: z.string().optional(),
    head: z.string().optional(),
    head_repo: z.string().optional(),
    head_remote_deleted: z.boolean().optional(),
    head_sha: z.string().optional(),
    url: z.string(),
    title: z.string().optional().default(""),
    body: z.string().nullable().optional(),
    labels: z.array(GtLabelSchema).optional(),
    updated_at: z.string().nullable().optional(),
  })
  .passthrough();

export const GtIssueListItemSchema = z
  .object({
    number: z.number(),
    state: z.string(),
    url: z.string(),
    title: z.string(),
    body: z.string().nullable().optional(),
    labels: z.array(GtLabelSchema).optional(),
    updated_at: z.string().nullable().optional(),
  })
  .passthrough();

export const GtPrCreateResultSchema = z
  .object({
    number: z.number(),
    url: z.string().min(1),
  })
  .passthrough();

export type GtAuthStatusEntry = z.infer<typeof GtAuthStatusEntrySchema>;
export type GtLabel = z.infer<typeof GtLabelSchema>;
export type GtPrListItem = z.infer<typeof GtPrListItemSchema>;
export type GtPrView = z.infer<typeof GtPrViewSchema>;
export type GtIssueListItem = z.infer<typeof GtIssueListItemSchema>;
export type GtPrCreateResult = z.infer<typeof GtPrCreateResultSchema>;

/**
 * Build the child env overlay for `gt`.
 *
 * `gt` rejects a bare `GITEA_TOKEN` (without `GITEA_CLI_HOST`, `GITEA_INSTANCE_URL`,
 * or `GITEA_SERVER_URL`) with exit code 4, blocking keyring-stored accounts. Setting
 * `GITEA_TOKEN: undefined` instructs `buildExternalProcessEnv` to delete it for the
 * child process while preserving valid token+host pairs for CI/Docker environments.
 */
export function buildGtEnvOverlay(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  callOverlay?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const overlay: Record<string, string | undefined> = {
    ...GT_BASE_ENV,
    ...callOverlay,
  };
  const merged: Record<string, string | undefined> = {
    ...baseEnv,
    ...overlay,
  };
  const hasToken = Boolean(merged.GITEA_TOKEN?.trim());
  const hasTokenHost = Boolean(
    merged.GITEA_CLI_HOST?.trim() ||
    merged.GITEA_INSTANCE_URL?.trim() ||
    merged.GITEA_SERVER_URL?.trim(),
  );
  if (hasToken && !hasTokenHost) {
    overlay.GITEA_TOKEN = undefined;
  }
  return overlay;
}

export function normalizeGtLabelNames(labels: readonly GtLabel[] | undefined): string[] {
  if (!labels) {
    return [];
  }
  return labels.map((label) => (typeof label === "string" ? label : label.name));
}

export function normalizeInstanceBaseUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function parseGtAuthStatus(stdout: string): GtAuthStatusEntry[] {
  try {
    const parsed = z.array(GtAuthStatusEntrySchema).safeParse(JSON.parse(stdout));
    if (!parsed.success) {
      return [];
    }
    const valid = parsed.data.filter(
      (entry) => entry.credential_available === true && Boolean(entry.host?.trim()),
    );
    return [
      ...valid.filter((entry) => entry.active !== false),
      ...valid.filter((entry) => entry.active === false),
    ];
  } catch {
    return [];
  }
}

export function findGtHostForBaseUrl(stdout: string, baseUrl: string): string | null {
  const target = normalizeInstanceBaseUrl(baseUrl);
  if (!target) {
    return null;
  }
  for (const entry of parseGtAuthStatus(stdout)) {
    const instanceUrl = entry.host ? normalizeInstanceBaseUrl(entry.host) : null;
    if (instanceUrl === target) {
      return instanceUrl;
    }
  }
  return null;
}

function matchesNormalizedHost(candidate: string | undefined, targetHost: string): boolean {
  if (!candidate) {
    return false;
  }
  const extracted = extractCandidateHost(candidate);
  if (extracted && normalizeIpv6Literal(unwrapIpv6Brackets(extracted)) === targetHost) {
    return true;
  }
  const normalized = normalizeHost(candidate);
  if (normalized.startsWith("[")) {
    const closing = normalized.indexOf("]");
    if (closing !== -1) {
      return normalizeIpv6Literal(normalized.slice(1, closing)) === targetHost;
    }
  }
  return normalizeIpv6Literal(unwrapIpv6Brackets(normalized)) === targetHost;
}

export function findGtHostForHost(
  stdout: string,
  host: string,
  sshHostsByInstance?: ReadonlyMap<string, string>,
): string | null {
  const targetHost = normalizeIpv6Literal(unwrapIpv6Brackets(normalizeHost(host)));
  if (!targetHost) {
    return null;
  }
  for (const entry of parseGtAuthStatus(stdout)) {
    const instanceUrl = entry.host ? normalizeInstanceBaseUrl(entry.host) : null;
    if (!instanceUrl) {
      continue;
    }
    try {
      const hostname = new URL(instanceUrl).hostname;
      if (matchesNormalizedHost(hostname, targetHost)) {
        return instanceUrl;
      }
    } catch {
      continue;
    }
    const sshHost = sshHostsByInstance?.get(instanceUrl);
    if (sshHost && matchesNormalizedHost(sshHost, targetHost)) {
      return instanceUrl;
    }
  }
  return null;
}

export async function resolveGtHostForHost(params: {
  host: string;
  authStatusStdout: string;
  getSshHost: (instanceUrl: string) => Promise<string | null>;
}): Promise<string | null> {
  const direct = findGtHostForHost(params.authStatusStdout, params.host);
  if (direct) {
    return direct;
  }
  const seenInstances = new Set<string>();
  const instances: string[] = [];
  for (const entry of parseGtAuthStatus(params.authStatusStdout)) {
    const instanceUrl = entry.host ? normalizeInstanceBaseUrl(entry.host) : null;
    if (!instanceUrl || seenInstances.has(instanceUrl)) {
      continue;
    }
    seenInstances.add(instanceUrl);
    instances.push(instanceUrl);
  }
  if (instances.length === 0) {
    return null;
  }
  const targetHost = normalizeIpv6Literal(unwrapIpv6Brackets(normalizeHost(params.host)));
  for (const instanceUrl of instances) {
    const sshHost = await params.getSshHost(instanceUrl).catch(() => null);
    if (sshHost && matchesNormalizedHost(sshHost, targetHost)) {
      return instanceUrl;
    }
  }
  return null;
}

export function parseGtHttpStreams(
  stdout: string,
  stderr: string,
): {
  status: number | null;
  headers: Map<string, string>;
  body: string;
} {
  const fromStdout = parseCliHttpResponse(stdout);
  if (fromStdout.status !== null) {
    return fromStdout;
  }
  // Proxy startup diagnostics can precede gt's HTTP headers on stderr.
  const statusLine = stderr.search(/^HTTP\/\d(?:\.\d)?[ \t]+\d{3}\b/m);
  const fromStderr = parseCliHttpResponse(statusLine === -1 ? stderr : stderr.slice(statusLine));
  if (fromStderr.status !== null) {
    return { status: fromStderr.status, headers: fromStderr.headers, body: stdout.trim() };
  }
  return { status: null, headers: new Map(), body: stdout.trim() };
}

export function extractHttpResponseFromError(error: unknown): {
  status: number | null;
  headers: Map<string, string>;
  body: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
} {
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    stdout = bufferOrStringToString(record.stdout);
    stderr = bufferOrStringToString(record.stderr);
    if (typeof record.exitCode === "number") {
      exitCode = record.exitCode;
    } else if (typeof record.code === "number") {
      exitCode = record.code;
    }
  }
  const parsed = parseGtHttpStreams(stdout, stderr);
  return {
    ...parsed,
    exitCode,
    stdout,
    stderr,
  };
}

export function isGtAuthFailureText(text: string): boolean {
  const parsedStatus = parseGtHttpStreams("", text).status;
  if (parsedStatus !== null) {
    return parsedStatus === 401;
  }
  return (
    /\b(?:http(?:\/\d(?:\.\d)?)?\s+401|401\s+unauthorized|unauthorized|not logged in|authentication failed|authentication rejected|no token|invalid token|no logins?|no account for|credential unavailable|GITEA_TOKEN was rejected|GITEA_TOKEN requires)\b/i.test(
      text,
    ) || /\blacks\b.*\bscope\b/i.test(text)
  );
}

export function isGtAuthExitCode(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const record = error as Record<string, unknown>;
  return record.code === 4 || record.exitCode === 4;
}

/**
 * Redact the values of sensitive flags in a gt argv so a command failure that
 * surfaces to the remote/mobile client never echoes a PR title or body.
 */
export function redactGtArgs(args: string[]): string[] {
  return args.map((arg, index) =>
    index > 0 && GT_SENSITIVE_FLAGS.has(args[index - 1]) ? GT_REDACTED_VALUE : arg,
  );
}
