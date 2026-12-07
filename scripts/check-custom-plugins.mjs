import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const customPluginsRoot = path.join(repoRoot, "plugin-custom");
const RELEVANT_EXT_RE = /\.(?:ts|tsx|cts|mts|json)$/i;
const SOURCE_EXT_RE = /\.(?:ts|tsx|cts|mts)$/i;
const CLIENT_PKG_IMPORT_RE =
  /(?:from\s+["']@getpaseo\/client["']|import\(\s*["']@getpaseo\/client["']\s*\))/;

function discoverPluginsWithTsconfig() {
  if (!existsSync(customPluginsRoot)) {
    return [];
  }
  return readdirSync(customPluginsRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(path.join(customPluginsRoot, entry.name, "tsconfig.json")),
    )
    .map((entry) => entry.name)
    .sort();
}

function parseCliArgs(argv) {
  let checkAll = false;
  let showHelp = false;
  let strictStandalone = false;
  const explicitPlugins = [];
  const positionalFiles = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--all") {
      checkAll = true;
    } else if (arg === "--strict-standalone") {
      strictStandalone = true;
    } else if (arg === "-h" || arg === "--help") {
      showHelp = true;
    } else if (arg === "--plugin") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing plugin name after --plugin");
      }
      explicitPlugins.push(next);
    } else if (arg.startsWith("--plugin=")) {
      const value = arg.slice("--plugin=".length).trim();
      if (!value) {
        throw new Error("Empty plugin name in --plugin=");
      }
      explicitPlugins.push(value);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionalFiles.push(arg);
    }
  }

  return { checkAll, showHelp, strictStandalone, explicitPlugins, positionalFiles };
}

function mapFilesToPlugins(files, availablePlugins) {
  const availableSet = new Set(availablePlugins);
  const selected = new Set();

  for (const rawFile of files) {
    const absPath = path.resolve(process.cwd(), rawFile);
    const relPath = path.relative(repoRoot, absPath).replaceAll("\\", "/");
    const match = /^plugin-custom\/([^/]+)\/.+$/.exec(relPath);
    if (!match) {
      continue;
    }
    const pluginName = match[1];
    if (!availableSet.has(pluginName) || !RELEVANT_EXT_RE.test(relPath)) {
      continue;
    }
    selected.add(pluginName);
  }

  return Array.from(selected).sort();
}

function resolveTypecheckerCommand() {
  const localTsgo = path.join(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsgo.cmd" : "tsgo",
  );
  if (existsSync(localTsgo)) {
    return { bin: localTsgo, prefixArgs: [], label: "tsgo" };
  }
  return { bin: "npx", prefixArgs: ["--no-install", "tsgo"], label: "npx tsgo" };
}

