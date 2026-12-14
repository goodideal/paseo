/**
 * Policy for detecting read-only shell commands during planning/design phase.
 * Prevents unnecessary permission prompts for discovery/inspection commands,
 * while strictly rejecting modification, execution, or redirection writes.
 *
 * Extension invariants:
 * 1. Inspect the real target CLI `--help` output first and enforce a strict flag allowlist
 *    (rather than a denylist) for every external command or script.
 * 2. Reject dangerous inline or cross-segment (`&&` / `;`) environment-variable overrides
 *    (`HOME`, `PATH`, `PYTHON*`, `LD_*`, `DYLD_*`), and require interpreter invocations to run
 *    with zero leading env assignments.
 * 3. Pair every new allowlist entry with negative unit tests covering attached/abbreviated write
 *    flags, env-var injection, relative paths, and `..` traversal.
 */

// Commands that are purely read-only or informational
const READ_ONLY_COMMAND_ROOTS = new Set([
  "pwd",
  "ls",
  "dir",
  "find",
  "grep",
  "rg",
  "tree",
  "cat",
  "head",
  "tail",
  "wc",
  "uniq",
  "cut",
  "tr",
  "basename",
  "dirname",
  "comm",
  "nl",
  "tac",
  "rev",
  "column",
  "realpath",
  "readlink",
  "date",
  "printf",
  "cd",
  "echo",
  "which",
  "where",
  "whoami",
  "file",
  "stat",
  "du",
  "df",
  "diff",
  "git",
  "rtk",
  "test",
  "[",
  "[[",
  "true",
  "false",
]);

// Git subcommands that are strictly read-only
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "blame",
  "describe",
  "tag",
  "remote",
  "check-ignore",
  "cat-file",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "grep",
  "var",
  "config", // will check flags/args below to reject writes
  "merge-base",
  "rev-list",
  "shortlog",
  "show-ref",
  "for-each-ref",
  "symbolic-ref",
  "diff-tree",
  "name-rev",
  "cherry",
  "range-diff",
  "count-objects",
  "fetch", // validated below against --force / --prune / --upload-pack / etc.
  "worktree", // only `worktree list` allowed below
  "stash", // only `stash list` / `stash show` allowed below
]);

// RTK subcommands that are read-only
const READ_ONLY_RTK_SUBCOMMANDS = new Set([
  "read",
  "ls",
  "find",
  "grep",
  "rg",
  "ast-grep",
  "tree",
  "wc",
  "diff",
  "json",
  "deps",
  "git",
]);

/**
 * Removes safe redirects like `2>/dev/null`, `2>&1`, `1>&2`, `< /dev/null`.
 * Also detects unsafe write redirects like `>`, `>>`, `&>`, `1>`, `| tee`.
 */
function checkAndStripRedirects(cmd: string): { sanitized: string; hasWriteRedirect: boolean } {
  let sanitized = cmd;

  // Check for unsafe tee
  if (/\btee\b/.test(sanitized)) {
    return { sanitized, hasWriteRedirect: true };
  }

  // Strip safe redirects:
  // e.g. 2>/dev/null, 2>&1, 1>&2, 2> /dev/null, < /dev/null, </dev/null
  sanitized = sanitized.replace(/\b2>\s*&1\b/g, "");
  sanitized = sanitized.replace(/\b1>\s*&2\b/g, "");
  sanitized = sanitized.replace(/\b2>\s*\/dev\/null\b/g, "");
  sanitized = sanitized.replace(/<\s*\/dev\/null\b/g, "");

  // Inspect remaining characters outside quotes for any write or read-write redirect (`>`, `>>`, `&>`, `<>`, `1>`)
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escapeNext = false;
  for (let i = 0; i < sanitized.length; i++) {
    const ch = sanitized[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === "\\" && !inSingleQuote) {
      escapeNext = true;
      continue;
    }
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote && ch === ">") {
      return { sanitized, hasWriteRedirect: true };
    }
  }

  return { sanitized: sanitized.trim(), hasWriteRedirect: false };
}

/**
 * Tokenize a single command line segment into arguments respecting quotes.
 */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escapeNext = false;

  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];

    if (escapeNext) {
      current += char;
      escapeNext = false;
      continue;
    }

    if (char === "\\" && !inSingleQuote) {
      escapeNext = true;
      continue;
    }

    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (/\s/.test(char) && !inSingleQuote && !inDoubleQuote) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return tokens;
}

