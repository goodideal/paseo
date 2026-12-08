import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computeMissingDependencies } from "./dependency-closure.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function run(command, args, options = {}) {
  console.log(`> ${command} ${args.join(" ")}`);
  return execFileSync(command, args, {
    stdio: "inherit",
    cwd: repoRoot,
    ...options,
  });
}

function runCapture(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      cwd: repoRoot,
      ...options,
    }).trim();
  } catch {
    return null;
  }
}

function getModTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `d${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}`;
}

function computeCustomBuildVersion(rawVersion) {
  const baseVersion = String(rawVersion || "0.0.0")
    .replace(/^v/i, "")
    .replace(/-custom(?:\.[\w-]+)?$/, "")
    .replace(/\s*\[[^\]]+\]$/, "");
  return `${baseVersion}-custom.${getModTimestamp()}`;
}

function writeStampedPackageJson(srcPath, destPath, customVersion) {
  const pkg = JSON.parse(readFileSync(srcPath, "utf8"));
  pkg.version = customVersion;
  for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = pkg[section];
    if (!deps || typeof deps !== "object") continue;
    for (const name of Object.keys(deps)) {
      if (name.startsWith("@getpaseo/") && deps[name] !== "*") {
        deps[name] = customVersion;
      }
    }
  }
  writeFileSync(destPath, `${JSON.stringify(pkg, null, 2)}\n`);
}

function formatModDisplayVersion(version) {
  if (!version) return "unknown";
  const val = String(version).trim();
  const bracketMatch = val.match(
    /^(?:v)?(\d+\.\d+\.\d+(?:-beta\.\d+)?)\s*\[(?:mod-|m)?([^\]]+)\]$/i,
  );
  if (bracketMatch) {
    return `v${bracketMatch[1]} [mod-${bracketMatch[2]}]`;
  }
  const customTimestampMatch = val.match(
    /^(?:v)?(\d+\.\d+\.\d+(?:-beta\.\d+)?)-custom(?:(?:\.|-))(?:mod-|d)?(\d{6}|\w+)$/i,
  );
  if (customTimestampMatch) {
    return `v${customTimestampMatch[1]} [mod-${customTimestampMatch[2]}]`;
  }
  const plainCustomMatch = val.match(/^(?:v)?(\d+\.\d+\.\d+(?:-beta\.\d+)?)-custom$/i);
  if (plainCustomMatch) {
    return `v${plainCustomMatch[1]} [mod-${getModTimestamp()}]`;
  }
  return val.startsWith("v") ? val : `v${val}`;
}

function printHelp() {
  console.log(`
Paseo Local Maintenance & Installer (paseo-maintenance / install-local)
=======================================================================

Usage:
  node scripts/install-local.mjs [options]
  npm run install:local [-- options]
  npm run maintenance [-- options]

Options:
  --changelog, --summary 显示官方更新简述 (分类展示最新提交核心变更)
  --check-plugins     检测本地自定义插件 (Custom Plugins) 清单规范及单元/契约测试兼容性
  --plugins           --check-plugins 的别名
  --upstream-version, --upstream 显示官方上游 (upstream) 最新版本、提交与 npm 标签
  --status            显示当前本地分支、官方 upstream 版本对比、全局安装位置与守护进程状态
  --check-upstream    检查官方 (upstream) 最新更新与版本差异，不执行合并或构建
  --sync-upstream     一键同步官方更新 (fetch + merge/rebase + 刷新依赖 + 构建安装)
  --sync              --sync-upstream 的别名
  --rebase            与 --sync-upstream 配合使用，使用 rebase 替代默认的 merge
  --stash             与 --sync-upstream 配合使用，如果有未提交的更改则自动 stash 并恢复
  --verify            运行核心质量门禁验证 (typecheck:server、typecheck app 与 5 个核心定制单测，失败即停)
  --sync-remote <hosts> 同步本机插件与按需增量同步 Volta 运行时到远端节点并重启服务 (逗号分隔，如 nuc1-ezpro,nuc2-ezpro)
  --sync-only         配合 --sync-remote 使用，显式跳过本机构建并仅同步当前已安装产物与插件
  --sync-plugins-only 配合 --sync-remote 使用，强制仅同步定制与托管插件及配置，跳过 Volta 运行时
  --force-runtime     配合 --sync-remote 使用，即使远端版本一致仍强制覆盖 Volta 运行时
  --bump, --stamp     强制重新打包 Web UI 并在全局安装产物中刷新当前时刻标识 (-custom.d<DDhhmm>)，不修改源码 package.json
  --force-ui          强制重新打包编译 Web UI (默认在 packages/app 无改动且产物就绪时自动跳过)
  --skip-ui           跳过 Web UI 编译打包 (仅构建服务端和桌面端，大幅提升快速调试效率)
  --skip-desktop      跳过 Electron 桌面端主进程编译
  --build-only        仅执行本地编译，不拷贝同步到全局安装目录 (Volta / npm global)
  --no-build          仅执行上游同步与依赖安装，不执行编译
  -h, --help          显示此帮助信息

Examples:
  npm run install:local                     # 一键全量编译并部署到本机
  npm run install:local -- --skip-ui        # 快速更新 CLI 和后端，跳过 Web UI 打包
  npm run install:local -- --sync-remote nuc1-ezpro,nuc2-ezpro # 增量同步 Volta 运行时与定制插件至远端节点
  npm run install:local -- --upstream-version # 查看官方 upstream 最新版本与发布信息
  npm run install:local -- --status         # 查看当前代码与上游、全局运行环境状态
  npm run install:local -- --check-upstream # 仅检查官方是否有新版本发布
  npm run install:local -- --sync-upstream  # 拉取官方最新更新并重新编译安装到本机
  npm run install:local -- --verify         # 执行本地定制核心单测与类型检查验证
`);
}