function listNonTestSourceFiles(dirPath, results = []) {
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "tests" || entry.name === "dist") {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      listNonTestSourceFiles(fullPath, results);
    } else if (SOURCE_EXT_RE.test(entry.name) && !/\.test\.|\.spec\./i.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function collectStandaloneIssues(pluginName) {
  const pluginDir = path.join(customPluginsRoot, pluginName);
  const issues = [];

  try {
    const tsconfig = JSON.parse(readFileSync(path.join(pluginDir, "tsconfig.json"), "utf8"));
    const libs = tsconfig?.compilerOptions?.lib;
    if (
      Array.isArray(libs) &&
      libs.some((item) => typeof item === "string" && /^dom$/i.test(item))
    ) {
      issues.push(
        'tsconfig.json includes "DOM" lib (incompatible with mobile/native plugin boundary)',
      );
    }
  } catch (err) {
    issues.push(
      `failed to parse tsconfig.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const pkgPath = path.join(pluginDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const devDeps = pkg?.devDependencies ?? {};
      if (devDeps["@getpaseo/plugin"] === "*") {
        issues.push(
          'package.json pins "@getpaseo/plugin": "*" instead of a semver range (e.g. "^0.18.1")',
        );
      }
      if (typeof devDeps.zod === "string" && /^\D*3\./.test(devDeps.zod)) {
        issues.push(`package.json declares legacy zod "${devDeps.zod}" (host runtime uses zod v4)`);
      }
    } catch (err) {
      issues.push(
        `failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  for (const filePath of listNonTestSourceFiles(pluginDir)) {
    const content = readFileSync(filePath, "utf8");
    if (CLIENT_PKG_IMPORT_RE.test(content)) {
      const rel = path.relative(repoRoot, filePath).replaceAll("\\", "/");
      issues.push(
        `${rel} imports "@getpaseo/client" (excluded from Paseo plugin compiler whitelist)`,
      );
    }
  }

  return issues;
}

function runPluginTypecheck(pluginName, checker, strictStandalone) {
  const tsconfigRel = `plugin-custom/${pluginName}/tsconfig.json`;
  console.log(
    `[typecheck:custom-plugins] Checking ${pluginName} (${checker.label} -p ${tsconfigRel} --noEmit)`,
  );
  const result = spawnSync(checker.bin, [...checker.prefixArgs, "-p", tsconfigRel, "--noEmit"], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32" && checker.bin === "npx",
  });
  if (result.error) {
    console.error(
      `[typecheck:custom-plugins] Failed to invoke ${checker.label}: ${result.error.message}`,
    );
    return false;
  }

  let testOk = true;
  const testTsconfigAbs = path.join(customPluginsRoot, pluginName, "tsconfig.test.json");
  if (existsSync(testTsconfigAbs)) {
    const testTsconfigRel = `plugin-custom/${pluginName}/tsconfig.test.json`;
    console.log(
      `[typecheck:custom-plugins] Checking ${pluginName} tests (${checker.label} -p ${testTsconfigRel} --noEmit)`,
    );
    const testResult = spawnSync(
      checker.bin,
      [...checker.prefixArgs, "-p", testTsconfigRel, "--noEmit"],
      {
        cwd: repoRoot,
        stdio: "inherit",
        shell: process.platform === "win32" && checker.bin === "npx",
      },
    );
    if (testResult.error) {
      console.error(
        `[typecheck:custom-plugins] Failed to invoke ${checker.label}: ${testResult.error.message}`,
      );
      return false;
    }
    testOk = testResult.status === 0;
  }

  const issues = collectStandaloneIssues(pluginName);
  for (const issue of issues) {
    const level = strictStandalone ? "ERROR" : "WARN";
    console.warn(`[typecheck:custom-plugins] ${level} (${pluginName}): ${issue}`);
  }
  if (strictStandalone && issues.length > 0) {
    return false;
  }
  return result.status === 0 && testOk;
}

function printHelp() {
  console.log(
    [
      "Usage: node scripts/check-custom-plugins.mjs [options] [files...]",
      "",
      "Options:",
      "  --all                Typecheck every plugin-custom/* directory containing tsconfig.json",
      "  --plugin <name>      Typecheck a specific custom plugin (repeatable)",
      "  --strict-standalone  Fail on standalone-readiness violations (@getpaseo/client, DOM lib, legacy zod)",
      "  -h, --help           Show this help message",
      "",
      "When positional file paths are supplied (e.g. from lefthook {staged_files}),",
      "only matching plugin-custom/<plugin>/**/*.{ts,tsx,cts,mts,json} projects are checked.",
    ].join("\n"),
  );
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.showHelp) {
    printHelp();
    return;
  }

  const availablePlugins = discoverPluginsWithTsconfig();
  if (availablePlugins.length === 0) {
    console.log("[typecheck:custom-plugins] No custom plugins with tsconfig.json found.");
    return;
  }

  let targets;
  if (args.checkAll) {
    targets = availablePlugins;
  } else if (args.explicitPlugins.length > 0) {
    const availableSet = new Set(availablePlugins);
    const deduped = [];
    for (const pluginName of args.explicitPlugins) {
      if (!availableSet.has(pluginName)) {
        throw new Error(
          `Unknown custom plugin "${pluginName}" (expected tsconfig.json under plugin-custom/${pluginName}/). Available: ${availablePlugins.join(", ")}`,
        );
      }
      if (!deduped.includes(pluginName)) {
        deduped.push(pluginName);
      }
    }
    targets = deduped;
  } else if (args.positionalFiles.length > 0) {
    targets = mapFilesToPlugins(args.positionalFiles, availablePlugins);
    if (targets.length === 0) {
      console.log(
        "[typecheck:custom-plugins] No matching custom plugin TypeScript/JSON files staged.",
      );
      return;
    }
  } else {
    targets = availablePlugins;
  }

  const checker = resolveTypecheckerCommand();
  const failed = [];
  for (const pluginName of targets) {
    const ok = runPluginTypecheck(pluginName, checker, args.strictStandalone);
    if (!ok) {
      failed.push(pluginName);
    }
  }

  if (failed.length > 0) {
    console.error(`[typecheck:custom-plugins] Failed plugins: ${failed.join(", ")}`);
    process.exitCode = 1;
    return;
  }

  console.log(`[typecheck:custom-plugins] Passed (${targets.length} plugin(s) checked).`);
}

try {
  main();
} catch (error) {
  console.error(
    `[typecheck:custom-plugins] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