const DANGEROUS_ENV_VAR_PATTERN =
  /^(?:HOME|PATH|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|PYTHONUSERBASE|PYTHONINSPECT|LD_.*|DYLD_.*|BASH_ENV|ENV|CDPATH|IFS|GIT_EXEC_PATH|GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|GIT_CONFIG_.*|NODE_OPTIONS)=/i;

const CMD_SUB_SENTINEL = "\u0001PASEO_CMD_SUB\u0001";

function hasCmdSubSentinel(items: readonly string[]): boolean {
  return items.some((item) => item.includes(CMD_SUB_SENTINEL));
}

/**
 * Evaluates whether a single command segment (without pipes or &&) is strictly read-only.
 */
function isSingleSegmentReadOnly(rawSegment: string): boolean {
  const trimmed = rawSegment.trim();
  if (!trimmed) {
    return true;
  }

  const { sanitized, hasWriteRedirect } = checkAndStripRedirects(trimmed);
  if (hasWriteRedirect) {
    return false;
  }

  const tokens = tokenizeSegment(sanitized);
  if (tokens.length === 0) {
    return true;
  }

  // Strip leading env var assignments: e.g. FOO=bar git status
  let startIndex = 0;
  while (startIndex < tokens.length && /^[a-zA-Z_][a-zA-Z0-9_]*=/.test(tokens[startIndex])) {
    startIndex++;
  }
  const envAssignments = tokens.slice(0, startIndex);
  if (envAssignments.some((tok) => DANGEROUS_ENV_VAR_PATTERN.test(tok))) {
    return false;
  }

  if (startIndex >= tokens.length) {
    return true;
  }

  let command = tokens[startIndex];
  // Strip path prefix if any: e.g. /usr/bin/git -> git
  if (command.includes("/")) {
    const parts = command.split("/");
    command = parts[parts.length - 1];
  }

  const args = tokens.slice(startIndex + 1);

  // Check sed: only `sed -n ...` (or -n as an option) is considered read-only
  if (command === "sed") {
    if (hasCmdSubSentinel(args)) {
      return false;
    }
    // Must have -n flag and NOT have -i (in-place)
    const hasN = args.some((arg) => arg === "-n" || (arg.startsWith("-") && arg.includes("n")));
    const hasI = args.some((arg) => arg === "-i" || (arg.startsWith("-") && arg.includes("i")));
    return hasN && !hasI;
  }

  // Check sort: allow sorting to stdout while rejecting output/exec flags
  if (command === "sort") {
    return isSortReadOnly(args);
  }

  // Check awk / perl: too easy to write or invoke system, reject
  if (command === "awk" || command === "perl") {
    return false;
  }

  // Check python / python3: allow only installed read-only diagram-design check/extract scripts without env prefix
  if (command === "python" || command === "python3") {
    if (envAssignments.length > 0 || hasCmdSubSentinel(args)) {
      return false;
    }
    return isDiagramDesignReadOnlyPython(args);
  }

  // Check git commands
  if (command === "git") {
    return isGitReadOnly(args);
  }

  // Check rtk wrapper
  if (command === "rtk") {
    return isRtkReadOnly(args);
  }

  // Check ocr delegate read-only commands
  if (command === "ocr") {
    if (hasCmdSubSentinel(args)) {
      return false;
    }
    return isOcrReadOnly(args);
  }

  // Check standard read-only commands
  if (READ_ONLY_COMMAND_ROOTS.has(command)) {
    return true;
  }

  return false;
}

/**
 * Rejects file-writing or external-command options on `sort` (`-o`, `--output`, `--compress-program`, bundled `o`).
 */
function isSortReadOnly(args: string[]): boolean {
  if (hasCmdSubSentinel(args)) {
    return false;
  }
  const valueLongFlags = new Set([
    "--field-separator",
    "--key",
    "--temporary-directory",
    "--buffer-size",
    "--parallel",
    "--batch-size",
    "--sort",
    "--files0-from",
    "--random-source",
    "--check",
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      continue;
    }
    if (arg.startsWith("--")) {
      if (/^--out(?:put)?(?:=|$)/i.test(arg) || /^--compress(?:-program)?(?:=|$)/i.test(arg)) {
        return false;
      }
      if (valueLongFlags.has(arg)) {
        i += 1;
      }
      continue;
    }
    if (arg === "-t") {
      i += 1;
      continue;
    }
    if (arg === "-k" || arg === "-T" || arg === "-S") {
      i += 1;
      continue;
    }
    if (arg.slice(1).includes("o")) {
      return false;
    }
  }
  return true;
}

