import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";

import type { PullRequestCommandStatus, PullRequestTimelineItem } from "./forge-service.js";
import {
  type CreateGiteaServiceOptions,
  createGiteaService,
  detectGiteaFamilySoftware,
  extractCandidateHost,
  findGtHostForHost,
  GtAuthenticationError,
  GtCliMissingError,
  GtCommandError,
  type GtCommandResult,
  type GtCommandRunner,
  probeGiteaHost,
} from "./gitea-service.js";
import { isPlatform } from "../test-utils/platform.js";

type Responder = (args: string[]) => GtCommandResult | Promise<GtCommandResult>;

function ok(stdout: string): GtCommandResult {
  return { stdout, stderr: "" };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeService(responder: Responder, overrides: Partial<CreateGiteaServiceOptions> = {}) {
  const calls: string[][] = [];
  const runner: GtCommandRunner = async (args) => {
    calls.push(args);
    return responder(args);
  };
  const service = createGiteaService({
    runner,
    resolveGtPath: async () => "/usr/bin/gt",
    resolveRemoteUrl: async () => "https://gitea.com/example-user/sample-repo.git",
    ...overrides,
  });
  return { service, calls };
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function locatedCommentThreadId(
  item: PullRequestTimelineItem,
): [string, string | undefined] | null {
  if (item.kind !== "comment" || !item.location) {
    return null;
  }
  return [item.id, item.location.threadId];
}

// `gt pr list --json` shape: native types with `head_repo` and `head_remote_deleted`.
const OPEN_PR = {
  number: 5,
  state: "open",
  merged: false,
  draft: false,
  author: "example-user",
  url: "https://gitea.com/example-user/sample-repo/pulls/5",
  title: "Add sample feature",
  body: "Implements the sample feature",
  mergeable: true,
  base: "main",
  head: "feat/sample-change",
  head_repo: "example-user/sample-repo",
  head_remote_deleted: false,
  created_at: "2026-06-26T09:00:00Z",
  updated_at: "2026-06-26T10:00:00Z",
  labels: [{ name: "enhancement" }, { name: "review" }],
  comments: 2,
};

const CONFLICTING_PR = {
  ...OPEN_PR,
  number: 6,
  url: "https://gitea.com/example-user/sample-repo/pulls/6",
  head: "feat/conflict",
  mergeable: false,
};

function currentPullRequestApi(input: {
  number: number;
  state: "open" | "closed";
  headRef: string;
  headSha: string;
  merged?: boolean;
}) {
  return {
    number: input.number,
    html_url: `https://gitea.com/example-user/sample-repo/pulls/${input.number}`,
    title: "Historical pull request",
    body: "",
    state: input.state,
    merged: input.merged ?? false,
    mergeable: true,
    updated_at: "2026-06-26T10:00:00Z",
    labels: [],
    head: {
      ref: input.headRef,
      sha: input.headSha,
      repo: { id: 1, owner: { login: "example-user" } },
    },
    base: {
      ref: "main",
      repo: { id: 1, owner: { login: "example-user" } },
    },
  };
}

const STATUS_PR_VIEW = {
  id: 161482,
  number: 5,
  title: "Add sample feature",
  state: "open",
  created_at: "2026-06-28T16:25:00Z",
  updated_at: "2026-06-28T16:25:04Z",
  labels: [],
  author: "example-user",
  body: "Implements the sample feature",
  assignees: [],
  url: "https://gitea.com/example-user/sample-repo/pulls/5",
  base: "main",
  head: "feat/sample-change",
  head_repo: "example-user/sample-repo",
  head_remote_deleted: false,
  head_sha: "3333333333333333333333333333333333333333",
  mergeable: true,
  merged: false,
  draft: false,
};

const STATUS_CREATOR = {
  id: 213843,
  login: "example-user",
  login_name: "",
  source_id: 0,
  full_name: "",
  email: "1+example-user@noreply.gitea.com",
  avatar_url:
    "https://gitea.com/avatars/0000000000000000000000000000000000000000000000000000000000000000",
  html_url: "https://gitea.com/example-user",
  language: "",
  is_admin: false,
  last_login: "0001-01-01T00:00:00Z",
  created: "2026-06-27T18:29:03Z",
  restricted: false,
  active: false,
  prohibit_login: false,
  location: "",
  website: "",
  description: "",
  visibility: "public",
  followers_count: 0,
  following_count: 0,
  starred_repos_count: 0,
  username: "example-user",
};

const SAMPLE_STATUS_REPO = "sample-repo";

const SAMPLE_COMBINED_STATUS = {
  state: "pending",
  sha: "3333333333333333333333333333333333333333",
  total_count: 2,
  statuses: [
    {
      id: 1,
      status: "success",
      target_url: "https://example.invalid/ci/test",
      description: "Tests passed",
      url: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}/statuses/3333333333333333333333333333333333333333`,
      context: "ci/test",
      creator: STATUS_CREATOR,
      created_at: "2026-06-28T16:25:03Z",
      updated_at: "2026-06-28T16:25:03Z",
    },
    {
      id: 2,
      status: "pending",
      target_url: "https://example.invalid/ci/lint",
      description: "Lint running",
      url: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}/statuses/3333333333333333333333333333333333333333`,
      context: "ci/lint",
      creator: STATUS_CREATOR,
      created_at: "2026-06-28T16:25:04Z",
      updated_at: "2026-06-28T16:25:04Z",
    },
  ],
  repository: {
    id: 135972,
    owner: STATUS_CREATOR,
    name: SAMPLE_STATUS_REPO,
    full_name: `example-user/${SAMPLE_STATUS_REPO}`,
    description: "",
    empty: false,
    private: true,
    fork: false,
    template: false,
    mirror: false,
    size: 27,
    language: "",
    languages_url: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}/languages`,
    html_url: `https://gitea.com/example-user/${SAMPLE_STATUS_REPO}`,
    url: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}`,
    ssh_url: `git@gitea.com:example-user/${SAMPLE_STATUS_REPO}.git`,
    clone_url: `https://gitea.com/example-user/${SAMPLE_STATUS_REPO}.git`,
    default_branch: "main",
    has_actions: true,
    permissions: { admin: true, push: true, pull: true },
    object_format_name: "sha1",
  },
  commit_url: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}/commits/3333333333333333333333333333333333333333`,
  url: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}/commits/3333333333333333333333333333333333333333/status`,
};

const SAMPLE_COMMIT_STATUSES = [
  SAMPLE_COMBINED_STATUS.statuses[1],
  SAMPLE_COMBINED_STATUS.statuses[0],
];

const SAMPLE_ACTIONS_TASKS = {
  workflow_runs: [
    {
      id: 6979709,
      name: "verify",
      head_branch: "main",
      head_sha: "2222222222222222222222222222222222222222",
      run_number: 3,
      event: "push",
      display_title: "chore: add MIT license",
      status: "success",
      workflow_id: "ci.yml",
      url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
      created_at: "2026-06-28T18:48:20+02:00",
      updated_at: "2026-06-28T18:48:38+02:00",
      run_started_at: "2026-06-28T18:48:20+02:00",
    },
    {
      id: 6979634,
      name: "verify",
      head_branch: "main",
      head_sha: "4444444444444444444444444444444444444444",
      run_number: 2,
      event: "push",
      display_title: "ci: trigger run",
      status: "success",
      workflow_id: "ci.yml",
      url: "https://codeberg.org/example-user/sample-repo/actions/runs/2",
      created_at: "2026-06-28T18:43:50+02:00",
      updated_at: "2026-06-28T18:44:06+02:00",
      run_started_at: "2026-06-28T18:43:50+02:00",
    },
  ],
  total_count: 2,
};

const OPEN_ISSUE = {
  number: 3,
  state: "open",
  author: "example-user",
  url: "https://gitea.com/example-user/sample-repo/issues/3",
  title: "Login button misaligned",
  body: "On mobile the button overflows",
  labels: [{ name: "bug" }],
  comments: 1,
  created_at: "2026-06-24T08:00:00Z",
  updated_at: "2026-06-24T09:00:00Z",
};

const TIMELINE_USER = {
  id: 213843,
  login: "example-user",
  login_name: "",
  source_id: 0,
  full_name: "",
  email: "1+example-user@noreply.gitea.com",
  avatar_url:
    "https://gitea.com/avatars/0000000000000000000000000000000000000000000000000000000000000000",
  html_url: "https://gitea.com/example-user",
  language: "",
  is_admin: false,
  last_login: "0001-01-01T00:00:00Z",
  created: "2026-06-27T18:29:03Z",
  restricted: false,
  active: false,
  prohibit_login: false,
  location: "",
  website: "",
  description: "",
  visibility: "public",
  followers_count: 0,
  following_count: 0,
  starred_repos_count: 0,
  username: "example-user",
};

// Shape of a `gt pr view 1 --json ...` response.
const TIMELINE_PR_VIEW = {
  id: 161481,
  number: 1,
  title: "Timeline fixture PR",
  state: "open",
  created_at: "2026-06-28T16:15:10Z",
  updated_at: "2026-06-28T16:16:18Z",
  labels: [],
  author: "example-user",
  body: "Sample pull request body.",
  assignees: [],
  url: "https://gitea.com/example-user/sample-repo/pulls/1",
  base: "main",
  head: "timeline-fixture",
  head_repo: "example-user/sample-repo",
  head_remote_deleted: false,
  head_sha: "5555555555555555555555555555555555555555",
  mergeable: true,
  merged: false,
  draft: false,
};

// `gt api repos/:owner/:repo/issues/:index/comments` shape.
const TIMELINE_ISSUE_COMMENTS = [
  {
    id: 1001,
    html_url: "https://gitea.com/example-user/sample-repo/pulls/1#issuecomment-1001",
    pull_request_url: "https://gitea.com/example-user/sample-repo/pulls/1",
    issue_url: "",
    user: TIMELINE_USER,
    original_author: "",
    original_author_id: 0,
    body: "Timeline fixture issue comment from gt api.",
    assets: [],
    created_at: "2026-06-28T16:15:18Z",
    updated_at: "2026-06-28T16:15:18Z",
  },
];

function makeTimelineIssueComments(count: number, startId = 4000) {
  return Array.from({ length: count }, (_, index) => ({
    ...TIMELINE_ISSUE_COMMENTS[0],
    id: startId + index,
    html_url: `https://gitea.com/example-user/sample-repo/pulls/1#issuecomment-${startId + index}`,
    body: `comment ${index}`,
  }));
}

// `gt api repos/:owner/:repo/pulls/:index/reviews` shape.
const TIMELINE_REVIEWS = [
  {
    id: 2001,
    user: { ...TIMELINE_USER, email: "dev@example.com", language: "en-US", active: true },
    team: null,
    state: "COMMENT",
    body: "Timeline fixture general review comment.",
    commit_id: "5555555555555555555555555555555555555555",
    stale: false,
    official: false,
    dismissed: false,
    comments_count: 0,
    submitted_at: "2026-06-28T16:15:28Z",
    updated_at: "2026-06-28T16:15:28Z",
    html_url: "https://gitea.com/example-user/sample-repo/pulls/1#issuecomment-1002",
    pull_request_url: "https://gitea.com/example-user/sample-repo/pulls/1",
  },
  {
    id: 2002,
    user: { ...TIMELINE_USER, email: "dev@example.com", language: "en-US", active: true },
    team: null,
    state: "COMMENT",
    body: "Timeline fixture inline review.",
    commit_id: "5555555555555555555555555555555555555555",
    stale: false,
    official: false,
    dismissed: false,
    comments_count: 1,
    submitted_at: "2026-06-28T16:16:18Z",
    updated_at: "2026-06-28T16:16:18Z",
    html_url: "https://gitea.com/example-user/sample-repo/pulls/1#issuecomment-1004",
    pull_request_url: "https://gitea.com/example-user/sample-repo/pulls/1",
  },
];

// `gt api repos/:owner/:repo/pulls/:index/reviews/:reviewId/comments` shape.
const TIMELINE_REVIEW_COMMENTS = [
  {
    id: 1003,
    body: "Timeline fixture inline review comment.",
    user: { ...TIMELINE_USER, email: "dev@example.com", language: "en-US", active: true },
    resolver: null,
    pull_request_review_id: 2002,
    created_at: "2026-06-28T16:16:18Z",
    updated_at: "2026-06-28T16:16:18Z",
    path: "README.md",
    commit_id: "5555555555555555555555555555555555555555",
    original_commit_id: "",
    diff_hunk:
      "@@ -2,2 +2,3 @@\n-Sample timeline fixture\n\\ No newline at end of file\n+Sample timeline fixture.\n+",
    position: 4,
    original_position: 0,
    html_url: "https://gitea.com/example-user/sample-repo/pulls/1#issuecomment-1003",
    pull_request_url: "https://gitea.com/example-user/sample-repo/pulls/1",
  },
];

const AUTH_STATUS = [
  { active: true, credential_available: true, host: "https://gitea.com", user: "example-user" },
];

function giteaMergeStatus(
  overrides: Partial<PullRequestCommandStatus> = {},
): PullRequestCommandStatus {
  return {
    forgeSpecific: { forge: "gitea", mergeable: true, hasMerged: false, ciStatus: "success" },
    ...overrides,
  };
}

describe("createGiteaService getReferenceRepository", () => {
  it("names the repository a fork was forked from, asking about the origin repository explicitly", async () => {
    const { service, calls } = makeService(() =>
      ok(
        JSON.stringify({
          full_name: "example-user/sample-repo",
          fork: true,
          parent: { full_name: "upstream-org/sample-repo" },
        }),
      ),
    );

    await expect(service.getReferenceRepository?.({ cwd: "/repo" })).resolves.toBe(
      "upstream-org/sample-repo",
    );
    expect(calls).toEqual([
      ["api", "--host", "https://gitea.com", "repos/example-user/sample-repo"],
    ]);
  });

  it("rejects when gt api answers with an unexpected error payload", async () => {
    const { service } = makeService(() =>
      ok(JSON.stringify({ message: "user does not exist [uid: 0, name: ]" })),
    );

    await expect(service.getReferenceRepository?.({ cwd: "/repo" })).rejects.toThrow();
  });

  it("is null for a repository that is not a fork", async () => {
    const { service } = makeService(() =>
      ok(JSON.stringify({ full_name: "example-user/sample-repo", fork: false, parent: null })),
    );

    await expect(service.getReferenceRepository?.({ cwd: "/repo" })).resolves.toBeNull();
  });

  it("uses provided remoteUrl without calling resolveRemoteUrl for auth and reference lookups", async () => {
    let remoteReads = 0;
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          return ok(
            JSON.stringify([
              {
                active: true,
                credential_available: true,
                host: "https://gitea.example.com",
                user: "passed-user",
                error: "",
              },
            ]),
          );
        }
        return ok(
          JSON.stringify({
            full_name: "passed-user/passed-repo",
            fork: true,
            parent: { full_name: "upstream-org/passed-repo" },
          }),
        );
      },
      {
        resolveRemoteUrl: async () => {
          remoteReads += 1;
          return "https://wrong.example.com/wrong/repo.git";
        },
      },
    );
    const remoteUrl = "https://gitea.example.com/passed-user/passed-repo.git";

    await expect(service.isAuthenticated({ cwd: "/repo", remoteUrl })).resolves.toBe(true);
    await expect(service.getReferenceRepository?.({ cwd: "/repo", remoteUrl })).resolves.toBe(
      "upstream-org/passed-repo",
    );
    expect(remoteReads).toBe(0);
    expect(calls).toEqual([
      ["auth", "status", "--json", "active,credential_available,host,user,error"],
      ["api", "--host", "https://gitea.example.com", "repos/passed-user/passed-repo"],
    ]);
  });

  it("does not fall back to resolveRemoteUrl when a provided remoteUrl cannot be parsed", async () => {
    let remoteReads = 0;
    const { service } = makeService(() => ok("[]"), {
      resolveRemoteUrl: async () => {
        remoteReads += 1;
        return "https://gitea.example.com/wrong/repo.git";
      },
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feat/unparseable",
        remoteUrl: "not-a-valid-remote-url",
      }),
    ).resolves.toBeNull();
    expect(remoteReads).toBe(0);
  });

  it("bypasses the shared poll response cache on forced current PR status reads with remoteUrl", async () => {
    const repo = "repos/example-user/sample-repo";
    const headSha = "1".repeat(40);
    let prListCalls = 0;
    const openPull = currentPullRequestApi({
      number: 9,
      state: "open",
      headRef: "feat/forced",
      headSha,
    });
    const mergedPull = currentPullRequestApi({
      number: 9,
      state: "closed",
      merged: true,
      headRef: "feat/forced",
      headSha,
    });
    const { service } = makeService((args) => {
      const endpoint = args.at(-1);
      const json = (body: unknown) => ok(`HTTP/1.1 200 OK\r\n\r\n${JSON.stringify(body)}`);
      if (endpoint === `${repo}/pulls?state=open&limit=50&page=1`) {
        prListCalls += 1;
        return json(prListCalls === 1 ? [openPull] : []);
      }
      if (endpoint === `${repo}/pulls?state=all&sort=recentupdate&page=1&limit=50`) {
        return json([mergedPull]);
      }
      if (endpoint?.startsWith(`${repo}/commits/`)) {
        return json({ statuses: [] });
      }
      if (endpoint === `${repo}/actions/tasks?limit=50`) {
        return json({ workflow_runs: [] });
      }
      throw new Error(`unexpected tea call: ${args.join(" ")}`);
    });
    const remoteUrl = "https://gitea.com/example-user/sample-repo.git";

    const first = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/forced",
      headSha,
      remoteUrl,
    });
    const forced = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/forced",
      headSha,
      remoteUrl,
      force: true,
      reason: "post-merge-refresh",
    });
    const followUp = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/forced",
      headSha,
      remoteUrl,
    });

    expect(first?.state).toBe("open");
    expect(forced?.state).toBe("merged");
    expect(followUp?.state).toBe("merged");
    expect(prListCalls).toBe(3);
  });
});

