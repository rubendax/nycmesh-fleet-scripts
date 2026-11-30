// What every fleet fix (fixes/<name>/) has to have, checked so a new fix can't
// leave out a safety piece (see fixes/README.md and lib/routeros/fix-runner.ts):
// 1. One *-ssh.ts exporting COMMANDS (its fixed command list) and UNDO.
// 2. COMMANDS holds the standard health commands word for word, so the
//    after-change checks (fresh login, OSPF, internet) can run.
// 3. Every command that changes the device has an undo in UNDO.
// 4. The tool goes through fix-runner: its common flags and targets, and
//    applyAndVerify around the change.
// Fix folders are found on disk, so a new one is checked without editing this file.

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { HEALTH_COMMANDS } from "./lib/routeros/fix-runner.ts";

const FIXES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixes");
const fixes = readdirSync(FIXES).filter((name) => statSync(path.join(FIXES, name)).isDirectory());

/** A RouterOS command that changes config: `<menu path> add|set|remove|enable|disable|…`. */
const CHANGES =
  /^\/[\w /-]*?\b(add|set|unset|remove|enable|disable|move|reset|reboot|import|run)(\s|\[|$)/;

describe("fix tools", () => {
  it("are there", () => {
    expect(fixes.length).toBeGreaterThan(0);
  });

  it("tells a change command from a read-only one", () => {
    expect(CHANGES.test("/tool graphing interface add")).toBe(true);
    expect(CHANGES.test("/interface bridge filter enable [find where x]")).toBe(true);
    expect(CHANGES.test("/ip firewall filter add chain=input")).toBe(true);
    expect(CHANGES.test("/ip firewall filter export terse")).toBe(false);
    expect(CHANGES.test("/routing ospf neighbor print terse")).toBe(false);
    expect(CHANGES.test("/ping 8.8.8.8 count=3")).toBe(false);
  });

  for (const fix of fixes) {
    describe(fix, () => {
      const files = readdirSync(path.join(FIXES, fix)).filter(
        (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
      );
      const sshFiles = files.filter((f) => f.endsWith("-ssh.ts"));

      it("has exactly one *-ssh.ts", () => {
        expect(sshFiles).toHaveLength(1);
      });

      it("holds the health commands, and an undo for every change", async () => {
        const mod = (await import(pathToFileURL(path.join(FIXES, fix, sshFiles[0])).href)) as {
          COMMANDS?: Record<string, string>;
          UNDO?: Record<string, string>;
        };
        expect(mod.COMMANDS, "exports COMMANDS").toBeDefined();
        expect(mod.UNDO, "exports UNDO").toBeDefined();
        const commands = mod.COMMANDS as Record<string, string>;
        const undo = mod.UNDO as Record<string, string>;

        for (const [key, text] of Object.entries(HEALTH_COMMANDS)) {
          expect(commands[key], `health command ${key}`).toBe(text);
        }
        for (const [change, back] of Object.entries(undo)) {
          expect(Object.keys(commands), `UNDO ${change}`).toContain(change);
          expect(Object.keys(commands), `UNDO ${change} → ${back}`).toContain(back);
        }
        const undoes = new Set(Object.values(undo));
        const withoutUndo = Object.entries(commands)
          .filter(([key, text]) => CHANGES.test(text) && !(key in undo) && !undoes.has(key))
          .map(([key]) => key);
        expect(withoutUndo, "change commands with no undo").toEqual([]);
      });

      it("goes through lib/routeros/fix-runner.ts", () => {
        const tool = files.filter((f) => !f.endsWith("-ssh.ts"));
        expect(tool).toHaveLength(1);
        const source = readFileSync(path.join(FIXES, fix, tool[0]), "utf8");
        expect(source).toMatch(/from "\.\.\/\.\.\/lib\/routeros\/fix-runner\.ts"/);
        for (const name of [
          "applyAndVerify",
          "readFixArgs",
          "loadFixTargets",
          "confirmAll",
          "finishFixRun",
        ]) {
          expect(source, `uses ${name}`).toContain(`${name}(`);
        }
      });
    });
  }
});