function isGitFetchReadOnly(subArgs: readonly string[]): boolean {
  if (hasCmdSubSentinel(subArgs)) {
    return false;
  }
  let afterDoubleDash = false;
  const valueFlags = new Set(["-j", "--jobs", "--depth", "--shallow-since", "--shallow-exclude"]);
  const forbiddenLongRegex =
    /^--(?:force|prune|prune-tags|tags|update-head-ok|update-shallow|refmap|set-upstream|write-commit-graph)(?:=|$)/;

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (arg.startsWith("--")) {
        if (forbiddenLongRegex.test(arg)) return false;
        if (valueFlags.has(arg)) i += 1;
        continue;
      }
      if (/[fPptu]/.test(arg.slice(1))) return false;
      if (valueFlags.has(arg)) i += 1;
      continue;
    }
    // Reject mutating refspecs like `+main:main` or `origin/dev:local-dev`
    if (!arg.includes("://") && !arg.includes("@") && (arg.startsWith("+") || arg.includes(":"))) {
      return false;
    }
  }
  return true;
}

function isGitBranchReadOnly(subArgs: readonly string[]): boolean {
  if (hasCmdSubSentinel(subArgs)) {
    return false;
  }
  let hasListMode = false;
  let expectingOptionVal = false;
  let positionalCount = 0;
  const valueTakingLongFlags = new Set([
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--sort",
    "--format",
    "--color",
    "--column",
    "--abbrev",
  ]);
  const forbiddenLongRegex =
    /^--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description|create-reflog)(?:=|$)/;

  for (const arg of subArgs) {
    if (arg === "--") continue;
    if (arg.startsWith("--")) {
      expectingOptionVal = false;
      if (forbiddenLongRegex.test(arg)) return false;
      if (arg === "--list" || arg.startsWith("--list=")) hasListMode = true;
      if (valueTakingLongFlags.has(arg)) expectingOptionVal = true;
      continue;
    }
    if (arg.startsWith("-")) {
      expectingOptionVal = false;
      if (/[dDmMcCful]/.test(arg.slice(1))) return false;
      continue;
    }
    if (expectingOptionVal) {
      expectingOptionVal = false;
      continue;
    }
    positionalCount++;
  }
  return !(positionalCount > 0 && !hasListMode);
}

function isGitTagReadOnly(subArgs: readonly string[]): boolean {
  if (hasCmdSubSentinel(subArgs)) {
    return false;
  }
  let hasReadOnlySelector = false;
  let expectingOptionVal = false;
  let positionalCount = 0;
  const valueTakingFlags = new Set([
    "-n",
    "--format",
    "--sort",
    "--color",
    "--column",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
  ]);
  const forbiddenLongRegex =
    /^--(?:annotate|delete|sign|local-user|force|message|file|edit|create-reflog)(?:=|$)/;
  const readOnlyLongRegex = /^--(?:contains|no-contains|merged|no-merged|points-at)(?:=|$)/;

  for (const arg of subArgs) {
    if (arg === "--") continue;
    if (arg.startsWith("--")) {
      expectingOptionVal = false;
      if (forbiddenLongRegex.test(arg)) return false;
      if (arg === "--list" || arg === "--verify" || readOnlyLongRegex.test(arg)) {
        hasReadOnlySelector = true;
      }
      if (valueTakingFlags.has(arg)) expectingOptionVal = true;
      continue;
    }
    if (arg.startsWith("-")) {
      expectingOptionVal = false;
      if (/[adsumFe]/.test(arg.slice(1))) return false;
      if (/[lv]/.test(arg.slice(1))) hasReadOnlySelector = true;
      if (arg === "-n") expectingOptionVal = true;
      continue;
    }
    if (expectingOptionVal) {
      expectingOptionVal = false;
      continue;
    }
    positionalCount++;
  }
  return !(positionalCount > 0 && !hasReadOnlySelector);
}

/**
 * Validates git command arguments.
 */
