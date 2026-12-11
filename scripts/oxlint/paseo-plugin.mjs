// Repo-specific oxlint rules. Each rule is its own name, so its burn-down list in .oxlintrc.json
// is one override that cannot interact with the `no-restricted-imports` burn-downs.

const PRESS_PRIMITIVE_SOURCES = new Set(["react-native", "react-native-gesture-handler"]);
const PRESS_PRIMITIVE_NAMES = new Set([
  "Pressable",
  "TouchableHighlight",
  "TouchableNativeFeedback",
  "TouchableOpacity",
  "TouchableWithoutFeedback",
]);

export const NO_RAW_PRESSABLE_MESSAGE =
  "A raw pressable has no standard press or hover feedback. Icon actions use ToolbarButton " +
  "(@/components/ui/pane-content-toolbar); rows on a menu surface use MenuItem or " +
  "ComposerTrackRow; other rows use PressHighlight (@/components/ui/press-highlight); labelled " +
  "buttons use Button. See docs/design.md §2.";

const RAW_TEXT_INPUT_NAMES = new Set(["EditingTextInput", "SheetAwareTextInput"]);
const RAW_TEXT_INPUT_SOURCE_RE = /(?:^|\/)components\/ui\/text-input(?:\/|$)/;

export const NO_RAW_TEXT_INPUT_MESSAGE =
  "A raw EditingTextInput has no form chrome, focus ring, or inner outline suppression. Use " +
  "FormTextInput (@/components/ui/form-field) for forms and textareas, or SearchField " +
  "(@/components/ui/search-field) for search inputs. See docs/forms.md and docs/design.md §2.";

const SETTINGS_STYLES_SOURCE_RE = /(?:^|\/)styles\/settings(?:\.ts)?$/;
const RAW_SETTINGS_ROW_PROPS = new Set(["row", "rowContent", "rowTitle", "rowHint"]);
const SETTINGS_SCREEN_RE = /\/packages\/app\/src\/screens\/(?:settings\/|settings-screen\.tsx$)/;
const CONTROL_GEOMETRY_SOURCE_RE = /(?:^|\/)components\/ui\/control-geometry(?:\.ts)?$/;

export const NO_RAW_SETTINGS_ROW_MESSAGE =
  "Raw settings row styles bypass adaptive wrapping and alignment rails. Use SettingsRow, " +
  "SettingsSwitch, SettingsSelect, SettingsInput, SettingsAction, or SettingsDetailRow from " +
  "@/components/settings instead.";

const noRawTextInput = {
  create(context) {
    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || !RAW_TEXT_INPUT_SOURCE_RE.test(node.source.value)) {
          return;
        }
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            context.report({ node: specifier, message: NO_RAW_TEXT_INPUT_MESSAGE });
          } else if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            RAW_TEXT_INPUT_NAMES.has(specifier.imported.name)
          ) {
            context.report({ node: specifier, message: NO_RAW_TEXT_INPUT_MESSAGE });
          }
        }
      },
    };
  },
};

const noRawPressable = {
  create(context) {
    return {
      ImportDeclaration(node) {
        if (!PRESS_PRIMITIVE_SOURCES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            PRESS_PRIMITIVE_NAMES.has(specifier.imported.name)
          ) {
            context.report({ node: specifier, message: NO_RAW_PRESSABLE_MESSAGE });
          }
        }
      },
    };
  },
};

const SYNC_IO_MODULES = new Set(["fs", "node:fs", "child_process", "node:child_process"]);

function propertyName(node) {
  return node.type === "Identifier" ? node.name : node.value;
}

function findDefinition(node, sourceCode) {
  let scope = sourceCode.getScope(node);
  while (scope && !scope.set.has(node.name)) scope = scope.upper;
  return scope?.set.get(node.name)?.defs[0];
}

