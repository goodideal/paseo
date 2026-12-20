import { describe, expect, it, vi } from "vitest";
import { createExternalCommandProcessEnv } from "../server/paseo-env.js";
import {
  GT_BASE_ENV,
  buildGtEnvOverlay,
  extractHttpResponseFromError,
  findGtHostForBaseUrl,
  findGtHostForHost,
  isGtAuthExitCode,
  isGtAuthFailureText,
  normalizeGtLabelNames,
  normalizeInstanceBaseUrl,
  parseGtAuthStatus,
  parseGtHttpStreams,
  redactGtArgs,
  resolveGtHostForHost,
} from "./gitea-gt-cli.js";

describe("buildGtEnvOverlay", () => {
  it("sets default non-interactive gt environment variables", () => {
    const overlay = buildGtEnvOverlay({});
    expect(overlay).toEqual(GT_BASE_ENV);
    expect(overlay.GIT_TERMINAL_PROMPT).toBe("0");
    expect(overlay.GITEA_CLI_NO_UPDATE_NOTIFIER).toBe("1");
  });

  it("deletes a bare GITEA_TOKEN via undefined when no host env var is set", () => {
    const baseEnv = { GITEA_TOKEN: "test-token-value", PATH: "/usr/bin" };
    const overlay = buildGtEnvOverlay(baseEnv);
    expect(Object.hasOwn(overlay, "GITEA_TOKEN")).toBe(true);
    expect(overlay.GITEA_TOKEN).toBeUndefined();

    const childEnv = createExternalCommandProcessEnv("gt", baseEnv, overlay);
    expect(Object.hasOwn(childEnv, "GITEA_TOKEN")).toBe(false);
    expect(childEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(childEnv.GITEA_CLI_NO_UPDATE_NOTIFIER).toBe("1");
  });

  it("deletes GITEA_TOKEN when host env vars are blank or whitespace-only", () => {
    const baseEnv = {
      GITEA_TOKEN: "test-token-value",
      GITEA_CLI_HOST: "   ",
      GITEA_INSTANCE_URL: "",
      GITEA_SERVER_URL: "\t",
    };
    const overlay = buildGtEnvOverlay(baseEnv);
    const childEnv = createExternalCommandProcessEnv("gt", baseEnv, overlay);
    expect(Object.hasOwn(childEnv, "GITEA_TOKEN")).toBe(false);
  });

  it.each(["GITEA_CLI_HOST", "GITEA_INSTANCE_URL", "GITEA_SERVER_URL"] as const)(
    "preserves GITEA_TOKEN when %s is set",
    (hostVar) => {
      const baseEnv = {
        GITEA_TOKEN: "test-token-value",
        [hostVar]: "https://git.example.com",
      };
      const overlay = buildGtEnvOverlay(baseEnv);
      expect(Object.hasOwn(overlay, "GITEA_TOKEN")).toBe(false);

      const childEnv = createExternalCommandProcessEnv("gt", baseEnv, overlay);
      expect(childEnv.GITEA_TOKEN).toBe("test-token-value");
      expect(childEnv[hostVar]).toBe("https://git.example.com");
    },
  );

  it("preserves GITEA_TOKEN when the matching host var is provided in callOverlay", () => {
    const baseEnv = { GITEA_TOKEN: "test-token-value" };
    const overlay = buildGtEnvOverlay(baseEnv, {
      GITEA_CLI_HOST: "https://git.example.com",
      CUSTOM_FLAG: "1",
    });
    const childEnv = createExternalCommandProcessEnv("gt", baseEnv, overlay);
    expect(childEnv.GITEA_TOKEN).toBe("test-token-value");
    expect(childEnv.GITEA_CLI_HOST).toBe("https://git.example.com");
    expect(childEnv.CUSTOM_FLAG).toBe("1");
  });
});

describe("gt auth status and host resolution helpers", () => {
  const sampleAuthStatus = JSON.stringify([
    {
      active: false,
      credential_available: true,
      host: "https://git.example.com/gitea/",
      user: "subpath-user",
      error: null,
    },
    {
      active: true,
      credential_available: false,
      host: "https://broken.example.com",
      user: "broken-user",
      error: "missing credential",
    },
    {
      active: true,
      credential_available: true,
      host: "https://git.example.com",
      user: "root-user",
      error: null,
    },
    {
      active: false,
      credential_available: true,
      host: "https://[2001:db8::1]:3000",
      user: "v6-user",
      error: null,
    },
    {
      active: false,
      credential_available: true,
      host: "   ",
      user: "empty-host",
      error: null,
    },
  ]);

  it("filters unavailable entries and puts active entries first", () => {
    expect(parseGtAuthStatus(sampleAuthStatus).map((entry) => entry.user)).toEqual([
      "root-user",
      "subpath-user",
      "v6-user",
    ]);
  });

  it("returns an empty array for invalid JSON or non-array payloads", () => {
    expect(parseGtAuthStatus("{not-json")).toEqual([]);
    expect(parseGtAuthStatus(JSON.stringify({ host: "https://gitea.com" }))).toEqual([]);
  });

  it("separates root and subpath base URLs in findGtHostForBaseUrl", () => {
    expect(findGtHostForBaseUrl(sampleAuthStatus, "https://git.example.com/")).toBe(
      "https://git.example.com",
    );
    expect(findGtHostForBaseUrl(sampleAuthStatus, "https://git.example.com/gitea")).toBe(
      "https://git.example.com/gitea",
    );
    expect(findGtHostForBaseUrl(sampleAuthStatus, "https://broken.example.com")).toBeNull();
    expect(findGtHostForBaseUrl(sampleAuthStatus, "ftp://git.example.com")).toBeNull();
  });

  it("matches hostnames, IPv6 short/full literals, and ssh_host map entries", () => {
    expect(findGtHostForHost(sampleAuthStatus, "git.example.com")).toBe("https://git.example.com");
    expect(findGtHostForHost(sampleAuthStatus, "2001:db8:0:0:0:0:0:1")).toBe(
      "https://[2001:db8::1]:3000",
    );
    expect(findGtHostForHost(sampleAuthStatus, "[2001:db8::1]")).toBe("https://[2001:db8::1]:3000");

    const sshHosts = new Map([["https://git.example.com/gitea", "ssh.gitea.internal:2222"]]);
    expect(findGtHostForHost(sampleAuthStatus, "ssh.gitea.internal", sshHosts)).toBe(
      "https://git.example.com/gitea",
    );
  });

  it("skips getSshHost when a direct hostname match succeeds", async () => {
    const getSshHost = vi.fn(async () => "ssh.unused.internal");
    const resolved = await resolveGtHostForHost({
      host: "git.example.com",
      authStatusStdout: sampleAuthStatus,
      getSshHost,
    });
    expect(resolved).toBe("https://git.example.com");
    expect(getSshHost).not.toHaveBeenCalled();
  });

  it("looks up ssh_host on demand across deduplicated instances and ignores errors", async () => {
    const duplicatedAuthStatus = JSON.stringify([
      { active: true, credential_available: true, host: "https://git.example.com/" },
      { active: false, credential_available: true, host: "https://git.example.com" },
      { active: false, credential_available: true, host: "https://git.example.com/gitea" },
      { active: false, credential_available: true, host: "https://[2001:db8::2]" },
    ]);
    const getSshHost = vi.fn(async (instanceUrl: string) => {
      if (instanceUrl === "https://git.example.com") {
        throw new Error("config read failed");
      }
      if (instanceUrl === "https://git.example.com/gitea") {
        return "ssh.subpath.internal:2222";
      }
      return "[2001:db8::2]:2222";
    });

    const resolved = await resolveGtHostForHost({
      host: "ssh.subpath.internal",
      authStatusStdout: duplicatedAuthStatus,
      getSshHost,
    });
    expect(resolved).toBe("https://git.example.com/gitea");
    expect(getSshHost.mock.calls.map(([url]) => url)).toEqual([
      "https://git.example.com",
      "https://git.example.com/gitea",
    ]);

    getSshHost.mockClear();
    const resolvedV6 = await resolveGtHostForHost({
      host: "2001:db8:0:0:0:0:0:2",
      authStatusStdout: duplicatedAuthStatus,
      getSshHost,
    });
    expect(resolvedV6).toBe("https://[2001:db8::2]");
  });
});

describe("gt HTTP stream parsing and error extraction", () => {
  it.each([
    [404, "Not Found", '{"message":"not found"}'],
    [429, "Too Many Requests", '{"message":"rate limited"}'],
    [401, "Unauthorized", '{"message":"invalid token"}'],
    [403, "Forbidden", '{"message":"forbidden"}'],
  ])("parses HTTP %i headers from stderr with body on stdout", (status, reason, body) => {
    const stderr = [
      `HTTP/2.0 ${status} ${reason}`,
      "Content-Type: application/json",
      "Retry-After: 120",
      "",
      `Error: HTTP ${status}: ${reason}`,
    ].join("\r\n");

    const parsed = parseGtHttpStreams(`${body}\n`, stderr);
    expect(parsed.status).toBe(status);
    expect(parsed.body).toBe(body);
    expect(parsed.headers.get("retry-after")).toBe("120");
    expect(parsed.headers.get("content-type")).toBe("application/json");
  });

  it("ignores proxy startup diagnostics before the HTTP status line on stderr", () => {
    const stderr = [
      "proxy: dialing socks5://127.0.0.1:1080",
      "HTTP/1.1 404 Not Found",
      "X-Total-Count: 0",
      "",
      "Error: HTTP 404",
    ].join("\n");

    const parsed = parseGtHttpStreams('{"message":"missing"}', stderr);
    expect(parsed.status).toBe(404);
    expect(parsed.headers.get("x-total-count")).toBe("0");
    expect(parsed.body).toBe('{"message":"missing"}');
  });

  it("prefers stdout HTTP headers when present", () => {
    const stdout = "HTTP/2.0 200 OK\r\nX-Total-Count: 7\r\n\r\n[]";
    const parsed = parseGtHttpStreams(stdout, "");
    expect(parsed.status).toBe(200);
    expect(parsed.headers.get("x-total-count")).toBe("7");
    expect(parsed.body).toBe("[]");
  });

  it("extracts Buffer streams and exit codes from thrown errors", () => {
    const parsed = extractHttpResponseFromError({
      code: 4,
      stdout: Buffer.from('{"message":"token expired"}'),
      stderr: Buffer.from(
        "HTTP/2.0 401 Unauthorized\r\nContent-Type: application/json\r\n\r\nError: unauthorized",
      ),
    });
    expect(parsed.status).toBe(401);
    expect(parsed.exitCode).toBe(4);
    expect(parsed.body).toBe('{"message":"token expired"}');

    const withExitCode = extractHttpResponseFromError({
      exitCode: 1,
      stdout: "",
      stderr: "HTTP/1.1 500 Internal Server Error\n\nError: boom",
    });
    expect(withExitCode.exitCode).toBe(1);
    expect(withExitCode.status).toBe(500);
  });
});

describe("gt auth failure detection and argument redaction", () => {
  it.each([
    "no account for git.example.com",
    "credential unavailable for https://git.example.com",
    "GITEA_TOKEN was rejected by the server",
    "GITEA_TOKEN requires GITEA_CLI_HOST or GITEA_INSTANCE_URL matching the selected instance",
    "token lacks read:repository scope",
    "HTTP/1.1 401 Unauthorized",
    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n\r\nError: unauthorized",
    "HTTP/2.0 401\r\n\r\n",
    "401 Unauthorized",
    "not logged in",
  ])("classifies %j as an auth failure", (message) => {
    expect(isGtAuthFailureText(message)).toBe(true);
  });

  it.each([
    "Error: not found (HTTP 404 GET /api/v1/repos/owner/repo/pulls/401)",
    "HTTP/2.0 404 Not Found\r\nContent-Length: 401\r\n\r\nError: not found (HTTP 404 GET /api/v1/repos/owner/repo/pulls/401)",
    "HTTP/2.0 429 Too Many Requests\r\nContent-Length: 401\r\nRetry-After: 60\r\n\r\nError: HTTP 429",
    "HTTP/2.0 403 Forbidden\r\nContent-Length: 401\r\n\r\nError: permission denied by the Gitea instance: Forbidden",
  ])(
    "does not treat non-401 HTTP errors mentioning 401 in paths or headers as auth failures: %j",
    (message) => {
      expect(isGtAuthFailureText(message)).toBe(false);
    },
  );

  it("does not misclassify ordinary HTTP 403 permission denial as an auth failure", () => {
    const text = "permission denied by the Gitea instance: Forbidden";
    expect(isGtAuthFailureText(text)).toBe(false);
    expect(isGtAuthExitCode({ exitCode: 1, stderr: text })).toBe(false);
    expect(isGtAuthExitCode({ code: 4 })).toBe(true);
    expect(isGtAuthExitCode({ exitCode: 4 })).toBe(true);
    expect(isGtAuthExitCode({ code: 2 })).toBe(false);
    expect(isGtAuthExitCode(null)).toBe(false);
  });

  it("redacts values for --title, --body, and --description", () => {
    expect(
      redactGtArgs([
        "pr",
        "create",
        "--title",
        "Secret PR title",
        "--body",
        "Sensitive body",
        "--description",
        "Sensitive description",
        "--base",
        "main",
      ]),
    ).toEqual([
      "pr",
      "create",
      "--title",
      "<redacted>",
      "--body",
      "<redacted>",
      "--description",
      "<redacted>",
      "--base",
      "main",
    ]);
  });

  it("normalizes label shapes and instance base URLs", () => {
    expect(normalizeGtLabelNames(["bug", { name: "enhancement" }])).toEqual(["bug", "enhancement"]);
    expect(normalizeGtLabelNames(undefined)).toEqual([]);
    expect(normalizeInstanceBaseUrl("  https://git.example.com/gitea/// ")).toBe(
      "https://git.example.com/gitea",
    );
    expect(normalizeInstanceBaseUrl("not-a-url")).toBeNull();
  });
});