function isGitReadOnly(args: string[]): boolean {
  // Strip git flags before subcommand: e.g. git -C /path status, git --no-pager diff
  let subcmdIndex = 0;
  let expectingFlagValue = false;
  while (subcmdIndex < args.length) {
    const arg = args[subcmdIndex];
    if (expectingFlagValue) {
      expectingFlagValue = false;
      subcmdIndex++;
      continue;
    }
    if (arg.includes(CMD_SUB_SENTINEL)) {
      return false;
    }
    if (
      arg === "-c" ||
      arg.startsWith("-c") ||
      arg === "--config-env" ||
      arg.startsWith("--config-env=") ||
      arg === "--exec-path" ||
      arg.startsWith("--exec-path=") ||
      arg === "--upload-pack" ||
      arg.startsWith("--upload-pack=") ||
      arg === "--receive-pack" ||
      arg.startsWith("--receive-pack=")
    ) {
      return false;
    }
    if (
      arg === "-C" ||
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace" ||
      arg === "--super-prefix"
    ) {
      expectingFlagValue = true;
      subcmdIndex++;
      continue;
    }
    if (arg.startsWith("-")) {
      subcmdIndex++;
      continue;
    }
    break;
  }

  if (expectingFlagValue) {
    return false;
  }

  if (subcmdIndex >= args.length) {
    // e.g. `git` alone or `git --version`
    return true;
  }

  const subcmd = args[subcmdIndex];
  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcmd)) {
    return false;
  }

  const subArgs = args.slice(subcmdIndex + 1);
  for (const arg of subArgs) {
    if (arg === "--") {
      break;
    }
    if (
      arg === "--upload-pack" ||
      arg.startsWith("--upload-pack=") ||
      arg === "--exec" ||
      arg.startsWith("--exec=") ||
      arg === "--receive-pack" ||
      arg.startsWith("--receive-pack=") ||
      arg === "--output" ||
      arg.startsWith("--output=")
    ) {
      return false;
    }
  }

  if (subcmd === "worktree") {
    if (hasCmdSubSentinel(subArgs)) {
      return false;
    }
    if (subArgs.length === 0) {
      return true;
    }
    if (subArgs.length === 1 && (subArgs[0] === "-h" || subArgs[0] === "--help")) {
      return true;
    }
    return subArgs[0] === "list";
  }

  if (subcmd === "stash") {
    if (hasCmdSubSentinel(subArgs)) {
      return false;
    }
    if (subArgs.length === 1 && (subArgs[0] === "-h" || subArgs[0] === "--help")) {
      return true;
    }
    return subArgs.length > 0 && (subArgs[0] === "list" || subArgs[0] === "show");
  }

  if (subcmd === "fetch") {
    return isGitFetchReadOnly(subArgs);
  }

  if (subcmd === "branch") {
    return isGitBranchReadOnly(subArgs);
  }

  if (subcmd === "tag") {
    return isGitTagReadOnly(subArgs);
  }

  if (subcmd === "remote") {
    if (hasCmdSubSentinel(subArgs)) {
      return false;
    }
    const firstNonFlag = subArgs.find((arg) => arg !== "--" && !arg.startsWith("-"));
    if (firstNonFlag && firstNonFlag !== "show" && firstNonFlag !== "get-url") {
      return false;
    }
  }

  // Additional check for `git config`: only read is allowed, not --set, --add, positional set, etc.
  if (subcmd === "config") {
    if (hasCmdSubSentinel(subArgs)) {
      return false;
    }
    const forbiddenFlags = new Set([
      "--replace-all",
      "--add",
      "--unset",
      "--unset-all",
      "--rename-section",
      "--remove-section",
      "--edit",
      "-e",
    ]);
    let hasExplicitReadFlag = false;
    let positionalCount = 0;
    for (let i = 0; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (arg === "--") {
        positionalCount += subArgs.slice(i + 1).length;
        break;
      }
      if (
        forbiddenFlags.has(arg) ||
        (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("e"))
      ) {
        return false;
      }
      if (
        arg === "--get" ||
        arg === "--get-all" ||
        arg === "--get-regexp" ||
        arg === "--get-urlmatch" ||
        arg === "--list" ||
        arg === "-l" ||
        arg === "-h" ||
        arg === "--help"
      ) {
        hasExplicitReadFlag = true;
        continue;
      }
      if (arg === "-f" || arg === "--file" || arg === "--blob") {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        continue;
      }
      positionalCount++;
    }
    if (positionalCount >= 2 && !hasExplicitReadFlag) {
      return false;
    }
  }

  if (subcmd === "symbolic-ref") {
    if (hasCmdSubSentinel(subArgs)) {
      return false;
    }
    let positionalCount = 0;
    for (const arg of subArgs) {
      if (arg === "--") {
        continue;
      }
      if (
        arg === "-d" ||
        arg === "--delete" ||
        arg === "-m" ||
        (arg.startsWith("-") && !arg.startsWith("--") && /[dm]/.test(arg.slice(1)))
      ) {
        return false;
      }
      if (!arg.startsWith("-")) {
        positionalCount++;
      }
    }
    if (positionalCount >= 2) {
      return false;
    }
  }

  // Reject `git grep` options that invoke external pagers, grep binaries, or textconv filters
  if (subcmd === "grep") {
    if (hasCmdSubSentinel(subArgs)) {
      return false;
    }
    for (let i = 0; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (arg === "--") {
        break;
      }
      if (
        arg === "--open-files-in-pager" ||
        arg.startsWith("--open-files-in-pager=") ||
        arg === "--ext-grep" ||
        arg === "--textconv" ||
        arg === "-O" ||
        /^-[^-]*O/.test(arg)
      ) {
        return false;
      }
      if (arg === "-e" || arg === "-f" || /^-[^-]*[ef]$/.test(arg)) {
        i += 1;
      }
    }
  }

  return true;
}