function isIoNamespaceImport(definition) {
  if (definition?.node.type === "TSImportEqualsDeclaration") {
    return SYNC_IO_MODULES.has(definition.node.moduleReference.expression?.value);
  }
  if (definition?.type !== "ImportBinding") return false;
  return (
    (definition.node.type !== "ImportSpecifier" ||
      propertyName(definition.node.imported) === "default") &&
    SYNC_IO_MODULES.has(definition.parent.source.value)
  );
}

// Follow only immutable namespace aliases. Resolve bindings rather than spelling so a parameter
// named `fs` is not mistaken for the imported namespace.
function isIoNamespace(node, sourceCode, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type === "AwaitExpression") return isIoNamespace(node.argument, sourceCode, seen);
  if (node.type === "ImportExpression") return SYNC_IO_MODULES.has(node.source.value);
  if (node.type === "CallExpression") {
    return (
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      SYNC_IO_MODULES.has(node.arguments[0]?.value)
    );
  }
  if (node.type !== "Identifier") return false;
  const definition = findDefinition(node, sourceCode);
  if (isIoNamespaceImport(definition)) return true;
  return (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier" &&
    isIoNamespace(definition.node.init, sourceCode, seen)
  );
}

const noSyncIo = {
  meta: {
    schema: [
      {
        type: "object",
        properties: {
          allow: {
            type: "object",
            additionalProperties: { type: "array", items: { type: "string" } },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const relativeFile = filename.split("/packages/server/src/")[1];
    const allowed = new Set(context.options[0]?.allow?.[relativeFile] ?? []);
    const unused = new Set(allowed);
    function check(node, name) {
      if (typeof name !== "string" || !name.endsWith("Sync")) return;
      if (allowed.has(name)) {
        unused.delete(name);
        return;
      }
      context.report({
        node,
        message: `Synchronous Node IO (${name}) blocks the daemon event loop. Use an asynchronous capability at the owning module boundary.`,
      });
    }
    return {
      "Program:exit"(node) {
        for (const name of unused) {
          context.report({ node, message: `Remove the unused sync IO exception for ${name}.` });
        }
      },
      ImportDeclaration(node) {
        if (node.importKind === "type" || !SYNC_IO_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
            check(specifier, propertyName(specifier.imported));
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (node.exportKind === "type" || !SYNC_IO_MODULES.has(node.source?.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type") check(specifier, propertyName(specifier.local));
        }
      },
      MemberExpression(node) {
        if (node.computed && node.property.type !== "Literal") return;
        const name = propertyName(node.property);
        if (typeof name !== "string" || !name.endsWith("Sync")) return;
        if (isIoNamespace(node.object, context.sourceCode)) {
          check(node.property, name);
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern" || !isIoNamespace(node.init, context.sourceCode)) {
          return;
        }
        for (const property of node.id.properties) {
          if (property.type === "Property") check(property, propertyName(property.key));
        }
      },
    };
  },
};

const VAGUE_FILENAME_PATTERN =
  /^(.+)-(utils|helpers|manager|controller)(?:\.(?:web|native|electron|ios|android|test|spec))*\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
const DECORATIVE_DIVIDER_PATTERN = /={5,}/;
const BLOCK_DIVIDER_LINE_PATTERN = /^\s*(?:\*\s*)?={5,}\s*$/;

function stripCommentLinePrefix(line) {
  return line.replace(/^\s*(?:\*\s*)?/, "").trim();
}

function isDecorativeDividerComment(comment) {
  if (typeof comment?.value !== "string") {
    return false;
  }
  if (comment.type === "Line") {
    return DECORATIVE_DIVIDER_PATTERN.test(comment.value);
  }
  const lines = comment.value.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!BLOCK_DIVIDER_LINE_PATTERN.test(lines[i])) {
      continue;
    }
    const prevContent = i > 0 ? stripCommentLinePrefix(lines[i - 1]) : "";
    const isSetextUnderline = prevContent.length > 0 && !/^={5,}$/.test(prevContent);
    if (!isSetextUnderline) {
      return true;
    }
  }
  return false;
}

export function formatVagueFilenameMessage(filename, suffix) {
  return `Filename "${filename}" ends with vague suffix "-${suffix}". Rename it to a domain-specific noun such as "-catalog", "-resolver", "-store", or "-policy" (see docs/coding-standards.md).`;
}

export const NO_DECORATIVE_DIVIDER_MESSAGE =
  "Decorative divider comments (5+ consecutive '=') are prohibited. Use modules and cohesive functions to organize code instead (see docs/coding-standards.md).";

export const NO_UNANCHORED_START_LOOKAHEAD_MESSAGE =
  "Lookahead starting with '^' inside a non-multiline RegExp without a leading '^' anchor vacuously passes or fails past index 0. Anchor the outer pattern with '^', add the 'm' flag for line splits, or extract a separate prefix guard.";

const QUANTIFIER_CHARS = new Set(["*", "+", "?"]);
const ZERO_WIDTH_ESCAPE_CHARS = new Set(["b", "B"]);
const QUANTIFIER_BRACE_PATTERN = /^\{\d+(?:,\d*)?\}\??/;

function createGroupFrame(entryAnchored, isLookaround) {
  return {
    entryAnchored,
    branchAnchored: entryAnchored,
    branchConsumed: false,
    allBranchesAnchored: true,
    anyBranchConsumed: false,
    isLookaround,
  };
}

function skipRegexCharClass(pattern, openBracketIndex) {
  let i = openBracketIndex + 1;
  while (i < pattern.length) {
    if (pattern[i] === "\\") {
      i += 2;
      continue;
    }
    if (pattern[i] === "]") {
      return i;
    }
    i += 1;
  }
  return pattern.length - 1;
}

function parseGroupHeader(pattern, parenIndex) {
  if (pattern[parenIndex + 1] !== "?") {
    return { nextIndex: parenIndex + 1, isLookaround: false, isLookaheadStartAnchor: false };
  }
  const ch2 = pattern[parenIndex + 2];
  if (ch2 === "=" || ch2 === "!") {
    return {
      nextIndex: parenIndex + 3,
      isLookaround: true,
      isLookaheadStartAnchor: pattern[parenIndex + 3] === "^",
    };
  }
  if (ch2 === "<" && (pattern[parenIndex + 3] === "=" || pattern[parenIndex + 3] === "!")) {
    return { nextIndex: parenIndex + 4, isLookaround: true, isLookaheadStartAnchor: false };
  }
  if (ch2 === "<") {
    const gt = pattern.indexOf(">", parenIndex + 3);
    return {
      nextIndex: gt >= 0 ? gt + 1 : parenIndex + 2,
      isLookaround: false,
      isLookaheadStartAnchor: false,
    };
  }
  if (ch2 === ":") {
    return { nextIndex: parenIndex + 3, isLookaround: false, isLookaheadStartAnchor: false };
  }
  const modMatch = /^[a-z-]*:/i.exec(pattern.slice(parenIndex + 2));
  return {
    nextIndex: modMatch ? parenIndex + 2 + modMatch[0].length : parenIndex + 2,
    isLookaround: false,
    isLookaheadStartAnchor: false,
  };
}

function applyPipeToFrame(frame) {
  frame.allBranchesAnchored = frame.allBranchesAnchored && frame.branchAnchored;
  frame.anyBranchConsumed = frame.anyBranchConsumed || frame.branchConsumed;
  frame.branchAnchored = frame.entryAnchored;
  frame.branchConsumed = false;
}

function closeGroupFrame(stack) {
  if (stack.length <= 1) {
    return;
  }
  const child = stack.pop();
  const parent = stack[stack.length - 1];
  const allAnchored = child.allBranchesAnchored && child.branchAnchored;
  const anyConsumed = child.anyBranchConsumed || child.branchConsumed;
  if (!child.isLookaround) {
    if (allAnchored && !parent.branchConsumed) {
      parent.branchAnchored = true;
    }
    if (anyConsumed) {
      parent.branchConsumed = true;
    }
  }
}

function isBranchAnchoredAtZero(frame) {
  return frame.branchAnchored && !frame.branchConsumed;
}

function consumeAtomOrQuantifier(pattern, index, frame) {
  const ch = pattern[index];
  if (ch === "{") {
    const quantMatch = QUANTIFIER_BRACE_PATTERN.exec(pattern.slice(index));
    if (quantMatch) {
      return index + quantMatch[0].length;
    }
  }
  if (ch !== "$" && !QUANTIFIER_CHARS.has(ch)) {
    frame.branchConsumed = true;
  }
  return index + 1;
}

export function hasUnanchoredStartLookahead(pattern, flags = "") {
  if (typeof pattern !== "string" || typeof flags !== "string" || flags.includes("m")) {
    return false;
  }
  const stack = [createGroupFrame(false, false)];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    const frame = stack[stack.length - 1];
    if (ch === "\\") {
      if (!ZERO_WIDTH_ESCAPE_CHARS.has(pattern[i + 1])) {
        frame.branchConsumed = true;
      }
      i += 2;
    } else if (ch === "[") {
      frame.branchConsumed = true;
      i = skipRegexCharClass(pattern, i) + 1;
    } else if (ch === "(") {
      const header = parseGroupHeader(pattern, i);
      const anchoredAtZero = isBranchAnchoredAtZero(frame);
      if (header.isLookaheadStartAnchor && !anchoredAtZero) {
        return true;
      }
      stack.push(
        createGroupFrame(header.isLookaround ? false : anchoredAtZero, header.isLookaround),
      );
      i = header.nextIndex;
    } else if (ch === "|") {
      applyPipeToFrame(frame);
      i += 1;
    } else if (ch === ")") {
      closeGroupFrame(stack);
      i += 1;
    } else if (ch === "^") {
      if (!frame.branchConsumed) {
        frame.branchAnchored = true;
      }
      i += 1;
    } else {
      i = consumeAtomOrQuantifier(pattern, i, frame);
    }
  }
  return false;
}

function extractStaticRegExpCall(node) {
  if (
    node.callee?.type !== "Identifier" ||
    node.callee.name !== "RegExp" ||
    node.arguments?.[0]?.type !== "Literal" ||
    typeof node.arguments[0].value !== "string"
  ) {
    return null;
  }
  const flagsArg = node.arguments[1];
  if (flagsArg === undefined) {
    return { pattern: node.arguments[0].value, flags: "" };
  }
  if (flagsArg.type !== "Literal" || typeof flagsArg.value !== "string") {
    return null;
  }
  return { pattern: node.arguments[0].value, flags: flagsArg.value };
}

const noVagueFilename = {
  create(context) {
    const filename = (context.filename ?? "").replaceAll("\\", "/");
    const basename = filename.split("/").pop() ?? "";
    const match = VAGUE_FILENAME_PATTERN.exec(basename);
    if (!match) {
      return {};
    }
    const suffix = match[2];
    return {
      Program(node) {
        context.report({
          node,
          message: formatVagueFilenameMessage(basename, suffix),
        });
      },
    };
  },
};

const noDecorativeDivider = {
  create(context) {
    return {
      Program() {
        const comments = context.sourceCode?.getAllComments?.() ?? [];
        for (const comment of comments) {
          if (isDecorativeDividerComment(comment)) {
            context.report({
              loc: comment.loc,
              message: NO_DECORATIVE_DIVIDER_MESSAGE,
            });
          }
        }
      },
    };
  },
};

const noUnanchoredStartLookahead = {
  create(context) {
    function check(node, pattern, flags) {
      if (hasUnanchoredStartLookahead(pattern, flags)) {
        context.report({
          node,
          message: NO_UNANCHORED_START_LOOKAHEAD_MESSAGE,
        });
      }
    }
    return {
      Literal(node) {
        if (node.regex) {
          check(node, node.regex.pattern, node.regex.flags);
        }
      },
      NewExpression(node) {
        const extracted = extractStaticRegExpCall(node);
        if (extracted) {
          check(node, extracted.pattern, extracted.flags);
        }
      },
      CallExpression(node) {
        const extracted = extractStaticRegExpCall(node);
        if (extracted) {
          check(node, extracted.pattern, extracted.flags);
        }
      },
    };
  },
};

function isSettingsStylesBinding(node, sourceCode, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type !== "Identifier") return false;
  const definition = findDefinition(node, sourceCode);
  if (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportSpecifier" &&
    propertyName(definition.node.imported) === "settingsStyles" &&
    SETTINGS_STYLES_SOURCE_RE.test(definition.parent.source.value)
  ) {
    return true;
  }
  return (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier" &&
    isSettingsStylesBinding(definition.node.init, sourceCode, seen)
  );
}

function isHandRolledSettingsRowStyle(node) {
  let hasRowDirection = false;
  let hasSpaceBetween = false;
  for (const property of node.properties) {
    if (property.type !== "Property" || property.computed) continue;
    const key = propertyName(property.key);
    if (
      key === "flexDirection" &&
      property.value.type === "Literal" &&
      property.value.value === "row"
    ) {
      hasRowDirection = true;
    } else if (
      key === "justifyContent" &&
      property.value.type === "Literal" &&
      property.value.value === "space-between"
    ) {
      hasSpaceBetween = true;
    }
  }
  return hasRowDirection && hasSpaceBetween;
}

const noRawSettingsRow = {
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const isSettingsStylesFile = filename.endsWith("/packages/app/src/styles/settings.ts");
    const isSettingsScreen =
      SETTINGS_SCREEN_RE.test(filename) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filename);
    return {
      ImportDeclaration(node) {
        if (
          !isSettingsScreen ||
          node.importKind === "type" ||
          !CONTROL_GEOMETRY_SOURCE_RE.test(node.source.value)
        ) {
          return;
        }
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            propertyName(specifier.imported) === "createCardRowGeometry"
          ) {
            context.report({ node: specifier, message: NO_RAW_SETTINGS_ROW_MESSAGE });
          }
        }
      },
      MemberExpression(node) {
        if (node.computed && node.property.type !== "Literal") return;
        const name = propertyName(node.property);
        if (typeof name !== "string" || !RAW_SETTINGS_ROW_PROPS.has(name)) return;
        if (isSettingsStylesBinding(node.object, context.sourceCode)) {
          context.report({ node: node.property, message: NO_RAW_SETTINGS_ROW_MESSAGE });
        }
      },
      VariableDeclarator(node) {
        if (
          node.id.type !== "ObjectPattern" ||
          !isSettingsStylesBinding(node.init, context.sourceCode)
        ) {
          return;
        }
        for (const property of node.id.properties) {
          if (
            property.type === "Property" &&
            RAW_SETTINGS_ROW_PROPS.has(propertyName(property.key))
          ) {
            context.report({ node: property, message: NO_RAW_SETTINGS_ROW_MESSAGE });
          }
        }
      },
      ObjectExpression(node) {
        if (isSettingsScreen && isHandRolledSettingsRowStyle(node)) {
          context.report({ node, message: NO_RAW_SETTINGS_ROW_MESSAGE });
        }
      },
      Property(node) {
        if (!isSettingsStylesFile || node.computed) return;
        const name = propertyName(node.key);
        if (typeof name === "string" && RAW_SETTINGS_ROW_PROPS.has(name)) {
          context.report({ node: node.key, message: NO_RAW_SETTINGS_ROW_MESSAGE });
        }
      },
    };
  },
};

export default {
  meta: { name: "paseo" },
  rules: {
    "no-raw-pressable": noRawPressable,
    "no-raw-settings-row": noRawSettingsRow,
    "no-raw-text-input": noRawTextInput,
    "no-sync-io": noSyncIo,
    "no-vague-filename": noVagueFilename,
    "no-decorative-divider": noDecorativeDivider,
    "no-unanchored-start-lookahead": noUnanchoredStartLookahead,
  },
};
