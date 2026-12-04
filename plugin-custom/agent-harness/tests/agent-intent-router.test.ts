import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentIntentRouter,
  clearCredentialFileCache,
  DEFAULT_HUB_CHAT_ENDPOINT,
  discoverCandidateRouterKeys,
  extractRouterPayloadFromText,
  resolveRouterEndpointUrl,
} from "../server/agent-intent-router.js";
import { clearRepoFingerprintCache, detectRepoFingerprint } from "../server/repo-fingerprint.js";
import { resolveEffectiveHarnessConfig } from "../shared/config-resolver.js";
import { DEFAULT_AGENT_HARNESS_SETTINGS } from "../shared/settings.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeHubJsonResponse(content: unknown, status = 200): Response {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({
      choices: [{ message: { content: text } }],
    }),
  } as unknown as Response;
}

afterEach(() => {
  clearRepoFingerprintCache();
  clearCredentialFileCache();
  for (const dir of tmpDirs.splice(0, tmpDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectRepoFingerprint", () => {
  it("detects backend-only stacks (pom.xml, go.mod, Cargo.toml, pyproject.toml) without frontend markers", () => {
    const mavenDir = makeTempDir("fp-maven-");
    fs.writeFileSync(path.join(mavenDir, "pom.xml"), "<project/>", "utf8");
    const mavenFp = detectRepoFingerprint(mavenDir);
    expect(mavenFp.hasFrontend).toBe(false);
    expect(mavenFp.hasBackendOnlyStack).toBe(true);
    expect(mavenFp.tags).toContain("jvm");

    const goDir = makeTempDir("fp-go-");
    fs.writeFileSync(path.join(goDir, "go.mod"), "module example.com/app\n", "utf8");
    const goFp = detectRepoFingerprint(goDir);
    expect(goFp.hasFrontend).toBe(false);
    expect(goFp.hasBackendOnlyStack).toBe(true);
    expect(goFp.tags).toContain("go");

    const rustDir = makeTempDir("fp-rust-");
    fs.writeFileSync(path.join(rustDir, "Cargo.toml"), '[package]\nname = "svc"\n', "utf8");
    const rustFp = detectRepoFingerprint(rustDir);
    expect(rustFp.hasFrontend).toBe(false);
    expect(rustFp.hasBackendOnlyStack).toBe(true);
    expect(rustFp.tags).toContain("rust");

    const pyDir = makeTempDir("fp-py-");
    fs.writeFileSync(path.join(pyDir, "pyproject.toml"), '[project]\nname = "api"\n', "utf8");
    const pyFp = detectRepoFingerprint(pyDir);
    expect(pyFp.hasFrontend).toBe(false);
    expect(pyFp.hasBackendOnlyStack).toBe(true);
    expect(pyFp.tags).toContain("python");
  });

  it("detects frontend stacks via config files, packages/app, and package.json deps", () => {
    const reactDir = makeTempDir("fp-react-");
    fs.writeFileSync(
      path.join(reactDir, "package.json"),
      JSON.stringify({ dependencies: { react: "^19.0.0", unistyles: "^3.0.0" } }),
      "utf8",
    );
    const reactFp = detectRepoFingerprint(reactDir);
    expect(reactFp.hasFrontend).toBe(true);
    expect(reactFp.hasBackendOnlyStack).toBe(false);
    expect(reactFp.tags).toContain("react");

    const monorepoDir = makeTempDir("fp-monorepo-");
    fs.mkdirSync(path.join(monorepoDir, "packages", "app"), { recursive: true });
    fs.writeFileSync(path.join(monorepoDir, "go.mod"), "module mixed\n", "utf8");
    const monoFp = detectRepoFingerprint(monorepoDir);
    expect(monoFp.hasFrontend).toBe(true);
    expect(monoFp.hasBackendOnlyStack).toBe(false);

    // JS/TS monorepo with root package.json + apps/web/package.json (React)
    const appsWebDir = makeTempDir("fp-apps-web-");
    fs.writeFileSync(
      path.join(appsWebDir, "package.json"),
      JSON.stringify({ name: "monorepo-root", private: true }),
      "utf8",
    );
    fs.mkdirSync(path.join(appsWebDir, "apps", "web"), { recursive: true });
    fs.writeFileSync(
      path.join(appsWebDir, "apps", "web", "package.json"),
      JSON.stringify({ dependencies: { react: "^19.0.0" } }),
      "utf8",
    );
    const appsWebFp = detectRepoFingerprint(appsWebDir);
    expect(appsWebFp.hasFrontend).toBe(true);
    expect(appsWebFp.hasBackendOnlyStack).toBe(false);

    // Bare JS/TS package.json without JVM/Go/Rust/Python does not falsely block ui
    const bareNodeDir = makeTempDir("fp-bare-node-");
    fs.writeFileSync(
      path.join(bareNodeDir, "package.json"),
      JSON.stringify({ name: "workspace", private: true }),
      "utf8",
    );
    const bareNodeFp = detectRepoFingerprint(bareNodeDir);
    expect(bareNodeFp.hasBackendOnlyStack).toBe(false);
  });

  it("caches fingerprint for 5 minutes and clears cleanly on clearRepoFingerprintCache", () => {
    const dir = makeTempDir("fp-cache-");
    fs.writeFileSync(path.join(dir, "go.mod"), "module cached\n", "utf8");
    const first = detectRepoFingerprint(dir);
    expect(first.hasBackendOnlyStack).toBe(true);

    // Mutate directory on disk while cached -> cache returns previous result
    fs.writeFileSync(path.join(dir, "vite.config.ts"), "export default {};\n", "utf8");
    const second = detectRepoFingerprint(dir);
    expect(second.hasBackendOnlyStack).toBe(true);

    clearRepoFingerprintCache();
    const third = detectRepoFingerprint(dir);
    expect(third.hasFrontend).toBe(true);
    expect(third.hasBackendOnlyStack).toBe(false);
  });

  it("returns neutral fingerprint for missing or empty cwd", () => {
    expect(detectRepoFingerprint(null)).toEqual({
      cwd: "",
      hasFrontend: false,
      hasBackendOnlyStack: false,
      tags: [],
    });
    expect(detectRepoFingerprint("/non-existent-repo-path-99999")).toEqual({
      cwd: "/non-existent-repo-path-99999",
      hasFrontend: false,
      hasBackendOnlyStack: false,
      tags: [],
    });
  });
});

describe("resolveRouterEndpointUrl", () => {
  it("normalizes empty, origin-only, /v1, /v1beta/openai, and full completions URLs", () => {
    expect(resolveRouterEndpointUrl("")).toBe(DEFAULT_HUB_CHAT_ENDPOINT);
    expect(resolveRouterEndpointUrl(undefined)).toBe(DEFAULT_HUB_CHAT_ENDPOINT);
    expect(resolveRouterEndpointUrl("https://llm.ezcloud.cc")).toBe(DEFAULT_HUB_CHAT_ENDPOINT);
    expect(resolveRouterEndpointUrl("https://llm.ezcloud.cc/v1/")).toBe(DEFAULT_HUB_CHAT_ENDPOINT);
    expect(resolveRouterEndpointUrl("http://127.0.0.1:27002/v1")).toBe(
      "http://127.0.0.1:27002/v1/chat/completions",
    );
    expect(resolveRouterEndpointUrl("https://proxy.example/v1beta/openai")).toBe(
      "https://proxy.example/v1beta/openai/chat/completions",
    );
    expect(resolveRouterEndpointUrl("https://custom.example/proxy/chat/completions")).toBe(
      "https://custom.example/proxy/chat/completions",
    );
    expect(resolveRouterEndpointUrl("not-a-valid-url")).toBe(DEFAULT_HUB_CHAT_ENDPOINT);
  });
});

describe("discoverCandidateRouterKeys", () => {
  it("discovers credentials in priority order, deduplicates, and ignores redacted placeholders", () => {
    const home = makeTempDir("router-keys-");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });

    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-claude-1" } }),
    );
    fs.writeFileSync(
      path.join(home, ".pi", "agent", "models.json"),
      JSON.stringify({ providers: { headroom: { apiKey: "sk-pi-2" } } }),
    );
    fs.writeFileSync(
      path.join(home, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-codex-3" }),
    );
    fs.writeFileSync(
      path.join(home, ".config", "opencode", "opencode.json"),
      JSON.stringify({ provider: { custom: { options: { apiKey: "sk-claude-1" } } } }),
    );

    const keys = discoverCandidateRouterKeys({
      config: { routerApiKey: "***" },
      homeDir: home,
      env: { HARNESS_ROUTER_API_KEY: "sk-env-0" },
    });

    expect(keys).toEqual([
      { source: "env.HARNESS_ROUTER_API_KEY", key: "sk-env-0" },
      { source: "file:claude", key: "sk-claude-1" },
      { source: "file:pi", key: "sk-pi-2" },
      { source: "file:codex", key: "sk-codex-3" },
    ]);
  });
});