/**
 * Validates rtk command arguments.
 */
function isRtkReadOnly(args: string[]): boolean {
  if (args.length === 0) {
    return true;
  }
  const subcmd = args[0];
  if (!READ_ONLY_RTK_SUBCOMMANDS.has(subcmd)) {
    return false;
  }

  // If rtk git ..., check sub-args
  if (subcmd === "git") {
    return isGitReadOnly(args.slice(1));
  }

  return true;
}

/**
 * Validates ocr command arguments (only LLM-Free read-only `ocr delegate preview|rule` and help/version).
 */
export function isOcrReadOnly(args: string[]): boolean {
  if (args.length === 0) {
    return true;
  }
  if (
    args.length === 1 &&
    (args[0] === "--version" || args[0] === "-V" || args[0] === "--help" || args[0] === "-h")
  ) {
    return true;
  }
  if (args[0] === "delegate" && (args[1] === "preview" || args[1] === "rule")) {
    return true;
  }
  return false;
}

const DIAGRAM_DESIGN_READONLY_SCRIPT_PATTERN =
  /^(?:~\/|\$HOME\/|\$\{HOME\}\/|\/(?:Users|home)\/[^/\s]+\/)(?:\.agents\/(?:skills|vendor\/diagram-design\/skills)|\.claude\/skills|\.codex\/skills|\.config\/opencode\/skills)\/diagram-design\/scripts\/(?:self_check|verify_geometry|drawio_extract|mermaid_extract|excalidraw_extract|plantuml_extract)\.py$/;

const DIAGRAM_DESIGN_ALLOWED_FLAG_PATTERN =
  /^(?:-h|--help|--offline|--all|--json|--(?:page|diagram|max-rows)(?:=.+)?)$/;

/**
 * Validates python/python3 arguments for installed read-only `diagram-design` check and extract scripts.
 * Rejects interpreter flags (`-c`/`-m`), relative/repo-local paths, `..` traversal, exporters, and any non-allowlisted flags.
 */
export function isDiagramDesignReadOnlyPython(args: string[]): boolean {
  if (args.length < 1) {
    return false;
  }
  const scriptPath = args[0].trim().replace(/\\/g, "/");
  if (!scriptPath || scriptPath.startsWith("-") || scriptPath.split("/").includes("..")) {
    return false;
  }
  if (!DIAGRAM_DESIGN_READONLY_SCRIPT_PATTERN.test(scriptPath)) {
    return false;
  }
  for (const arg of args.slice(1)) {
    const trimmedArg = arg.trim();
    if (trimmedArg.startsWith("-") && !DIAGRAM_DESIGN_ALLOWED_FLAG_PATTERN.test(trimmedArg)) {
      return false;
    }
  }
  return true;
}

/**
 * Validates single-level `$(...)` command substitutions recursively (when depth === 0),
 * rejecting backticks, nested `$(...)`, nested subshell `(`, and non-read-only inner commands.
 * Validated spans are replaced with `CMD_SUB_SENTINEL` so outer segmentation can verify argument positions safely.
 */
