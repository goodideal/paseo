import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_HOST_MODULES = new Set([
  "react",
  "react-native",
  "zod",
  "@tanstack/react-query",
  "@getpaseo/plugin",
  "@getpaseo/plugin/client",
  "@getpaseo/plugin/client/ui",
  "@getpaseo/plugin/server",
]);

const FORBIDDEN_DOM_GLOBAL_RE = /\b(?:window|document|localStorage|sessionStorage|navigator)\b/;

function collectSourceFiles(entryNames: readonly string[]): string[] {
  const results: string[] = [];
  for (const name of entryNames) {
    const full = path.join(pluginRoot, name);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isFile()) {
      results.push(full);
      continue;
    }
    if (st.isDirectory()) {
      for (const child of readdirSync(full, { withFileTypes: true })) {
        const childPath = path.join(full, child.name);
        if (child.isDirectory()) {
          results.push(...collectSourceFiles([path.relative(pluginRoot, childPath)]));
        } else if (/\.(?:ts|tsx|mts|cts)$/i.test(child.name)) {
          results.push(childPath);
        }
      }
    }
  }
  return results.sort();
}

function extractSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const staticRe =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^"';]+?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    for (const match of source.matchAll(re)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

describe("standalone host module boundary", () => {
  it("imports only relative paths, whitelisted Paseo host modules, and server-only node:* builtins", () => {
    const files = collectSourceFiles([
      "index.client.tsx",
      "index.server.ts",
      "client",
      "server",
      "shared",
    ]);
    expect(files.length).toBeGreaterThan(0);

    for (const filePath of files) {
      const rel = path.relative(pluginRoot, filePath).replaceAll("\\", "/");
      const content = readFileSync(filePath, "utf8");
      const isServerOnly = rel === "index.server.ts" || rel.startsWith("server/");

      for (const specifier of extractSpecifiers(content)) {
        if (specifier.startsWith("./") || specifier.startsWith("../")) {
          continue;
        }
        expect(specifier).not.toBe("@getpaseo/client");
        expect(specifier.startsWith("@getpaseo/client/")).toBe(false);
        expect(specifier).not.toBe("@getpaseo/protocol");
        expect(specifier.startsWith("@getpaseo/protocol/")).toBe(false);

        if (specifier.startsWith("node:")) {
          expect(isServerOnly, `${rel} must not import Node builtin "${specifier}"`).toBe(true);
          continue;
        }

        expect(
          ALLOWED_HOST_MODULES.has(specifier),
          `${rel} imports non-whitelisted module "${specifier}"`,
        ).toBe(true);
      }

      if (rel === "index.client.tsx" || rel.startsWith("client/") || rel.startsWith("shared/")) {
        expect(
          FORBIDDEN_DOM_GLOBAL_RE.test(content),
          `${rel} must not reference browser DOM globals directly`,
        ).toBe(false);
      }
    }
  });
});