describe("extractRouterPayloadFromText", () => {
  it("parses raw JSON, fenced JSON blocks, and brace-enclosed substrings", () => {
    expect(extractRouterPayloadFromText('{"role":"backend","confidence":0.9}')).toEqual({
      role: "backend",
      confidence: 0.9,
    });
    expect(
      extractRouterPayloadFromText(
        'Result:\n```json\n{"role":"ui","tier":"standard","confidence":0.88}\n```',
      ),
    ).toEqual({ role: "ui", tier: "standard", confidence: 0.88 });
    expect(
      extractRouterPayloadFromText('Here you go: {"role":"qa","confidence":0.91} done.'),
    ).toEqual({ role: "qa", confidence: 0.91 });
    expect(extractRouterPayloadFromText("not json at all")).toBeNull();
  });
});

describe("AgentIntentRouter (CoDevAI-Hub HTTP)", () => {
  const baseConfig = resolveEffectiveHarnessConfig({
    ...DEFAULT_AGENT_HARNESS_SETTINGS,
    routerEnabled: true,
    routerEndpoint: "https://llm.ezcloud.cc/v1/chat/completions",
    routerModel: "gemini-lite",
    routerEffort: "low",
    routerConfidenceThreshold: 0.85,
    routerTimeoutMs: 6000,
  });

  it("posts OpenAI chat completion request with explicit role catalog including general and caches result", async () => {
    const repoDir = makeTempDir("router-http-");
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ dependencies: { react: "^19.0.0" } }),
    );

    const homeDir = makeTempDir("router-home-");
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-claude-live" } }),
    );

    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      makeHubJsonResponse({
        role: "ui",
        tier: "plan",
        phase: "design",
        confidence: 0.94,
        reason: "React UI architecture",
      }),
    );

    const router = new AgentIntentRouter({
      fetchImpl,
      homeDir,
      env: {},
    });

    const first = await router.route({
      prompt: "重构侧边栏和桌面悬浮窗视觉层级",
      cwd: repoDir,
      config: baseConfig,
      candidateRoles: ["ui", "backend", "general"],
    });

    expect(first).toMatchObject({
      role: "ui",
      tier: "plan",
      phase: "design",
      confidence: 0.94,
      cached: false,
      routerModel: "gemini-lite",
      routerEndpoint: DEFAULT_HUB_CHAT_ENDPOINT,
    });
    expect(first?.matchedRule).toContain("semantic_http:gemini-lite");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(DEFAULT_HUB_CHAT_ENDPOINT);
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe(
      "Bearer sk-claude-live",
    );
    const parsedBody = JSON.parse(String(init?.body)) as {
      model: string;
      max_tokens: number;
      reasoning_effort?: string;
      messages: Array<{ content: string }>;
    };
    expect(parsedBody.model).toBe("gemini-lite");
    expect(parsedBody.max_tokens).toBe(1024);
    expect(parsedBody.reasoning_effort).toBe("low");
    expect(parsedBody.messages[1]?.content).toContain('"general":');
    expect(parsedBody.messages[1]?.content).toContain("react");

    // Second identical prompt hits LRU cache
    const second = await router.route({
      prompt: "重构侧边栏和桌面悬浮窗视觉层级",
      cwd: repoDir,
      config: baseConfig,
      candidateRoles: ["ui", "backend", "general"],
    });
    expect(second?.cached).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries on HTTP 401/403 across credential sources and sticks to working key", async () => {
    const homeDir = makeTempDir("router-failover-");
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-bad-claude" } }),
    );
    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "models.json"),
      JSON.stringify({ providers: { headroom: { apiKey: "sk-good-pi" } } }),
    );

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeHubJsonResponse({ error: "unauthorized" }, 401))
      .mockResolvedValue(
        makeHubJsonResponse({
          role: "backend",
          tier: "standard",
          phase: "exec",
          confidence: 0.91,
          reason: "Backend API fix",
        }),
      );

    const router = new AgentIntentRouter({ fetchImpl, homeDir, env: {} });
    const res1 = await router.route({
      prompt: "排查订单接口偶尔返回 500 的竞态问题",
      cwd: makeTempDir("repo-a-"),
      config: baseConfig,
    });
    expect(res1?.role).toBe("backend");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((fetchImpl.mock.calls[0]![1]!.headers as Record<string, string>).Authorization).toBe(
      "Bearer sk-bad-claude",
    );
    expect((fetchImpl.mock.calls[1]![1]!.headers as Record<string, string>).Authorization).toBe(
      "Bearer sk-good-pi",
    );

    // Next distinct prompt reuses sticky working key first (1 HTTP request)
    const res2 = await router.route({
      prompt: "给缓存层加上单飞锁防止击穿",
      cwd: makeTempDir("repo-b-"),
      config: baseConfig,
    });
    expect(res2?.role).toBe("backend");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect((fetchImpl.mock.calls[2]![1]!.headers as Record<string, string>).Authorization).toBe(
      "Bearer sk-good-pi",
    );
  });

  it("coerces fast -> standard for handoff envelopes and detailed prompts (>600 chars)", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      makeHubJsonResponse({
        role: "backend",
        tier: "fast",
        phase: "exec",
        confidence: 0.95,
        reason: "Quick edit",
      }),
    );
    const config = { ...baseConfig, routerApiKey: "sk-explicit" };
    const router = new AgentIntentRouter({
      fetchImpl,
      homeDir: makeTempDir("empty-home-"),
      env: {},
    });

    const handoffDecision = await router.route({
      prompt:
        '<paseo-system version="1" kind="agent-message" source-agent-id="agt_1">\n实现用户权限校验模块并补充单元测试\n</paseo-system>',
      config,
    });
    expect(handoffDecision?.tier).toBe("standard");
    expect(handoffDecision?.phase).toBe("exec");

    const longPrompt = "实现服务限流与熔断策略，".repeat(80);
    const longDecision = await router.route({
      prompt: longPrompt,
      config,
    });
    expect(longDecision?.tier).toBe("standard");
    expect(longDecision?.phase).toBe("exec");

    const shortDecision = await router.route({
      prompt: "把 README 里的拼写错误修一下",
      config,
    });
    expect(shortDecision?.tier).toBe("fast");
  });

  it("emits router.fallback trace without leaking keys on low confidence, missing key, HTTP error, or abort", async () => {
    const traces: Array<{ event: string; level?: string; detail?: Record<string, unknown> }> = [];
    const noKeyRouter = new AgentIntentRouter({
      fetchImpl: vi.fn<typeof fetch>(),
      homeDir: makeTempDir("nokey-home-"),
      env: {},
      onRecordTrace: (entry) => traces.push(entry),
    });
    expect(
      await noKeyRouter.route({
        prompt: "设计新权限模型",
        config: baseConfig,
      }),
    ).toBeNull();
    expect(traces.at(-1)?.event).toBe("router.fallback");
    expect(traces.at(-1)?.detail?.reason).toBe("missing_api_key");

    const secretKey = "sk-super-secret-do-not-leak";
    const errFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(makeHubJsonResponse({ role: "ui", tier: "plan", confidence: 0.4 }))
      .mockResolvedValueOnce(makeHubJsonResponse({ error: "bad gateway" }, 502))
      .mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));

    const traceRouter = new AgentIntentRouter({
      fetchImpl: errFetch,
      homeDir: makeTempDir("trace-home-"),
      env: {},
      onRecordTrace: (entry) => traces.push(entry),
    });
    const keyedConfig = { ...baseConfig, routerApiKey: secretKey };

    expect(await traceRouter.route({ prompt: "模棱两可的任务 A", config: keyedConfig })).toBeNull();
    expect(await traceRouter.route({ prompt: "模棱两可的任务 B", config: keyedConfig })).toBeNull();
    expect(await traceRouter.route({ prompt: "模棱两可的任务 C", config: keyedConfig })).toBeNull();

    const serialized = JSON.stringify(traces);
    expect(serialized).not.toContain(secretKey);
    expect(traces.map((t) => t.detail?.reason)).toEqual([
      "missing_api_key",
      "low_confidence",
      "http_error",
      "timeout",
    ]);
  });

  it("shares LRU cache across worktree directories under the same main git repo root", async () => {
    const mainRepo = makeTempDir("wt-main-");
    fs.mkdirSync(path.join(mainRepo, ".git", "worktrees", "feat-1"), { recursive: true });
    const wtDir = makeTempDir("wt-leaf-");
    fs.writeFileSync(
      path.join(wtDir, ".git"),
      `gitdir: ${path.join(mainRepo, ".git", "worktrees", "feat-1")}\n`,
    );

    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      makeHubJsonResponse({
        role: "backend",
        tier: "standard",
        phase: "exec",
        confidence: 0.92,
        reason: "Shared repo route",
      }),
    );

    const router = new AgentIntentRouter({
      fetchImpl,
      homeDir: makeTempDir("wt-home-"),
      env: {},
    });
    const config = { ...baseConfig, routerApiKey: "sk-wt" };

    const r1 = await router.route({
      prompt: "为登录接口添加限流检查",
      cwd: mainRepo,
      config,
    });
    const r2 = await router.route({
      prompt: "为登录接口添加限流检查",
      cwd: wtDir,
      config,
    });

    expect(r1?.cached).toBe(false);
    expect(r2?.cached).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("excludes UI candidates on backend-only repositories and separates normal vs [Handoff] cache entries", async () => {
    const goRepo = makeTempDir("router-go-only-");
    fs.writeFileSync(path.join(goRepo, "go.mod"), "module example.com/api\n", "utf8");

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeHubJsonResponse({
          role: "ui",
          tier: "fast",
          phase: "exec",
          confidence: 0.94,
          reason: "Small edit",
        }),
      )
      .mockResolvedValueOnce(
        makeHubJsonResponse({
          role: "backend",
          tier: "fast",
          phase: "exec",
          confidence: 0.94,
          reason: "Handoff edit",
        }),
      );

    const router = new AgentIntentRouter({
      fetchImpl,
      homeDir: makeTempDir("go-home-"),
      env: {},
    });
    const config = { ...baseConfig, routerApiKey: "sk-go" };

    // Backend-only repo removes ui from candidateRoles and coerces returned 'ui' -> 'general'
    const first = await router.route({
      prompt: "把注释拼写修一下",
      cwd: goRepo,
      config,
    });
    expect(first?.role).toBe("general");
    expect(first?.tier).toBe("fast");
    const firstBody = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)) as {
      messages: Array<{ content: string }>;
    };
    expect(firstBody.messages[1]!.content).not.toContain('- "ui":');

    // Identical short prompt with [Handoff] title must NOT hit the cached fast decision
    const second = await router.route({
      prompt: "把注释拼写修一下",
      title: "[Handoff] Fix backend handler",
      cwd: goRepo,
      config,
    });
    expect(second?.cached).toBe(false);
    expect(second?.tier).toBe("standard");
    expect(second?.phase).toBe("exec");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries once without reasoning_effort on HTTP 400/422 and separates cache entries by routerEffort", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeHubJsonResponse({ error: "unsupported field reasoning_effort" }, 400),
      )
      .mockResolvedValueOnce(
        makeHubJsonResponse({
          role: "backend",
          tier: "standard",
          phase: "exec",
          confidence: 0.91,
          reason: "Compat retry succeeded",
        }),
      )
      .mockResolvedValueOnce(
        makeHubJsonResponse({
          role: "architect",
          tier: "plan",
          phase: "design",
          confidence: 0.93,
          reason: "Higher effort decision",
        }),
      );

    const router = new AgentIntentRouter({
      fetchImpl,
      homeDir: makeTempDir("router-effort-"),
      env: {},
    });

    const first = await router.route({
      prompt: "排查异步队列偶发超时问题",
      config: { ...baseConfig, routerApiKey: "sk-effort", routerEffort: "low" },
    });
    expect(first?.role).toBe("backend");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const req1Body = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)) as Record<
      string,
      unknown
    >;
    const req2Body = JSON.parse(String(fetchImpl.mock.calls[1]![1]!.body)) as Record<
      string,
      unknown
    >;
    expect(req1Body.reasoning_effort).toBe("low");
    expect(req1Body.max_tokens).toBe(1024);
    expect("reasoning_effort" in req2Body).toBe(false);
    expect(req2Body.max_tokens).toBe(1024);

    // Changing routerEffort must bypass the previous cached result
    const second = await router.route({
      prompt: "排查异步队列偶发超时问题",
      config: { ...baseConfig, routerApiKey: "sk-effort", routerEffort: "medium" },
    });
    expect(second?.cached).toBe(false);
    expect(second?.role).toBe("architect");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const req3Body = JSON.parse(String(fetchImpl.mock.calls[2]![1]!.body)) as Record<
      string,
      unknown
    >;
    expect(req3Body.reasoning_effort).toBe("medium");
  });

  it("coerces cross-domain full-stack prompts and multi-layer handoffs away from narrow fe-developer/ui roles", async () => {
    const fullstackRepo = makeTempDir("fullstack-repo-");
    fs.writeFileSync(
      path.join(fullstackRepo, "package.json"),
      JSON.stringify({ name: "hub", dependencies: { react: "^19.0.0", express: "^5.0.0" } }),
    );
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeHubJsonResponse({
          role: "ui",
          tier: "fast",
          phase: "exec",
          confidence: 0.93,
          reason: "Mentions screenshots",
        }),
      )
      .mockResolvedValueOnce(
        makeHubJsonResponse({
          role: "ui",
          tier: "standard",
          phase: "exec",
          confidence: 0.92,
          reason: "Includes frontend component",
        }),
      );

    const router = new AgentIntentRouter({
      fetchImpl,
      homeDir: makeTempDir("fullstack-home-"),
      env: {},
    });
    const config = { ...baseConfig, routerApiKey: "sk-fullstack" };

    // Full-stack handoff mentioning ADR-0013 / control-plane / R35 screenshots must coerce ui -> general & fast -> standard
    const handoffDecision = await router.route({
      prompt:
        '<paseo-system version="1" kind="agent-message">Take over Agent Hub M1.5 delivery: docs/adr/0013-git-backed-asset-sources.md, control-plane DB index, R35 screenshots.</paseo-system>',
      title: "[Handoff] Agent Hub M1.5 delivery",
      cwd: fullstackRepo,
      config,
    });
    expect(handoffDecision?.role).toBe("general");
    expect(handoffDecision?.tier).toBe("standard");
    expect(handoffDecision?.phase).toBe("exec");

    // Cross-domain prompt touching both web/src/ and src/services/ must coerce ui -> general
    const mixedDecision = await router.route({
      prompt:
        "更新 web/src/features/agent-hub/BundleModal.tsx 并联动 src/services/agent-hub/bundle-analyzer-service.ts",
      cwd: fullstackRepo,
      config,
    });
    expect(mixedDecision?.role).toBe("general");
    expect(mixedDecision?.tier).toBe("standard");

    // Backend-only stack must NOT coerce backend -> general even if prompt mentions a .tsx file
    const goOnlyRepo = makeTempDir("go-only-mixed-");
    fs.writeFileSync(path.join(goOnlyRepo, "go.mod"), "module example.com/svc\ngo 1.24\n");
    fetchImpl.mockResolvedValueOnce(
      makeHubJsonResponse({
        role: "backend",
        tier: "standard",
        phase: "exec",
        confidence: 0.93,
        reason: "Backend service fix",
      }),
    );
    const goMixed = await router.route({
      prompt: "修复 internal/service/auth.go 接口并说明给 web/src/Login.tsx 的错误码",
      cwd: goOnlyRepo,
      config,
    });
    expect(goMixed?.role).toBe("backend");

    // Explicit candidateRoles must not collide with cached un-scoped general coercion
    fetchImpl.mockResolvedValueOnce(
      makeHubJsonResponse({
        role: "ui",
        tier: "standard",
        phase: "exec",
        confidence: 0.94,
        reason: "Explicitly scoped ui candidate",
      }),
    );
    const explicitCandidateDecision = await router.route({
      prompt:
        "更新 web/src/features/agent-hub/BundleModal.tsx 并联动 src/services/agent-hub/bundle-analyzer-service.ts",
      cwd: fullstackRepo,
      config,
      candidateRoles: ["ui"],
    });
    expect(explicitCandidateDecision?.cached).toBe(false);
    expect(explicitCandidateDecision?.role).toBe("ui");
  });

  it("fetches models from /v1/models API using provider-resolved credentials", async () => {
    const homeDir = makeTempDir("models-api-home-");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      'base_url = "https://codex-proxy.example.com/v1"\n',
    );
    fs.writeFileSync(
      path.join(homeDir, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-codex-models" }),
    );

    const fetchImpl = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [{ id: "gpt-5.4-mini" }, { id: "gpt-5.4-nano" }, { id: "gpt-5.4-mini" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const router = new AgentIntentRouter({ fetchImpl, homeDir, env: {} });
    const result = await router.fetchModelsFromApi({ provider: "codex" });

    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["gpt-5.4-mini", "gpt-5.4-nano"]);
    expect(result.resolvedEndpoint).toBe("https://codex-proxy.example.com/v1/models");
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://codex-proxy.example.com/v1/models",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer sk-codex-models",
        }),
      }),
    );
  });

  it("falls back to 1-level fallback provider/model when primary returns HTTP 429", async () => {
    const homeDir = makeTempDir("fallback-home-");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      'base_url = "https://codex-backup.example.com/v1"\n',
    );
    fs.writeFileSync(
      path.join(homeDir, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-codex-backup" }),
    );

    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(
        makeHubJsonResponse({
          role: "backend",
          tier: "standard",
          phase: "exec",
          confidence: 0.91,
          reason: "Backup router classified backend fix",
        }),
      );

    const router = new AgentIntentRouter({ fetchImpl, homeDir, env: {} });
    const decision = await router.route({
      prompt: "Fix PostgreSQL connection leak in internal/repository/user.go",
      config: {
        ...baseConfig,
        routerApiKey: "sk-primary",
        routerFallbackEnabled: true,
        routerFallbackProvider: "codex",
        routerFallbackModel: "gpt-5.4-mini",
      },
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(decision?.role).toBe("backend");
    expect(decision?.tier).toBe("standard");
    expect(decision?.routerModel).toBe("gpt-5.4-mini");
    expect(decision?.routerEndpoint).toBe("https://codex-backup.example.com/v1/chat/completions");
    expect(decision?.matchedRule).toBe("semantic_http_fallback:gpt-5.4-mini:0.91");
  });

  it("ignores default routerEndpoint and isolates credentials for named claude Anthropic provider", async () => {
    const homeDir = makeTempDir("claude-provider-home-");
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://anthropic-gw.example.com/proxy",
          ANTHROPIC_API_KEY: "sk-ant-claude-only",
        },
      }),
    );
    fs.writeFileSync(
      path.join(homeDir, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-codex-should-not-leak" }),
    );

    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  role: "backend",
                  tier: "standard",
                  phase: "exec",
                  confidence: 0.89,
                  reason: "Anthropic classified",
                }),
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const router = new AgentIntentRouter({ fetchImpl, homeDir, env: {} });

    // On 401 from claude key, must NOT leak codex key to claude endpoint
    const failedModels = await router.fetchModelsFromApi({
      provider: "claude",
      endpoint: "https://llm.ezcloud.cc/v1/chat/completions",
    });
    expect(failedModels.ok).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://anthropic-gw.example.com/proxy/v1/models",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          "x-api-key": "sk-ant-claude-only",
          "anthropic-version": "2023-06-01",
        }),
      }),
    );

    const decision = await router.route({
      prompt: "Fix Go server panic in internal/service/auth.go",
      config: {
        ...baseConfig,
        routerProvider: "claude",
        routerModel: "claude-haiku-4-5",
        // Leftover custom endpoint must be ignored when routerProvider="claude"
        routerEndpoint: "https://llm.ezcloud.cc/v1/chat/completions",
      },
    });
    expect(decision?.role).toBe("backend");
    expect(decision?.routerEndpoint).toBe("https://anthropic-gw.example.com/proxy/v1/messages");
  });

  it("preserves named provider credentials even when another provider shares the same key value", async () => {
    const homeDir = makeTempDir("shared-key-home-");
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-shared-hub-key" } }),
    );
    fs.writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      'base_url = "https://codex-gw.example.com/v1"\n',
    );
    fs.writeFileSync(
      path.join(homeDir, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-shared-hub-key" }),
    );

    const fetchImpl = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: "gpt-5.4-mini" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const router = new AgentIntentRouter({ fetchImpl, homeDir, env: {} });
    const result = await router.fetchModelsFromApi({ provider: "codex" });

    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["gpt-5.4-mini"]);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://codex-gw.example.com/v1/models",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer sk-shared-hub-key" }),
      }),
    );
  });
});
