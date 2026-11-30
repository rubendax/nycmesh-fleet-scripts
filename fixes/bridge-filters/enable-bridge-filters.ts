/**
 * Re-enables the standard bridge isolation filters on routers where they were
 * left disabled:
 *
 *   drop chain=forward in-bridge=mesh      members and radios on the mesh bridge can't reach each other
 *   drop chain=forward in-bridge=wds       the same for WDS peers
 *   drop chain=forward in-interface=wlan2  community WiFi guests can't reach the bridge
 *
 * (wiki: "NYC Mesh OSPF Routing Methodology", Bridge Filters). These only stop
 * the bridge forwarding between its ports; traffic to and through the router
 * itself (management, OSPF, members' internet) isn't affected.
 *
 * Looks at the routers in the newest survey inventory (--nn / --host to
 * narrow). Default is a check that changes nothing. With --apply, each router
 * (one at a time by default) has the rules that exist but are disabled
 * enabled in place (see bridge-filter-ssh.ts), then (lib/routeros/fix-runner.ts):
 *   1. the filters are read back: the rules must be enabled;
 *   2. a fresh SSH login must work (management still reachable);
 *   3. after --settle seconds (default 60, longer than OSPF's 40 s dead
 *      interval), the router must still have every OSPF neighbour it had in
 *      Full before, and reach the internet (1.1.1.1, else 8.8.8.8) if it did.
 * If a check fails, the rules this run enabled are disabled again, and the
 * router is reported as "reverted". The run then starts no more routers
 * (--keep-going to carry on).
 *
 * Routers whose filters aren't the standard ones (a drop rule on the same
 * bridge with other matchers, no mesh rule at all) are left for a person.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm fix:bridge-filters                                      # check every router
 *   pnpm fix:bridge-filters --host 10.69.2.6,10.69.2.22          # check some
 *   pnpm fix:bridge-filters --host 10.69.2.6 --apply             # enable on one
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { writeFileAtomic } from "../../lib/files.ts";
import { failureOutcome, onCtrlC, runDevices } from "../../lib/routeros/cli.ts";
import {
  CONNECT_TIMEOUT_SEC,
  FIX_ARG_OPTIONS,
  type FixResult,
  type FixTarget,
  NO_IDENTITY,
  PRINT_TIMEOUT_SEC,
  applyAndVerify,
  confirmAll,
  finishFixRun,
  fixArgsHelp,
  fixOutDir,
  fullNeighbours,
  loadFixTargets,
  loginFromEnv,
  readDeviceFacts,
  readFixArgs,
  wrongDevice,
} from "../../lib/routeros/fix-runner.ts";
import { fileSafe, looksLikeCommandError, parseExportAdds } from "../../lib/routeros/parse.ts";
import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import { type BridgeFilterSession, UNDO, openBridgeFilterSession } from "./bridge-filter-ssh.ts";

// ── Rules (pure) ──────────────────────────────────────────────────────────

export type Kind = "mesh" | "wds" | "guest";
export const KINDS: Kind[] = ["mesh", "wds", "guest"];

/** The one matcher each standard rule has besides chain and action. */
const MATCHER: Record<Kind, [string, string]> = {
  mesh: ["in-bridge", "mesh"],
  wds: ["in-bridge", "wds"],
  guest: ["in-interface", "wlan2"],
};

const ENABLE: Record<Kind, keyof typeof UNDO> = {
  mesh: "enableMesh",
  wds: "enableWds",
  guest: "enableGuest",
};

type Rule = Record<string, string>;

/** Keys that don't narrow what a rule matches. */
const NON_MATCHERS = new Set(["chain", "action", "comment", "disabled", "log", "log-prefix"]);

/** The forward drop rules a kind's find would pick: chain, action and its matcher. */
function picked(rules: Rule[], kind: Kind): Rule[] {
  const [key, value] = MATCHER[kind];
  return rules.filter((r) => r.chain === "forward" && r.action === "drop" && r[key] === value);
}

const isPlain = (rule: Rule, kind: Kind) =>
  Object.keys(rule).every((key) => NON_MATCHERS.has(key) || key === MATCHER[kind][0]);
const isEnabled = (rule: Rule) => rule.disabled !== "yes";

export type KindState = "on" | "off" | "absent" | "unusual";

export interface Assessment {
  verdict: "ok" | "needs-enable" | "needs-a-person";
  states: Record<Kind, KindState>;
  /** Kinds whose rule is there but disabled. */
  toEnable: Kind[];
  detail: string;
}

