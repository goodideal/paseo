# Fork Audit Reference & Standalone Templates

本文件为 [SKILL.md](../SKILL.md) 的按需展开参考，记录 `custom-features` 相对 `upstream/main`（基线 `v0.18.1`）的已知内核扩展、各定制插件的已知拆仓要点，以及经 `paseo-team-collab` 验证的独立工程模板。

---

## 1. `custom-features` vs `upstream/main` 已知扩展清单

执行 Phase 1 审计时，优先对照下表与最新 `git diff upstream/main..HEAD -- packages/` 逐项核实：

| 扩展能力                                                                                   | 修改版位置                                                                                                             | 标准版状态                                                                                        | 替代/降级判定                                                                                                                                                                                                                                                                            |
| :----------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.prompt.before`（阻塞式发送前 hook）                                                 | `packages/plugin/src/server/lifecycle.ts`、`packages/server/src/server/agent/agent-prompt.ts`、`agent-manager.ts`      | 不存在；`addHook` 抛 `Unknown lifecycle hook`                                                     | **内核物理缺口**：普通消息发送前当轮换挡不可等价实现；仅显式斜杠命令可改用 `addSlashCommand`，其余退回非阻塞 `agent.turn.before`/`after`（滞后 1 轮）。                                                                                                                                  |
| `agent.create.before` 的 `initialPrompt` & `labels`                                        | `packages/plugin/src/server/lifecycle.ts`、`packages/server/src/server/plugins/lifecycle/index.ts`、`agent-manager.ts` | 不存在；schema 为 `.strict()` 仅含 `config`/`env`/`metadata`/`workspaceId`                        | **部分物理缺口**：新建 Workspace 首会话可用 `workspace.create.before`；插件自身 Handoff 可经 `metadata` 绕过；但已有工作区新建或 CLI/MCP 创建时的创建期跨 Provider/Model 路由无法等价实现（运行中禁止换 Provider）。                                                                     |
| `PaseoAgentHandle.setModel` / `setMode` / `setThinkingOption` & `AgentProviderNotice` 导出 | `packages/client/src/index.ts`、`agent-manager.ts`（后两者补 `refreshSessionPersistence`）                             | `PaseoAgentHandle` 未暴露（底层 `DaemonClientCore` 已有）；原版 CLI 亦无改模型命令                | **客户端在线可替代，无头不可替代**：App 在线时可由 `useComposers` / `client.composers({ agentId })` + Plugin Subscription 下发 `setModel`/`setMode`/`setThinking`；无 App 在线（Headless/CLI/Schedule）无法改运行中模型；且标准版 `setMode`/`setThinkingOption` 跨 Daemon 重启不持久化。 |
| `PaseoApi.plugins.invoke`                                                                  | `packages/client/src/index.ts`                                                                                         | 未暴露                                                                                            | 跨插件服务端直调缺口；可通过共享磁盘状态/本地 RPC 或解耦直连改造替代。                                                                                                                                                                                                                   |
| `PaseoWorkspaceHandle.setLabel(name, { assigned, color })`                                 | `packages/client/src/index.ts`                                                                                         | 仅支持 `{ assigned }`，无 `color` 参数                                                            | 可降级为忽略 `color` 参数（标签仍可创建/挂载，颜色用默认色）。                                                                                                                                                                                                                           |
| `client.notificationFilter` 内置拦截 RPC                                                   | `packages/server/src/server/session.ts`、`notification-filter-store.ts`                                                | 不存在                                                                                            | 需客户端按 `supported` 字段能力探测降级。                                                                                                                                                                                                                                                |
| `evaluate.ts` 对 `React.memo` 的校验放宽                                                   | `packages/app/src/plugins/evaluate.ts`                                                                                 | `addTimelineRenderer`/`addWorkspacePanel`/`addFilePanel` 仍检查 `typeof Component === "function"` | **工作量可解**：在 `index.client.tsx` 统一用箭头函数包裹组件（`(props) => <Comp {...props} />`）。                                                                                                                                                                                       |
| `AgentProfile` 扩展字段（如 `harnessManaged`）                                             | 无内核修改                                                                                                             | `AgentProfileSchema` 原生 `.passthrough()` 且 `daemon-config-store.ts` 保留未知字段               | **原生兼容**：运行时透传；建议辅以 `notes` 标记做双重识别以防上游收紧 schema。                                                                                                                                                                                                           |
| `import type ... from "@getpaseo/client"`                                                  | 非内核修改，属于编译器约束                                                                                             | `compiler-build.ts` 白名单不含 `@getpaseo/client`                                                 | **独立安装必踩阻断**：脱离 monorepo 无 `node_modules` 编译报错；必须改由 `@getpaseo/plugin/server` 推导 `PaseoApi` / `PaseoAgentHandle`。                                                                                                                                                |

### 现有 `plugin-custom/*` 已知关注点

- **`agent-harness`**：重度使用 `agent.prompt.before`、`agent.create.before.{initialPrompt,labels}`、`handle.{setModel,setMode,setThinkingOption}`，6 处 `import type` 引用 `@getpaseo/client`，`README.md` 含 `../../openspec/` 链接，存在 `scripts/install-local.mjs` 专属 settings 同步逻辑，且被 `gitea-workflow`（`agent_harness.config.effective.request`）与 `paseo-team-collab`（`agent.metadata.agentHarness`）松耦合消费。
- **`gitea-workflow`**：`index.server.ts` 存在 `@getpaseo/client` 值导入（`createPaseoClient`）及多处 `paseo.plugins.invoke`（含 `harness-bridge.ts` 调用 `agent-harness`），`devDependencies` 中的 `react`/`react-native`/`zod` 版本陈旧。
- **`quick-tools`**：`client/prompt-executor.ts` 调用 `paseo.agents.ref(agentId).setModel(...)`（需改走 `composer.setModel`）并导入 `@getpaseo/client`，`server/workspace-tagger.ts` 使用 `setLabel(..., { assigned: true, color })` 扩展参数。

---

## 2. 独立插件工程模板（源自 `paseo-team-collab` 先例）

### 2.1 `package.json`

```json
{
  "name": "@paseo-plugin/<id>",
  "version": "0.1.0",
  "private": true,
  "description": "<concise English description>",
  "keywords": ["paseo", "paseo-plugin", "<id>"],
  "homepage": "https://github.com/CoDevAI-cc/paseo-<id>#readme",
  "bugs": {
    "url": "https://github.com/CoDevAI-cc/paseo-<id>/issues"
  },
  "license": "Apache-2.0",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/CoDevAI-cc/paseo-<id>.git"
  },
  "files": [
    "paseo-plugin.json",
    "OVERVIEW.md",
    "OVERVIEW.*.md",
    "README.md",
    "README.*.md",
    "LICENSE",
    "index.client.tsx",
    "index.server.ts",
    "client/",
    "server/",
    "shared/"
  ],
  "type": "module",
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "lint": "oxlint",
    "format": "oxfmt .",
    "format:check": "oxfmt --check .",
    "pack:check": "npm pack --dry-run --ignore-scripts"
  },
  "devDependencies": {
    "@getpaseo/plugin": "^0.18.1",
    "@types/node": "^20.19.0",
    "@types/react": "~19.2.0",
    "oxfmt": "0.46.0",
    "oxlint": "1.61.0",
    "react": "19.2.3",
    "react-dom": "19.2.3",
    "react-native": "0.86.3",
    "react-native-web": "~0.21.0",
    "typescript": "^5.9.3",
    "vitest": "^4.1.6",
    "zod": "^4.4.3"
  },
  "engines": {
    "node": ">=22.13.0"
  }
}
```

- 按需补充客户端测试依赖：`@testing-library/react` + `jsdom`（使用 RTL 渲染测试时）或 `react-test-renderer` + `@types/react-test-renderer`。
- 若包含 `screenshots/` 或 `GUIDANCE.md`，同步列入 `files`。
- 若确实依赖 Paseo 宿主不提供的第三方运行时包，才添加到 `dependencies` 并在 `paseo-plugin.json` 中声明 `"build": [["npm", "ci", "--omit=dev"]]`。

### 2.2 `tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2023"],
    "types": ["node", "react"],
    "jsx": "react-jsx",
    "resolveJsonModule": true,
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "esModuleInterop": true,
    "allowSyntheticDefaultImports": true
  },
  "include": ["**/*.ts", "**/*.tsx"]
}
```

### 2.3 `vitest.config.ts`

```ts
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

// React's test APIs require its development build, even in a production shell.
process.env.NODE_ENV = "test";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const reactNativeWebEntry = require.resolve("react-native-web");

// Export a plain config object instead of importing `vitest/config` so Vite's
// transitive DOM lib reference does not pollute `tsconfig.json` (ES2023 + node).
export default {
  root: pluginRoot,
  esbuild: {
    jsx: "automatic",
  },
  resolve: {
    extensions: [
      ".web.mjs",
      ".web.js",
      ".web.mts",
      ".web.ts",
      ".web.jsx",
      ".web.tsx",
      ".mjs",
      ".js",
      ".mts",
      ".ts",
      ".jsx",
      ".tsx",
      ".json",
    ],
    alias: [
      {
        find: /^react-native$/,
        replacement: reactNativeWebEntry,
      },
    ],
  },
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
  },
};
```

### 2.4 `.oxfmtrc.json` & `.gitignore`

`.oxfmtrc.json`：

```json
{
  "$schema": "./node_modules/oxfmt/configuration_schema.json",
  "useTabs": false,
  "tabWidth": 2,
  "printWidth": 100,
  "singleQuote": false,
  "jsxSingleQuote": false,
  "quoteProps": "as-needed",
  "trailingComma": "all",
  "semi": true,
  "arrowParens": "always",
  "bracketSameLine": false,
  "bracketSpacing": true,
  "ignorePatterns": ["*.lock"]
}
```

`.gitignore`：

```gitignore
node_modules/
dist/
coverage/
*.tgz
*.tsbuildinfo
.DS_Store
```

### 2.5 `paseo-plugin.json` 双语清单范本

```json
{
  "id": "<id>",
  "name": "<Display Name>",
  "description": "<concise English description>",
  "translations": {
    "zh-CN": {
      "name": "<Display Name>",
      "description": "<简洁中文说明>"
    }
  },
  "requirements": {
    "paseo": ">=0.18.1"
  }
}
```

---

## 3. 单点宿主能力适配层范式 (`server/host-capabilities.ts`)

用于让独立插件同时通过官方 npm `@getpaseo/plugin` 类型检查并在修改版 Paseo 运行时自动激活扩展能力：

```ts
import type { PluginHookPayload, PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoAgentHandle, PaseoApi } from "./paseo-types.js";

export interface AgentProviderNoticeLike {
  type?: string;
  message?: string;
}

export type ExtendedAgentHandle = PaseoAgentHandle & {
  setModel?: (modelId: string | null) => Promise<void>;
  setMode?: (modeId: string) => Promise<AgentProviderNoticeLike | null>;
  setThinkingOption?: (thinkingOptionId: string | null) => Promise<AgentProviderNoticeLike | null>;
};

export type ExtendedCreateBeforeRequest = PluginHookPayload<"agent.create.before">["request"] & {
  initialPrompt?: string;
  labels?: Record<string, string>;
};

export interface HostCapabilities {
  promptBefore: boolean;
  serverSetModel: boolean;
  serverSetMode: boolean;
  serverSetThinkingOption: boolean;
}

export function probeHandleCapabilities(
  paseo: PaseoApi | null | undefined,
  agentId: string,
): Pick<HostCapabilities, "serverSetModel" | "serverSetMode" | "serverSetThinkingOption"> {
  const handle = paseo?.agents?.ref?.(agentId) as ExtendedAgentHandle | undefined;
  return {
    serverSetModel: typeof handle?.setModel === "function",
    serverSetMode: typeof handle?.setMode === "function",
    serverSetThinkingOption: typeof handle?.setThinkingOption === "function",
  };
}

export function tryRegisterPromptBeforeHook(
  server: PluginServerContext,
  handler: (
    payload: { agent: PluginHookPayload<"agent.turn.before">["agent"]; promptText: string },
    context: { paseo: PaseoApi; signal: AbortSignal },
  ) => Promise<void>,
): { registered: boolean; cleanup: () => void } {
  try {
    const addHook = server.addHook as unknown as (name: string, fn: typeof handler) => () => void;
    const cleanup = addHook("agent.prompt.before", handler);
    return { registered: true, cleanup };
  } catch {
    return { registered: false, cleanup: () => {} };
  }
}
```