function validateAndReplaceCommandSubstitutions(cmd: string, depth: number): string | null {
  if (cmd.includes("`")) {
    return null;
  }

  let output = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escapeNext = false;

  for (let i = 0; i < cmd.length; i++) {
    const char = cmd[i];

    if (escapeNext) {
      output += char;
      escapeNext = false;
      continue;
    }

    if (char === "\\" && !inSingleQuote) {
      escapeNext = true;
      output += char;
      continue;
    }

    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      output += char;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      output += char;
      continue;
    }

    if (!inSingleQuote && char === "$" && cmd[i + 1] === "(") {
      if (depth >= 1) {
        return null;
      }

      let innerSingleQuote = false;
      let innerDoubleQuote = false;
      let innerEscapeNext = false;
      let closeIndex = -1;

      for (let j = i + 2; j < cmd.length; j++) {
        const innerChar = cmd[j];
        if (innerEscapeNext) {
          innerEscapeNext = false;
          continue;
        }
        if (innerChar === "\\" && !innerSingleQuote) {
          innerEscapeNext = true;
          continue;
        }
        if (innerChar === "'" && !innerDoubleQuote) {
          innerSingleQuote = !innerSingleQuote;
          continue;
        }
        if (innerChar === '"' && !innerSingleQuote) {
          innerDoubleQuote = !innerDoubleQuote;
          continue;
        }
        if (!innerSingleQuote && innerChar === "$" && cmd[j + 1] === "(") {
          return null;
        }
        if (!innerSingleQuote && !innerDoubleQuote && innerChar === "(") {
          return null;
        }
        if (!innerSingleQuote && !innerDoubleQuote && innerChar === ")") {
          closeIndex = j;
          break;
        }
      }

      if (closeIndex === -1 || innerSingleQuote || innerDoubleQuote || innerEscapeNext) {
        return null;
      }

      const innerCmd = cmd.slice(i + 2, closeIndex);
      if (!innerCmd.trim() || !isReadOnlyShellCommandInternal(innerCmd, depth + 1)) {
        return null;
      }

      output += CMD_SUB_SENTINEL;
      i = closeIndex;
      continue;
    }

    output += char;
  }

  if (inSingleQuote || inDoubleQuote || escapeNext) {
    return null;
  }

  return output;
}

/**
 * Split a complex command into segments across logical and/or and pipes.
 * Returns false immediately if background (&), subshells ()/nested $(...), backticks, or mutating commands are used.
 */
export function isReadOnlyShellCommand(command: string): boolean {
  if (typeof command !== "string" || command.includes("\u0001")) {
    return false;
  }
  return isReadOnlyShellCommandInternal(command, 0);
}

function isReadOnlyShellCommandInternal(command: string, depth: number): boolean {
  const trimmed = command.trim();
  if (!trimmed) {
    return false;
  }

  const sanitizedForSub = validateAndReplaceCommandSubstitutions(trimmed, depth);
  if (sanitizedForSub === null) {
    return false;
  }

  // Split by pipeline `|`, logical `&&`, and logical `||`
  // We need to parse while respecting quotes
  const segments: string[] = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escapeNext = false;

  for (let i = 0; i < sanitizedForSub.length; i++) {
    const char = sanitizedForSub[i];

    if (escapeNext) {
      current += char;
      escapeNext = false;
      continue;
    }

    if (char === "\\" && !inSingleQuote) {
      escapeNext = true;
      current += char;
      continue;
    }

    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += char;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += char;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      // Reject unquoted newlines, carriage returns, subshells, or process substitutions `<(...)` / `>(...)`
      if (char === "\n" || char === "\r" || char === "(" || char === ")") {
        return false;
      }

      // Split on semicolon chaining
      if (char === ";") {
        segments.push(current);
        current = "";
        continue;
      }

      // Check for && or ||
      if (char === "&" && sanitizedForSub[i + 1] === "&") {
        segments.push(current);
        current = "";
        i++; // skip second &
        continue;
      }

      if (char === "|" && sanitizedForSub[i + 1] === "|") {
        segments.push(current);
        current = "";
        i++; // skip second |
        continue;
      }

      // Check for standalone & (background) - reject
      if (char === "&" && sanitizedForSub[i + 1] !== "&") {
        if (i === sanitizedForSub.length - 1 || /\s/.test(sanitizedForSub[i + 1])) {
          return false;
        }
      }

      // Check for pipe |
      if (char === "|") {
        segments.push(current);
        current = "";
        continue;
      }
    }

    current += char;
  }

  if (inSingleQuote || inDoubleQuote) {
    return false;
  }

  if (current.trim().length > 0) {
    segments.push(current);
  }

  if (segments.length === 0) {
    return false;
  }

  // All segments must be read-only
  for (const seg of segments) {
    if (!isSingleSegmentReadOnly(seg)) {
      return false;
    }
  }

  return true;
}

