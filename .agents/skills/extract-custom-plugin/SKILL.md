---
name: extract-custom-plugin
description: Extract a plugin from plugin-custom/ into a standalone Paseo plugin repository. Use when auditing custom-features fork dependencies vs upstream/main, decoupling private Paseo SDK extensions, packaging a standalone plugin (package.json, tsconfig, vitest, bilingual README/OVERVIEW), migrating to a git-managed plugin, or cleaning up Paseo monorepo wiring.
user-invocable: true
---

# Extract Custom Plugin (定制插件独立拆仓标准流程)

将 `plugin-custom/<id>/` 从当前修改版 Paseo（`custom-features`）拆分沉淀为独立 Git 仓库的 Paseo Plugin（如 `git:CoDevAI-cc/paseo-<id>`），并在标准版与修改版 Paseo 间建立清晰的兼容性边界。

> 详细参考（修改版内核扩展清单、各插件已知陷阱与独立包配置文件模板）见 [references/fork-audit-and-templates.md](references/fork-audit-and-templates.md)。进入 Phase 1、Phase 2 或 Phase 3 前按需读取对应章节。

## 硬性约束

- **禁止重启 6767 端口主 Paseo Daemon**：插件切换、安装或验证使用 `paseo plugin install/reload` 或隔离测试 daemon，绝不终止生产守护进程。
- **禁止运行主仓全量测试套件**：仅执行目标插件测试或定向单文件 `npx vitest run <file> --bail=1`。
- **先审计、后改代码**：Phase 1 未输出依赖矩阵并与用户对齐目标形态（纯标准版兼容 vs 双轨能力探测）前，不修改任何源码或删除主仓目录。
- **零主仓运行时依赖**：独立插件打包后不得依赖主仓 `node_modules` 或相对路径，宿主提供的模块一律留在 `devDependencies`。

---

## Phase 1：Fork 依赖前置审计（只读）

逐项核查目标插件 `plugin-custom/<id>/` 对 `custom-features` 相对 `upstream/main` 改动的真实依赖，避免凭猜测误判。

1. **建立内核差异基线**（窄路径独立调用，避免宽泛 diff 触发输出截断）：
   ```bash
   git rev-parse --short upstream/main && git rev-parse --short HEAD
   git diff --stat upstream/main..HEAD -- \
     packages/plugin/src/server/lifecycle.ts \
     packages/plugin/src/client/index.ts \
     packages/client/src/index.ts \
     packages/protocol/src/agent-profile.ts \
     packages/server/src/server/plugins/lifecycle/index.ts \
     packages/server/src/server/agent/agent-manager.ts \
     packages/app/src/plugins/evaluate.ts
   ```
   对以上有变更的文件逐个独立运行 `git diff upstream/main..HEAD -- <file>`，勿将多个大 diff 串联在单条 `&&` 命令中。
2. **全量扫描目标插件的宿主接口面**（排除 `tests/`）：
   - 服务端 Hook：`server.addHook(...)`（核对名称、payload 字段、返回值 schema 与 `waits` 阻塞语义）；
   - `PaseoApi` / `PaseoAgentHandle` / `PaseoWorkspaceHandle` 调用点（如 `setModel`、`setMode`、`setThinkingOption`、`plugins.invoke`、`setLabel({ color })`）；
   - 客户端扩展点、`@getpaseo/plugin/client` Hooks、`@getpaseo/plugin/client/ui` 组件及 `React.memo` 传参方式；
   - `AgentProfile` / `metadata` / `labels` 字段与持久化假设；
   - **编译器与拆仓隐藏雷区扫描**：
     ```bash
     rg -n '@getpaseo/client|plugins\.invoke|agent\.prompt\.before|\.setModel\(|\.setMode\(|\.setThinkingOption\(|\.\./\.\./' plugin-custom/<id>/ --glob '!tests/**'
     ```
   - 外部宿主机文件与 CLI 依赖（如 `~/.agents/*`、`~/.config/lazy-tool/*`、`python3`、本地代理端点）及跨插件消费者（`rg -n '<id>|<rpc_prefix>' plugin-custom/ packages/ scripts/`）。