function parseRemoteSyncHosts(argv) {
  const hosts = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--sync-remote" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      hosts.push(
        ...argv[++i]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg.startsWith("--sync-remote=")) {
      hosts.push(
        ...arg
          .slice("--sync-remote=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    }
  }
  return [...new Set(hosts)];
}

const rawArgv = process.argv.slice(2);
const args = new Set(rawArgv);
const remoteHosts = parseRemoteSyncHosts(rawArgv);
if (
  (args.has("--sync-remote") || rawArgv.some((a) => a.startsWith("--sync-remote="))) &&
  remoteHosts.length === 0
) {
  console.error(
    "❌ --sync-remote 需要至少一个目标 SSH 主机名 (例如: --sync-remote nuc1-ezpro,nuc2-ezpro)",
  );
  process.exit(1);
}

if (args.has("-h") || args.has("--help")) {
  printHelp();
  process.exit(0);
}

const showUpstreamOnly = args.has("--upstream-version") || args.has("--upstream");
const isStatusOnly = args.has("--status");
const isCheckUpstreamOnly = args.has("--check-upstream");
const showChangelog = args.has("--changelog") || args.has("--summary");
const checkPluginsOnly = args.has("--check-plugins") || args.has("--plugins");
const shouldSyncUpstream = args.has("--sync-upstream") || args.has("--sync");
const useRebase = args.has("--rebase");
const autoStash = args.has("--stash");
const shouldVerify = args.has("--verify") || args.has("--test");
const skipUi = args.has("--skip-ui");
const forceUi = args.has("--force-ui") || args.has("--build-ui");
const shouldBump = args.has("--bump") || args.has("--stamp");
const skipDesktop = args.has("--skip-desktop");
const buildOnly = args.has("--build-only");
const noBuild = args.has("--no-build");
const syncPluginsOnly = args.has("--sync-plugins-only");
const syncOnly = args.has("--sync-only");
const forceRuntime = args.has("--force-runtime");

if (syncOnly && remoteHosts.length === 0) {
  console.error("❌ --sync-only 必须与 --sync-remote <hosts> 配合使用");
  process.exit(1);
}
if (syncOnly && buildOnly) {
  console.error("❌ --sync-only 与 --build-only 互斥");
  process.exit(1);
}

function ensureUpstreamRemote() {
  const remotes = runCapture("git", ["remote", "-v"]) ?? "";
  if (!remotes.includes("upstream")) {
    console.log("ℹ️ Configuring upstream remote -> https://github.com/getpaseo/paseo.git");
    run("git", ["remote", "add", "upstream", "https://github.com/getpaseo/paseo.git"]);
  }
}

function getUpstreamVersionInfo(options = { fetchNpm: false }) {
  ensureUpstreamRemote();
  let upstreamGitVersion = "unknown";
  try {
    const upstreamPkgStr = runCapture("git", ["show", "upstream/main:package.json"]);
    if (upstreamPkgStr) {
      upstreamGitVersion = JSON.parse(upstreamPkgStr).version;
    }
  } catch {
    // ignore
  }

  let latestTag = null;
  try {
    const semverTags = runCapture("git", ["tag", "--list", "v*", "--sort=-version:refname"]);
    const latestReleaseTag = semverTags?.split("\n")[0]?.trim() || null;
    const ancestorTag = runCapture("git", ["describe", "--tags", "--abbrev=0", "upstream/main"]);
    if (latestReleaseTag && ancestorTag && latestReleaseTag !== ancestorTag) {
      latestTag = `${latestReleaseTag} (main 祖先链: ${ancestorTag})`;
    } else {
      latestTag = latestReleaseTag || ancestorTag || null;
    }
  } catch {
    // ignore
  }

  const upstreamCommit =
    runCapture("git", ["log", "-1", "upstream/main", "--format=%h (%s, %cr)"]) || null;

  let behindCount = 0;
  let aheadCount = 0;
  const aheadBehind = runCapture("git", [
    "rev-list",
    "--left-right",
    "--count",
    "upstream/main...HEAD",
  ]);
  if (aheadBehind) {
    const parts = aheadBehind.split(/\s+/).map((n) => parseInt(n, 10));
    behindCount = parts[0] || 0;
    aheadCount = parts[1] || 0;
  }

  let npmVersions = null;
  if (options.fetchNpm) {
    try {
      const npmInfoStr = execFileSync("npm", ["info", "@getpaseo/cli", "dist-tags", "--json"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (npmInfoStr) {
        npmVersions = JSON.parse(npmInfoStr);
      }
    } catch {
      // ignore
    }
  }

  return {
    version: upstreamGitVersion,
    latestTag,
    commit: upstreamCommit,
    behindCount,
    aheadCount,
    npmVersions,
  };
}

// Custom plugins live in plugin-custom/, keeping plugins/ clean and identical to upstream.

function getGlobalInstallTargets() {
  const targets = [];

  // 1. Check Volta package location
  const voltaCliDir = path.join(
    os.homedir(),
    ".volta",
    "tools",
    "image",
    "packages",
    "@getpaseo",
    "cli",
  );
  if (existsSync(voltaCliDir)) {
    const pkgJsonPath = path.join(
      voltaCliDir,
      "lib",
      "node_modules",
      "@getpaseo",
      "cli",
      "package.json",
    );
    let version = "unknown";
    try {
      version = JSON.parse(readFileSync(pkgJsonPath, "utf8")).version;
    } catch {
      // ignore
    }

    targets.push({
      type: "volta",
      name: "Volta global install",
      version,
      cliDir: path.join(voltaCliDir, "lib", "node_modules", "@getpaseo", "cli"),
      modulesDir: path.join(
        voltaCliDir,
        "lib",
        "node_modules",
        "@getpaseo",
        "cli",
        "node_modules",
        "@getpaseo",
      ),
    });
  }

  // 2. Check npm global root
  try {
    const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    const npmCliDir = path.join(npmRoot, "@getpaseo", "cli");
    if (existsSync(npmCliDir) && !targets.some((t) => t.cliDir === npmCliDir)) {
      const pkgJsonPath = path.join(npmCliDir, "package.json");
      let version = "unknown";
      try {
        version = JSON.parse(readFileSync(pkgJsonPath, "utf8")).version;
      } catch {
        // ignore
      }

      targets.push({
        type: "npm",
        name: "npm global install",
        version,
        cliDir: npmCliDir,
        modulesDir: path.join(npmCliDir, "node_modules", "@getpaseo"),
      });
    }
  } catch {
    // ignore
  }

  return targets;
}

function readLiveDaemonStatus() {
  const output = runCapture("paseo", ["daemon", "status"], { timeout: 3000 });
  if (!output) return null;
  const versionMatch = output.match(/^daemonVersion:\s*(.+)$/m);
  const workerPidMatch = output.match(/^workerPid:\s*(\d+)$/m);
  const localDaemonMatch = output.match(/^localDaemon:\s*(.+)$/m);
  return {
    daemonVersion: versionMatch ? versionMatch[1].trim() : null,
    workerPid: workerPidMatch ? Number(workerPidMatch[1]) : null,
    localDaemon: localDaemonMatch ? localDaemonMatch[1].trim() : null,
  };
}

function checkDaemonDrift(expectedVersion = null) {
  const pidFile = path.join(os.homedir(), ".paseo", "paseo.pid");
  if (!existsSync(pidFile)) return null;
  try {
    const pidInfo = JSON.parse(readFileSync(pidFile, "utf8"));
    const startedAt = new Date(pidInfo.startedAt);
    if (Number.isNaN(startedAt.getTime())) return null;

    const now = new Date();
    const diffMs = Math.max(0, now.getTime() - startedAt.getTime());
    const diffHours = (diffMs / (1000 * 60 * 60)).toFixed(1);
    const diffDays = (diffMs / (1000 * 60 * 60 * 24)).toFixed(1);

    const ageStr = Number(diffDays) >= 1 ? `${diffDays} 天前` : `${diffHours} 小时前`;

    const targets = getGlobalInstallTargets();
    const installedVersion = expectedVersion || (targets.length > 0 ? targets[0].version : null);
    const liveStatus = readLiveDaemonStatus();
    const runningVersion = liveStatus?.daemonVersion ?? null;
    const workerPid = liveStatus?.workerPid ?? null;

    let isStale = false;
    let mtimeStr = null;
    if (targets.length > 0) {
      const cliEntry = path.join(targets[0].cliDir, "dist", "index.js");
      if (existsSync(cliEntry)) {
        const installedMtime = statSync(cliEntry).mtime;
        mtimeStr = installedMtime.toLocaleString();
      }
    }

    if (runningVersion && installedVersion && installedVersion !== "unknown") {
      isStale = runningVersion !== installedVersion;
    } else if (targets.length > 0) {
      const cliEntry = path.join(targets[0].cliDir, "dist", "index.js");
      if (existsSync(cliEntry)) {
        const installedMtime = statSync(cliEntry).mtime;
        if (installedMtime.getTime() > startedAt.getTime() + 5000) {
          isStale = true;
        }
      }
    }

    return {
      pid: pidInfo.pid,
      workerPid,
      listen: pidInfo.listen,
      startedAt: pidInfo.startedAt,
      runningVersion,
      installedVersion,
      diffHours,
      diffDays,
      ageStr,
      isStale,
      mtimeStr,
    };
  } catch {
    return null;
  }
}

function showStatus() {
  console.log("=======================================================");
  console.log("🔍 Paseo 本地运行与环境状态报告 (Paseo Status)");
  console.log("=======================================================");

  // 1. Git status
  const currentBranch = runCapture("git", ["branch", "--show-current"]) || "HEAD";
  const currentCommit = runCapture("git", ["log", "-1", "--format=%h (%s, %cr)"]) || "unknown";
  console.log(`📌 当前 Git 分支:   ${currentBranch}`);
  console.log(`📌 当前 Git 提交:   ${currentCommit}`);

  ensureUpstreamRemote();
  const upstream = getUpstreamVersionInfo();
  console.log(
    `📌 官方上游版本:   ${upstream.version} (upstream/main${upstream.commit ? `: ${upstream.commit.split(" ")[0]}` : ""})`,
  );
  if (upstream.latestTag) {
    console.log(`📌 上游最新 Tag:   ${upstream.latestTag}`);
  }

  // 2. Version
  const localPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const localDisplay = formatModDisplayVersion(localPkg.version);
  console.log(`📌 本地仓库版本:   ${localDisplay} (${localPkg.version})`);
  console.log(
    `📌 上游同步情况:   领先 upstream/main ${upstream.aheadCount} 个提交, 落后 ${upstream.behindCount} 个提交`,
  );

  const baseLocalVersion = localPkg.version.replace(/-custom(?:\.[\w-]+)?$/, "").replace(/^v/i, "");
  if (upstream.version !== "unknown" && baseLocalVersion !== upstream.version) {
    console.log(
      `⚠️  版本基线提示:   本地基于 v${baseLocalVersion}，官方上游已演进至 ${upstream.version}！`,
    );
  }

  // 3. Global Install targets
  const targets = getGlobalInstallTargets();
  console.log(`\n📦 全局安装目录与版本:`);
  if (targets.length === 0) {
    console.log("   ⚠️ 未检测到全局安装的 @getpaseo/cli (Volta 或 npm -g)");
  } else {
    for (const t of targets) {
      console.log(`   - [${t.name}] 版本: ${formatModDisplayVersion(t.version)} (${t.version})`);
      console.log(`     路径: ${t.cliDir}`);
    }
  }

  // 4. Daemon status
  console.log(`\n⚡ 守护进程 (Daemon) 状态:`);
  const drift = checkDaemonDrift();
  if (drift) {
    const workerNote = drift.workerPid ? `, workerPid: ${drift.workerPid}` : "";
    console.log(
      `   - 守护进程 PID: ${drift.pid}${workerNote}, 监听: ${drift.listen}, 启动于: ${drift.startedAt} (${drift.ageStr})`,
    );
    if (drift.runningVersion) {
      console.log(
        `   - 实际运行版本: ${formatModDisplayVersion(drift.runningVersion)} (${drift.runningVersion})`,
      );
    }
    if (drift.isStale) {
      if (drift.runningVersion && drift.installedVersion) {
        console.log(
          `   ⚠️ 运行态漂移: 守护进程运行 ${formatModDisplayVersion(drift.runningVersion)}，落后于已安装版本 ${formatModDisplayVersion(drift.installedVersion)}！`,
        );
      } else {
        console.log(
          `   ⚠️ 运行态漂移: 守护进程启动于 ${drift.ageStr}，早于全局最新构建 (${drift.mtimeStr})！`,
        );
      }
      console.log(`   👉 建议在宿主终端执行: paseo restart 载入最新运行时`);
    } else {
      console.log(`   ✅ 守护进程运行正常，已是最新构建实例`);
    }
  } else {
    const pidFile = path.join(os.homedir(), ".paseo", "paseo.pid");
    if (!existsSync(pidFile)) {
      console.log(`   - 未找到 ~/.paseo/paseo.pid 文件`);
    } else {
      console.log(`   - 配置文件存在但无法读取: ${pidFile}`);
    }
  }

  const lsofOutput = runCapture("lsof", ["-i", ":6767"]);
  if (lsofOutput && lsofOutput.includes("LISTEN")) {
    console.log(`   - 6767 端口监听正常 (正在运行)`);
  } else {
    console.log(`   - 6767 端口未在监听`);
  }

  console.log("=======================================================\n");
}

function checkUpstream() {
  ensureUpstreamRemote();
  console.log("🔄 正在从官方上游仓库获取最新代码信息 (git fetch upstream)...");
  try {
    run("git", ["fetch", "upstream"]);
  } catch {
    console.warn("⚠️ 获取上游更新失败，可能需要提升权限或检查网络连接。");
  }

  const upstream = getUpstreamVersionInfo({ fetchNpm: true });
  console.log(`🌐 官方 upstream/main 最新提交: ${upstream.commit || "unknown"}`);
  if (upstream.latestTag) {
    console.log(`🏷️  官方 upstream 最新 Tag: ${upstream.latestTag}`);
  }

  const localPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const localDisplay = formatModDisplayVersion(localPkg.version);

  console.log("\n-------------------------------------------------------");
  console.log(`📊 官方版本对比: 官方上游 ${upstream.version}  vs  本地定制 ${localDisplay}`);
  if (upstream.npmVersions) {
    console.log(
      `📦 官方 npm 发布: latest: ${upstream.npmVersions.latest || "unknown"}, beta: ${upstream.npmVersions.beta || "unknown"}`,
    );
  }
  console.log(
    `📊 提交差距: 本地领先 ${upstream.aheadCount} 个提交, 落后官方 ${upstream.behindCount} 个提交`,
  );
  console.log("-------------------------------------------------------");

  if (upstream.behindCount > 0) {
    generateUpdatesSummary("HEAD..upstream/main");
    console.log("👉 若要同步合并官方更新，请执行：");
    console.log("   npm run install:local -- --sync-upstream");
  } else {
    console.log("\n✅ 本地代码已包含官方 upstream/main 的所有最新提交，已处于最新状态。");
  }
}

function syncUpstream() {
  ensureUpstreamRemote();
  console.log("=== [1/4] 同步官方上游更新 (Upstream Sync) ===");
  run("git", ["fetch", "upstream"]);

  const aheadBehind = runCapture("git", [
    "rev-list",
    "--left-right",
    "--count",
    "upstream/main...HEAD",
  ]);
  let behindCount = 0;
  if (aheadBehind) {
    behindCount = parseInt(aheadBehind.split(/\s+/)[0], 10) || 0;
  }

  if (behindCount === 0) {
    console.log("✅ 本地已是最新的上游代码，无需合并。");
  } else {
    console.log(`🔄 正在将官方 ${behindCount} 个新提交整合到当前分支...`);

    const dirty = runCapture("git", ["status", "--porcelain"]);
    let stashed = false;
    if (dirty && dirty.length > 0) {
      if (autoStash) {
        console.log("📦 工作区存在未提交更改，自动执行 git stash...");
        run("git", ["stash", "push", "-m", "install-local-auto-stash"]);
        stashed = true;
      } else {
        console.error("❌ 工作区存在未提交的更改，请先提交或传入 --stash 参数。");
        process.exit(1);
      }
    }

    const prevHead = runCapture("git", ["rev-parse", "HEAD"]);
    try {
      if (useRebase) {
        console.log("> git rebase upstream/main");
        run("git", ["rebase", "upstream/main"]);
      } else {
        console.log('> git merge upstream/main -m "merge: sync official upstream updates"');
        run("git", ["merge", "upstream/main", "-m", "merge: sync official upstream updates"]);
      }
    } catch {
      console.error("\n❌ 合并/变基官方更新时发生冲突，请手动解决冲突后再继续执行 install:local。");
      console.error(
        useRebase ? "   解决冲突后执行: git rebase --continue" : "   解决冲突后执行: git commit",
      );
      console.error(
        "   💡 提示: 解决冲突后，若上游包含跨包协议或新子包变更，请先执行 npm install && npm run build:server 并用 git checkout -- package-lock.json 还原锁文件漂移，再执行 git commit 以通过 lefthook pre-commit 类型检查。",
      );
      process.exit(1);
    } finally {
      if (stashed) {
        console.log("📦 恢复暂存的本地修改 (git stash pop)...");
        try {
          run("git", ["stash", "pop"]);
        } catch {
          console.warn("⚠️ 恢复暂存修改时可能需要手动处理冲突。");
        }
      }
    }

    console.log("📦 刷新安装依赖 (npm install)...");
    run("npm", ["install"]);
    if (
      runCapture("git", ["diff", "--name-only", "--", "package-lock.json"]) === "package-lock.json"
    ) {
      console.log("🧹 还原 npm install 引起的 package-lock.json 格式漂移...");
      run("git", ["checkout", "--", "package-lock.json"]);
    }

    if (prevHead) {
      generateUpdatesSummary(`${prevHead}..HEAD`);
    }
    verifyCustomPlugins();
  }
}

const PERF_PATTERNS = ["perf", "rendering", "render cost", "stream", "delta", "memory"];
const FEAT_PATTERNS = ["feat", "hoplite", "provider", "model discovery", "worktree", "download"];
const UI_PATTERNS = [
  "sheet",
  "mobile",
  "composer",
  "keyboard",
  "image",
  "markdown",
  "font",
  "density",
];
const FIX_PATTERNS = ["fix", "reject", "prevent", "restore", "error", "fail", "timeout"];

function matchesAny(str, patterns) {
  return patterns.some((p) => str.includes(p));
}

function classifyCommit(msg) {
  const lower = msg.toLowerCase();
  if (matchesAny(lower, PERF_PATTERNS)) return "perf";
  if (matchesAny(lower, FEAT_PATTERNS)) return "feat";
  if (matchesAny(lower, UI_PATTERNS)) return "ui";
  if (matchesAny(lower, FIX_PATTERNS)) return "fix";
  return "docs";
}

function generateUpdatesSummary(range) {
  if (!range) return;
  const logOutput = runCapture("git", ["log", "--no-merges", "--format=%h|%s", range]);
  if (!logOutput) return;
  const lines = logOutput.trim().split("\n").filter(Boolean);
  if (lines.length === 0) return;

  const categories = {
    perf: { title: "🚀 性能与流式渲染优化 (Performance & Streaming)", items: [] },
    feat: { title: "🛠️ 新增特性与模型提供商 (Features & Providers)", items: [] },
    ui: { title: "📱 界面交互与移动端体验 (UI, Sheets & Mobile UX)", items: [] },
    fix: { title: "🐛 问题修复与系统健壮性 (Bug Fixes & Reliability)", items: [] },
    docs: { title: "📖 文档、测试与工程规范 (Docs & Chores)", items: [] },
  };

  for (const line of lines) {
    const firstPipe = line.indexOf("|");
    if (firstPipe === -1) continue;
    const sha = line.slice(0, firstPipe).trim();
    const msg = line.slice(firstPipe + 1).trim();
    const cat = classifyCommit(msg);
    categories[cat].items.push({ sha, msg });
  }

  console.log("\n=======================================================");
  console.log(`📋 官方更新简述 (Upstream Updates Summary - 共 ${lines.length} 个提交)`);
  console.log("=======================================================");
  for (const cat of Object.values(categories)) {
    if (cat.items.length > 0) {
      console.log(`\n${cat.title} [${cat.items.length} 项]:`);
      for (const item of cat.items.slice(0, 10)) {
        console.log(`   • [${item.sha}] ${item.msg}`);
      }
      if (cat.items.length > 10) {
        console.log(`     ... 另有 ${cat.items.length - 10} 项`);
      }
    }
  }
  console.log("=======================================================\n");
}

function findTestFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  function walk(current) {
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (
        (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) &&
        !entry.name.includes("playwright") &&
        !entry.name.includes("live")
      ) {
        results.push(fullPath);
      }
    }
  }
  walk(dir);
  return results;
}

function findPluginManifest(dir) {
  try {
    const stat = statSync(dir);
    if (!stat.isDirectory()) return null;
    const real = realpathSync(dir);
    const manifestPath = path.join(real, "paseo-plugin.json");
    if (existsSync(manifestPath)) {
      return real;
    }
  } catch {
    // ignore
  }
  return null;
}

function collectCustomPluginDirs() {
  const pluginDirs = new Map();
  const customRoot = path.join(repoRoot, "plugin-custom");
  if (existsSync(customRoot)) {
    for (const item of readdirSync(customRoot)) {
      const real = findPluginManifest(path.join(customRoot, item));
      if (real) pluginDirs.set(item, real);
    }
  }
  return pluginDirs;
}

function readPluginManifestInfo(dirPath) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(dirPath, "paseo-plugin.json"), "utf8"));
    const manifestOk = Boolean(manifest.id || manifest.name);
    const manifestInfo = manifest.requirements?.paseo
      ? `req: ${manifest.requirements.paseo}`
      : "valid";
    return { manifestOk, manifestInfo };
  } catch {
    return { manifestOk: false, manifestInfo: "invalid json" };
  }
}

