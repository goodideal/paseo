# Standalone Plugin Release, CI & Preview Reference

本文件为 [SKILL.md](../SKILL.md) Phase 3 的按需参考，沉淀独立 Paseo 插件仓库自持门禁测试、Preview 脱敏沙箱、Registry 资产与 GitHub CI/Release 发版标准（源自 `paseo-team-collab` 实践与审查复盘）。

---

## 1. 独立仓自持守卫测试（脱离主仓后必配）

脱离主仓后不再运行 `scripts/check-custom-plugins.mjs`，在独立仓 `tests/` 补充以下三类机械守卫：

1. **宿主模块边界测试（`tests/host-modules.test.ts`）**：
   - 静态扫描 `client/`、`server/`、`shared/`、`index.client.tsx`、`index.server.ts`，断言除相对路径外仅允许导入 Paseo 宿主模块白名单：`react`、`react-native`、`zod`、`@tanstack/react-query`、`@getpaseo/plugin`（含子路径 `@getpaseo/plugin/*`），以及服务端专用的 `node:*` 内置模块。
   - 严禁出现 `@getpaseo/client`（含 `import type`）或未声明在 `dependencies` 的第三方包。
2. **服务端注册与 Settings Scope 守卫（`tests/server-entry.test.ts`）**：
   - 校验所有 `scope === "host"` 的 `defineSettings` 与所有 `*Rpc` 契约均已在 `index.server.ts` 完成 `server.registerSettings(...)` / `server.handle(...)` 注册。
   - 校验 `scope === "device"` 的客户端偏好设置**不得**注册到服务端。
3. **持久化 Schema 演化测试（`tests/settings-schema.test.ts`）**：
   - 区分两类 Zod schema：
     - `shared/contracts.ts` 中的 RPC 请求/响应 schema：保持纯净，禁用 `.transform()` / `.catch()` / `.preprocess()`。
     - `shared/settings.ts` 中持久化设置的 `defineSettings` 字段：按字段（以及列表项级别，而非整张数组吞掉合法项）加 `.catch(<default>).default(<default>)`，保证未来版本枚举/脏数据回退而不破坏整份配置，同时回归验证 `z.toJSONSchema()` 可正常序列化。

---

## 2. Vitest 宿主 Mock 防死锁与稳定性约束

1. **禁止在 async `vi.mock()` 工厂内动态 `import()` 本地桩**：
   - 错误写法：`vi.mock("@getpaseo/plugin/client", async () => { const host = await import("../preview/host.js"); ... })`（与顶层静态导入形成模块环，易导致 Vitest 无限挂死）。
   - 正确写法：先使用 `vi.hoisted(() => ({ current: null as PreviewHostModule | null }))` 创建句柄盒，在顶层静态 `import * as previewHost from "../preview/host.js"` 后赋值，并在同步 `vi.mock()` 中通过 `hostModuleBox.current` 委托调用。
2. **Hook Mock 必须返回稳定引用**：
   - 测试与 Preview 桩中的 `useTranslation()`（`{ t, locale }`）、`useToast()`、`useSettings()` 返回对象及回调在每次渲染保持引用稳定（如模块级常量或 `useMemo`/`useCallback`），避免在真实组件的 `useEffect` 依赖下触发无限重渲染死循环。
3. **组件原生样式 Mock 透传**：
   - `ScrollView` mock 须同时透传/校验 `contentContainerStyle`（不能只转发 `style` 导致 Web-only 样式漏检）。

---

## 3. Paseo Registry 资产、Preview 沙箱与脱敏规则

### 3.1 清单、图标与打包白名单

- **`paseo-plugin.json`**：
  - `"icon": "assets/logo.png"`（512×512 带透明通道 PNG，供 Paseo Registry 读取；仓库另保留 `assets/logo.svg` 128×128 与 `assets/logo-mono.svg`）。
  - `"media": ["assets/screenshots/<view>.png", ...]`（真实 UI 脱敏截图）。
  - `"requirements": { "paseo": ">=0.18.1" }`（仅声明经验证的下限版本，不预设无依据上界）。