const MCP_READONLY_PREFIXES = [
  "get_",
  "list_",
  "inspect_",
  "find_",
  "search_",
  "query_",
  "read_",
  "view_",
  "show_",
  "fetch_",
  "describe_",
  "check_",
  "count_",
  "status_",
  "explain_",
  "lookup_",
  "resolve_",
  "preview_",
  "trace_",
] as const;

const MCP_READONLY_EXACT_LEAVES = new Set([
  "machine_status",
  "machine_explain_process",
  "schedule_logs",
  "capture_terminal",
  "browser_list_hosts",
  "browser_list_tabs",
  "browser_snapshot",
  "browser_logs",
]);

const MCP_WRITE_OR_EXEC_WORD_PATTERN =
  /(?:^|_)(?:write|edit|create|update|delete|remove|unlink|rmdir|mkdir|drop|kill|cancel|archive|rename|move|copy|send|reply|post|put|patch|replace|insert|append|modify|mutate|set|toggle|pause|resume|run|exec|execute|eval|shell|bash|cmd|command|script|start|stop|restart|spawn|fork|merge|push|commit|reset|checkout|install|uninstall|publish|deploy|manage|respond|approve|deny|allow|trigger|clear|sync|switch|handoff|enter|exit|submit|fill|click|type|keypress|upload|drag|close|generate)(?:_|$)/i;

function extractMcpLeafName(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  if (lower.startsWith("mcp__")) {
    const rest = lower.slice(5);
    const sepIndex = rest.indexOf("__");
    return sepIndex >= 0 ? rest.slice(sepIndex + 2) : rest;
  }
  const doubleUnderscore = lower.lastIndexOf("__");
  if (doubleUnderscore >= 0) {
    return lower.slice(doubleUnderscore + 2);
  }
  const colonIdx = lower.lastIndexOf(":");
  if (colonIdx >= 0) {
    return lower.slice(colonIdx + 1);
  }
  const slashIdx = lower.lastIndexOf("/");
  if (slashIdx >= 0) {
    return lower.slice(slashIdx + 1);
  }
  return lower;
}

/**
 * Checks whether an MCP / lazy-tool proxy tool invocation is strictly read-only in Plan mode.
 * Unwraps `lazy-tool`'s `invoke_proxy_tool` recursively using `input.proxy_tool_name`.
 */
export function isReadOnlyPlanMcpTool(
  toolName: string,
  input?: Record<string, unknown> | null,
): boolean {
  if (typeof toolName !== "string" || !toolName.trim()) {
    return false;
  }

  const normalizedLeaf = extractMcpLeafName(toolName).replace(/-/g, "_");
  if (!normalizedLeaf) {
    return false;
  }

  if (normalizedLeaf === "invoke_proxy_tool") {
    const proxyName = input?.proxy_tool_name ?? input?.toolName ?? input?.tool;
    if (typeof proxyName !== "string" || !proxyName.trim()) {
      return false;
    }
    const nestedInput =
      input?.input && typeof input.input === "object" && !Array.isArray(input.input)
        ? (input.input as Record<string, unknown>)
        : undefined;
    return isReadOnlyPlanMcpTool(proxyName, nestedInput);
  }

  if (/(?:^|_)(?:memory|memories)$/.test(normalizedLeaf)) {
    return false;
  }

  if (MCP_WRITE_OR_EXEC_WORD_PATTERN.test(normalizedLeaf)) {
    return false;
  }

  if (MCP_READONLY_EXACT_LEAVES.has(normalizedLeaf)) {
    return true;
  }

  return MCP_READONLY_PREFIXES.some((prefix) => normalizedLeaf.startsWith(prefix));
}