function countAssertions(results) {
  let passed = 0;
  let failed = 0;
  for (const res of results) {
    for (const a of res.assertionResults || []) {
      if (a.status === "passed") passed++;
      else if (a.status === "failed") failed++;
    }
  }
  return { passed, failed };
}

function runBatchPluginTests(pluginDirs) {
  const pluginTestStats = new Map();
  const cacheDir = path.join(repoRoot, "node_modules", ".cache");
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true });
  }
  const tempConfigPath = path.join(cacheDir, "vitest.plugins.config.ts");
  const resultsJsonPath = path.join(cacheDir, "vitest.plugins.results.json");

  const includeGlobs = Array.from(pluginDirs.values()).map((dir) => {
    const rel = path.relative(repoRoot, dir);
    return `${rel}/tests/**/*.{test,spec}.{ts,tsx}`;
  });

  const configContent = `import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "${path.join(repoRoot, "vitest.config.ts")}";

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      include: ${JSON.stringify(includeGlobs)},
      exclude: ["**/*playwright*", "**/*live*", "**/node_modules/**"]
    }
  })
);
`;
  writeFileSync(tempConfigPath, configContent);

  try {
    execFileSync(
      "npx",
      [
        "vitest",
        "run",
        "-c",
        tempConfigPath,
        "--bail=1",
        "--reporter=json",
        `--outputFile=${resultsJsonPath}`,
      ],
      {
        encoding: "utf8",
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    // Vitest exits with 1 on test failure, resultsJsonPath is still populated
  }

  if (existsSync(resultsJsonPath)) {
    try {
      const report = JSON.parse(readFileSync(resultsJsonPath, "utf8"));
      const testResults = report.testResults || [];
      for (const [id, dirPath] of pluginDirs.entries()) {
        const matching = testResults.filter((r) => r.name.startsWith(dirPath));
        if (matching.length === 0) continue;
        const { passed, failed } = countAssertions(matching);
        const isOk = failed === 0 && passed > 0;
        pluginTestStats.set(id, { passed, failed, isOk });
      }
    } catch (e) {
      console.warn("⚠️ 解析测试报告失败:", e.message);
    } finally {
      try {
        rmSync(tempConfigPath, { force: true });
        rmSync(resultsJsonPath, { force: true });
      } catch {}
    }
  }

  return pluginTestStats;
}

function verifyCustomPlugins() {
  console.log("\n=======================================================");
  console.log("🧩 检测本地自定义插件 (Custom Plugins) 兼容性与质量门禁");
  console.log("=======================================================");

  const pluginDirs = collectCustomPluginDirs();
  if (pluginDirs.size === 0) {
    console.log("ℹ️ 未发现任何本地自定义插件。");
    return true;
  }

  console.log(`📦 共发现 ${pluginDirs.size} 个本地自定义插件:\n`);

  const pluginManifests = new Map();
  const pluginsWithTests = new Map();
  for (const [id, dirPath] of pluginDirs.entries()) {
    pluginManifests.set(id, readPluginManifestInfo(dirPath));
    const testFiles = findTestFiles(path.join(dirPath, "tests"));
    if (testFiles.length > 0) {
      pluginsWithTests.set(id, testFiles);
    }
  }

  let pluginTestStats = new Map();
  if (pluginsWithTests.size > 0) {
    pluginTestStats = runBatchPluginTests(pluginDirs);
  }

  let allPassed = true;
  for (const [id, dirPath] of pluginDirs.entries()) {
    const relPath = path.relative(repoRoot, dirPath);
    const { manifestOk, manifestInfo } = pluginManifests.get(id);
    let testsOk = true;
    let testSummary = "无单测";

    if (pluginsWithTests.has(id)) {
      const stats = pluginTestStats.get(id);
      if (stats) {
        testsOk = stats.isOk;
        testSummary =
          stats.failed > 0
            ? `${stats.failed} failed, ${stats.passed} passed`
            : `${stats.passed} passed`;
      } else {
        testsOk = false;
        testSummary = "测试未通过";
      }
    }

    if (!manifestOk || !testsOk) {
      allPassed = false;
    }

    const isHealthy = manifestOk && testsOk;
    console.log(
      `  ${isHealthy ? "✅" : "❌"} ${id.padEnd(26)} [${manifestInfo.padEnd(14)}] -> ${testSummary} (${relPath})`,
    );
  }

  console.log("-------------------------------------------------------");
  if (allPassed) {
    console.log("🎉 所有 Custom Plugin 规范检验与回归测试全部通过！\n");
  } else {
    console.warn("⚠️ 存在不兼容或测试失败的 Custom Plugin，请根据上方详情检查修复。\n");
  }
  return allPassed;
}

function shouldBuildWebUi() {
  if (skipUi) return false;
  if (forceUi || shouldBump) return true;

  const targetUi = path.join(
    repoRoot,
    "packages",
    "server",
    "dist",
    "server",
    "web-ui",
    "index.html",
  );
  if (!existsSync(targetUi)) {
    return true;
  }

  // Check if packages/app has changes in working tree or staged
  const appStatus = runCapture("git", ["status", "--porcelain", "packages/app"]) || "";
  if (appStatus.trim().length > 0) {
    return true;
  }

  // Check if HEAD commit touched packages/app
  const headDiff =
    runCapture("git", [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-m",
      "HEAD",
      "--",
      "packages/app",
    ]) || "";
  if (headDiff.trim().length > 0) {
    return true;
  }

  return false;
}

function matchesPlatformConstraint(allowed, current) {
  if (!allowed) return true;
  const list = Array.isArray(allowed) ? allowed : [allowed];
  if (list.length === 0) return true;
  const negated = list.filter((item) => item.startsWith("!")).map((item) => item.slice(1));
  if (negated.includes(current)) return false;
  const positive = list.filter((item) => !item.startsWith("!"));
  return positive.length === 0 || positive.includes(current);
}

function findLockfileDependencyMismatches() {
  const lockPath = path.join(repoRoot, "package-lock.json");
  const installedLockPath = path.join(repoRoot, "node_modules", ".package-lock.json");
  if (!existsSync(lockPath)) return [];
  if (!existsSync(installedLockPath)) return ["node_modules/.package-lock.json (missing)"];
  try {
    const rootLock = JSON.parse(readFileSync(lockPath, "utf8")).packages || {};
    const installedLock = JSON.parse(readFileSync(installedLockPath, "utf8")).packages || {};
    const mismatches = [];
    for (const [pkgPath, entry] of Object.entries(rootLock)) {
      if (
        !/(?:^|\/)node_modules\//.test(pkgPath) ||
        entry.optional ||
        entry.link ||
        !matchesPlatformConstraint(entry.os, process.platform) ||
        !matchesPlatformConstraint(entry.cpu, process.arch)
      ) {
        continue;
      }
      const installed = installedLock[pkgPath];
      if (!installed || (entry.version && installed.version !== entry.version)) {
        mismatches.push(
          `${pkgPath} (${installed?.version || "missing"} -> ${entry.version || "expected"})`,
        );
      }
    }
    return mismatches;
  } catch {
    return ["node_modules/.package-lock.json (unreadable)"];
  }
}

function ensureDependenciesUpToDate() {
  const mismatches = findLockfileDependencyMismatches();
  if (mismatches.length === 0) return;
  console.log(
    `📦 检测到本地 node_modules 与 package-lock.json 不一致 (${mismatches.length} 项，如 ${mismatches.slice(0, 5).join(", ")})，自动执行 npm install...`,
  );
  const lockfileWasClean =
    (runCapture("git", ["status", "--porcelain", "--", "package-lock.json"]) || "") === "";
  run("npm", ["install"]);
  if (
    lockfileWasClean &&
    runCapture("git", ["diff", "--name-only", "--", "package-lock.json"]) === "package-lock.json"
  ) {
    console.log("🧹 还原 npm install 引起的 package-lock.json 格式漂移...");
    run("git", ["checkout", "--", "package-lock.json"]);
  }
}

function verifyQuality() {
  console.log("\n=== [Verify] 运行质量门禁与核心定制特性单测回归 ===");
  console.log("🔍 运行服务端类型检查 (npm run typecheck:server)...");
  run("npm", ["run", "typecheck:server"]);

  console.log("🔍 运行 App 类型检查 (npm run typecheck --workspace=@getpaseo/app)...");
  run("npm", ["run", "typecheck", "--workspace=@getpaseo/app"]);

  console.log("🧪 运行 5 个核心定制特性单测回归 (vitest)...");
  const coreTests = [
    "packages/app/src/hooks/use-settings/storage.test.ts",
    "packages/server/src/server/session/voice/voice-session.test.ts",
    "packages/app/native-release-version.test.ts",
    "packages/app/src/desktop/updates/desktop-updates.test.ts",
    "packages/app/src/terminal/runtime/terminal-emulator-runtime.test.ts",
  ];
  run("npx", ["vitest", "run", ...coreTests, "--bail=1"]);
  console.log("✅ 质量门禁与核心回归测试全部通过！\n");

  verifyCustomPlugins();
}

// -------------------------------------------------------------
// Main execution flow
// -------------------------------------------------------------

if (showUpstreamOnly) {
  const upstream = getUpstreamVersionInfo({ fetchNpm: true });
  console.log("=======================================================");
  console.log("🌐 Paseo 官方上游版本报告 (Official Upstream Version)");
  console.log("=======================================================");
  console.log(`📌 官方上游源码版本: ${upstream.version} (upstream/main)`);
  if (upstream.latestTag) {
    console.log(`📌 官方最新 Git Tag: ${upstream.latestTag}`);
  }
  if (upstream.commit) {
    console.log(`📌 官方主干最新提交: ${upstream.commit}`);
  }
  if (upstream.npmVersions) {
    console.log(
      `📦 官方 npm 发布版本: latest: ${upstream.npmVersions.latest || "unknown"}, beta: ${upstream.npmVersions.beta || "unknown"}`,
    );
  }
  const localPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  console.log(
    `📌 本地当前仓库版本: ${formatModDisplayVersion(localPkg.version)} (${localPkg.version})`,
  );
  console.log(
    `📌 提交同步差距:     本地领先 ${upstream.aheadCount} 个提交, 落后官方 ${upstream.behindCount} 个提交`,
  );
  console.log("=======================================================\n");
  process.exit(0);
}

if (isStatusOnly) {
  showStatus();
  process.exit(0);
}

if (isCheckUpstreamOnly) {
  checkUpstream();
  process.exit(0);
}

if (showChangelog) {
  ensureUpstreamRemote();
  let range = "";
  const behindCountStr = runCapture("git", ["rev-list", "--count", "HEAD..upstream/main"]);
  const behindCount = parseInt(behindCountStr, 10) || 0;
  if (behindCount > 0) {
    range = "HEAD..upstream/main";
  } else {
    const merges = runCapture("git", [
      "log",
      "--grep=merge: sync official upstream updates",
      "-n",
      "2",
      "--format=%H",
    ]);
    const mergeList = merges ? merges.split("\n").filter(Boolean) : [];
    if (mergeList.length >= 2) {
      range = `${mergeList[1]}^2..${mergeList[0]}^2`;
    } else if (mergeList.length === 1) {
      range = `${mergeList[0]}^1..${mergeList[0]}^2`;
    } else {
      range = "upstream/main~30..upstream/main";
    }
  }
  generateUpdatesSummary(range);
  process.exit(0);
}

function validateSshHost(host) {
  if (!host || host.startsWith("-") || /\s/.test(host) || host.includes("\0")) {
    throw new Error(`非法 SSH 主机参数: ${JSON.stringify(host)}`);
  }
}

function copyDirFiltered(src, dest) {
  cpSync(src, dest, {
    recursive: true,
    filter: (itemPath) => !/(^|[/\\])(node_modules|\.git|\.DS_Store)$/.test(itemPath),
  });
}

const EXCLUDED_MANAGED_NODE_MODULE_PATTERN =
  /[/\\]node_modules[/\\](?:\.bin|fsevents|react-native|@react-native|react-devtools-core|typescript|@babel|@esbuild|esbuild|@playwright|playwright|playwright-core)(?:$|[/\\])/;

function copyManagedPluginDirFiltered(src, dest) {
  cpSync(src, dest, {
    recursive: true,
    filter: (itemPath) =>
      !/(^|[/\\])\.DS_Store$/.test(itemPath) &&
      !EXCLUDED_MANAGED_NODE_MODULE_PATTERN.test(itemPath),
  });
}

function collectRuntimeDependencies(voltaCliDir) {
  const subpackages = ["server", "client", "protocol", "highlight", "plugin", "relay"];
  const roots = [
    voltaCliDir,
    ...subpackages.map((pkg) => path.join(voltaCliDir, "node_modules", "@getpaseo", pkg)),
  ];
  const { toCopy } = computeMissingDependencies({
    roots,
    targetNodeModules: path.join(os.tmpdir(), `__paseo_nonexistent_${process.pid}__`),
    workspaceNodeModules: path.join(voltaCliDir, "node_modules"),
  });
  return toCopy.filter((dep) => !dep.startsWith("@getpaseo/"));
}

function stageVoltaOverlay(voltaCliDir, stageDir, extraDeps = []) {
  const cliOut = path.join(stageDir, "volta-overlay", "cli");
  mkdirSync(cliOut, { recursive: true });
  cpSync(path.join(voltaCliDir, "dist"), path.join(cliOut, "dist"), { recursive: true });
  cpSync(path.join(voltaCliDir, "package.json"), path.join(cliOut, "package.json"));

  const subpackages = ["server", "client", "protocol", "highlight", "plugin", "relay"];
  for (const pkg of subpackages) {
    const src = path.join(voltaCliDir, "node_modules", "@getpaseo", pkg);
    const dst = path.join(stageDir, "volta-overlay", "node_modules", "@getpaseo", pkg);
    if (!existsSync(src)) continue;
    mkdirSync(dst, { recursive: true });
    cpSync(path.join(src, "dist"), path.join(dst, "dist"), { recursive: true });
    cpSync(path.join(src, "package.json"), path.join(dst, "package.json"));
  }

  for (const dep of extraDeps) {
    if (dep === "fsevents") continue;
    const voltaDep = path.join(voltaCliDir, "node_modules", dep);
    const repoDep = path.join(repoRoot, "node_modules", dep);
    const src = existsSync(voltaDep) ? voltaDep : repoDep;
    if (!existsSync(src)) continue;
    const dst = path.join(stageDir, "volta-overlay", "extra-node_modules", dep);
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(realpathSync(src), dst, { recursive: true });
  }
}

function stagePluginsAndSettings(stageDir) {
  const plugins = ["agent-harness"];
  const pluginsStage = path.join(stageDir, "custom-plugins");
  mkdirSync(pluginsStage, { recursive: true });
  for (const plg of plugins) {
    const src = path.join(repoRoot, "plugin-custom", plg);
    if (existsSync(src)) {
      copyDirFiltered(src, path.join(pluginsStage, plg));
    }
  }

  const homeDir = os.homedir();
  const settingsRoot = path.join(homeDir, ".paseo", "plugin-settings");
  const ahSrc = path.join(settingsRoot, "agent-harness", "agent-harness-settings.json");
  if (existsSync(ahSrc)) {
    const ahDest = path.join(
      stageDir,
      "plugin-settings",
      "agent-harness",
      "agent-harness-settings.json",
    );
    mkdirSync(path.dirname(ahDest), { recursive: true });
    const raw = readFileSync(ahSrc, "utf8").replaceAll(homeDir, "__PASEO_TARGET_HOME__");
    writeFileSync(ahDest, raw);
  }

  const qtDataSrc = path.join(
    homeDir,
    ".paseo",
    "plugin-data",
    "quick-tools",
    "quick-prompts.json",
  );
  if (existsSync(qtDataSrc)) {
    const qtDataDest = path.join(stageDir, "plugin-data", "quick-tools", "quick-prompts.json");
    mkdirSync(path.dirname(qtDataDest), { recursive: true });
    cpSync(qtDataSrc, qtDataDest);
  }

  for (const managedSettingsId of ["agent-observatory", "paseo-playbooks"]) {
    const srcDir = path.join(settingsRoot, managedSettingsId);
    if (!existsSync(srcDir)) continue;
    const destDir = path.join(stageDir, "plugin-settings", managedSettingsId);
    copyManagedPluginDirFiltered(srcDir, destDir);
  }

  const managedRoot = path.join(homeDir, ".paseo", "plugins");
  const sourcesJsonSrc = path.join(managedRoot, "sources.json");
  if (existsSync(sourcesJsonSrc)) {
    const managedStage = path.join(stageDir, "managed-plugins");
    mkdirSync(managedStage, { recursive: true });
    cpSync(sourcesJsonSrc, path.join(managedStage, "sources.json"));
    const sources = JSON.parse(readFileSync(sourcesJsonSrc, "utf8"));
    for (const pluginId of Object.keys(sources)) {
      const pluginDir = path.join(managedRoot, pluginId);
      if (existsSync(pluginDir)) {
        copyManagedPluginDirFiltered(pluginDir, path.join(managedStage, pluginId));
      }
    }
  }

  const localCfgPath = path.join(homeDir, ".paseo", "config.json");
  let managedCount = 0;
  if (existsSync(localCfgPath)) {
    const localCfg = JSON.parse(readFileSync(localCfgPath, "utf8"));
    const managedPrefix = managedRoot + path.sep;
    const managedEntries = {};
    for (const [pluginId, entry] of Object.entries(localCfg.plugins ?? {})) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.path === "string" &&
        entry.path.startsWith(managedPrefix)
      ) {
        managedEntries[pluginId] = {
          ...entry,
          path: entry.path.replaceAll(homeDir, "__PASEO_TARGET_HOME__"),
        };
        managedCount += 1;
      }
    }
    writeFileSync(
      path.join(stageDir, "managed-plugins-config.json"),
      `${JSON.stringify(managedEntries, null, 2)}\n`,
    );
  }
  return { customCount: plugins.length, managedCount };
}