describe("createGiteaService", () => {
  it("shares Actions tasks across concurrent open PR status polls", async () => {
    const repo = "repos/example-user/sample-repo";
    const pulls = [1, 2, 3].map((number) => {
      const pull = currentPullRequestApi({
        number,
        state: "open",
        headRef: `feature-${number}`,
        headSha: String(number).repeat(40),
      });
      pull.title = `Feature ${number}`;
      return pull;
    });
    const tasks = pulls.map((pull) => ({
      id: pull.number,
      name: pull.title,
      head_sha: pull.head.sha,
      status: "success",
    }));
    const { service, calls } = makeService((args) => {
      const endpoint = args.at(-1);
      const json = (body: unknown) => ok(`HTTP/1.1 200 OK\r\n\r\n${JSON.stringify(body)}`);
      if (endpoint === `${repo}/pulls?state=open&limit=50&page=1`) return json(pulls);
      if (endpoint?.startsWith(`${repo}/commits/`)) {
        return json({ state: "", statuses: [], total_count: 0 });
      }
      if (endpoint === `${repo}/actions/tasks?limit=50&page=1`) {
        return json({ total_count: tasks.length, workflow_runs: tasks });
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const statuses = await Promise.all(
      pulls.map((pull) =>
        service.getCurrentPullRequestStatus({
          cwd: `/worktrees/${pull.head.ref}`,
          headRef: pull.head.ref,
          pollRemoteUrl: "https://gitea.com/example-user/sample-repo.git",
          reason: "self-heal-forge-pr-status",
        }),
      ),
    );

    expect(statuses).toMatchObject(
      pulls.map((pull) => ({ title: pull.title, checks: [{ name: pull.title }] })),
    );
    expect(calls.map((args) => args.at(-1)).sort()).toEqual(
      [
        `${repo}/pulls?state=open&limit=50&page=1`,
        `${repo}/actions/tasks?limit=50&page=1`,
        ...pulls.map((pull) => `${repo}/commits/${pull.head.sha}/status`),
      ].sort(),
    );
  });

  it("maps a gt pr list item to the neutral current PR status by head branch", async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list")
        return ok(JSON.stringify([OPEN_PR, CONFLICTING_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
        return ok(JSON.stringify(STATUS_PR_VIEW));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status).toMatchObject({
      number: 5,
      url: "https://gitea.com/example-user/sample-repo/pulls/5",
      title: "Add sample feature",
      state: "open",
      baseRefName: "main",
      headRefName: "feat/sample-change",
      isMerged: false,
      mergeable: "MERGEABLE",
      checksStatus: "pending",
      reviewDecision: null,
      repoOwner: "example-user",
      repoName: "sample-repo",
      projectPath: "example-user/sample-repo",
    });
    expect(status?.checks).toEqual([
      {
        name: "ci/test",
        status: "success",
        url: "https://example.invalid/ci/test",
        checkRunId: 1,
      },
      {
        name: "ci/lint",
        status: "pending",
        url: "https://example.invalid/ci/lint",
        checkRunId: 2,
      },
    ]);
    expect(status?.forgeSpecific).toEqual({
      forge: "gitea",
      mergeable: true,
      hasMerged: false,
      ciStatus: "pending",
    });
    expect(calls[0]).toContain("--json");
    expect(calls[0]).toContain("--host");
    expect(argValue(calls[0], "--host")).toBe("https://gitea.com");
    expect(calls[0]).toContain("--repo");
    expect(argValue(calls[0], "--repo")).toBe("example-user/sample-repo");
    expect(calls[1]).toEqual([
      "pr",
      "view",
      "5",
      "--json",
      expect.any(String),
      "--host",
      "https://gitea.com",
      "--repo",
      "example-user/sample-repo",
    ]);
    expect(calls[2]).toEqual([
      "api",
      "--host",
      "https://gitea.com",
      "repos/example-user/sample-repo/commits/3333333333333333333333333333333333333333/status",
    ]);
  });

  it("maps Gitea combined commit status contexts to flat checks", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checksStatus).toBe("pending");
    expect(status?.checks).toEqual([
      {
        name: "ci/test",
        status: "success",
        url: "https://example.invalid/ci/test",
        checkRunId: 1,
      },
      {
        name: "ci/lint",
        status: "pending",
        url: "https://example.invalid/ci/lint",
        checkRunId: 2,
      },
    ]);
  });

  it("maps matching Gitea Actions workflow runs to flat checks", async () => {
    const actionsHeadSha = "2222222222222222222222222222222222222222";
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
        return ok(JSON.stringify({ ...STATUS_PR_VIEW, head_sha: actionsHeadSha }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(JSON.stringify(SAMPLE_ACTIONS_TASKS));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checksStatus).toBe("success");
    expect(status?.checks).toEqual([
      {
        name: "verify",
        status: "success",
        url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
        workflowRunId: 6979709,
      },
    ]);
  });

  it("keeps the latest Gitea Actions run without collapsing same-name jobs", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 41,
                name: "verify",
                head_sha: headSha,
                run_number: 4,
                status: "failure",
                workflow_id: "ci.yml",
                url: "https://example.invalid/actions/runs/4",
                created_at: "2026-06-28T18:00:00+02:00",
              },
              {
                id: 40,
                name: "verify",
                head_sha: headSha,
                run_number: 5,
                status: "failure",
                workflow_id: "ci.yml",
                url: "https://example.invalid/actions/runs/5",
                created_at: "2026-06-28T18:10:00+02:00",
              },
              {
                id: 42,
                name: "verify",
                head_sha: headSha,
                run_number: 5,
                status: "success",
                workflow_id: "ci.yml",
                url: "https://example.invalid/actions/runs/5",
                created_at: "2026-06-28T18:10:00+02:00",
              },
              {
                id: 43,
                name: "lint",
                head_sha: headSha,
                run_number: 5,
                status: "success",
                workflow_id: "ci.yml",
                url: "https://example.invalid/actions/runs/5",
                created_at: "2026-06-28T18:10:01+02:00",
              },
            ],
            total_count: 4,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checksStatus).toBe("failure");
    expect(status?.checks).toEqual([
      {
        name: "verify",
        status: "failure",
        url: "https://example.invalid/actions/runs/5",
        workflowRunId: 40,
      },
      {
        name: "verify",
        status: "success",
        url: "https://example.invalid/actions/runs/5",
        workflowRunId: 42,
      },
      {
        name: "lint",
        status: "success",
        url: "https://example.invalid/actions/runs/5",
        workflowRunId: 43,
      },
    ]);
  });

  it("keeps sibling tasks when a nonmatching SHA separates their pages", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const task = (id: number, name: string, sha = headSha) => ({
      id,
      name,
      head_sha: sha,
      run_number: 6,
      status: "success",
      workflow_id: "ci.yml",
      url: "https://example.invalid/actions/runs/6",
    });
    const pages = [[task(61, "first")], [task(50, "other", "other-sha")], [task(62, "second")]];
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        const page = Number(
          new URL(`https://gitea.invalid/${args.at(-1)}`).searchParams.get("page"),
        );
        return ok(JSON.stringify({ workflow_runs: pages[page - 1] ?? [], total_count: 3 }));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks.map((check) => check.name)).toEqual(["first", "second"]);
    expect(
      calls.filter((args) => args[0] === "api" && args.at(-1)?.includes("/actions/tasks")),
    ).toHaveLength(3);
  });

  it("reports failure when Actions fail even if the commit-status aggregate is success", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            state: "success",
            total_count: 1,
            statuses: [SAMPLE_COMBINED_STATUS.statuses[0]],
          }),
        );
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 71,
                name: "e2e",
                head_sha: headSha,
                run_number: 3,
                status: "failure",
                workflow_id: "e2e.yml",
                url: "https://example.invalid/actions/runs/71",
                created_at: "2026-06-28T19:00:00+02:00",
              },
            ],
            total_count: 1,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    // The commit-status combined state is "success", but a failed Actions run
    // must pull the aggregate to failure — never green on a failing PR.
    expect(status?.checksStatus).toBe("failure");
    expect(status?.checks.map((check) => check.status)).toContain("failure");
  });

  it("keeps separate Gitea Actions workflows for the same head SHA", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 51,
                name: "verify",
                head_sha: headSha,
                run_number: 7,
                status: "success",
                workflow_id: "ci.yml",
                url: "https://example.invalid/actions/runs/7",
              },
              {
                id: 52,
                name: "release",
                head_sha: headSha,
                run_number: 3,
                status: "pending",
                workflow_id: "release.yml",
                url: "https://example.invalid/actions/runs/3",
              },
            ],
            total_count: 2,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checksStatus).toBe("pending");
    expect(status?.checks).toEqual([
      {
        name: "verify",
        status: "success",
        url: "https://example.invalid/actions/runs/7",
        workflowRunId: 51,
      },
      {
        name: "release",
        status: "pending",
        url: "https://example.invalid/actions/runs/3",
        workflowRunId: 52,
      },
    ]);
  });

  it("maps Gitea Actions task statuses and approval requirements", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/runs?")) {
        const page = Number(
          new URL(`https://gitea.invalid/${args.at(-1)}`).searchParams.get("page"),
        );
        return ok(
          JSON.stringify({
            workflow_runs:
              page === 1
                ? [{ index_in_repo: 18, commit_sha: headSha, need_approval: false }]
                : [{ index_in_repo: 17, commit_sha: headSha, need_approval: true }],
            total_count: 2,
          }),
        );
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 11,
                name: "success-run",
                head_sha: headSha,
                status: "success",
                workflow_id: "success.yml",
                url: "https://example.invalid/actions/runs/11",
              },
              {
                id: 12,
                name: "failure-run",
                head_sha: headSha,
                status: "failure",
                workflow_id: "failure.yml",
                url: "https://example.invalid/actions/runs/12",
              },
              {
                id: 13,
                name: "cancelled-run",
                head_sha: headSha,
                status: "cancelled",
                workflow_id: "cancelled.yml",
                url: "https://example.invalid/actions/runs/13",
              },
              {
                id: 14,
                name: "running-run",
                head_sha: headSha,
                status: "running",
                workflow_id: "running.yml",
                url: "https://example.invalid/actions/runs/14",
              },
              {
                id: 15,
                name: "pending-run",
                head_sha: headSha,
                status: "pending",
                workflow_id: "pending.yml",
                url: "https://example.invalid/actions/runs/15",
              },
              {
                id: 16,
                name: "skipped-run",
                head_sha: headSha,
                status: "skipped",
                workflow_id: "skipped.yml",
                url: "https://example.invalid/actions/runs/16",
              },
              {
                id: 17,
                name: "approval-required",
                head_sha: headSha,
                run_number: 17,
                status: "blocked",
                workflow_id: "approval.yml",
                url: "https://example.invalid/actions/runs/17",
              },
              {
                id: 18,
                name: "dependency-blocked",
                head_sha: headSha,
                run_number: 18,
                status: "blocked",
                workflow_id: "dependency.yml",
                url: "https://example.invalid/actions/runs/18",
              },
            ],
            total_count: 8,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checksStatus).toBe("failure");
    expect(status?.checks.map((check) => check.status)).toEqual([
      "success",
      "failure",
      "cancelled",
      "pending",
      "pending",
      "skipped",
      "pending",
      "pending",
    ]);
    expect(status?.checks.find((check) => check.name === "approval-required")).toMatchObject({
      status: "pending",
      traits: ["action_required"],
    });
    expect(status?.checks.find((check) => check.name === "dependency-blocked")).toMatchObject({
      status: "pending",
    });
    expect(
      status?.checks.find((check) => check.name === "dependency-blocked")?.traits,
    ).toBeUndefined();
    expect(
      calls.filter((args) => args[0] === "api" && args.at(-1)?.includes("/actions/runs?")),
    ).toHaveLength(2);
  });

  it("combines Gitea commit statuses with matching Actions runs", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 6979709,
                name: "verify",
                head_sha: headSha,
                status: "success",
                workflow_id: "ci.yml",
                url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
              },
            ],
            total_count: 1,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checksStatus).toBe("pending");
    expect(status?.checks).toEqual([
      {
        name: "ci/test",
        status: "success",
        url: "https://example.invalid/ci/test",
        checkRunId: 1,
      },
      {
        name: "ci/lint",
        status: "pending",
        url: "https://example.invalid/ci/lint",
        checkRunId: 2,
      },
      {
        name: "verify",
        status: "success",
        url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
        workflowRunId: 6979709,
      },
    ]);
  });

  it("deduplicates native Actions shadows without hiding external statuses", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            state: "success",
            statuses: [
              {
                id: 81,
                status: "success",
                context: "build / verify (push)",
                target_url: "/example-user/sample-repo/actions/runs/3/jobs/10",
                creator: null,
              },
              {
                id: 82,
                status: "success",
                context: "build / verify (pull_request)",
                target_url: "https://codeberg.org/example-user/sample-repo/actions/runs/3/jobs/11",
                creator: STATUS_CREATOR,
              },
              {
                id: 83,
                status: "success",
                context: "quality / verify (external)",
                target_url: "https://ci.example.invalid/actions/runs/3/jobs/12",
                creator: STATUS_CREATOR,
              },
              {
                id: 84,
                status: "success",
                context: "external/quality",
                target_url: "https://example.invalid/quality",
                creator: STATUS_CREATOR,
              },
            ],
            total_count: 4,
          }),
        );
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 6979709,
                name: "verify",
                head_sha: headSha,
                status: "success",
                workflow_id: "ci.yml",
                url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
              },
            ],
            total_count: 1,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks.map((check) => check.name)).toEqual([
      "quality / verify (external)",
      "external/quality",
      "verify",
    ]);
  });

  it("deduplicates shadows when the run id differs from the run number", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            state: "success",
            statuses: [
              {
                id: 95,
                status: "success",
                context: "build / verify (push)",
                // target_url embeds run.ID (12345), unrelated to run_number
                // (run.Index, 7) — upstream run.Link() uses the database id.
                target_url:
                  "https://codeberg.org/example-user/sample-repo/actions/runs/12345/jobs/1",
                creator: null,
              },
            ],
            total_count: 1,
          }),
        );
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 6979712,
                name: "verify",
                head_sha: headSha,
                run_number: 7,
                status: "success",
                workflow_id: "ci.yml",
                url: "https://codeberg.org/example-user/sample-repo/actions/runs/12345",
              },
            ],
            total_count: 1,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks.map((check) => check.name)).toEqual(["verify"]);
  });

  it("marks a fork PR awaiting Actions approval as action_required", async () => {
    // Real gitea.com shape for a fork PR held for approval: the run is
    // "waiting" (not "blocked"), exposes no need_approval, and produces NO
    // tasks — only pending shadow commit statuses carrying the run id in their
    // target_url. The cross-repo PR (head.repo.id != base.repo.id) is the
    // approval-pending signal.
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            state: "pending",
            statuses: [
              {
                id: 201,
                status: "pending",
                context: "build / db-breaking (pull_request)",
                target_url: "https://gitea.com/example-user/sample-repo/actions/runs/715170/jobs/1",
                creator: null,
              },
              {
                id: 202,
                status: "pending",
                context: "build / backend-external-tests (pull_request)",
                target_url: "https://gitea.com/example-user/sample-repo/actions/runs/715170/jobs/2",
                creator: null,
              },
            ],
            total_count: 2,
          }),
        );
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(JSON.stringify({ workflow_runs: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/runs")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 715170,
                status: "waiting",
                head_sha: headSha,
                run_number: 7,
                pull_requests: [
                  {
                    number: 6,
                    head: { ref: "action-required-demo", repo: { id: 2 } },
                    base: { ref: "main", repo: { id: 1 } },
                  },
                ],
              },
            ],
            total_count: 1,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks).toEqual([
      {
        name: "build / db-breaking (pull_request)",
        status: "pending",
        traits: ["action_required"],
        url: "https://gitea.com/example-user/sample-repo/actions/runs/715170/jobs/1",
        checkRunId: 201,
      },
      {
        name: "build / backend-external-tests (pull_request)",
        status: "pending",
        traits: ["action_required"],
        url: "https://gitea.com/example-user/sample-repo/actions/runs/715170/jobs/2",
        checkRunId: 202,
      },
    ]);
    expect(status?.checksStatus).toBe("pending");
  });

  it("does not mark a same-repo waiting run as action_required", async () => {
    // A same-repo run waiting for a runner (head.repo.id == base.repo.id) must
    // stay plain pending — approval gating only applies to cross-repo forks.
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            state: "pending",
            statuses: [
              {
                id: 211,
                status: "pending",
                context: "build / db-breaking (push)",
                target_url: "https://gitea.com/example-user/sample-repo/actions/runs/715171/jobs/1",
                creator: null,
              },
            ],
            total_count: 1,
          }),
        );
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(JSON.stringify({ workflow_runs: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/runs")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 715171,
                status: "waiting",
                head_sha: headSha,
                run_number: 8,
                pull_requests: [
                  { number: 7, head: { repo: { id: 1 } }, base: { repo: { id: 1 } } },
                ],
              },
            ],
            total_count: 1,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks.map((c) => c.traits ?? [])).toEqual([[]]);
    expect(status?.checks[0]?.status).toBe("pending");
  });

  it("keeps external statuses that only look like Actions shadows", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            state: "failure",
            statuses: [
              {
                id: 91,
                status: "failure",
                context: "ext / verify (push)",
                target_url: "https://ci.example.invalid/builds/77",
                creator: null,
              },
              {
                id: 92,
                status: "failure",
                context: "other / verify (push)",
                target_url: "https://codeberg.org/example-user/sample-repo/actions/runs/999/jobs/1",
                creator: null,
              },
            ],
            total_count: 2,
          }),
        );
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 6979710,
                name: "verify",
                head_sha: headSha,
                status: "success",
                workflow_id: "ci.yml",
                url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
              },
            ],
            total_count: 1,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    // Neither status mirrors a fetched Actions run: 91 lives on an external CI
    // origin, 92 points at a run number no fetched task belongs to. Both must
    // survive alongside the real Actions task.
    expect(status?.checks.map((check) => check.name)).toEqual([
      "ext / verify (push)",
      "other / verify (push)",
      "verify",
    ]);
    expect(status?.checksStatus).toBe("failure");
  });

  it("keeps URL-less statuses even when their context matches a task name", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            state: "success",
            statuses: [
              {
                id: 93,
                status: "success",
                context: "build / verify (push)",
                target_url: null,
              },
            ],
            total_count: 1,
          }),
        );
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 6979711,
                name: "verify",
                head_sha: headSha,
                status: "success",
                workflow_id: "ci.yml",
                url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
              },
            ],
            total_count: 1,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    // Gitea always gives its own Actions shadow statuses a job target_url, so a
    // URL-less status is external by construction and must stay visible.
    expect(status?.checks.map((check) => check.name)).toEqual(["build / verify (push)", "verify"]);
  });

  it("collapses reruns to the latest execution when workflow_id is absent", async () => {
    const headSha = STATUS_PR_VIEW.head_sha;
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(
          JSON.stringify({
            workflow_runs: [
              {
                id: 50,
                name: "verify",
                head_sha: headSha,
                run_number: 8,
                status: "failure",
                url: "https://example.invalid/actions/runs/8",
              },
              {
                id: 51,
                name: "verify",
                head_sha: headSha,
                run_number: 9,
                status: "success",
                url: "https://example.invalid/actions/runs/9",
              },
            ],
            total_count: 2,
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks).toEqual([
      {
        name: "verify",
        status: "success",
        url: "https://example.invalid/actions/runs/9",
        workflowRunId: 51,
      },
    ]);
    expect(status?.checksStatus).toBe("success");
  });

  it.each([
    ["failure", "failure", "failure", "failure"],
    ["error", "error", "failure", "failure"],
    ["success", "success", "success", "success"],
    ["success", "skipped", "skipped", "success"],
  ] as const)("maps Gitea commit status state %s", async (aggregate, state, check, summary) => {
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            ...SAMPLE_COMBINED_STATUS,
            state: aggregate,
            statuses: [{ ...SAMPLE_COMBINED_STATUS.statuses[0], status: state }],
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checksStatus).toBe(summary);
    expect(status?.checks[0]?.status).toBe(check);
  });

  it("maps a Gitea 'warning' commit status to failure (terminal, non-passing), not stuck pending", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(
          JSON.stringify({
            ...SAMPLE_COMBINED_STATUS,
            state: "warning",
            statuses: [{ ...SAMPLE_COMBINED_STATUS.statuses[0], status: "warning" }],
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    // Gitea's "warning" is terminal and non-passing (IsSuccess()===false, blocks
    // merge). Our enum has no yellow bucket, so it surfaces as failure — never
    // green success, never a never-resolving pending.
    expect(status?.checks[0]?.status).toBe("failure");
    expect(status?.checks[0]?.traits).toEqual(["warning"]);
    expect(status?.checksStatus).toBe("failure");
  });

  it("maps combined commit status state 'success' when statuses array is empty", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
        return ok(JSON.stringify(STATUS_PR_VIEW));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "success", statuses: [], total_count: 0 }));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks).toEqual([]);
    expect(status?.checksStatus).toBe("success");
    expect(status?.forgeSpecific).toMatchObject({ forge: "gitea", ciStatus: "success" });
  });

  it("maps a combined status state of 'warning' to failure, not stuck pending", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
        return ok(JSON.stringify(STATUS_PR_VIEW));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "warning", statuses: [], total_count: 0 }));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks).toEqual([]);
    expect(status?.checksStatus).toBe("failure");
    expect(status?.forgeSpecific).toMatchObject({ forge: "gitea", ciStatus: "warning" });
  });

  it("degrades to none when combined status returns 404", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
        return ok(JSON.stringify(STATUS_PR_VIEW));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        throw { code: 1, stderr: "404 Not Found" };
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checks).toEqual([]);
    expect(status?.checksStatus).toBe("none");
    expect(status?.forgeSpecific).toMatchObject({ forge: "gitea", ciStatus: null });
  });

  it("falls back to commit statuses when Gitea Actions are unavailable", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        throw { code: 1, stderr: "404 Not Found" };
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.checksStatus).toBe("pending");
    expect(status?.checks).toEqual([
      {
        name: "ci/test",
        status: "success",
        url: "https://example.invalid/ci/test",
        checkRunId: 1,
      },
      {
        name: "ci/lint",
        status: "pending",
        url: "https://example.invalid/ci/lint",
        checkRunId: 2,
      },
    ]);
  });

  it("returns flat Gitea check details from a commit status entry", async () => {
    const localHeadSha = "1111111111111111111111111111111111111111";
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
          return ok(JSON.stringify(STATUS_PR_VIEW));
        if (
          args[0] === "api" &&
          args.at(-1) === `repos/example-user/sample-repo/commits/${STATUS_PR_VIEW.head_sha}/status`
        ) {
          return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
        }
        if (
          args[0] === "api" &&
          args.at(-1) === `repos/example-user/sample-repo/commits/${localHeadSha}/status`
        ) {
          return ok(JSON.stringify({ state: "success", statuses: [], total_count: 0 }));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveCurrentBranch: async () => "feat/sample-change",
      },
    );

    const details = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "example-user",
      repoName: "sample-repo",
      checkRunId: 2,
    });

    expect(details).toEqual({
      checkRunId: 2,
      name: "ci/lint",
      status: "pending",
      conclusion: "pending",
      url: "https://example.invalid/ci/lint",
      detailsUrl: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}/statuses/3333333333333333333333333333333333333333`,
      output: {
        title: "ci/lint",
        summary: "Lint running",
        text: null,
      },
      annotations: [],
      failedJobs: [],
      truncated: false,
    });
    expect(calls).toEqual([
      [
        "pr",
        "list",
        "--json",
        expect.any(String),
        "--state",
        "open",
        "--limit",
        "50",
        "--page",
        "1",
        "--host",
        "https://gitea.com",
        "--repo",
        "example-user/sample-repo",
      ],
      [
        "pr",
        "view",
        "5",
        "--json",
        expect.any(String),
        "--host",
        "https://gitea.com",
        "--repo",
        "example-user/sample-repo",
      ],
      [
        "api",
        "--host",
        "https://gitea.com",
        `repos/example-user/sample-repo/commits/${STATUS_PR_VIEW.head_sha}/status`,
      ],
    ]);
  });

  it("resolves terminal PR check details by explicit change request number", async () => {
    const headSha = "8888888888888888888888888888888888888888";
    const terminalView = {
      ...STATUS_PR_VIEW,
      number: 8,
      state: "closed",
      head: "feat/recently-closed",
      head_sha: headSha,
      merged: true,
    };
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "view" && args[2] === "8") {
          return ok(JSON.stringify(terminalView));
        }
        if (args[0] === "api" && args.at(-1)?.endsWith(`/commits/${headSha}/status`)) {
          return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveCurrentBranch: async () => "feat/recently-closed" },
    );

    const details = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "example-user",
      repoName: "sample-repo",
      checkRunId: 2,
      changeRequestNumber: 8,
    });

    expect(details).toMatchObject({ checkRunId: 2, name: "ci/lint", status: "pending" });
    expect(calls).toEqual([
      [
        "pr",
        "view",
        "8",
        "--json",
        expect.any(String),
        "--host",
        "https://gitea.com",
        "--repo",
        "example-user/sample-repo",
      ],
      [
        "api",
        "--host",
        "https://gitea.com",
        `repos/example-user/sample-repo/commits/${headSha}/status`,
      ],
    ]);
  });

  it("resolves Gitea Actions check details addressed only by workflowRunId", async () => {
    const { service } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
          return ok(JSON.stringify(STATUS_PR_VIEW));
        if (args[0] === "api" && args.at(-1)?.endsWith("/status")) {
          return ok(JSON.stringify({ state: "success", statuses: [], total_count: 0 }));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
          return ok(
            JSON.stringify({
              workflow_runs: [
                {
                  id: 7001,
                  name: "e2e",
                  head_sha: STATUS_PR_VIEW.head_sha,
                  run_number: 3,
                  status: "failure",
                  workflow_id: "e2e.yml",
                  url: "https://gitea.com/example-user/sample-repo/actions/runs/7001",
                },
              ],
              total_count: 1,
            }),
          );
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveCurrentBranch: async () => "feat/sample-change" },
    );

    // No checkRunId — only the Actions workflowRunId, as the PR pane sends for a
    // Gitea Actions row. It must still resolve instead of throwing.
    const details = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "example-user",
      repoName: "sample-repo",
      workflowRunId: 7001,
    });

    expect(details).toMatchObject({
      workflowRunId: 7001,
      name: "e2e",
      conclusion: "failure",
      url: "https://gitea.com/example-user/sample-repo/actions/runs/7001",
    });
  });

  it("caches the resolved PR head SHA across polls within the TTL", async () => {
    let currentTime = 0;
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
          return ok(JSON.stringify(STATUS_PR_VIEW));
        if (
          args[0] === "api" &&
          args.at(-1) === `repos/example-user/sample-repo/commits/${STATUS_PR_VIEW.head_sha}/status`
        ) {
          return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveCurrentBranch: async () => "feat/sample-change",
        now: () => currentTime,
      },
    );
    const request = {
      cwd: "/repo",
      repoOwner: "example-user",
      repoName: "sample-repo",
      checkRunId: 2,
    };

    await service.getCheckDetails(request);
    const prLookupCallsAfterFirstPoll = calls.filter((args) => args[0] === "pr").length;

    currentTime += 5_000;
    await service.getCheckDetails(request);

    expect(calls.filter((args) => args[0] === "pr").length).toBe(prLookupCallsAfterFirstPoll);
  });

  it("re-resolves the PR head SHA once the cache TTL expires", async () => {
    let currentTime = 0;
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
          return ok(JSON.stringify(STATUS_PR_VIEW));
        if (
          args[0] === "api" &&
          args.at(-1) === `repos/example-user/sample-repo/commits/${STATUS_PR_VIEW.head_sha}/status`
        ) {
          return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveCurrentBranch: async () => "feat/sample-change",
        now: () => currentTime,
      },
    );
    const request = {
      cwd: "/repo",
      repoOwner: "example-user",
      repoName: "sample-repo",
      checkRunId: 2,
    };

    await service.getCheckDetails(request);
    const prLookupCallsAfterFirstPoll = calls.filter((args) => args[0] === "pr").length;

    currentTime += 60_000;
    await service.getCheckDetails(request);

    expect(calls.filter((args) => args[0] === "pr").length).toBeGreaterThan(
      prLookupCallsAfterFirstPoll,
    );
  });

  it("does not cache a stale PR head SHA by number that resolves after invalidate", async () => {
    const oldSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const firstViewStarted = createDeferred<void>();
    const releaseFirstView = createDeferred<GtCommandResult>();
    let prViewCalls = 0;
    const statusCommitPaths: string[] = [];

    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
        prViewCalls += 1;
        if (prViewCalls === 1) {
          firstViewStarted.resolve();
          return releaseFirstView.promise;
        }
        return ok(JSON.stringify({ ...STATUS_PR_VIEW, head_sha: newSha }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        statusCommitPaths.push(args.at(-1)!);
        return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const request = {
      cwd: "/repo",
      repoOwner: "example-user",
      repoName: "sample-repo",
      changeRequestNumber: 5,
      checkRunId: 2,
    };

    const firstRequest = service.getCheckDetails(request);
    await firstViewStarted.promise;
    service.invalidate({ cwd: "/repo" });
    releaseFirstView.resolve(ok(JSON.stringify({ ...STATUS_PR_VIEW, head_sha: oldSha })));
    await firstRequest;

    await service.getCheckDetails(request);

    expect(prViewCalls).toBe(2);
    expect(statusCommitPaths).toEqual([
      `repos/example-user/sample-repo/commits/${oldSha}/status`,
      `repos/example-user/sample-repo/commits/${newSha}/status`,
    ]);
  });

  it("does not cache a stale current-branch PR head SHA that resolves after invalidate", async () => {
    const oldSha = "cccccccccccccccccccccccccccccccccccccccc";
    const newSha = "dddddddddddddddddddddddddddddddddddddddd";
    const firstViewStarted = createDeferred<void>();
    const releaseFirstView = createDeferred<GtCommandResult>();
    let prViewCalls = 0;
    const statusCommitPaths: string[] = [];

    const { service } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
          prViewCalls += 1;
          if (prViewCalls === 1) {
            firstViewStarted.resolve();
            return releaseFirstView.promise;
          }
          return ok(JSON.stringify({ ...STATUS_PR_VIEW, head_sha: newSha }));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
          statusCommitPaths.push(args.at(-1)!);
          return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveCurrentBranch: async () => "feat/sample-change" },
    );

    const request = {
      cwd: "/repo",
      repoOwner: "example-user",
      repoName: "sample-repo",
      checkRunId: 2,
    };

    const firstRequest = service.getCheckDetails(request);
    await firstViewStarted.promise;
    service.invalidate({ cwd: "/repo" });
    releaseFirstView.resolve(ok(JSON.stringify({ ...STATUS_PR_VIEW, head_sha: oldSha })));
    await firstRequest;

    await service.getCheckDetails(request);

    expect(prViewCalls).toBe(2);
    expect(statusCommitPaths).toEqual([
      `repos/example-user/sample-repo/commits/${oldSha}/status`,
      `repos/example-user/sample-repo/commits/${newSha}/status`,
    ]);
  });

  it("throws when gt pr view omits head_sha for check details lookups", async () => {
    const { head_sha: _omitted, ...prViewWithoutHeadSha } = STATUS_PR_VIEW;
    const { service } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
          return ok(JSON.stringify(prViewWithoutHeadSha));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveCurrentBranch: async () => "feat/sample-change" },
    );

    await expect(
      service.getCheckDetails({
        cwd: "/repo",
        repoOwner: "example-user",
        repoName: "sample-repo",
        changeRequestNumber: 5,
        checkRunId: 2,
      }),
    ).rejects.toThrow("Gitea pull request #5 did not include a head SHA");

    await expect(
      service.getCheckDetails({
        cwd: "/repo",
        repoOwner: "example-user",
        repoName: "sample-repo",
        checkRunId: 2,
      }),
    ).rejects.toThrow("Gitea pull request #5 did not include a head SHA");
  });

  it("throws when check details cannot find a PR for the current branch", async () => {
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([]));
        if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
          return ok(JSON.stringify([]));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveCurrentBranch: async () => "feat/nonexistent",
      },
    );

    await expect(
      service.getCheckDetails({
        cwd: "/repo",
        repoOwner: "example-user",
        repoName: "sample-repo",
        checkRunId: 2,
      }),
    ).rejects.toThrow("Gitea pull request for branch feat/nonexistent was not found");
    expect(calls[1]).toEqual([
      "api",
      "--host",
      "https://gitea.com",
      "repos/example-user/sample-repo/pulls?state=all&sort=recentupdate&page=1&limit=50",
    ]);
  });

  it("throws when check details address neither a checkRunId nor a workflowRunId", async () => {
    const { service, calls } = makeService(() => {
      throw new Error("no CLI call expected for an unaddressable check details request");
    });

    await expect(
      service.getCheckDetails({
        cwd: "/repo",
        repoOwner: "example-user",
        repoName: "sample-repo",
      }),
    ).rejects.toThrow("requires a checkRunId or workflowRunId");
    expect(calls).toEqual([]);
  });

  it("returns flat Gitea check details from an Actions workflow run", async () => {
    const actionsHeadSha = "2222222222222222222222222222222222222222";
    const { service } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
          return ok(JSON.stringify({ ...STATUS_PR_VIEW, head_sha: actionsHeadSha }));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
          return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
          return ok(JSON.stringify(SAMPLE_ACTIONS_TASKS));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveCurrentBranch: async () => "feat/sample-change",
      },
    );

    const details = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "example-user",
      repoName: "sample-repo",
      checkRunId: 6979709,
      workflowRunId: 6979709,
    });

    expect(details).toEqual({
      checkRunId: 6979709,
      workflowRunId: 6979709,
      name: "verify",
      status: "success",
      conclusion: "success",
      url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
      detailsUrl: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
      output: {
        title: "chore: add MIT license",
        summary: "ci.yml",
        text: null,
      },
      annotations: [],
      failedJobs: [],
      truncated: false,
    });
  });

  it("keeps the commit-statuses endpoint shape as a fixture", () => {
    expect(SAMPLE_COMMIT_STATUSES).toEqual([
      {
        id: 2,
        status: "pending",
        target_url: "https://example.invalid/ci/lint",
        description: "Lint running",
        url: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}/statuses/3333333333333333333333333333333333333333`,
        context: "ci/lint",
        creator: STATUS_CREATOR,
        created_at: "2026-06-28T16:25:04Z",
        updated_at: "2026-06-28T16:25:04Z",
      },
      {
        id: 1,
        status: "success",
        target_url: "https://example.invalid/ci/test",
        description: "Tests passed",
        url: `https://gitea.com/api/v1/repos/example-user/${SAMPLE_STATUS_REPO}/statuses/3333333333333333333333333333333333333333`,
        context: "ci/test",
        creator: STATUS_CREATOR,
        created_at: "2026-06-28T16:25:03Z",
        updated_at: "2026-06-28T16:25:03Z",
      },
    ]);
  });

  it("keeps the Codeberg Actions tasks endpoint shape as a fixture", () => {
    expect(SAMPLE_ACTIONS_TASKS).toEqual({
      workflow_runs: [
        {
          id: 6979709,
          name: "verify",
          head_branch: "main",
          head_sha: "2222222222222222222222222222222222222222",
          run_number: 3,
          event: "push",
          display_title: "chore: add MIT license",
          status: "success",
          workflow_id: "ci.yml",
          url: "https://codeberg.org/example-user/sample-repo/actions/runs/3",
          created_at: "2026-06-28T18:48:20+02:00",
          updated_at: "2026-06-28T18:48:38+02:00",
          run_started_at: "2026-06-28T18:48:20+02:00",
        },
        {
          id: 6979634,
          name: "verify",
          head_branch: "main",
          head_sha: "4444444444444444444444444444444444444444",
          run_number: 2,
          event: "push",
          display_title: "ci: trigger run",
          status: "success",
          workflow_id: "ci.yml",
          url: "https://codeberg.org/example-user/sample-repo/actions/runs/2",
          created_at: "2026-06-28T18:43:50+02:00",
          updated_at: "2026-06-28T18:44:06+02:00",
          run_started_at: "2026-06-28T18:43:50+02:00",
        },
      ],
      total_count: 2,
    });
  });

  it("reports a conflicting PR as CONFLICTING with a failing CI", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") {
        return ok(JSON.stringify([{ ...CONFLICTING_PR, head_sha: "conflict-sha" }]));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "failure", statuses: [], total_count: 0 }));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/conflict",
    });

    expect(status?.isDraft).toBe(false);
    expect(status?.mergeable).toBe("CONFLICTING");
    expect(status?.checksStatus).toBe("failure");
  });

  it("reports WIP-titled PRs with mergeable=false as draft and UNKNOWN rather than CONFLICTING", async () => {
    for (const title of [
      "WIP: Refactor sidebar layout",
      "[WIP] Refactor sidebar layout",
      "wip: Refactor sidebar layout",
    ]) {
      const wipPr = {
        ...CONFLICTING_PR,
        title,
        head: "feat/wip-sidebar",
        draft: undefined,
        head_sha: "wip-sha",
      };
      const { service } = makeService((args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([wipPr]));
        if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
          return ok(JSON.stringify({ state: "success", statuses: [], total_count: 0 }));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      });

      const status = await service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feat/wip-sidebar",
      });

      expect(status?.isDraft).toBe(true);
      expect(status?.mergeable).toBe("UNKNOWN");
      expect(status?.checksStatus).toBe("success");
      expect(status?.forgeSpecific).toMatchObject({ forge: "gitea", mergeable: false });
    }
  });

  it.each(["Draft: Follow up", "[Draft] Follow up", "wip follow-up"])(
    "preserves real conflicts for non-default draft titles (%s)",
    async (title) => {
      const item = { ...CONFLICTING_PR, title };
      const { service } = makeService(() => ok(JSON.stringify([item])));

      const status = await service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: item.head,
      });

      expect(status).toMatchObject({ isDraft: false, mergeable: "CONFLICTING" });
    },
  );

  it("keeps a mergeable WIP-prefixed PR open when the forge uses custom prefixes", async () => {
    const item = { ...OPEN_PR, title: "WIP: Follow up" };
    const { service } = makeService(() => ok(JSON.stringify([item])));

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: item.head,
    });

    expect(status).toMatchObject({ isDraft: false, mergeable: "MERGEABLE" });
  });

  it("respects explicit draft=true and draft=false over title prefixes", async () => {
    const explicitDraft = {
      ...CONFLICTING_PR,
      title: "Refactor auth handler",
      head: "feat/draft-flag",
      draft: true,
      ci: "pending",
    };
    const { service: draftService } = makeService(() => ok(JSON.stringify([explicitDraft])));
    const draftStatus = await draftService.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/draft-flag",
    });
    expect(draftStatus?.isDraft).toBe(true);
    expect(draftStatus?.mergeable).toBe("UNKNOWN");

    const explicitReady = {
      ...CONFLICTING_PR,
      title: "WIP: Actually marked ready on server",
      head: "feat/ready-flag",
      draft: false,
    };
    const { service: readyService } = makeService(() => ok(JSON.stringify([explicitReady])));
    const readyStatus = await readyService.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/ready-flag",
    });
    expect(readyStatus?.isDraft).toBe(false);
    expect(readyStatus?.mergeable).toBe("CONFLICTING");
  });

  it("maps draft=true from the REST PR fallback without misreporting CONFLICTING", async () => {
    const openDraftApi = {
      ...currentPullRequestApi({
        number: 12,
        state: "open",
        headRef: "feat/api-draft",
        headSha: "1212121212121212121212121212121212121212",
      }),
      title: "Feature in progress",
      draft: true,
      mergeable: false,
    };
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok("[]");
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok(JSON.stringify([openDraftApi]));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/api-draft",
    });

    expect(status?.isDraft).toBe(true);
    expect(status?.mergeable).toBe("UNKNOWN");
    expect(status?.forgeSpecific).toMatchObject({ forge: "gitea", mergeable: false });
  });

  it("does not mark closed or merged [WIP] pull requests as draft", async () => {
    const closedWip = {
      ...CONFLICTING_PR,
      state: "merged",
      title: "[WIP] Merged pull request",
      head: "feat/merged-wip",
    };
    const { service } = makeService(() => ok(JSON.stringify([closedWip])));

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/merged-wip",
    });

    expect(status?.isDraft).toBe(false);
    expect(status?.isMerged).toBe(true);
  });

  it("finds the open current-branch PR even when its remote head SHA differs", async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) => ({
      ...OPEN_PR,
      number: 100 + index,
      url: `https://gitea.com/example-user/sample-repo/pulls/${100 + index}`,
      head: `feat/other-${index}`,
    }));
    const secondPage = [
      ...Array.from({ length: 5 }, (_, index) => ({
        ...OPEN_PR,
        number: 200 + index,
        url: `https://gitea.com/example-user/sample-repo/pulls/${200 + index}`,
        head: `feat/later-${index}`,
      })),
      OPEN_PR,
    ];
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list" && argValue(args, "--state") === "open") {
        return ok(JSON.stringify(argValue(args, "--page") === "2" ? secondPage : firstPage));
      }
      if (args[0] === "pr" && args[1] === "view" && args[2] === "5")
        return ok(JSON.stringify(STATUS_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
      headSha: "9999999999999999999999999999999999999999",
    });

    expect(status?.number).toBe(5);
    expect(
      calls
        .filter((args) => args[0] === "pr" && args[1] === "list")
        .map((args) => [argValue(args, "--state"), argValue(args, "--page")]),
    ).toEqual([
      ["open", "1"],
      ["open", "2"],
    ]);
  });

  it("hides a historical PR on the repository's default branch", async () => {
    const historical = currentPullRequestApi({
      number: 8,
      state: "closed",
      headRef: "trunk",
      headSha: "8888888888888888888888888888888888888888",
    });
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok("[]");
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok(JSON.stringify([historical]));
      }
      if (args[0] === "api" && args.at(-1) === "repos/example-user/sample-repo") {
        return ok(
          JSON.stringify({
            full_name: "example-user/sample-repo",
            default_branch: "trunk",
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });
    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "trunk" }),
    ).resolves.toBeNull();
  });

  it("falls back to the recent all-state PR window for a recently closed current branch PR", async () => {
    const headSha = "8888888888888888888888888888888888888888";
    const closedPr = currentPullRequestApi({
      number: 8,
      state: "closed",
      headRef: "feat/recently-closed",
      headSha,
    });
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list" && argValue(args, "--state") === "open") {
        return ok(JSON.stringify([]));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok(JSON.stringify([closedPr]));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/recently-closed",
      headSha,
    });

    expect(status).toMatchObject({ number: 8, headRefName: "feat/recently-closed" });
    expect(calls[1]).toEqual([
      "api",
      "--host",
      "https://gitea.com",
      "repos/example-user/sample-repo/pulls?state=all&sort=recentupdate&page=1&limit=50",
    ]);
  });

  it("uses gt repository context when origin identity is unavailable", async () => {
    const headSha = "8888888888888888888888888888888888888888";
    const closedPr = currentPullRequestApi({
      number: 8,
      state: "closed",
      headRef: "feat/recently-closed",
      headSha,
    });
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok("[]");
        if (args[0] === "api" && args.at(-1)?.startsWith("repos/{owner}/{repo}/pulls?")) {
          return ok(JSON.stringify([closedPr]));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => null },
    );

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/recently-closed",
      headSha,
    });

    expect(status).toMatchObject({ number: 8, headRefName: "feat/recently-closed" });
    expect(calls[1]).toEqual([
      "api",
      "repos/{owner}/{repo}/pulls?state=all&sort=recentupdate&page=1&limit=50",
    ]);
  });

  it("keeps a merged PR when its remote head advances beyond the checkout", async () => {
    const stale = currentPullRequestApi({
      number: 8,
      state: "closed",
      headRef: "dev",
      headSha: "1111111111111111111111111111111111111111",
      merged: true,
    });
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok("[]");
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok(JSON.stringify([stale]));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "dev",
        headSha: "2222222222222222222222222222222222222222",
      }),
    ).resolves.toMatchObject({ number: 8, state: "merged" });
  });

  it("returns null when no PR matches the current branch", async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([]));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok(JSON.stringify([]));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/nonexistent",
    });

    expect(status).toBeNull();
    expect(calls[1]).toEqual([
      "api",
      "--host",
      "https://gitea.com",
      "repos/example-user/sample-repo/pulls?state=all&sort=recentupdate&page=1&limit=50",
    ]);
  });

  it("resolves an open cross-fork PR by head sha despite the owner gate", async () => {
    // The PR lives in the base repo but its head is on a fork
    // (contributor:feat/fork-change), so the checkout-owner gate excludes it.
    // The head sha uniquely identifies it, so resolution must accept it — this
    // mirrors GitLab, which resolves fork MRs from the base checkout.
    const forkHeadSha = "c4ce035f493f2c50f656e3e5bdba29b321a74042";
    const forkPr = {
      number: 6,
      html_url: "https://gitea.com/example-user/sample-repo/pulls/6",
      title: "Fork contribution",
      body: "",
      state: "open",
      merged: false,
      mergeable: true,
      updated_at: "2026-07-22T10:00:00Z",
      labels: [],
      head: {
        ref: "feat/fork-change",
        sha: forkHeadSha,
        repo: { id: 2, owner: { login: "contributor" } },
      },
      base: {
        ref: "main",
        repo: { id: 1, owner: { login: "example-user" } },
      },
    };
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok("[]");
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok(JSON.stringify([forkPr]));
      }
      if (args[0] === "pr" && args[1] === "view" && args[2] === "6") {
        return ok(JSON.stringify({ ...STATUS_PR_VIEW, number: 6, head_sha: forkHeadSha }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "", statuses: [], total_count: 0 }));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/actions/tasks")) {
        return ok(JSON.stringify({ workflow_runs: [], total_count: 0 }));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/fork-change",
      headSha: forkHeadSha,
    });

    expect(status?.number).toBe(6);
  });

  it("does not resolve a cross-fork PR when the head sha does not match", async () => {
    // Without a sha match the owner gate still protects against blindly picking
    // a colliding cross-fork branch name.
    const forkPr = {
      number: 6,
      html_url: "https://gitea.com/example-user/sample-repo/pulls/6",
      title: "Fork contribution",
      body: "",
      state: "open",
      merged: false,
      mergeable: true,
      updated_at: "2026-07-22T10:00:00Z",
      labels: [],
      head: {
        ref: "feat/fork-change",
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        repo: { id: 2, owner: { login: "contributor" } },
      },
      base: { ref: "main", repo: { id: 1, owner: { login: "example-user" } } },
    };
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok("[]");
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok(JSON.stringify([forkPr]));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feat/fork-change",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      }),
    ).resolves.toBeNull();
  });

  it("lists open pull requests", async () => {
    const { service, calls } = makeService(() => ok(JSON.stringify([OPEN_PR])));

    const prs = await service.listPullRequests({ cwd: "/repo" });

    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({
      number: 5,
      title: "Add sample feature",
      baseRefName: "main",
      headRefName: "feat/sample-change",
      labels: ["enhancement", "review"],
      state: "open",
    });
    expect(calls[0]).toEqual(expect.arrayContaining(["pr", "list", "--state", "open", "--json"]));
  });

  it("resolves the gt CLI path once per service instance, not per invocation", async () => {
    let resolveCalls = 0;
    const { service } = makeService(() => ok(JSON.stringify([OPEN_PR])), {
      resolveGtPath: async () => {
        resolveCalls += 1;
        return "/usr/bin/gt";
      },
    });

    await service.listPullRequests({ cwd: "/repo" });
    await service.listPullRequests({ cwd: "/repo" });

    expect(resolveCalls).toBe(1);
  });

  it("lists issues", async () => {
    const { service, calls } = makeService(() => ok(JSON.stringify([OPEN_ISSUE])));

    const issues = await service.listIssues({ cwd: "/repo" });

    expect(issues[0]).toMatchObject({
      number: 3,
      title: "Login button misaligned",
      url: "https://gitea.com/example-user/sample-repo/issues/3",
      labels: ["bug"],
      state: "open",
    });
    expect(calls[0]).toEqual([
      "issue",
      "list",
      "--state",
      "open",
      "--json",
      expect.any(String),
      "--host",
      "https://gitea.com",
      "--repo",
      "example-user/sample-repo",
    ]);
  });

  it("fetches a single pull request by number", async () => {
    const { service, calls } = makeService(() =>
      ok(
        JSON.stringify({
          number: 6,
          url: "https://gitea.com/example-user/sample-repo/pulls/6",
          state: "open",
          title: "Fix conflict",
          base: "main",
          head: "feat/conflict",
          mergeable: false,
          merged: false,
        }),
      ),
    );

    const pr = await service.getPullRequest({ cwd: "/repo", number: 6 });

    expect(pr.number).toBe(6);
    expect(pr.headRefName).toBe("feat/conflict");
    // Fetched by number directly, not by scanning the recent-PR list.
    expect(calls).toContainEqual([
      "pr",
      "view",
      "6",
      "--json",
      expect.any(String),
      "--host",
      "https://gitea.com",
      "--repo",
      "example-user/sample-repo",
    ]);
  });

  it("maps a same-repo pull request to a checkout target", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(
            JSON.stringify({
              head: { ref: "feat/sample-change", repo: { id: 1 } },
              base: { repo: { id: 1 } },
            }),
          )
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    await expect(
      service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 }),
    ).resolves.toEqual({
      number: 5,
      baseRefName: "main",
      headRefName: "feat/sample-change",
      checkoutRefs: [
        { remoteName: "origin", remoteRef: "refs/pull/5/head" },
        { remoteName: "origin", remoteRef: "refs/heads/feat/sample-change" },
        { remoteName: "upstream", remoteRef: "refs/pull/5/head" },
      ],
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
      headRefKind: "branch",
      headTrust: { trusted: true },
    });
  });

  it("maps a fork pull request to a cross-repository checkout target", async () => {
    const { service, calls } = makeService((args) =>
      args[0] === "api"
        ? ok(
            JSON.stringify({
              head: {
                repo: {
                  id: 2,
                  owner: { login: "contributor" },
                  ssh_url: "git@gitea.com:contributor/sample-repo.git",
                  html_url: "https://gitea.com/contributor/sample-repo",
                },
              },
              base: { repo: { id: 1 } },
            }),
          )
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    await expect(
      service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 }),
    ).resolves.toEqual({
      number: 5,
      baseRefName: "main",
      headRefName: "feat/sample-change",
      checkoutRefs: [
        { remoteName: "origin", remoteRef: "refs/pull/5/head" },
        { remoteName: "upstream", remoteRef: "refs/pull/5/head" },
      ],
      headOwnerLogin: "contributor",
      headRepositorySshUrl: "git@gitea.com:contributor/sample-repo.git",
      headRepositoryUrl: "https://gitea.com/contributor/sample-repo",
      isCrossRepository: true,
      headRefKind: "branch",
      headTrust: { trusted: false, headRepository: "contributor/sample-repo" },
    });

    expect(calls).toContainEqual([
      "api",
      "--host",
      "https://gitea.com",
      "repos/example-user/sample-repo/pulls/5",
    ]);
  });

  it.each([
    ["only a pull ref", { ref: "refs/pull/5/head" }],
    ["flow 1", { flow: 1, ref: "feat/sample-change" }],
  ])("does not trust a pull-ref head reported with %s", async (_name, { flow, ref }) => {
    const repo = {
      id: 1,
      owner: { login: "example-user" },
      ssh_url: "git@gitea.com:example-user/sample-repo.git",
      html_url: "https://gitea.com/example-user/sample-repo",
    };
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(
            JSON.stringify({
              ...(flow === undefined ? {} : { flow }),
              head: { ref, label: "", repo },
              base: { repo },
            }),
          )
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });

    expect(target).toMatchObject({
      headTrust: { trusted: false, headRepository: "example-user/sample-repo" },
      isCrossRepository: false,
      headRefKind: "pull-ref",
    });
  });

  it.each([
    ["is missing", {}],
    ["is empty", { ref: "" }],
    ["is another ref under refs/", { ref: "refs/for/main" }],
  ])("does not trust a base repository head whose ref %s", async (_name, head) => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(JSON.stringify({ head: { ...head, repo: { id: 1 } }, base: { repo: { id: 1 } } }))
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });

    expect(target.headTrust).toEqual({ trusted: false, headRepository: "unknown repository" });
  });

  it("skips the origin branch fallback and tracking for an AGit pull request", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(
            JSON.stringify({
              flow: 1,
              head: { ref: "refs/pull/5/head", repo: { id: 1 } },
              base: { repo: { id: 1 } },
            }),
          )
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });

    expect(target).toMatchObject({
      checkoutRefs: [
        { remoteName: "origin", remoteRef: "refs/pull/5/head" },
        { remoteName: "upstream", remoteRef: "refs/pull/5/head" },
      ],
      isCrossRepository: false,
      headRefKind: "pull-ref",
    });
  });

  it("names the local branch pr-<number> end to end for an agit pull request", async () => {
    // the gt CLI reports head as the raw pull ref too when there's no real
    // branch, same as the Forgejo API's head.ref
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(
            JSON.stringify({
              flow: 1,
              head: { ref: "refs/pull/5/head", repo: { id: 1 } },
              base: { repo: { id: 1 } },
            }),
          )
        : ok(JSON.stringify({ ...STATUS_PR_VIEW, head: "refs/pull/5/head" })),
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });
    const localBranchName = service.buildPrLocalBranchName?.({
      headRef: target.headRefName,
      checkoutTarget: target,
    });

    expect(localBranchName).toBe("pr-5");
  });

  it("skips the origin branch fallback when the head branch was deleted", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(
            JSON.stringify({
              head: { ref: "refs/pull/5/head", repo: { id: 1 } },
              base: { repo: { id: 1 } },
            }),
          )
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });

    expect(target).toMatchObject({
      checkoutRefs: [
        { remoteName: "origin", remoteRef: "refs/pull/5/head" },
        { remoteName: "upstream", remoteRef: "refs/pull/5/head" },
      ],
      isCrossRepository: false,
      headRefKind: "pull-ref",
    });
  });

  it("keeps a pull request from a deleted fork cross-repository", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(JSON.stringify({ head: { repo: null }, base: { repo: { id: 1 } } }))
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });

    expect(target).toMatchObject({
      checkoutRefs: [
        { remoteName: "origin", remoteRef: "refs/pull/5/head" },
        { remoteName: "upstream", remoteRef: "refs/pull/5/head" },
      ],
      headOwnerLogin: null,
      isCrossRepository: true,
      headRefKind: "branch",
      headTrust: { trusted: false, headRepository: "unknown repository" },
    });
  });

  it("throws instead of classifying a pull request as same-repository when gt api returns an unexpected error body", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(
            JSON.stringify({
              message: "pull request does not exist",
              url: "https://gitea.com/api/swagger",
            }),
          )
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    await expect(
      service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 }),
    ).rejects.toThrow();
  });

  it("throws when the pull request response carries no base repository id", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(JSON.stringify({ head: { repo: { id: 2 } }, base: { repo: null } }))
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    await expect(
      service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 }),
    ).rejects.toThrow();
  });

  it("throws when the pull request response carries no head", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(JSON.stringify({ base: { repo: { id: 1 } } }))
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    await expect(
      service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 }),
    ).rejects.toThrow();
  });

  it("classifies a fork pull request on a sub-path Gitea instance as cross-repository", async () => {
    const { service, calls } = makeService(
      (args) =>
        args[0] === "api"
          ? ok(
              JSON.stringify({
                head: {
                  repo: {
                    id: 2,
                    owner: { login: "contributor" },
                    ssh_url: "git@host:contributor/sample-repo.git",
                    html_url: "https://host/gitea/contributor/sample-repo",
                  },
                },
                base: { repo: { id: 1 } },
              }),
            )
          : ok(
              JSON.stringify({
                ...STATUS_PR_VIEW,
                url: "https://host/gitea/example-user/sample-repo/pulls/5",
              }),
            ),
      { resolveRemoteUrl: async () => null },
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });

    expect(target).toMatchObject({
      isCrossRepository: true,
      headOwnerLogin: "contributor",
      headRepositoryUrl: "https://host/gitea/contributor/sample-repo",
    });
    expect(calls).toContainEqual(["api", "repos/{owner}/{repo}/pulls/5"]);
  });

  it("classifies a same-repository pull request on a sub-path Gitea instance as same-repository", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(JSON.stringify({ head: { repo: { id: 1 } }, base: { repo: { id: 1 } } }))
        : ok(
            JSON.stringify({
              ...STATUS_PR_VIEW,
              url: "https://host/gitea/example-user/sample-repo/pulls/5",
            }),
          ),
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });

    expect(target.isCrossRepository).toBe(false);
  });

  it("keeps the origin branch fallback when the server sends no head ref", async () => {
    const { service } = makeService((args) =>
      args[0] === "api"
        ? ok(JSON.stringify({ head: { repo: { id: 1 } }, base: { repo: { id: 1 } } }))
        : ok(JSON.stringify(STATUS_PR_VIEW)),
    );

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 5 });

    expect(target.checkoutRefs).toContainEqual({
      remoteName: "origin",
      remoteRef: "refs/heads/feat/sample-change",
    });
    expect(target.headRefKind).toBe("branch");
  });

  it("prefixes the local branch name with the fork owner for a cross-repository checkout", () => {
    const { service } = makeService(() => ok(""));

    const localBranchName = service.buildPrLocalBranchName?.({
      headRef: "patch-1",
      checkoutTarget: {
        number: 5,
        baseRefName: "main",
        headRefName: "patch-1",
        headOwnerLogin: "contributor",
        headRepositorySshUrl: null,
        headRepositoryUrl: null,
        isCrossRepository: true,
        headTrust: { trusted: false, headRepository: "contributor/sample-repo" },
      },
    });

    expect(localBranchName).toBe("contributor/patch-1");
  });

  it("names the local branch pr-<number> for a same-repo pull-ref-only head", () => {
    const { service } = makeService(() => ok(""));

    const localBranchName = service.buildPrLocalBranchName?.({
      headRef: "refs/pull/5/head",
      checkoutTarget: {
        number: 5,
        baseRefName: "main",
        headRefName: "refs/pull/5/head",
        headOwnerLogin: null,
        headRepositorySshUrl: null,
        headRepositoryUrl: null,
        isCrossRepository: false,
        headTrust: { trusted: false, headRepository: "unknown repository" },
        headRefKind: "pull-ref",
      },
    });

    expect(localBranchName).toBe("pr-5");
  });

  it("prefixes pr-<number> with the fork owner for a pull-ref-only head", () => {
    const { service } = makeService(() => ok(""));

    const localBranchName = service.buildPrLocalBranchName?.({
      headRef: "refs/pull/5/head",
      checkoutTarget: {
        number: 5,
        baseRefName: "main",
        headRefName: "refs/pull/5/head",
        headOwnerLogin: "contributor",
        headRepositorySshUrl: null,
        headRepositoryUrl: null,
        isCrossRepository: true,
        headTrust: { trusted: false, headRepository: "contributor/sample-repo" },
        headRefKind: "pull-ref",
      },
    });

    expect(localBranchName).toBe("contributor/pr-5");
  });

  it("does not double the pr number for a deleted fork's pull-ref-only head", () => {
    const { service } = makeService(() => ok(""));

    const localBranchName = service.buildPrLocalBranchName?.({
      headRef: "refs/pull/5/head",
      checkoutTarget: {
        number: 5,
        baseRefName: "main",
        headRefName: "refs/pull/5/head",
        headOwnerLogin: null,
        headRepositorySshUrl: null,
        headRepositoryUrl: null,
        isCrossRepository: true,
        headTrust: { trusted: false, headRepository: "unknown repository" },
        headRefKind: "pull-ref",
      },
    });

    expect(localBranchName).toBe("pr-5");
  });

  it("returns the pull head ref for default checkout refs", () => {
    const { service } = makeService(() => ok(""));

    expect(service.defaultCheckoutRefs?.({ changeRequestNumber: 5, headRef: "patch-1" })).toEqual([
      { remoteName: "origin", remoteRef: "refs/pull/5/head" },
      { remoteName: "upstream", remoteRef: "refs/pull/5/head" },
    ]);
  });

  it("creates a pull request and parses the resulting JSON number and URL", async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "create") {
        return ok(
          JSON.stringify({
            number: 7,
            url: "https://gitea.com/example-user/sample-repo/pulls/7",
          }),
        );
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const result = await service.createPullRequest({
      cwd: "/repo",
      repo: "example-user/sample-repo",
      title: "New feature",
      head: "feat/new",
      base: "main",
      body: "Body",
    });

    expect(result).toEqual({
      url: "https://gitea.com/example-user/sample-repo/pulls/7",
      number: 7,
    });
    expect(calls[0]).toEqual([
      "pr",
      "create",
      "--no-input",
      "--title",
      "New feature",
      "--body",
      "Body",
      "--head",
      "feat/new",
      "--base",
      "main",
      "--host",
      "https://gitea.com",
      "--repo",
      "example-user/sample-repo",
      "--json",
      "number,url",
    ]);
  });

  it("merges a mergeable pull request with the requested method", async () => {
    const { service, calls } = makeService(() => ok(""));

    const result = await service.mergePullRequest({
      cwd: "/repo",
      prNumber: 5,
      mergeMethod: "squash",
      status: giteaMergeStatus(),
    });

    expect(result).toEqual({ success: true });
    expect(calls[0]).toEqual([
      "pr",
      "merge",
      "5",
      "--method",
      "squash",
      "--yes",
      "--no-input",
      "--host",
      "https://gitea.com",
      "--repo",
      "example-user/sample-repo",
    ]);
  });

  it("refuses to merge a pull request Gitea does not report as mergeable", async () => {
    const { service, calls } = makeService(() => ok(""));

    await expect(
      service.mergePullRequest({
        cwd: "/repo",
        prNumber: 6,
        mergeMethod: "merge",
        status: giteaMergeStatus({
          forgeSpecific: {
            forge: "gitea",
            mergeable: false,
            hasMerged: false,
            ciStatus: "failure",
          },
        }),
      }),
    ).rejects.toThrow(/ready for direct merge/);
    expect(calls).toHaveLength(0);
  });

  it("maps Gitea PR comments and reviews to a neutral timeline", async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify(TIMELINE_ISSUE_COMMENTS));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify(TIMELINE_REVIEWS));
      if (args[0] === "api" && args.at(-1)?.includes("/reviews/2002/comments"))
        return ok(JSON.stringify(TIMELINE_REVIEW_COMMENTS));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(calls).toEqual([
      [
        "pr",
        "view",
        "1",
        "--json",
        expect.any(String),
        "--host",
        "https://gitea.com",
        "--repo",
        "example-user/sample-repo",
      ],
      [
        "api",
        "--host",
        "https://gitea.com",
        "repos/example-user/sample-repo/issues/1/comments?page=1&limit=50",
      ],
      [
        "api",
        "--host",
        "https://gitea.com",
        "repos/example-user/sample-repo/pulls/1/reviews?page=1&limit=50",
      ],
      [
        "api",
        "--host",
        "https://gitea.com",
        "repos/example-user/sample-repo/pulls/1/reviews/2002/comments?page=1&limit=50",
      ],
    ]);
    expect(timeline.error).toBeNull();
    expect(timeline.truncated).toBe(false);
    expect(timeline.items.map((item) => item.id)).toEqual(["1001", "2001", "1003", "2002"]);
    expect(timeline.items[0]).toMatchObject({
      kind: "comment",
      author: "example-user",
      authorUrl: "https://gitea.com/example-user",
      avatarUrl:
        "https://gitea.com/avatars/0000000000000000000000000000000000000000000000000000000000000000",
      body: "Timeline fixture issue comment from gt api.",
      createdAt: Date.parse("2026-06-28T16:15:18Z"),
      url: "https://gitea.com/example-user/sample-repo/pulls/1#issuecomment-1001",
    });
    expect(timeline.items[1]).toMatchObject({
      kind: "review",
      id: "2001",
      reviewState: "commented",
      body: "Timeline fixture general review comment.",
    });
    expect(timeline.items[2]).toMatchObject({
      kind: "comment",
      id: "1003",
      reviewId: "2002",
      location: { path: "README.md", line: 4, threadId: "README.md#pos-4" },
    });
  });

  it("keeps distinct inline locations in separate threads within one review", async () => {
    const reviews = [{ ...TIMELINE_REVIEWS[1], id: 2002, comments_count: 3 }];
    // One review, three inline comments: two share a location (a reply chain),
    // the third sits on a different line. All carry the same review id.
    const reviewComments = [
      { ...TIMELINE_REVIEW_COMMENTS[0], id: 3001, path: "README.md", position: 4 },
      { ...TIMELINE_REVIEW_COMMENTS[0], id: 3002, path: "README.md", position: 4 },
      { ...TIMELINE_REVIEW_COMMENTS[0], id: 3003, path: "README.md", position: 9 },
    ];
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify([]));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify(reviews));
      if (args[0] === "api" && args.at(-1)?.includes("/reviews/2002/comments"))
        return ok(JSON.stringify(reviewComments));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    const threadIds = new Map(
      timeline.items
        .map(locatedCommentThreadId)
        .filter((entry): entry is [string, string | undefined] => entry !== null),
    );
    // Same location means same thread (reply chain); different line means different thread.
    expect(threadIds.get("3001")).toBe("README.md#pos-4");
    expect(threadIds.get("3002")).toBe("README.md#pos-4");
    expect(threadIds.get("3003")).toBe("README.md#pos-9");
    expect(threadIds.get("3003")).not.toBe(threadIds.get("3001"));
  });

  it("maps the Gitea review-comment resolver into location.isResolved", async () => {
    const reviews = [{ ...TIMELINE_REVIEWS[1], id: 2002, comments_count: 3 }];
    // One inline comment per resolution state: resolved (resolver is a user),
    // unresolved (resolver explicitly null), and unknown (resolver field absent).
    const withoutResolver: Record<string, unknown> = { ...TIMELINE_REVIEW_COMMENTS[0], id: 3103 };
    delete withoutResolver.resolver;
    const reviewComments = [
      { ...TIMELINE_REVIEW_COMMENTS[0], id: 3101, resolver: { ...TIMELINE_USER } },
      { ...TIMELINE_REVIEW_COMMENTS[0], id: 3102, resolver: null },
      withoutResolver,
    ];
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify([]));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify(reviews));
      if (args[0] === "api" && args.at(-1)?.includes("/reviews/2002/comments"))
        return ok(JSON.stringify(reviewComments));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    const locations = new Map(
      timeline.items
        .filter((item) => item.kind === "comment" && item.location)
        .map((item) => [item.id, item.kind === "comment" ? item.location : undefined]),
    );
    expect(locations.get("3101")).toMatchObject({ isResolved: true });
    expect(locations.get("3102")).toMatchObject({ isResolved: false });
    expect(locations.get("3103")).toBeDefined();
    expect(locations.get("3103")).not.toHaveProperty("isResolved");
  });

  it("bounds concurrent review-comment fetches during the timeline fan-out", async () => {
    const reviewCount = 12;
    const reviews = Array.from({ length: reviewCount }, (_, index) => ({
      ...TIMELINE_REVIEWS[0],
      id: 5000 + index,
      comments_count: 1,
    }));
    let inFlight = 0;
    let maxInFlight = 0;

    const { service } = makeService(async (args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify([]));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify(reviews));
      if (args[0] === "api" && args.at(-1)?.includes("/comments")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        await Promise.resolve();
        inFlight -= 1;
        return ok(JSON.stringify([]));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("keeps issue comments when the Gitea reviews endpoint fails", async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify(TIMELINE_ISSUE_COMMENTS));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        throw { code: 1, stderr: "404 reviews endpoint not found" };
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(calls).toHaveLength(3);
    expect(timeline).toMatchObject({
      error: null,
      truncated: false,
      items: [
        {
          kind: "comment",
          id: "1001",
          body: "Timeline fixture issue comment from gt api.",
        },
      ],
    });
  });

  it("keeps review summaries and other comments when one inline review comment fetch fails", async () => {
    const reviews = TIMELINE_REVIEWS.map((review) => ({ ...review, comments_count: 1 }));
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify(TIMELINE_ISSUE_COMMENTS));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify(reviews));
      if (args[0] === "api" && args.at(-1)?.includes("/reviews/2001/comments"))
        throw { code: 1, stderr: "500 failed to fetch inline comments" };
      if (args[0] === "api" && args.at(-1)?.includes("/reviews/2002/comments"))
        return ok(JSON.stringify(TIMELINE_REVIEW_COMMENTS));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(calls).toHaveLength(5);
    expect(timeline.error).toBeNull();
    expect(timeline.items.map((item) => item.id)).toEqual(["1001", "2001", "1003", "2002"]);
    expect(timeline.items).toContainEqual(
      expect.objectContaining({
        kind: "comment",
        id: "1003",
        reviewId: "2002",
      }),
    );
  });

  it("fetches a second Gitea comments page when the first page is full", async () => {
    const firstPage = makeTimelineIssueComments(50, 4000);
    const secondPage = makeTimelineIssueComments(10, 4050);
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments?page=1"))
        return ok(JSON.stringify(firstPage));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments?page=2"))
        return ok(JSON.stringify(secondPage));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify([]));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(
      calls
        .filter((call) => call.at(-1)?.includes("/issues/1/comments?"))
        .map((call) => call.at(-1)),
    ).toEqual([
      "repos/example-user/sample-repo/issues/1/comments?page=1&limit=50",
      "repos/example-user/sample-repo/issues/1/comments?page=2&limit=50",
    ]);
    expect(timeline.items).toHaveLength(60);
    expect(timeline.truncated).toBe(false);
  });

  it("flags Gitea timeline truncation after the bounded comments page count", async () => {
    const fullPage = makeTimelineIssueComments(50, 5000);
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify(fullPage));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify([]));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(
      calls
        .filter((call) => call.at(-1)?.includes("/issues/1/comments?"))
        .map((call) => call.at(-1)),
    ).toEqual([
      "repos/example-user/sample-repo/issues/1/comments?page=1&limit=50",
      "repos/example-user/sample-repo/issues/1/comments?page=2&limit=50",
      "repos/example-user/sample-repo/issues/1/comments?page=3&limit=50",
      "repos/example-user/sample-repo/issues/1/comments?page=4&limit=50",
    ]);
    expect(timeline.items).toHaveLength(200);
    expect(timeline.truncated).toBe(true);
  });

  it("uses a single Gitea timeline fetch for a short comments page", async () => {
    const comments = makeTimelineIssueComments(3, 6000);
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "1")
        return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify(comments));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify([]));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(
      calls
        .filter((call) => call.at(-1)?.includes("/issues/1/comments?"))
        .map((call) => call.at(-1)),
    ).toEqual(["repos/example-user/sample-repo/issues/1/comments?page=1&limit=50"]);
    expect(timeline.items).toHaveLength(3);
    expect(timeline.truncated).toBe(false);
  });

  it("maps Gitea review verdict states", async () => {
    const reviews = [
      { ...TIMELINE_REVIEWS[0], id: 1, state: "APPROVED", body: "approved", comments_count: 0 },
      {
        ...TIMELINE_REVIEWS[1],
        id: 2,
        state: "REQUEST_CHANGES",
        body: "needs work",
        comments_count: 0,
      },
    ];
    const { service } = makeService((args) => {
      if (args[0] === "pr") return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments")) return ok("[]");
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?"))
        return ok(JSON.stringify(reviews));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(timeline.items).toMatchObject([
      { kind: "review", id: "1", reviewState: "approved" },
      { kind: "review", id: "2", reviewState: "changes_requested" },
    ]);
  });

  it("drops Gitea system comments from the neutral timeline", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "pr") return ok(JSON.stringify(TIMELINE_PR_VIEW));
      if (args[0] === "api" && args.at(-1)?.includes("/issues/1/comments"))
        return ok(JSON.stringify([{ ...TIMELINE_ISSUE_COMMENTS[0], type: "pull_ref" }]));
      if (args[0] === "api" && args.at(-1)?.includes("/pulls/1/reviews?")) return ok("[]");
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 1,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(timeline.items).toEqual([]);
  });

  it.each([
    ["404 pull request not found", "not_found"],
    ["403 Forbidden", "forbidden"],
    ["401 Unauthorized", "forbidden"],
  ] as const)("returns a neutral %s timeline error", async (stderr, kind) => {
    const { service } = makeService(() => {
      throw { code: 1, stderr };
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 99,
      repoOwner: "example-user",
      repoName: "sample-repo",
    });

    expect(timeline).toMatchObject({
      prNumber: 99,
      repoOwner: "example-user",
      repoName: "sample-repo",
      items: [],
      truncated: false,
      error: { kind },
    });
  });

  it("reports authenticated when a gt account matches the remote host", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "auth" && args[1] === "status") return ok(JSON.stringify(AUTH_STATUS));
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(true);
  });

  it("reports unauthenticated when no gt account matches the remote host", async () => {
    const { service } = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") return ok(JSON.stringify(AUTH_STATUS));
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => "https://git.other.example/team/repo.git" },
    );

    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(false);
  });

  it("maps an authentication failure from gt onto GtAuthenticationError", async () => {
    const { service } = makeService(() => {
      throw { code: 4, stderr: "no account for https://gitea.com" };
    });

    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      GtAuthenticationError,
    );
  });

  it("searches issues and pull requests and maps them to neutral results", async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === "issue") return ok(JSON.stringify([OPEN_ISSUE]));
      if (args[0] === "pr") return ok(JSON.stringify([OPEN_PR]));
      throw new Error(`unexpected gt args: ${args.join(" ")}`);
    });

    const result = await service.searchIssuesAndPrs({ cwd: "/repo", query: "", limit: 10 });

    expect(result.githubFeaturesEnabled).toBe(true);
    expect(result.items).toEqual([
      {
        kind: "change_request",
        number: 5,
        title: "Add sample feature",
        url: "https://gitea.com/example-user/sample-repo/pulls/5",
        state: "open",
        body: "Implements the sample feature",
        labels: ["enhancement", "review"],
        projectPath: "example-user/sample-repo",
        baseRefName: "main",
        headRefName: "feat/sample-change",
        updatedAt: "2026-06-26T10:00:00Z",
      },
      {
        kind: "issue",
        number: 3,
        title: "Login button misaligned",
        url: "https://gitea.com/example-user/sample-repo/issues/3",
        state: "open",
        body: "On mobile the button overflows",
        labels: ["bug"],
        projectPath: "example-user/sample-repo",
        baseRefName: null,
        headRefName: null,
        updatedAt: "2026-06-24T09:00:00Z",
      },
    ]);

    expect(calls.find((args) => args[0] === "issue")).toEqual([
      "issue",
      "list",
      "--state",
      "open",
      "--json",
      expect.any(String),
      "--limit",
      "10",
      "--host",
      "https://gitea.com",
      "--repo",
      "example-user/sample-repo",
    ]);
    expect(calls.find((args) => args[0] === "pr")).toEqual([
      "pr",
      "list",
      "--json",
      expect.any(String),
      "--state",
      "open",
      "--limit",
      "10",
      "--host",
      "https://gitea.com",
      "--repo",
      "example-user/sample-repo",
    ]);
  });

  it("sorts issue and pull request search results by update time", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "issue") return ok(JSON.stringify([OPEN_ISSUE]));
      if (args[0] === "pr") return ok(JSON.stringify([OPEN_PR]));
      throw new Error(`unexpected gt args: ${args.join(" ")}`);
    });

    const result = await service.searchIssuesAndPrs({ cwd: "/repo", query: "" });

    expect(result).toEqual({
      featuresEnabled: true,
      authState: "authenticated",
      githubFeaturesEnabled: true,
      items: [
        {
          kind: "change_request",
          number: 5,
          title: "Add sample feature",
          url: "https://gitea.com/example-user/sample-repo/pulls/5",
          state: "open",
          body: "Implements the sample feature",
          labels: ["enhancement", "review"],
          projectPath: "example-user/sample-repo",
          baseRefName: "main",
          headRefName: "feat/sample-change",
          updatedAt: "2026-06-26T10:00:00Z",
        },
        {
          kind: "issue",
          number: 3,
          title: "Login button misaligned",
          url: "https://gitea.com/example-user/sample-repo/issues/3",
          state: "open",
          body: "On mobile the button overflows",
          labels: ["bug"],
          projectPath: "example-user/sample-repo",
          baseRefName: null,
          headRefName: null,
          updatedAt: "2026-06-24T09:00:00Z",
        },
      ],
    });
  });

  it("restricts search to pull requests when only the PR kind is requested", async () => {
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr") return ok(JSON.stringify([OPEN_PR]));
      throw new Error(`unexpected gt args: ${args.join(" ")}`);
    });

    const result = await service.searchIssuesAndPrs({
      cwd: "/repo",
      query: "sample",
      kinds: ["github-pr"],
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ kind: "change_request", number: 5 });
    expect(calls).toEqual([
      [
        "pr",
        "list",
        "--json",
        expect.any(String),
        "--state",
        "open",
        "--host",
        "https://gitea.com",
        "--repo",
        "example-user/sample-repo",
      ],
    ]);
  });

  it("reports forge features disabled when gt is unavailable or unauthenticated", async () => {
    const missing = makeService(() => ok("[]"), { resolveGtPath: async () => null }).service;
    await expect(missing.searchIssuesAndPrs({ cwd: "/repo", query: "x" })).resolves.toEqual({
      items: [],
      featuresEnabled: false,
      authState: "cli_missing",
      githubFeaturesEnabled: false,
    });

    const unauthenticated = makeService(() => {
      throw { code: 4, stderr: "401 Unauthorized" };
    }).service;
    await expect(unauthenticated.searchIssuesAndPrs({ cwd: "/repo", query: "x" })).resolves.toEqual(
      {
        items: [],
        featuresEnabled: false,
        authState: "unauthenticated",
        githubFeaturesEnabled: false,
      },
    );
  });

  it("rejects search when one requested kind fails for a non-auth reason", async () => {
    const { service } = makeService((args) => {
      if (args[0] === "issue") {
        throw { code: 1, stderr: "temporary Gitea API failure" };
      }
      return ok(JSON.stringify([OPEN_PR]));
    });

    await expect(service.searchIssuesAndPrs({ cwd: "/repo", query: "sample" })).rejects.toThrow(
      GtCommandError,
    );
  });
});