/** What `/interface bridge filter export terse` says about the three standard rules. */
export function assess(filterExport: string): Assessment {
  const states = { mesh: "absent", wds: "absent", guest: "absent" } as Record<Kind, KindState>;
  if (looksLikeCommandError(filterExport)) {
    return {
      verdict: "needs-a-person",
      states,
      toEnable: [],
      detail: "couldn't read the bridge filters",
    };
  }
  const rules = parseExportAdds(filterExport);
  for (const kind of KINDS) {
    const found = picked(rules, kind);
    if (found.length === 0) states[kind] = "absent";
    else if (found.some((r) => !isPlain(r, kind))) states[kind] = "unusual";
    else states[kind] = found.some(isEnabled) ? "on" : "off";
  }
  const toEnable = KINDS.filter((kind) => states[kind] === "off");
  const unusual = KINDS.filter((kind) => states[kind] === "unusual");
  const describe = KINDS.map((kind) => `${kind} ${states[kind]}`).join(", ");
  if (unusual.length > 0) {
    return {
      verdict: "needs-a-person",
      states,
      toEnable: [],
      detail: `${describe}: a drop rule on ${unusual.join(", ")} has other matchers, so the enable could pick it`,
    };
  }
  if (states.mesh === "absent") {
    return {
      verdict: "needs-a-person",
      states,
      toEnable: [],
      detail: `${describe}: no mesh bridge filter to enable (not the standard config)`,
    };
  }
  return toEnable.length > 0
    ? {
        verdict: "needs-enable",
        states,
        toEnable,
        detail: `${describe}: enable ${toEnable.join(", ")}`,
      }
    : { verdict: "ok", states, toEnable, detail: describe };
}

// ── Per device ────────────────────────────────────────────────────────────

export type Outcome =
  | "ok"
  | "needs-enable"
  | "needs-a-person"
  | "enabled"
  | "reverted"
  | "skipped"
  | "unreachable"
  | "error";

export interface DeviceResult extends FixResult {
  outcome: Outcome;
  enabled: Kind[];
}