3. **三分类定级**：将每一项修改版独有依赖明确划入以下三类，参考 [fork-audit-and-templates.md](references/fork-audit-and-templates.md#1-custom-features-vs-upstreammain-已知扩展清单)：
   - **标准版原生支持**（含表面疑似依赖但实际原生兼容项，如 `AgentProfileSchema.passthrough()`、已做箭头函数包装的 `memo` 组件）；
   - **工作量可解**（可在标准版通过既有公开 API 等价替代或可接受降级，如用 `useComposers` 替代 `handle.setModel`）；
   - **内核物理缺口**（标准版无等价接口且不可用插件代码弥补，单独列出清单）。

**完成判据**：输出包含全部 Hook、Handle 方法、Client Hooks、跨插件引用与“标准版物理不可实现清单”的审计报告，并获得用户对改造范围的确认。

---

## Phase 2：解耦定制内核与 SDK 兼容改造（主仓内完成）

在主仓 `plugin-custom/<id>/` 内完成所有兼容性代码改造并保留独立 commit，确保先绿后拆。

1. **彻底移除 `@getpaseo/client` 直接导入（必做）**：
   - Paseo 插件编译器（`compiler-build.ts`）的 `typeOnly` 白名单**不包含 `@getpaseo/client`**；独立仓库无 `node_modules` 安装时会报 `Could not resolve type dependency "@getpaseo/client"`。
   - 在 `server/paseo-types.ts` 从 `@getpaseo/plugin/server` 推导所需类型：

     ```ts
     import type { PluginHookContext } from "@getpaseo/plugin/server";

     export type PaseoApi = PluginHookContext["paseo"];
     export type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
     ```

   - 若服务端存在运行时值导入（如 `createPaseoClient`），必须改用 handler/hook 注入的 `context.paseo` 或显式规划三方依赖构建方案。

2. **集中收口修改版扩展到单点能力适配层（`server/host-capabilities.ts`）**：
   - 将所有非标准版扩展类型与运行时探测收敛到单一模块，**避免全局 `declare module "@getpaseo/plugin/*"` 污染**（防止与后续上游 SDK 升级冲突）。
   - 对每一项修改版独有调用提供运行时存在性检测与显式降级路径（如 `typeof handle.setModel === "function"`、`try/catch` 包裹 `agent.prompt.before`、可选客户端 `composers[0]` 接管），杜绝在标准版抛出 `TypeError`。
3. **锁定跨端与组件校验边界**：
   - 传给 `addTimelineRenderer`、`addWorkspacePanel`、`addFilePanel` 的 `Component` 必须是普通函数或箭头函数包装（`typeof === "function"`），不可裸传 `React.memo(...)` 对象；
   - 清理客户端中对 DOM 全局变量、Node 内置模块或 `server/` 的引用。
4. **补充标准版降级单测**：在 `tests/` 新增模拟标准版 Paseo（缺失定制 hook 与 handle 方法）的用例，验证零异常降级。

**完成判据**：定向测试全部通过（`npx vitest run plugin-custom/<id>/tests/ --bail=1`），且 `node scripts/check-custom-plugins.mjs --plugin <id> --strict-standalone` 零错误。

---

## Phase 3：独立包工程化、双语文档与许可证准备

按 [fork-audit-and-templates.md](references/fork-audit-and-templates.md#2-独立插件工程模板) 补齐独立仓库必备文件，全部在主仓内以独立 commit 落盘后再导出。

1. **重构 `package.json`**：
   - 替换 `"@getpaseo/plugin": "*"` 为具体基线版本（如 `"^0.18.1"`），升级 `"zod": "^4.4.3"`（对齐 Paseo 运行时 Zod v4）；
   - 将所有宿主提供模块与测试/格式化工具置于 `devDependencies`（`@getpaseo/plugin`、`zod`、`react`、`react-dom`、`react-native`、`react-native-web`、`@types/node`、`@types/react`、`typescript`、`vitest`、`oxlint`、`oxfmt`，按需加 `@testing-library/react`、`jsdom`）；
   - 补齐 `scripts`（`typecheck`、`test`、`lint`、`format`、`format:check`、`pack:check`）、`files`、`license: "Apache-2.0"`、`repository`/`homepage`/`bugs`、`engines`。
2. **配置 `tsconfig.json`、`vitest.config.ts`、`.oxfmtrc.json`、`.gitignore`、`LICENSE`**：
   - `tsconfig.json` 移除 `"DOM"` lib（使用 `"lib": ["ES2023"]` + `"types": ["node", "react"]`）；
   - `vitest.config.ts` **导出纯对象，不要 `import { defineConfig } from "vitest/config"`**（否则 Vite 传递依赖会向 `tsconfig.json` 注入 DOM lib），并将 `^react-native$` 别名到 `react-native-web`。
3. **补齐 `paseo-plugin.json` 与双语文档**：
   - 锁定原 `id` 不变（维持既有 `plugin-settings/<id>`、跨插件 RPC 与 metadata 兼容），补齐 `translations["zh-CN"]` 与准确的 `requirements.paseo`；
   - 维护 `README.md`、`README.zh-CN.md`、`OVERVIEW.md`、`OVERVIEW.zh-CN.md`：
     - 清理所有指向主仓的相对链接（如 `../../openspec/...`）和主仓根目录开发命令；
     - 明确写出“标准版 Paseo vs 修改版 Paseo 功能对照表”与可选外部宿主机工具清单；
     - `README*.md` 仅展示脱敏后产品截图，不写“基于虚构数据渲染生成”之类内部 QA 自证免责文案；`OVERVIEW*.md` 遵循 Paseo Registry 规范（事实性说明、无安装命令/徽章/营销词、无相对图片死链）。
4. **补充独立仓自持门禁测试与 CI / Registry 资产**：按 [standalone-release-and-preview.md](references/standalone-release-and-preview.md) 配齐：
   - 三类自持单测：`tests/host-modules.test.ts`（宿主导入白名单，替代主仓 `check-custom-plugins.mjs`）、`tests/server-entry.test.ts`（`scope === "host"` 设置与 `*Rpc` 注册一致性，`scope === "device"` 禁注册服务端）、`tests/settings-schema.test.ts`（持久化字段 `.catch().default()` + `z.toJSONSchema()` 回归，RPC wire schema 保持零 `.catch()`）；
   - Vitest 宿主 Mock 用 `vi.hoisted(...)` + 稳定 Hook 引用（禁用 async `vi.mock` 内动态 `import()` 本地桩，防止循环死锁）；
   - 生成 `package-lock.json`、SHA 锁定的 `.github/workflows/{ci,release}.yml`、`RELEASING.md`（显式单 Tag `git push origin main vX.Y.Z`）；若含 `assets/` 或本地 `preview/` 截图沙箱，补齐独立 `preview/tsconfig.json` 串联 `typecheck`、显式 `vite` devDependency 与通用结构正则脱敏测试（禁写死真实主机名/用户名黑名单）。

**完成判据**：主仓内提交解耦与打包准备 commit（参考先例：`feat(<id>): decouple from custom Paseo forks and prepare standalone packaging` 与 `docs(<id>): add Apache-2.0 license and bilingual README/OVERVIEW`）。

---

## Phase 4：独立仓库导出与零主仓独立验证

1. **切出独立 Git 仓库**：
   - 保留提交历史（推荐）：
     ```bash
     git subtree split --prefix=plugin-custom/<id> -b extract/<id>
     ```
     在目标独立目录（如 `../paseo-<id>`）初始化仓库、拉取 `extract/<id>` 分支，确认远端地址（默认 `CoDevAI-cc/paseo-<id>`）并推送；清理主仓临时分支 `git branch -D extract/<id>`。
   - 若无需历史，确保排除 `node_modules/` 与临时构建产物后初始化提交。
2. **第一轮门禁（独立仓全链路检查，彻底脱离主仓 `node_modules`）**：
   ```bash
   cd /path/to/paseo-<id>
   npm install
   npm run typecheck
   npm test
   npm run lint
   npm run format:check
   npm run pack:check
   ```
3. **第二轮门禁（无 `node_modules` 纯净编译冒烟 — 必做）**：
   - 将仓库干净拷贝到临时目录（**删除或排除 `node_modules/` 与 `.git/`**），验证 Paseo 插件编译器在用户真实 `git:` 安装形态下可编译启动（无 `@getpaseo/client` 或未声明三方依赖解析失败）。
   - 可选方式：通过独立开发 daemon（6768 端口）或隔离单测调用 `installDirectoryPlugin(tmpDir)` 验证状态 `running` 且至少 1 个核心 RPC 调用成功。

**完成判据**：独立仓两轮门禁全绿，代码已推送远端，且记下远端 Git 标识符 `git:<owner>/paseo-<id>`。

---

## Phase 5：主仓清理与回归验证

仅在 Phase 4 全部通过后，在 Paseo 主仓执行原子清理：

1. 删除 `plugin-custom/<id>/` 目录。
2. 逐项清理主仓全部引用点（执行 `rg -n '<id>' scripts/ packages/ .oxlintrc.json plugin-custom/ .agents/skills/` 核对无遗漏）：
   - `scripts/install-local.mjs`：
     - 从 `stagePluginsAndSettings` 的 `plugins` 数组移除 `<id>`；
     - 从远端 `config.json` 写入块移除 `<id>` 的 `custom-plugins/<id>` 静态映射（保留 `preservedPlugins` + `...managedPlugins` 合并逻辑，防止覆盖独立安装的 Git 插件）；
     - 若存在专属 `plugin-settings/<id>` 搬运分支，按需移除或迁移说明。
   - `packages/server/src/server/plugins/custom-plugins.e2e.test.ts`：移除 `<id>` 用例。
   - `.oxlintrc.json`：移除 `ignorePatterns` 中的 `plugin-custom/<id>/**` 以及 `overrides` 中所有命中 `plugin-custom/<id>/` 的 burn-down 条目。
   - `plugin-custom/README.md` 与 `.agents/skills/install-local/SKILL.md`：更新活跃定制插件清单，并在括号中注明原 `<id>` 已拆分为 `git:<owner>/paseo-<id>`。
3. **跨插件契约复核**：若其他插件消费了 `<id>` 的 RPC 或 metadata（如 `gitea-workflow` 消费 `agent-harness`、`team-collab` 读取 `agent.metadata.agentHarness`），确认调用 ID 与数据结构未破坏。
4. **主仓定向验证**：
   ```bash
   npm run typecheck:custom-plugins
   npm run lint -- scripts/install-local.mjs packages/server/src/server/plugins/custom-plugins.e2e.test.ts
   npx vitest run packages/server/src/server/plugins/custom-plugins.e2e.test.ts --bail=1
   ```

**完成判据**：主仓提交 `chore(plugins): extract <id> to standalone git plugin`，所有定向门禁通过且工作树无残留引用。

---

## Phase 6：本地与远端运行时切换

1. **本机切换为 Git 托管源（不重启 6767 主 Daemon）**：
   - 先备份确认 `~/.paseo/plugin-settings/<id>/`（`remove` 目录源不删设置，但提前确认路径无误）；
   - 执行切换并核验运行态：
     ```bash
     paseo plugin remove <id>
     paseo plugin install git:<owner>/paseo-<id>
     paseo plugin ls
     ```
2. **远端节点同步（如 `nuc1-ezpro`、`nuc2-ezpro`）**：
   - 通过 `npm run install:local -- --sync-remote <hosts> --sync-plugins-only` 同步已更新的 `custom-plugins` 清单与 `~/.paseo/plugins` 托管源（详见 `/install-local`）。

**完成判据**：`paseo plugin ls` 显示 `<id>` 为 `git` 源、状态 `running`，关键客户端面板与 RPC 实测正常。