describe("detectGiteaFamilySoftware", () => {
  it("classifies a non-zero 404 Forgejo namespace from authenticated gt as gitea", async () => {
    const runGt = async (args: string[]): Promise<{ stdout: string; stderr: string }> => {
      if (args[0] === "auth") {
        return {
          stdout: JSON.stringify([
            {
              active: true,
              credential_available: true,
              host: "https://git.acme.it",
              user: "alice",
            },
          ]),
          stderr: "",
        };
      }
      throw {
        code: 1,
        stdout: "Not found.",
        stderr: "HTTP/2.0 404 Not Found\nServer: Caddy\n\nError: not found\n",
      };
    };
    const software = await detectGiteaFamilySoftware("git.acme.it", {
      runGt,
    });
    expect(software).toBe("gitea");
  });

  it("reads forgejo from the authenticated gt status line when anonymous access is blocked", async () => {
    const runGt = async (args: string[]): Promise<{ stdout: string; stderr: string }> => {
      if (args[0] === "auth") {
        return {
          stdout: JSON.stringify([
            {
              active: true,
              credential_available: true,
              host: "https://forge.acme.it",
              user: "alice",
            },
          ]),
          stderr: "",
        };
      }
      return { stdout: '{"version":"1.0+gitea"}', stderr: "HTTP/2.0 200 OK\nServer: Caddy\n" };
    };
    const software = await detectGiteaFamilySoftware("forge.acme.it", {
      runGt,
    });
    expect(software).toBe("forgejo");
  });

  it("defaults to gitea when every tier is inconclusive", async () => {
    const software = await detectGiteaFamilySoftware("offline.example.com", {
      runGt: async () => ({ stdout: "[]", stderr: "" }),
    });
    expect(software).toBe("gitea");
  });

  it("resolves gitea when gt instance has an ssh_host with port", async () => {
    const runGt = async (args: string[]): Promise<{ stdout: string; stderr: string }> => {
      if (args[0] === "auth") {
        return {
          stdout: JSON.stringify([
            {
              active: true,
              credential_available: true,
              host: "https://git.example.com",
              user: "example-user",
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "config" && args[1] === "get" && args[2] === "ssh_host") {
        return { stdout: "ssh.example.internal:222\n", stderr: "" };
      }
      throw {
        code: 1,
        stdout: "Not found.",
        stderr: "HTTP/2.0 404 Not Found\nServer: Caddy\n\nError: not found\n",
      };
    };
    const software = await detectGiteaFamilySoftware("ssh.example.internal", {
      runGt,
    });
    expect(software).toBe("gitea");
  });
});

describe("findGtHostForHost & extractCandidateHost", () => {
  it("extracts hostname from candidate strings with ports, users, or protocols", () => {
    expect(extractCandidateHost("ssh.example.internal:222")).toBe("ssh.example.internal");
    expect(extractCandidateHost("git@ssh.example.internal:222")).toBe("ssh.example.internal");
    expect(extractCandidateHost("https://git.example.com:8443")).toBe("git.example.com");
    expect(extractCandidateHost("[::1]:222")).toBe("::1");
    expect(extractCandidateHost("plain-host")).toBe("plain-host");
    expect(extractCandidateHost(undefined)).toBeNull();
    expect(extractCandidateHost("   ")).toBeNull();
  });

  it("matches gt instances when ssh_host has a port suffix", () => {
    const stdout = JSON.stringify([
      {
        active: true,
        credential_available: true,
        host: "https://git.example.com",
        user: "example-user",
      },
    ]);
    const sshHosts = new Map([["https://git.example.com", "ssh.example.internal:222"]]);

    expect(findGtHostForHost(stdout, "ssh.example.internal", sshHosts)).toBe(
      "https://git.example.com",
    );
    expect(findGtHostForHost(stdout, "git.example.com", sshHosts)).toBe("https://git.example.com");
    expect(findGtHostForHost(stdout, "other.host.com", sshHosts)).toBeNull();
  });

  it("matches gt instances by IPv6 with port", () => {
    const stdout = JSON.stringify([
      {
        active: true,
        credential_available: true,
        host: "http://[::1]:3000",
        user: "git",
      },
    ]);
    const sshHosts = new Map([["http://[::1]:3000", "[::1]:2222"]]);

    expect(findGtHostForHost(stdout, "::1", sshHosts)).toBe("http://[::1]:3000");
  });
});

describe("merged pull request head resolution", () => {
  it("resolves head branch from head.label when head.ref is refs/pull/<index>/head", async () => {
    const mergedPrApi = {
      number: 79,
      html_url: "https://gitea.com/example-user/sample-repo/pulls/79",
      title: "Fix issue 78",
      body: "Resolves #78",
      state: "closed",
      merged: true,
      mergeable: true,
      updated_at: "2026-09-23T13:14:52Z",
      labels: [],
      head: {
        label: "feat/fix-issue-78",
        ref: "refs/pull/79/head",
        sha: "12c46a31dcbe9ecd0274fb6e0687fc200fd74649",
        repo: {
          owner: { login: "example-user" },
          name: "sample-repo",
        },
      },
      base: {
        ref: "develop",
        repo: {
          owner: { login: "example-user" },
          name: "sample-repo",
        },
      },
    };

    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") {
        return ok("[]");
      }
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok(JSON.stringify([mergedPrApi]));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "success", statuses: [], total_count: 0 }));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/fix-issue-78",
    });

    expect(status).not.toBeNull();
    expect(status).toMatchObject({
      number: 79,
      title: "Fix issue 78",
      state: "merged",
      isMerged: true,
      headRefName: "feat/fix-issue-78",
      baseRefName: "develop",
    });
  });

  it("passes explicit --host and --repo to gt pr list and pr view when remote URL has embedded token credentials", async () => {
    const customPr = {
      ...OPEN_PR,
      number: 156,
      url: "https://git.example.com/example-org/sample-repo/pulls/156",
      head: "feat/sample-branch",
      head_repo: "example-org/sample-repo",
    };
    const customView = {
      ...STATUS_PR_VIEW,
      number: 156,
      head_sha: "60d3c50baeb4b78c9d4b1a43a6d482591605ec10",
      head: "feat/sample-branch",
    };
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([customPr]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "156") {
          return ok(JSON.stringify(customView));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
          return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveRemoteUrl: async () =>
          "https://example-user:example-token-placeholder@git.example.com/example-org/sample-repo.git",
      },
    );

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-branch",
    });

    expect(status).toMatchObject({
      number: 156,
      repoOwner: "example-org",
      repoName: "sample-repo",
      projectPath: "example-org/sample-repo",
      headRefName: "feat/sample-branch",
    });
    expect(argValue(calls[0], "--host")).toBe("https://git.example.com");
    expect(argValue(calls[0], "--repo")).toBe("example-org/sample-repo");
    expect(calls[1]).toEqual([
      "pr",
      "view",
      "156",
      "--json",
      expect.any(String),
      "--host",
      "https://git.example.com",
      "--repo",
      "example-org/sample-repo",
    ]);
  });

  it("omits --repo and --host flags when origin remote URL cannot be resolved", async () => {
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
          return ok(JSON.stringify(STATUS_PR_VIEW));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
          return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => null },
    );

    await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(calls[0]).not.toContain("--repo");
    expect(calls[0]).not.toContain("--host");
    expect(calls[1]).toEqual([
      "pr",
      "view",
      "5",
      "--json",
      expect.any(String),
      "--host",
      "https://gitea.com",
      "--repo",
      "example-user/sample-repo",
    ]);
    expect(argValue(calls[2]!, "--host")).toBe("https://gitea.com");
  });

  it("derives subpath --host from PR URL for pr view and checks API when origin cannot be resolved", async () => {
    const subpathUrl = "https://git.corp.example:8443/gitea/example-user/sample-repo/pulls/5";
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") {
          return ok(JSON.stringify([{ ...OPEN_PR, url: subpathUrl }]));
        }
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
          return ok(JSON.stringify({ ...STATUS_PR_VIEW, url: subpathUrl }));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
          return ok(JSON.stringify(SAMPLE_COMBINED_STATUS));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => null },
    );

    await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(calls[0]).not.toContain("--repo");
    expect(calls[0]).not.toContain("--host");
    expect(calls[1]).toEqual([
      "pr",
      "view",
      "5",
      "--json",
      expect.any(String),
      "--host",
      "https://git.corp.example:8443/gitea",
      "--repo",
      "example-user/sample-repo",
    ]);
    expect(argValue(calls[2]!, "--host")).toBe("https://git.corp.example:8443/gitea");
  });

  it("omits --repo on pr view and skips explicit repo checks API when neither origin nor PR URL yields a host", async () => {
    const unexpectedUrl = "https://gitea.com/example-user/sample-repo/unexpected/5";
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") {
          return ok(JSON.stringify([{ ...OPEN_PR, url: unexpectedUrl }]));
        }
        if (args[0] === "pr" && args[1] === "view" && args[2] === "5") {
          return ok(JSON.stringify({ ...STATUS_PR_VIEW, url: unexpectedUrl }));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => null },
    );

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(calls[0]).not.toContain("--repo");
    expect(calls[0]).not.toContain("--host");
    expect(calls[1]).not.toContain("--repo");
    expect(calls[1]).not.toContain("--host");
    expect(calls.some((args) => args[0] === "api")).toBe(false);
    expect(status?.headSha).toBe(STATUS_PR_VIEW.head_sha);
  });

  it("reuses head_sha from gt pr list without calling gt pr view", async () => {
    const listItem = { ...OPEN_PR, head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
    const { service, calls } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([listItem]));
      if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
        return ok(JSON.stringify({ state: "success", statuses: [], total_count: 0 }));
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feat/sample-change",
    });

    expect(status?.headSha).toBe(listItem.head_sha);
    expect(status?.checksStatus).toBe("success");
    expect(calls.some((args) => args[0] === "pr" && args[1] === "view")).toBe(false);
  });

  it("distinguishes fork and deleted-fork PRs via head_repo and head_remote_deleted", async () => {
    const forkPr = {
      ...OPEN_PR,
      number: 11,
      head: "feat/collide",
      head_repo: "bob/sample-repo",
      head_remote_deleted: false,
      head_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    };
    const deletedForkPr = {
      ...OPEN_PR,
      number: 12,
      head: "feat/collide",
      head_repo: "",
      head_remote_deleted: true,
      head_sha: "cccccccccccccccccccccccccccccccccccccccc",
    };
    const { service } = makeService((args) => {
      if (args[0] === "pr" && args[1] === "list") {
        return ok(JSON.stringify([forkPr, deletedForkPr]));
      }
      if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
        return ok("[]");
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feat/collide",
      }),
    ).resolves.toBeNull();
  });

  it("does not match a same-owner differently-named fork PR sharing the current branch name", async () => {
    const sameOwnerForkPr = {
      ...OPEN_PR,
      number: 13,
      url: "https://gitea.com/acme/app/pulls/13",
      head: "feat/collide",
      head_repo: "acme/app-fork",
      head_remote_deleted: false,
      head_sha: "dddddddddddddddddddddddddddddddddddddddd",
    };
    const sameRepoPr = {
      ...OPEN_PR,
      number: 14,
      url: "https://gitea.com/acme/app/pulls/14",
      head: "feat/collide",
      head_repo: "acme/app",
      head_remote_deleted: false,
      head_sha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    };
    const forkOnly = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") {
          return ok(JSON.stringify([sameOwnerForkPr]));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/pulls?state=all")) {
          return ok("[]");
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => "https://gitea.com/acme/app.git" },
    );

    await expect(
      forkOnly.service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feat/collide",
      }),
    ).resolves.toBeNull();

    const withSameRepo = makeService(
      (args) => {
        if (args[0] === "pr" && args[1] === "list") {
          return ok(JSON.stringify([sameOwnerForkPr, sameRepoPr]));
        }
        if (args[0] === "api" && args.at(-1)?.includes("/commits/")) {
          return ok(JSON.stringify({ state: "success", statuses: [], total_count: 0 }));
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => "https://gitea.com/acme/app.git" },
    );

    await expect(
      withSameRepo.service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feat/collide",
      }),
    ).resolves.toMatchObject({ number: 14, headSha: sameRepoPr.head_sha });
  });

  it("resolves --host for SSH remotes using gt auth status and ssh_host lookup", async () => {
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          return ok(
            JSON.stringify([
              {
                active: true,
                credential_available: true,
                host: "https://git.corp.example",
                user: "alice",
              },
            ]),
          );
        }
        if (args[0] === "config" && args[1] === "get" && args[2] === "ssh_host") {
          return ok("ssh.corp.example:2222\n");
        }
        if (args[0] === "pr" && args[1] === "list") return ok(JSON.stringify([OPEN_PR]));
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveRemoteUrl: async () =>
          "ssh://git@ssh.corp.example:2222/example-user/sample-repo.git",
      },
    );

    await service.listPullRequests({ cwd: "/repo" });

    const listCall = calls.find((args) => args[0] === "pr" && args[1] === "list");
    expect(argValue(listCall!, "--host")).toBe("https://git.corp.example");
    expect(argValue(listCall!, "--repo")).toBe("example-user/sample-repo");
  });

  it("dedupes concurrent resolveTargetHost auth status probes for the same SSH remote", async () => {
    let authStatusCalls = 0;
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          authStatusCalls += 1;
          return ok(
            JSON.stringify([
              {
                active: true,
                credential_available: true,
                host: "https://git.corp.example",
                user: "alice",
              },
            ]),
          );
        }
        if (args[0] === "config" && args[1] === "get" && args[2] === "ssh_host") {
          return ok("ssh.corp.example:2222\n");
        }
        if (args[0] === "issue" && args[1] === "list") return ok("[]");
        if (args[0] === "pr" && args[1] === "list") return ok("[]");
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveRemoteUrl: async () =>
          "ssh://git@ssh.corp.example:2222/example-user/sample-repo.git",
      },
    );

    await service.searchIssuesAndPrs({ cwd: "/repo", kinds: ["issue", "change_request"] });

    expect(authStatusCalls).toBe(1);
    const issueCall = calls.find((args) => args[0] === "issue" && args[1] === "list");
    const prCall = calls.find((args) => args[0] === "pr" && args[1] === "list");
    expect(argValue(issueCall!, "--host")).toBe("https://git.corp.example");
    expect(argValue(prCall!, "--host")).toBe("https://git.corp.example");
  });

  it("re-probes target host when an in-flight lookup from before invalidate resolves late", async () => {
    const authStatusAStarted = createDeferred<void>();
    const deferredA = createDeferred<GtCommandResult>();
    let authStatusCalls = 0;

    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          authStatusCalls += 1;
          if (authStatusCalls === 1) {
            authStatusAStarted.resolve();
            return deferredA.promise;
          }
          return ok(
            JSON.stringify([
              {
                active: true,
                credential_available: true,
                host: "https://new.corp.example",
                user: "alice",
              },
            ]),
          );
        }
        if (args[0] === "config" && args[1] === "get" && args[2] === "ssh_host") {
          return ok("ssh.corp.example:2222\n");
        }
        if (args[0] === "pr" && args[1] === "list") return ok("[]");
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveRemoteUrl: async () =>
          "ssh://git@ssh.corp.example:2222/example-user/sample-repo.git",
      },
    );

    const requestA = service.listPullRequests({ cwd: "/repo" });
    await authStatusAStarted.promise;
    service.invalidate({ cwd: "/repo" });
    deferredA.resolve(
      ok(
        JSON.stringify([
          {
            active: true,
            credential_available: true,
            host: "https://old.corp.example",
            user: "alice",
          },
        ]),
      ),
    );
    await requestA;

    await service.listPullRequests({ cwd: "/repo" });

    expect(authStatusCalls).toBe(2);
    const listCalls = calls.filter((args) => args[0] === "pr" && args[1] === "list");
    expect(listCalls).toHaveLength(2);
    expect(argValue(listCalls[0]!, "--host")).toBe("https://old.corp.example");
    expect(argValue(listCalls[1]!, "--host")).toBe("https://new.corp.example");
  });

  it("keeps the post-invalidate cached host when an older lookup resolves late", async () => {
    const authStatusAStarted = createDeferred<void>();
    const deferredA = createDeferred<GtCommandResult>();
    let authStatusCalls = 0;

    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          authStatusCalls += 1;
          if (authStatusCalls === 1) {
            authStatusAStarted.resolve();
            return deferredA.promise;
          }
          return ok(
            JSON.stringify([
              {
                active: true,
                credential_available: true,
                host: "https://new.corp.example",
                user: "alice",
              },
            ]),
          );
        }
        if (args[0] === "config" && args[1] === "get" && args[2] === "ssh_host") {
          return ok("ssh.corp.example:2222\n");
        }
        if (args[0] === "pr" && args[1] === "list") return ok("[]");
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      {
        resolveRemoteUrl: async () =>
          "ssh://git@ssh.corp.example:2222/example-user/sample-repo.git",
      },
    );

    const requestA = service.listPullRequests({ cwd: "/repo" });
    await authStatusAStarted.promise;
    service.invalidate({ cwd: "/repo" });
    await service.listPullRequests({ cwd: "/repo" });

    deferredA.resolve(
      ok(
        JSON.stringify([
          {
            active: true,
            credential_available: true,
            host: "https://old.corp.example",
            user: "alice",
          },
        ]),
      ),
    );
    await requestA;

    await service.listPullRequests({ cwd: "/repo" });

    expect(authStatusCalls).toBe(2);
    const listCalls = calls.filter((args) => args[0] === "pr" && args[1] === "list");
    expect(listCalls).toHaveLength(3);
    expect(argValue(listCalls[0]!, "--host")).toBe("https://new.corp.example");
    expect(argValue(listCalls[1]!, "--host")).toBe("https://old.corp.example");
    expect(argValue(listCalls[2]!, "--host")).toBe("https://new.corp.example");
  });

  it("passes --host and --repo when creating a pull request", async () => {
    const { service, calls } = makeService(() =>
      ok(
        JSON.stringify({ number: 10, url: "https://gitea.com/example-user/sample-repo/pulls/10" }),
      ),
    );

    const result = await service.createPullRequest({
      cwd: "/repo",
      title: "New feature",
      head: "feat/new",
      base: "main",
      body: "Body",
    });

    expect(result).toEqual({
      url: "https://gitea.com/example-user/sample-repo/pulls/10",
      number: 10,
    });
    expect(argValue(calls[0], "--host")).toBe("https://gitea.com");
    expect(argValue(calls[0], "--repo")).toBe("example-user/sample-repo");
  });

  it("redacts title and body in GtCommandError when createPullRequest fails", async () => {
    const { service } = makeService(() => {
      throw { code: 1, stderr: "pull request already exists" };
    });

    let caught: unknown;
    try {
      await service.createPullRequest({
        cwd: "/repo",
        title: "SECRET_PR_TITLE_123",
        head: "feat/x",
        base: "main",
        body: "SECRET_PR_BODY_456",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GtCommandError);
    const commandError = caught as GtCommandError;
    expect(commandError.message).not.toContain("SECRET_PR_TITLE_123");
    expect(commandError.message).not.toContain("SECRET_PR_BODY_456");
    expect(commandError.message).toContain("<redacted>");
    expect(commandError.args).not.toContain("SECRET_PR_TITLE_123");
    expect(commandError.args).not.toContain("SECRET_PR_BODY_456");
    expect(argValue(commandError.args, "--title")).toBe("<redacted>");
    expect(argValue(commandError.args, "--body")).toBe("<redacted>");
  });

  it.each([
    {
      label: "single-line",
      rawMessage: "Command failed: gt pr create --title SecretTitle --body SecretBody",
      body: "SecretBody",
      forbidden: ["SecretTitle", "SecretBody"],
    },
    {
      label: "multi-line",
      rawMessage: "Command failed: gt pr create --title SecretTitle --body Line1\nSecretBodyLine2",
      body: "Line1\nSecretBodyLine2",
      forbidden: ["SecretTitle", "Line1", "SecretBodyLine2"],
    },
  ])(
    "redacts empty-stderr $label Command failed fallback when createPullRequest fails",
    async ({ rawMessage, body, forbidden }) => {
      const { service } = makeService(() => {
        throw { code: 1, stderr: "", message: rawMessage };
      });

      let caught: unknown;
      try {
        await service.createPullRequest({
          cwd: "/repo",
          title: "SecretTitle",
          head: "feat/x",
          base: "main",
          body,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(GtCommandError);
      const commandError = caught as GtCommandError;
      for (const secret of forbidden) {
        expect(commandError.stderr).not.toContain(secret);
        expect(commandError.message).not.toContain(secret);
        expect(commandError.args).not.toContain(secret);
      }
      expect(commandError.stderr).toContain("<redacted>");
      expect(commandError.message).toContain("<redacted>");
      expect(argValue(commandError.args, "--title")).toBe("<redacted>");
      expect(argValue(commandError.args, "--body")).toBe("<redacted>");
    },
  );

  it("keeps auth exit code classification without leaking argv when stderr is empty", async () => {
    const { service } = makeService(() => {
      throw {
        code: 4,
        stderr: "",
        message: "Command failed: gt pr create --title SecretTitle --body SecretBody",
      };
    });

    let caught: unknown;
    try {
      await service.createPullRequest({
        cwd: "/repo",
        title: "SecretTitle",
        head: "feat/x",
        base: "main",
        body: "SecretBody",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GtAuthenticationError);
    const authError = caught as GtAuthenticationError;
    expect(authError.stderr).not.toContain("SecretTitle");
    expect(authError.stderr).not.toContain("SecretBody");
    expect(authError.message).not.toContain("SecretTitle");
    expect(authError.message).not.toContain("SecretBody");
  });

  it("fails closed with GtAuthenticationError for unmatched SSH remote across list, create, merge, and status operations", async () => {
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          return ok(
            JSON.stringify([
              {
                active: true,
                credential_available: true,
                host: "https://git.corp.example",
                user: "alice",
              },
            ]),
          );
        }
        if (args[0] === "config" && args[1] === "get" && args[2] === "ssh_host") {
          return ok("ssh.corp.example\n");
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => "git@gitea.com:org/repo.git" },
    );

    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      GtAuthenticationError,
    );
    await expect(service.listIssues({ cwd: "/repo" })).rejects.toBeInstanceOf(
      GtAuthenticationError,
    );
    await expect(
      service.createPullRequest({
        cwd: "/repo",
        title: "Title",
        head: "feat/x",
        base: "main",
        body: "Body",
      }),
    ).rejects.toBeInstanceOf(GtAuthenticationError);
    await expect(
      service.mergePullRequest({
        cwd: "/repo",
        prNumber: 5,
        mergeMethod: "squash",
        status: giteaMergeStatus(),
      }),
    ).rejects.toBeInstanceOf(GtAuthenticationError);
    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feat/x" }),
    ).rejects.toBeInstanceOf(GtAuthenticationError);

    expect(calls.some((args) => args.includes("--repo"))).toBe(false);
    expect(calls.some((args) => args[0] === "pr" || args[0] === "issue" || args[0] === "api")).toBe(
      false,
    );
  });

  it("propagates GtCliMissingError and GtAuthenticationError from gt auth status in resolveTargetHost", async () => {
    const missing = makeService(
      () => {
        throw new Error("should not run");
      },
      {
        resolveRemoteUrl: async () => "git@gitea.com:org/repo.git",
        resolveGtPath: async () => null,
      },
    );
    await expect(missing.service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      GtCliMissingError,
    );
    expect(missing.calls).toEqual([]);

    const unauthenticated = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          throw { code: 4, stderr: "not logged in" };
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => "git@gitea.com:org/repo.git" },
    );
    await expect(unauthenticated.service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      GtAuthenticationError,
    );
    expect(unauthenticated.calls).toHaveLength(1);
    expect(unauthenticated.calls[0]?.slice(0, 2)).toEqual(["auth", "status"]);
  });

  it("falls back to bracketed https://host for IPv6 SSH remote when gt auth status fails with a non-auth error", async () => {
    const { service, calls } = makeService(
      (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          throw { code: 1, stderr: "temporary config lock error" };
        }
        if (args[0] === "pr" && args[1] === "list") {
          return ok("[]");
        }
        throw new Error(`unexpected call: ${args.join(" ")}`);
      },
      { resolveRemoteUrl: async () => "ssh://git@[::1]:2222/org/repo.git" },
    );

    await service.listPullRequests({ cwd: "/repo" });

    const listCall = calls.find((args) => args[0] === "pr" && args[1] === "list");
    expect(listCall).toBeDefined();
    expect(argValue(listCall!, "--host")).toBe("https://[::1]");
    expect(argValue(listCall!, "--repo")).toBe("org/repo");
  });
});