- **`package.json` `files`**：包含 `"assets/"` 与 `"OVERVIEW.md"` / `"OVERVIEW.*.md"`，**排除** `"preview/"` 与 `"tests/"`（不随分发包发布）。

### 3.2 Preview 沙箱工程隔离（如插件自带 Vite 预览/截图工具）

- 主 `tsconfig.json` 若加入 `"exclude": ["node_modules", "dist", "coverage", "preview"]`，**必须同步配置独立 `preview/tsconfig.json`**（开启 `"vite/client"`、`react` 类型检查并继承主配置 `strict`），并在 `package.json` 中合并执行：
  ```json
  "typecheck": "tsc --noEmit && tsc -p preview/tsconfig.json --noEmit"
  ```
- 若 `preview/vite.config.ts` 引入 `vite`，必须将 `"vite"` 显式写入 `package.json` `devDependencies`，杜绝幽灵依赖；所有 `preview/host.tsx` / `preview/ui.tsx` 桩签名（如 `SidebarRow` 的 `label`/`trailing`、分页字段 `hasMore`/`nextCursor`、内联 SVG 经过 `findSvgIconProblem` 校验）需与 `@getpaseo/plugin` 真实契约及 `shared/contracts.ts` 对齐。

### 3.3 安全保密与文档红线

1. **隐私守卫测试（`tests/manifest-assets.test.ts`）禁写真实黑名单**：
   - 必须采用**通用结构正则 + 虚构示例白名单**（如禁止非示例用户路径 `/Users/(?!dev\b)[^/\s"']+/i`、真实 Token 前缀 `ghp_` / `sk-` / `PRIVATE KEY`，以及仅放行 `acme` / `mac-studio-01` 等 showcase 实体），**严禁把本地真实用户名、内部域名或真实宿主机名硬编码进测试源码充当禁止列表**。
   - 同时断言 `package.json` `files` 合规、`OVERVIEW*.md` 不含安装命令/徽章，且 `preview/showcase.ts` 测试数据通过 `shared/contracts.ts` Zod 校验。
2. **`README*.md` 不写脱敏机制自证声明**：
   - 面向用户的 `README.md` / `README.zh-CN.md` 只展示产品功能与脱敏截图本身，**不要写入**“本截图基于 npm run preview 全虚构数据生成、不含真实宿主机/Token”等内部 QA 说明；此类约束仅保留在 `RELEASING.md`、`AGENTS.md` 与 `tests/manifest-assets.test.ts` 中。

---

## 4. GitHub CI / Release 与 Tag 规范

### 4.1 `.github/workflows/ci.yml` 与 `release.yml` 基线

- 提交真实生成的 `package-lock.json`，工作流统一使用 `npm ci --ignore-scripts`（不回退非确定性 `npm install`）。
- 全部第三方 GitHub Actions **必须锁定完整 40 位 Commit SHA**（附版本注释 `# vX`）：
  - `actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5`
  - `actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5`
  - `softprops/action-gh-release@88b783939ccdbabad21b9a37510aed7fad5f2e60 # v3.0.5`
- CI 工作流配置 `permissions: { contents: read }`、`timeout-minutes: 15` 与 PR `concurrency` 取消旧跑批；若含 `preview/`，额外执行 `npx vite build --config preview/vite.config.ts --outDir ../dist/preview-check`。
- Release 工作流（触发条件 `tags: ["v*"]`，`permissions: { contents: write }`）必须先校验 `GITHUB_REF_NAME` 符合 SemVer 且精确等于 `v${package.json.version}`，全量门禁通过后执行 `npm pack --ignore-scripts` 并上传 `*.tgz`。

### 4.2 SemVer 与 Tag 推送纪律

- 遵循 `vX.Y.Z`（或 `vX.Y.Z-rc.N`）严格对应 `package.json` `version`。
- 推送发版 Tag 时**显式指定单个标签名**，严禁使用 `--tags`（防止误推本地临时标签触发发版流水线）：
  ```bash
  git tag -a v0.1.0 -m "Release v0.1.0"
  git push origin main v0.1.0
  ```