function buildRemoteSyncBundle({ includeRuntime = true, extraDeps = [] } = {}) {
  const targets = getGlobalInstallTargets();
  const voltaTarget = targets.find((t) => t.type === "volta") || targets[0];
  if (!voltaTarget) {
    throw new Error("未找到本机全局 @getpaseo/cli 安装目录，请先执行 npm run install:local");
  }

  const tag = includeRuntime ? "full" : "plugins";
  const stageDir = path.join(os.tmpdir(), `paseo-remote-sync-${tag}-${process.pid}`);
  const tarballPath = path.join(os.tmpdir(), `paseo-remote-sync-${tag}-${process.pid}.tar.gz`);
  rmSync(stageDir, { recursive: true, force: true });
  rmSync(tarballPath, { force: true });
  mkdirSync(stageDir, { recursive: true });

  if (includeRuntime) {
    stageVoltaOverlay(voltaTarget.cliDir, stageDir, extraDeps);
  }
  const counts = stagePluginsAndSettings(stageDir);

  const tarArgs = [
    ...(process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : []),
    "-czf",
    tarballPath,
    "-C",
    stageDir,
    ".",
  ];
  execFileSync("tar", tarArgs, {
    stdio: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  rmSync(stageDir, { recursive: true, force: true });
  return { tarballPath, version: voltaTarget.version, ...counts };
}

const REMOTE_DEPLOY_SCRIPT = String.raw`set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.volta/bin:$PATH"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"

STAGE="/tmp/paseo-remote-sync-extract-$$"
CLI_PKG="$HOME/.volta/tools/image/packages/@getpaseo/cli/lib/node_modules/@getpaseo/cli"

rm -rf "$STAGE"
mkdir -p "$STAGE"
tar --warning=no-unknown-keyword -xzf /tmp/paseo-remote-sync.tar.gz -C "$STAGE"

if [ -d "$STAGE/volta-overlay" ]; then
  rm -rf "$CLI_PKG/dist"
  cp -R "$STAGE/volta-overlay/cli/dist" "$CLI_PKG/dist"
  cp "$STAGE/volta-overlay/cli/package.json" "$CLI_PKG/package.json"

  for pkg in server client protocol highlight plugin relay; do
    if [ -d "$STAGE/volta-overlay/node_modules/@getpaseo/$pkg" ]; then
      rm -rf "$CLI_PKG/node_modules/@getpaseo/$pkg/dist"
      cp -R "$STAGE/volta-overlay/node_modules/@getpaseo/$pkg/dist" "$CLI_PKG/node_modules/@getpaseo/$pkg/dist"
      cp "$STAGE/volta-overlay/node_modules/@getpaseo/$pkg/package.json" "$CLI_PKG/node_modules/@getpaseo/$pkg/package.json"
    fi
  done

  if [ -d "$STAGE/volta-overlay/extra-node_modules" ]; then
    for entry in "$STAGE"/volta-overlay/extra-node_modules/*; do
      [ -e "$entry" ] || continue
      base="$(basename "$entry")"
      if [[ "$base" == @* ]]; then
        mkdir -p "$CLI_PKG/node_modules/$base"
        for sub in "$entry"/*; do
          [ -e "$sub" ] || continue
          subname="$(basename "$sub")"
          rm -rf "$CLI_PKG/node_modules/$base/$subname"
          cp -R "$sub" "$CLI_PKG/node_modules/$base/$subname"
        done
      else
        rm -rf "$CLI_PKG/node_modules/$base"
        cp -R "$entry" "$CLI_PKG/node_modules/$base"
      fi
    done
  fi
fi

mkdir -p "$HOME/.paseo/custom-plugins"
for entry in "$HOME"/.paseo/custom-plugins/*; do
  [ -e "$entry" ] || continue
  [ "$(basename "$entry")" = "node_modules" ] || rm -rf "$entry"
done
cp -R "$STAGE/custom-plugins/"* "$HOME/.paseo/custom-plugins/"

if [ -f "$STAGE/plugin-settings/agent-harness/agent-harness-settings.json" ]; then
  mkdir -p "$HOME/.paseo/plugin-settings/agent-harness"
  node -e 'const fs=require("fs");const s=fs.readFileSync(process.argv[1],"utf8").replaceAll("__PASEO_TARGET_HOME__",process.env.HOME);fs.writeFileSync(process.argv[2],s,{mode:0o600});' \
    "$STAGE/plugin-settings/agent-harness/agent-harness-settings.json" \
    "$HOME/.paseo/plugin-settings/agent-harness/agent-harness-settings.json"
fi

if [ -f "$STAGE/plugin-data/quick-tools/quick-prompts.json" ]; then
  mkdir -p "$HOME/.paseo/plugin-data/quick-tools"
  chmod 700 "$HOME/.paseo/plugin-data" "$HOME/.paseo/plugin-data/quick-tools"
  cp "$STAGE/plugin-data/quick-tools/quick-prompts.json" "$HOME/.paseo/plugin-data/quick-tools/quick-prompts.json.tmp"
  chmod 600 "$HOME/.paseo/plugin-data/quick-tools/quick-prompts.json.tmp"
  mv "$HOME/.paseo/plugin-data/quick-tools/quick-prompts.json.tmp" "$HOME/.paseo/plugin-data/quick-tools/quick-prompts.json"
fi

if [ -d "$STAGE/managed-plugins" ]; then
  mkdir -p "$HOME/.paseo/plugins"
  chmod 700 "$HOME/.paseo/plugins"
  for entry in "$STAGE"/managed-plugins/*; do
    [ -e "$entry" ] || continue
    base="$(basename "$entry")"
    if [ "$base" = "sources.json" ]; then
      cp "$entry" "$HOME/.paseo/plugins/sources.json.tmp"
      chmod 600 "$HOME/.paseo/plugins/sources.json.tmp"
      mv "$HOME/.paseo/plugins/sources.json.tmp" "$HOME/.paseo/plugins/sources.json"
    else
      rm -rf "$HOME/.paseo/plugins/$base"
      cp -R "$entry" "$HOME/.paseo/plugins/$base"
      chmod 700 "$HOME/.paseo/plugins/$base"
    fi
  done
fi

for sdir in agent-observatory paseo-playbooks; do
  if [ -d "$STAGE/plugin-settings/$sdir" ]; then
    mkdir -p "$HOME/.paseo/plugin-settings/$sdir"
    cp -R "$STAGE/plugin-settings/$sdir/." "$HOME/.paseo/plugin-settings/$sdir/"
    chmod 600 "$HOME/.paseo/plugin-settings/$sdir/"*.json 2>/dev/null || true
  fi
done

STAGE_DIR="$STAGE" node -e '
const fs = require("fs");
const path = require("path");
const cfgPath = process.env.HOME + "/.paseo/config.json";
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : { version: 1 };
const managedCfgPath = path.join(process.env.STAGE_DIR, "managed-plugins-config.json");
let managedPlugins = {};
if (fs.existsSync(managedCfgPath)) {
  const raw = fs.readFileSync(managedCfgPath, "utf8").replaceAll("__PASEO_TARGET_HOME__", process.env.HOME);
  managedPlugins = JSON.parse(raw);
}
cfg.pluginsEnabled = true;
const customPrefix = process.env.HOME + "/.paseo/custom-plugins/";
const preservedPlugins = Object.fromEntries(
  Object.entries(cfg.plugins && typeof cfg.plugins === "object" ? cfg.plugins : {}).filter(
    ([, entry]) =>
      !(entry && typeof entry === "object" && typeof entry.path === "string" && entry.path.startsWith(customPrefix)),
  ),
);
cfg.plugins = {
  ...preservedPlugins,
  "agent-harness": { source: "directory", path: process.env.HOME + "/.paseo/custom-plugins/agent-harness", enabled: true },
  ...managedPlugins
};
const tmp = cfgPath + ".tmp." + process.pid;
fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
fs.renameSync(tmp, cfgPath);
'

systemctl --user restart paseo.service
for _ in $(seq 1 15); do
  paseo daemon status 2>/dev/null | grep -q "running" && break
  sleep 1
done

rm -rf "$STAGE" /tmp/paseo-remote-sync.tar.gz
paseo --version
paseo plugin ls
`;

function normalizeComparableModVersion(version) {
  return formatModDisplayVersion(version).replace(/\[mod-d/i, "[mod-");
}

function probeRemoteHostState(host, requiredDeps) {
  const probeScript = [
    'export PATH="$HOME/.local/bin:$HOME/.volta/bin:$PATH"',
    `PASEO_REQ_DEPS=${JSON.stringify(JSON.stringify(requiredDeps))} node - <<'__PASEO_PROBE__'`,
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const { execFileSync } = require("node:child_process");',
    'const required = JSON.parse(process.env.PASEO_REQ_DEPS || "[]");',
    'const cliDir = path.join(process.env.HOME, ".volta/tools/image/packages/@getpaseo/cli/lib/node_modules/@getpaseo/cli");',
    'const cliNm = path.join(cliDir, "node_modules");',
    'const runCmd = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8" }).trim(); } catch { return ""; } };',
    'let version = runCmd("paseo", ["--version"]).split("\\n")[0].trim() || null;',
    'if (!version || !/\\[mod-/i.test(version)) { try { const pkgVer = JSON.parse(fs.readFileSync(path.join(cliDir, "package.json"), "utf8")).version; if (typeof pkgVer === "string" && /-custom/i.test(pkgVer)) version = pkgVer; } catch {} }',
    'const statusOut = runCmd("paseo", ["daemon", "status"]);',
    "const daemonRunning = /\\brunning\\b/i.test(statusOut);",
    "const missingDeps = required.filter((dep) => !fs.existsSync(path.join(cliNm, dep)));",
    "process.stdout.write(JSON.stringify({ version, daemonRunning, missingDeps }));",
    "__PASEO_PROBE__",
  ].join("\n");
  try {
    const out = execFileSync("ssh", ["-T", "-o", "ConnectTimeout=5", host, "bash", "-s"], {
      input: `${probeScript}\n`,
      encoding: "utf8",
      cwd: repoRoot,
    }).trim();
    return JSON.parse(out);
  } catch {
    return { version: null, daemonRunning: false, missingDeps: requiredDeps };
  }
}

function decideHostSyncPlan(host, localDisplayVersion, requiredDeps) {
  if (syncPluginsOnly) {
    return { includeRuntime: false, missingDeps: [], reason: "仅同步插件" };
  }
  const state = probeRemoteHostState(host, requiredDeps);
  if (forceRuntime) {
    return { includeRuntime: true, missingDeps: state.missingDeps, reason: "强制全量运行时" };
  }
  const versionDiffers =
    !state.version ||
    normalizeComparableModVersion(state.version) !==
      normalizeComparableModVersion(localDisplayVersion);
  if (versionDiffers) {
    return {
      includeRuntime: true,
      missingDeps: state.missingDeps,
      reason: state.version
        ? `版本升级 ${state.version} -> ${localDisplayVersion}`
        : "未检测到版本",
    };
  }
  if (!state.daemonRunning || state.missingDeps.length > 0) {
    const details = [
      !state.daemonRunning ? "daemon 未运行" : null,
      state.missingDeps.length > 0 ? `补齐依赖: ${state.missingDeps.join(", ")}` : null,
    ]
      .filter(Boolean)
      .join(" + ");
    return {
      includeRuntime: true,
      missingDeps: state.missingDeps,
      reason: `运行时自愈 (${details})`,
    };
  }
  return { includeRuntime: false, missingDeps: [], reason: "跳过同版本运行时" };
}

function syncToRemoteHosts(hosts) {
  for (const host of hosts) {
    validateSshHost(host);
  }
  const targets = getGlobalInstallTargets();
  const voltaTarget = targets.find((t) => t.type === "volta") || targets[0];
  if (!voltaTarget) {
    throw new Error("未找到本机全局 @getpaseo/cli 安装目录，请先执行 npm run install:local");
  }
  const localDisplayVersion = formatModDisplayVersion(voltaTarget.version);
  console.log(`\n=== [Remote Sync] 检查远端运行时版本与同步插件 (${localDisplayVersion}) ===`);

  const requiredDeps = collectRuntimeDependencies(voltaTarget.cliDir);
  const plans = hosts.map((host) => ({
    host,
    ...decideHostSyncPlan(host, localDisplayVersion, requiredDeps),
  }));
  const allMissingDeps = [
    ...new Set(plans.flatMap((p) => (p.includeRuntime ? p.missingDeps : []))),
  ];

  const bundles = new Map();
  const getBundle = (includeRuntime) => {
    if (!bundles.has(includeRuntime)) {
      bundles.set(
        includeRuntime,
        buildRemoteSyncBundle({ includeRuntime, extraDeps: includeRuntime ? allMissingDeps : [] }),
      );
    }
    return bundles.get(includeRuntime);
  };

  try {
    for (const plan of plans) {
      const bundle = getBundle(plan.includeRuntime);
      const modeLabel = plan.includeRuntime
        ? `全量 (Volta 运行时 + ${bundle.customCount} 定制 + ${bundle.managedCount} 托管插件；${plan.reason})`
        : `⚡ 轻量插件同步 (${bundle.customCount} 定制 + ${bundle.managedCount} 托管插件，${plan.reason})`;
      console.log(`\n🚀 同步至远端节点: ${plan.host} — ${modeLabel}`);
      run("scp", ["-q", bundle.tarballPath, `${plan.host}:/tmp/paseo-remote-sync.tar.gz`]);
      execFileSync("ssh", ["-T", plan.host, "bash", "-s"], {
        input: REMOTE_DEPLOY_SCRIPT,
        stdio: ["pipe", "inherit", "inherit"],
        cwd: repoRoot,
      });
    }
    console.log("\n✅ 全部远端节点同步并重启完成！");
  } finally {
    for (const bundle of bundles.values()) {
      rmSync(bundle.tarballPath, { force: true });
    }
  }
}

const isSyncRemoteOnly =
  remoteHosts.length > 0 &&
  (syncOnly ||
    (!shouldSyncUpstream &&
      !shouldBump &&
      !forceUi &&
      !shouldVerify &&
      !buildOnly &&
      !skipUi &&
      !skipDesktop));

if (isSyncRemoteOnly) {
  syncToRemoteHosts(remoteHosts);
  process.exit(0);
}

if (checkPluginsOnly) {
  const ok = verifyCustomPlugins();
  process.exit(ok ? 0 : 1);
}

if (shouldVerify && noBuild) {
  verifyQuality();
  process.exit(0);
}

if (shouldSyncUpstream) {
  syncUpstream();
  if (noBuild) {
    if (shouldVerify) {
      verifyQuality();
    }
    console.log("\n✅ 官方更新同步完成 (--no-build，跳过构建)。");
    process.exit(0);
  }
}

ensureDependenciesUpToDate();

const rootPkgForBuild = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const customBuildVersion = computeCustomBuildVersion(rootPkgForBuild.version);
console.log(
  `🏷️ 本次构建自定义版本标识 (仅注入构建与全局安装产物): ${formatModDisplayVersion(customBuildVersion)} (${customBuildVersion})`,
);

// Build Step
// plugins/tsconfig.json stays synced with upstream/main
console.log("\n=== [Build] Building Paseo Server & Components ===");
run("npm", ["run", "build:server"], {
  env: {
    ...process.env,
    PASEO_CUSTOM_VERSION: customBuildVersion,
  },
});

// 1. Fail-Fast: 质量门禁前置 (若有错误立即中断，避免耗费数分钟构建 UI)
if (shouldVerify) {
  verifyQuality();
}

// 2. 按需构建 Web UI (若 packages/app 无改动且产物就绪则自动复用，传入 --force-ui 强制重新打包)
if (shouldBuildWebUi()) {
  console.log("\n=== [Build] Building Daemon Web UI ===");
  run("node", ["scripts/build-daemon-web-ui.mjs"], {
    env: {
      ...process.env,
      EXPO_NO_TELEMETRY: "1",
      EXPO_PUBLIC_PASEO_CUSTOM_VERSION: customBuildVersion,
    },
  });
} else {
  console.log(
    "⏩ 跳过 Web UI 构建 (packages/app 无代码变更且产物就绪；传入 --force-ui 强制重新打包)",
  );
}

// 3. 构建桌面端主进程
if (!skipDesktop) {
  console.log("\n=== [Build] Building Paseo Desktop Client ===");
  run("npm", ["run", "build:main", "--workspace=@getpaseo/desktop"]);
} else {
  console.log("⏩ 已跳过 Desktop 构建 (--skip-desktop)");
}

function copySubpackageToTarget(target, pkg, customVersion) {
  const pkgTarget = path.join(target.modulesDir, pkg);
  if (!existsSync(pkgTarget)) {
    return;
  }
  const pkgSrc = path.join(repoRoot, "packages", pkg);
  console.log(`  - 更新 @getpaseo/${pkg}`);
  rmSync(path.join(pkgTarget, "dist"), { recursive: true, force: true });
  cpSync(path.join(pkgSrc, "dist"), path.join(pkgTarget, "dist"), { recursive: true });
  writeStampedPackageJson(
    path.join(pkgSrc, "package.json"),
    path.join(pkgTarget, "package.json"),
    customVersion,
  );

  const pkgNodeModules = path.join(pkgSrc, "node_modules");
  if (existsSync(pkgNodeModules)) {
    const targetPkgNodeModules = path.join(pkgTarget, "node_modules");
    mkdirSync(targetPkgNodeModules, { recursive: true });
    for (const item of readdirSync(pkgNodeModules)) {
      if (item === ".bin" || item === ".vite" || item === ".vite-temp") continue;
      const srcItem = path.join(pkgNodeModules, item);
      const destItem = path.join(targetPkgNodeModules, item);
      rmSync(destItem, { recursive: true, force: true });
      cpSync(srcItem, destItem, { recursive: true });
    }
  }
}

// 增量覆盖只同步 @getpaseo/* 包产物；上游升级新增的第三方运行时依赖（如 0.13.0 为 relay
// 新增的 @noble/*）不会出现在全局运行时里，需从工作区 node_modules 补齐缺失闭包，
// 否则全局 CLI 抛 ERR_MODULE_NOT_FOUND。
function syncMissingRuntimeDependencies(target, subpackages) {
  const targetNodeModules = path.dirname(target.modulesDir);
  const workspaceNodeModules = path.join(repoRoot, "node_modules");
  const roots = [target.cliDir, ...subpackages.map((pkg) => path.join(target.modulesDir, pkg))];
  const { toCopy, unavailable } = computeMissingDependencies({
    roots,
    targetNodeModules,
    workspaceNodeModules,
  });
  if (toCopy.length === 0 && unavailable.length === 0) {
    console.log("✓ 全局运行时第三方依赖闭包完整");
    return;
  }
  for (const name of toCopy) {
    const source = path.join(workspaceNodeModules, name);
    const dest = path.join(targetNodeModules, name);
    mkdirSync(path.dirname(dest), { recursive: true });
    rmSync(dest, { recursive: true, force: true });
    cpSync(source, dest, { recursive: true });
    console.log(`  + 补齐第三方依赖: ${name}`);
  }
  for (const name of unavailable) {
    console.warn(`  ⚠️ 依赖缺失且工作区无副本，请检查: ${name}`);
  }
}

// Local Install Step
if (!buildOnly) {
  console.log("\n=== [Install] Installing to Local Global Environment ===");
  const targets = getGlobalInstallTargets();

  if (targets.length === 0) {
    console.warn("⚠️ 未检测到全局 @getpaseo/cli 安装目录 (Volta 或 npm 全局)。");
    console.warn("若要在本机全局使用，请先执行: npm install -g @getpaseo/cli");
  } else {
    const subpackages = ["server", "client", "protocol", "highlight", "plugin", "relay"];

    for (const target of targets) {
      console.log(`正在安装到 ${target.name}: ${target.cliDir}`);

      // Copy CLI files
      const cliSrc = path.join(repoRoot, "packages", "cli");
      cpSync(path.join(cliSrc, "dist"), path.join(target.cliDir, "dist"), { recursive: true });
      cpSync(path.join(cliSrc, "bin"), path.join(target.cliDir, "bin"), { recursive: true });
      writeStampedPackageJson(
        path.join(cliSrc, "package.json"),
        path.join(target.cliDir, "package.json"),
        customBuildVersion,
      );

      // Copy subpackages
      for (const pkg of subpackages) {
        copySubpackageToTarget(target, pkg, customBuildVersion);
      }

      syncMissingRuntimeDependencies(target, subpackages);
    }
  }
} else {
  console.log("⏩ 已跳过全局安装拷贝 (--build-only)");
}

if (remoteHosts.length > 0 && !buildOnly) {
  syncToRemoteHosts(remoteHosts);
}

console.log("\n=======================================================");
console.log("✅ Paseo 本地编译与安装全部就绪！");
console.log("=======================================================");
const upstreamAfter = getUpstreamVersionInfo();
console.log(
  `📌 当前安装版本:   ${formatModDisplayVersion(customBuildVersion)} (${customBuildVersion})`,
);
console.log(
  `📌 官方上游版本:   ${upstreamAfter.version} (upstream/main${upstreamAfter.commit ? `: ${upstreamAfter.commit.split(" ")[0]}` : ""}, 落后 ${upstreamAfter.behindCount} 个提交)`,
);
console.log("⚠️  重要提示 (Critical Safety Notice):");
console.log("   切勿让 AI Agent 自动 kill 或重启 6767 端口的守护进程！");
const driftAfterInstall = checkDaemonDrift(customBuildVersion);
if (driftAfterInstall && driftAfterInstall.isStale) {
  const versionDetail = driftAfterInstall.runningVersion
    ? `运行中 ${formatModDisplayVersion(driftAfterInstall.runningVersion)} -> 已安装 ${formatModDisplayVersion(customBuildVersion)}`
    : `启动于 ${driftAfterInstall.ageStr}`;
  console.log(
    `🚨 运行态漂移告警: 守护进程 (PID ${driftAfterInstall.pid}) ${versionDetail}，落后于刚刚安装的最新版本！`,
  );
}
console.log("👉 请在你的宿主终端手动执行以下命令重启守护进程以生效：");
console.log("   paseo restart");
console.log("=======================================================\n");