describe("Gitea CLI executable resolution", () => {
  it("forwards the resolved gt executablePath to the command runner", async () => {
    const seenExecutablePaths: Array<string | undefined> = [];
    const service = createGiteaService({
      resolveGtPath: async () => "/opt/gt-cli/bin/gt",
      resolveRemoteUrl: async () => "https://gitea.com/example-user/sample-repo.git",
      runner: async (_args, options) => {
        seenExecutablePaths.push(options.executablePath);
        return ok("[]");
      },
    });

    await service.searchIssuesAndPrs({ cwd: "/repo", query: "sample", kinds: ["github-pr"] });
    expect(seenExecutablePaths).toEqual(["/opt/gt-cli/bin/gt"]);
  });

  it("re-resolves gt and retries when the previously cached executable disappears", async () => {
    let availablePath = "/first/bin/gt";
    const seenExecutablePaths: Array<string | undefined> = [];
    const service = createGiteaService({
      resolveGtPath: async () => availablePath,
      resolveRemoteUrl: async () => "https://gitea.com/example-user/sample-repo.git",
      runner: async (_args, options) => {
        seenExecutablePaths.push(options.executablePath);
        if (options.executablePath !== availablePath) {
          const error = new Error("spawn ENOENT") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
        return ok("[]");
      },
    });

    await service.searchIssuesAndPrs({ cwd: "/repo", query: "first", kinds: ["github-pr"] });
    availablePath = "/second/bin/gt";
    const secondResult = await service.searchIssuesAndPrs({
      cwd: "/repo",
      query: "second",
      kinds: ["github-pr"],
    });

    expect(secondResult.featuresEnabled).toBe(true);
    expect(seenExecutablePaths).toEqual(["/first/bin/gt", "/first/bin/gt", "/second/bin/gt"]);
  });

  it.skipIf(isPlatform("win32"))(
    "probeGiteaHost and detectGiteaFamilySoftware invoke the resolved gt executable",
    async () => {
      const originalPath = process.env.PATH;
      const tempDir = mkdtempSync(join(tmpdir(), "gitea-probe-cli-"));
      const earlierDir = join(tempDir, "earlier-bin");
      const workingDir = join(tempDir, "working-bin");
      mkdirSync(earlierDir);
      mkdirSync(workingDir);

      const shadowingGt = join(earlierDir, "gt");
      const workingGt = join(workingDir, "gt");
      writeFileSync(
        workingGt,
        `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '#!/bin/sh\\nexit 1\\n' > "${shadowingGt}"
  chmod 755 "${shadowingGt}"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '[{"active":true,"credential_available":true,"host":"https://forge.acme.it","user":"alice"}]'
  exit 0
fi
if [ "$1" = "api" ]; then
  printf '{"version":"1.0+gitea"}'
  printf 'HTTP/2.0 200 OK\\n' >&2
  exit 0
fi
exit 1
`,
      );
      chmodSync(workingGt, 0o755);

      process.env.PATH = [earlierDir, workingDir, originalPath].filter(Boolean).join(delimiter);
      try {
        await expect(probeGiteaHost("forge.acme.it")).resolves.toBe(true);
        rmSync(shadowingGt, { force: true });
        await expect(detectGiteaFamilySoftware("forge.acme.it")).resolves.toBe("forgejo");
      } finally {
        process.env.PATH = originalPath;
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});
