// The repo's layout rules (see README.md), checked so they keep holding:
// 1. lib/ imports only lib/.
// 2. A tool imports only its own folder and lib/, never another tool.
// 3. Only lib/routeros/ opens SSH connections (imports ssh2).

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TOOLS = [
  "doctor",
  "survey",
  "audit",
  "upgrade",
  "fixes/meshaddr-accept",
  "fixes/bridge-filters",
  "fixes/graphing",
];

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir)).flatMap((name) => {
    const rel = path.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) return sourceFiles(rel);
    return name.endsWith(".ts") ? [rel] : [];
  });
}

const ALL = ["lib", "doctor", "survey", "audit", "upgrade", "fixes"].flatMap(sourceFiles);

const owner = (file: string) =>
  file.startsWith(`lib${path.sep}`)
    ? "lib"
    : (TOOLS.find((t) => file.startsWith(`${t}${path.sep}`)) ?? "?");

const imports = (file: string) =>
  [
    ...readFileSync(path.join(ROOT, file), "utf8").matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g),
  ].map((m) => m[1]);

describe("layout", () => {
  it("puts every source file in lib/ or a tool folder", () => {
    expect(ALL.filter((f) => owner(f) === "?")).toEqual([]);
  });

  it("has no imports between tools, and none from lib/ into a tool", () => {
    const crossings: string[] = [];
    for (const file of ALL) {
      for (const spec of imports(file).filter((s) => s.startsWith("."))) {
        const target = path.normalize(path.join(path.dirname(file), spec));
        const from = owner(file);
        const to = owner(target);
        if (to !== "lib" && to !== from) crossings.push(`${file} → ${target}`);
      }
    }
    expect(crossings).toEqual([]);
  });

  it("opens SSH connections only in lib/routeros/", () => {
    const users = ALL.filter((f) => !f.endsWith(".test.ts") && imports(f).includes("ssh2"));
    expect(users.every((f) => f.startsWith(path.join("lib", "routeros")))).toBe(true);
  });
});