export interface FixOptions {
  apply: boolean;
  /** Seconds to wait after enabling before the OSPF and internet checks. */
  settleSec: number;
  saveExport?: (when: "before" | "after" | "reverted", text: string) => void;
  /** Tests only. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Check, or with --apply enable the disabled standard rules. The checks after
 * the change, and the undo if one fails, are lib/routeros/fix-runner.ts
 * applyAndVerify's. Every OSPF neighbour counts, WDS ones too: the wds rule
 * is on the WDS bridge.
 */
export async function fixDevice(
  target: FixTarget,
  login: SshLogin,
  options: FixOptions,
  /** Tests only. */
  port = 22,
): Promise<DeviceResult> {
  const result: DeviceResult = {
    host: target.host,
    nn: target.nn,
    identity: target.identity,
    version: "",
    outcome: "error",
    detail: "",
    enabled: [],
    ospfBefore: [],
    ospfAfter: [],
  };
  const open = () => openBridgeFilterSession(target.host, login, CONNECT_TIMEOUT_SEC, port);
  let session: BridgeFilterSession | null = null;
  let connected = false;
  try {
    session = await open();
    connected = true;
    const s = session;
    const facts = await readDeviceFacts(s);
    result.version = facts.version;
    if (!facts.version || !facts.board) {
      result.outcome = "skipped";
      result.detail = "not RouterOS (no version / board-name in /system resource print)";
      return result;
    }
    const wrong = wrongDevice(target.identity, facts.identity);
    if (wrong) {
      result.outcome = "skipped";
      result.detail = wrong;
      return result;
    }
    result.identity = facts.identity;

    const before = await s.run("filterExport", PRINT_TIMEOUT_SEC);
    options.saveExport?.("before", before);
    const assessment = assess(before);
    result.outcome = assessment.verdict;
    result.detail = assessment.detail;
    if (assessment.verdict !== "needs-enable" || !options.apply) return result;
    if (!target.identity) {
      result.outcome = "skipped";
      result.detail = `${assessment.detail}; ${NO_IDENTITY}`;
      return result;
    }

    const change = await applyAndVerify({
      session: s,
      reopen: open,
      settleSec: options.settleSec,
      sleep: options.sleep,
      ospfIds: fullNeighbours,
      steps: {
        apply: async (x) => {
          // RouterOS says nothing when a command works; anything it prints is kept for the report.
          const replies: string[] = [];
          for (const kind of assessment.toEnable) {
            const reply = (await x.run(ENABLE[kind], PRINT_TIMEOUT_SEC)).trim();
            if (reply) replies.push(`${kind}: ${reply.replace(/\s+/g, " ")}`);
            result.enabled.push(kind);
          }
          const after = await x.run("filterExport", PRINT_TIMEOUT_SEC);
          options.saveExport?.("after", after);
          const notOn = assessment.toEnable.filter((kind) => assess(after).states[kind] !== "on");
          return notOn.length === 0
            ? []
            : [
                `${notOn.join(", ")} still not enabled after the enable${replies.length > 0 ? ` (RouterOS said: ${replies.join(" | ")})` : " (RouterOS said nothing)"}`,
              ];
        },
        changed: () => result.enabled.length > 0,
        undo: async (x) => {
          for (const kind of result.enabled) await x.run(UNDO[ENABLE[kind]], PRINT_TIMEOUT_SEC);
          const reverted = await x.run("filterExport", PRINT_TIMEOUT_SEC);
          options.saveExport?.("reverted", reverted);
          const states = assess(reverted).states;
          return result.enabled.every((kind) => states[kind] === "off");
        },
      },
    });
    result.ospfBefore = change.ospfBefore;
    result.ospfAfter = change.ospfAfter;
    if (change.outcome === "changed") {
      result.outcome = "enabled";
      result.detail = `enabled ${result.enabled.join(", ")}; still has its ${change.ospfAfter.length} OSPF neighbours`;
    } else {
      result.outcome = change.outcome;
      result.detail = `${change.problems.join("; ")}: ${change.undo === "undone" ? `disabled ${result.enabled.join(", ")} again` : change.undo}`;
    }
    return result;
  } catch (error) {
    result.outcome = failureOutcome(connected, error);
    result.detail = error instanceof Error ? error.message : String(error);
    return result;
  } finally {
    session?.close();
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────

const DEFAULT_WORKERS = 1;

const HELP = `Check (default) or, with --apply, re-enable the standard bridge isolation filters
(mesh, wds, wlan2) that are present but disabled. Looks at the inventory's routers, one at a time.

Options:
${fixArgsHelp(DEFAULT_WORKERS)}`;

async function main(): Promise<void> {
  const { values } = parseArgs({ options: FIX_ARG_OPTIONS });
  if (values.help) {
    console.log(HELP);
    return;
  }
  const args = readFixArgs(values, DEFAULT_WORKERS);
  const { inventoryFile, targets } = loadFixTargets(args, (d) => d.kind === "router");
  if (targets.length === 0) throw new Error(`No routers match in ${inventoryFile}`);
  const login = loginFromEnv();
  if (args.all && args.apply && !(await confirmAll(targets.length)))
    throw new Error("Not confirmed; nothing changed");

  const outDir = fixOutDir("bridge-filters", args.apply);
  console.log(`Inventory: ${inventoryFile}`);
  console.log(
    `${args.apply ? "Enabling disabled bridge filters on" : "Checking (no changes)"} ${targets.length} routers, ${args.workers} at a time\n`,
  );
  const stopping = onCtrlC({
    stop: "Finishing the routers in progress, then stopping. (Press Ctrl-C again to quit now.)",
    quit: "Quitting now. Check the routers in progress by hand.",
  });
  const run = await runDevices(
    targets,
    { workers: args.workers, haltOnFailure: args.apply && !args.keepGoing, stopping },
    (target) => {
      const base = `${target.nn ?? "x"}-${fileSafe(target.host)}`;
      return fixDevice(target, login, {
        apply: args.apply,
        settleSec: args.settleSec,
        saveExport: (when, text) =>
          writeFileAtomic(path.join(outDir, `${base}-filter-${when}.rsc`), text),
      });
    },
    (r) =>
      console.log(
        `  ${r.outcome.padEnd(14)} NN ${String(r.nn ?? "?").padEnd(5)} ${r.host.padEnd(15)} ${r.identity.padEnd(26)} ${r.detail}`,
      ),
  );
  process.exitCode = finishFixRun({
    outDir,
    meta: { inventory: inventoryFile },
    args,
    ...run,
    stoppedByCtrlC: stopping(),
    extraColumns: [["enabled", (r) => r.enabled.join(" ")]],
    outcomes: [
      "ok",
      "needs-enable",
      "enabled",
      "reverted",
      "needs-a-person",
      "skipped",
      "unreachable",
      "error",
    ],
    needs: { outcome: "needs-enable", command: "pnpm fix:bridge-filters" },
    kept: "bridge filter exports before/after each router",
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (error) => {
      console.error(error instanceof Error ? (error.stack ?? error.message) : error);
      process.exit(1);
    },
  );
}
