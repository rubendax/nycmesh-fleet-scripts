/**
 * Prepares RouterOS 7 devices for their upgrade: makes sure each has an
 * enabled input rule accepting src-address-list=meshaddr *above* its
 * `drop src-address-list=!meshaddr` input rule, so mesh management access
 * can't be lost after the upgrade.
 *
 * The rule goes directly above that drop rule, not at the very top: targeted
 * drops above it (community WiFi `in-bridge-port=wlan2`, "DNS from the
 * internet", `in-interface=wlan1`, invalid connections) are deliberate, and
 * an accept above them would undo them, since WiFi clients have mesh addresses.
 *
 * Default is a check that changes nothing. With --apply, a device that needs
 * the rule gets it (one `add ... place-before=`; see firewall-ssh.ts), then,
 * like the bridge-filter and graphing tools:
 *   1. the rules are read back: ours must sit directly above the drop;
 *   2. a fresh SSH login must work (management still reachable);
 *   3. after --settle seconds (default 60, longer than OSPF's 40 s dead
 *      interval), the device must still have every OSPF neighbour it had in
 *      Full before, and reach the internet (1.1.1.1, else 8.8.8.8) if it did.
 * If a check fails, the rule is removed again and the device is "reverted".
 * The run then starts no more devices (--keep-going to carry on).
 * Anything unusual (no meshaddr list, more than one such drop rule, drop rules
 * but none on !meshaddr, a rule with this tool's comment out of place) is left
 * for a person.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm fix:meshaddr-accept                 # check every non-v6 device in the newest survey
 *   pnpm fix:meshaddr-accept --nn 527,648    # check some
 *   pnpm fix:meshaddr-accept --nn 527 --apply
 *   pnpm fix:meshaddr-accept --all --apply   # every device that needs it (asks first)
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { writeFileAtomic } from "../../lib/files.ts";
import type { InventoryDevice } from "../../lib/inventory.ts";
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
  loadFixTargets,
  loginFromEnv,
  readDeviceFacts,
  readFixArgs,
  wrongDevice,
} from "../../lib/routeros/fix-runner.ts";
import {
  fileSafe,
  looksLikeCommandError,
  parseExportAdds,
  rosMajorVersion,
} from "../../lib/routeros/parse.ts";
import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import { ACCEPT_COMMENT, type FirewallSession, openFirewallSession } from "./firewall-ssh.ts";

const DEFAULT_WORKERS = 4;

// ── Rules (pure) ──────────────────────────────────────────────────────────

/** Keys that don't narrow what a rule matches. Anything else makes it conditional. */
const NON_MATCHERS = new Set([
  "chain",
  "action",
  "src-address-list",
  "comment",
  "disabled",
  "log",
  "log-prefix",
]);

export type Rule = Record<string, string>;

/** The static input-chain filter rules, in order, from `/ip firewall filter export terse`. */
export function inputRules(filterExport: string): Rule[] {
  return parseExportAdds(filterExport).filter((r) => r.chain === "input");
}

const enabled = (r: Rule) => r.disabled !== "yes";
const unconditional = (r: Rule) => Object.keys(r).every((k) => NON_MATCHERS.has(k));

/** An enabled, unconditional `accept src-address-list=meshaddr`. */
export const isMeshAccept = (r: Rule) =>
  r.action === "accept" && r["src-address-list"] === "meshaddr" && enabled(r) && unconditional(r);

/** An enabled, unconditional `drop src-address-list=!meshaddr`. */
export const isMeshDrop = (r: Rule) =>
  r.action === "drop" && r["src-address-list"] === "!meshaddr" && enabled(r) && unconditional(r);

const isDrop = (r: Rule) => (r.action === "drop" || r.action === "reject") && enabled(r);

/** A rule in a line, for people: `drop in-bridge-port=wlan2`. */
export function describeRule(r: Rule): string {
  const parts = Object.entries(r)
    .filter(([k]) => !["chain", "action", "comment", "log", "log-prefix"].includes(k))
    .map(([k, v]) => `${k}=${v}`);
  return [r.action, ...parts].join(" ");
}

export type Verdict = "ok" | "needs-rule" | "no-firewall" | "needs-a-person";

export interface Assessment {
  verdict: Verdict;
  detail: string;
  /** Drop rules above the !meshaddr drop, which stay above the new rule. */
  dropsAbove: string[];
}

export function assess(filterExport: string, addressListExport: string): Assessment {
  if (looksLikeCommandError(filterExport) || looksLikeCommandError(addressListExport)) {
    return { verdict: "needs-a-person", detail: "couldn't read the firewall", dropsAbove: [] };
  }
  const rules = inputRules(filterExport);
  const meshEntries = parseExportAdds(addressListExport).filter(
    (a) => a.list === "meshaddr" && enabled(a),
  ).length;
  const meshDrops = rules.map((r, i) => (isMeshDrop(r) ? i : -1)).filter((i) => i >= 0);

  if (meshDrops.length === 0) {
    const drops = rules.filter(isDrop);
    return drops.length === 0
      ? {
          verdict: "no-firewall",
          detail: `no input drop rules (${rules.length} input rules): the firewall can't lock anyone out`,
          dropsAbove: [],
        }
      : {
          verdict: "needs-a-person",
          detail: `input drop rules, but none is "drop src-address-list=!meshaddr": ${drops.map(describeRule).join("; ")}`,
          dropsAbove: [],
        };
  }
  if (meshDrops.length > 1) {
    return {
      verdict: "needs-a-person",
      detail: `${meshDrops.length} "drop src-address-list=!meshaddr" input rules`,
      dropsAbove: [],
    };
  }
  // The add command finds its place by src-address-list="!meshaddr" alone, so that has to pick one rule.
  const meshDropsAny = rules.filter(
    (r) => isDrop(r) && (r["src-address-list"] ?? "").includes("meshaddr"),
  );
  if (meshDropsAny.length > 1) {
    return {
      verdict: "needs-a-person",
      detail: `${meshDropsAny.length} input drop rules mention meshaddr: ${meshDropsAny.map(describeRule).join("; ")}`,
      dropsAbove: [],
    };
  }
  if (meshEntries === 0) {
    return {
      verdict: "needs-a-person",
      detail: 'drops !meshaddr, but there\'s no "meshaddr" address list',
      dropsAbove: [],
    };
  }
  const at = meshDrops[0];
  const above = rules.slice(0, at);
  const dropsAbove = above.filter(isDrop).map(describeRule);
  if (above.some(isMeshAccept)) {
    return { verdict: "ok", detail: "accepts meshaddr above the !meshaddr drop", dropsAbove };
  }
  const elsewhere = rules.some(
    (r) => r.action === "accept" && r["src-address-list"] === "meshaddr" && unconditional(r),
  );
  return {
    verdict: "needs-rule",
    detail: elsewhere
      ? "has an accept-meshaddr rule, but it's disabled or below the !meshaddr drop"
      : "no accept-meshaddr rule above the !meshaddr drop",
    dropsAbove,
  };
}

/** After --apply: our rule sits directly above the !meshaddr drop. */
export function addedInPlace(filterExport: string): boolean {
  const rules = inputRules(filterExport);
  const at = rules.findIndex(isMeshDrop);
  return at > 0 && isMeshAccept(rules[at - 1]) && rules[at - 1].comment === ACCEPT_COMMENT;
}

/** How many input rules carry this tool's comment (enabled or not, wherever they are). */
export function oursCount(filterExport: string): number {
  return inputRules(filterExport).filter((r) => r.comment === ACCEPT_COMMENT).length;
}

// ── Per device ────────────────────────────────────────────────────────────

export type Outcome = Verdict | "added" | "reverted" | "skipped" | "unreachable" | "error";

export interface DeviceResult extends FixResult {
  outcome: Outcome;
  dropsAbove: string[];
}

export interface FixOptions {
  apply: boolean;
  /** Seconds to wait after adding before the OSPF and internet checks. */
  settleSec: number;
  saveExport?: (when: "before" | "after" | "reverted", text: string) => void;
  /** Tests only. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Check, or with --apply add the rule. The checks after the add, and the
 * undo if one fails, are lib/routeros/fix-runner.ts applyAndVerify's.
 */
export async function fixDevice(
  target: FixTarget,
  login: SshLogin,
  options: FixOptions,
  /** Tests only. */
  port = 22,
): Promise<DeviceResult> {
  const result: DeviceResult = {
    nn: target.nn,
    host: target.host,
    identity: target.identity,
    version: "",
    outcome: "error",
    detail: "",
    dropsAbove: [],
    ospfBefore: [],
    ospfAfter: [],
  };
  const open = () => openFirewallSession(target.host, login, CONNECT_TIMEOUT_SEC, port);
  let session: FirewallSession | null = null;
  let connected = false;
  try {
    session = await open();
    connected = true;
    const s = session;
    const facts = await readDeviceFacts(s);
    result.version = facts.version;
    const wrong = wrongDevice(target.identity, facts.identity);
    if (wrong) {
      result.outcome = "skipped";
      result.detail = wrong;
      return result;
    }
    result.identity = facts.identity;
    if (rosMajorVersion(result.version) !== 7) {
      result.outcome = "skipped";
      result.detail = `not RouterOS 7 (${result.version || "unknown version"})`;
      return result;
    }
    const filters = await s.run("filterExport", PRINT_TIMEOUT_SEC);
    options.saveExport?.("before", filters);
    const lists = await s.run("addressListExport", PRINT_TIMEOUT_SEC);
    const before = assess(filters, lists);
    Object.assign(result, {
      outcome: before.verdict,
      detail: before.detail,
      dropsAbove: before.dropsAbove,
    });
    if (before.verdict !== "needs-rule") return result;
    // The undo removes rules by this tool's comment, so it must only ever match the one we add.
    if (oursCount(filters) > 0) {
      result.outcome = "needs-a-person";
      result.detail = `a rule with this tool's comment is already there, but not in place (${before.detail})`;
      return result;
    }
    if (!options.apply) return result;
    if (!target.identity) {
      result.outcome = "skipped";
      result.detail = `${before.detail}; ${NO_IDENTITY}`;
      return result;
    }

    let added = false;
    const change = await applyAndVerify({
      session: s,
      reopen: open,
      settleSec: options.settleSec,
      sleep: options.sleep,
      steps: {
        apply: async (x) => {
          const reply = (await x.run("addAccept", PRINT_TIMEOUT_SEC)).trim();
          const after = await x.run("filterExport", PRINT_TIMEOUT_SEC);
          options.saveExport?.("after", after);
          const ours = oursCount(after);
          added = ours > 0;
          if (ours === 0)
            return [
              `the rule wasn't added${reply ? ` (RouterOS said: ${reply.replace(/\s+/g, " ")})` : ""}`,
            ];
          if (ours > 1) return [`${ours} rules with this tool's comment after one add`];
          return addedInPlace(after)
            ? []
            : ["the rule was added, but not directly above the !meshaddr drop"];
        },
        changed: () => added,
        undo: async (x) => {
          await x.run("removeAccept", PRINT_TIMEOUT_SEC);
          const reverted = await x.run("filterExport", PRINT_TIMEOUT_SEC);
          options.saveExport?.("reverted", reverted);
          return oursCount(reverted) === 0;
        },
      },
    });
    result.ospfBefore = change.ospfBefore;
    result.ospfAfter = change.ospfAfter;
    if (change.outcome === "changed") {
      result.outcome = "added";
      result.detail = `added accept meshaddr directly above the !meshaddr drop; still has its ${change.ospfAfter.length} OSPF neighbours`;
    } else {
      result.outcome = change.outcome;
      result.detail = `${change.problems.join("; ")}: ${change.undo === "undone" ? "removed the rule again" : change.undo}`;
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

/** The inventory devices this tool looks at: any that may be on RouterOS 7 (on 7, or not reached). */
export const mayBeV7 = (d: InventoryDevice) => rosMajorVersion(d.rosVersion) !== 6;

const HELP = `Check (default) or add, with --apply, an input rule accepting meshaddr above the
"drop src-address-list=!meshaddr" rule on RouterOS 7 devices, before their upgrade.
Looks at every device in the inventory that isn't on RouterOS 6, including ones the survey didn't reach.

Options:
${fixArgsHelp(DEFAULT_WORKERS)}`;

async function main(): Promise<void> {
  const { values } = parseArgs({ options: FIX_ARG_OPTIONS });
  if (values.help) {
    console.log(HELP);
    return;
  }
  const args = readFixArgs(values, DEFAULT_WORKERS);
  const { inventoryFile, targets } = loadFixTargets(args, mayBeV7);
  if (targets.length === 0) throw new Error(`No non-v6 devices match in ${inventoryFile}`);
  const login = loginFromEnv();
  if (args.all && args.apply && !(await confirmAll(targets.length)))
    throw new Error("Not confirmed; nothing changed");

  const outDir = fixOutDir("meshaddr-accept", args.apply);
  console.log(`Inventory: ${inventoryFile}`);
  console.log(
    `${args.apply ? "Adding the rule where it's missing on" : "Checking (no changes)"} ${targets.length} devices, ${args.workers} at a time\n`,
  );
  const stopping = onCtrlC({
    stop: "Finishing the devices in progress, then stopping. (Press Ctrl-C again to quit now.)",
    quit: "Quitting now. Check the devices in progress by hand.",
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
        `  ${r.outcome.padEnd(14)} NN ${String(r.nn).padEnd(5)} ${r.host.padEnd(15)} ${r.identity.padEnd(28)} ${r.version.padEnd(18)} ${r.detail}`,
      ),
  );
  process.exitCode = finishFixRun({
    outDir,
    meta: { inventory: inventoryFile },
    args,
    ...run,
    stoppedByCtrlC: stopping(),
    extraColumns: [["drops_kept_above", (r) => r.dropsAbove.join("; ")]],
    outcomes: [
      "ok",
      "needs-rule",
      "added",
      "reverted",
      "no-firewall",
      "needs-a-person",
      "skipped",
      "unreachable",
      "error",
    ],
    needs: { outcome: "needs-rule", command: "pnpm fix:meshaddr-accept" },
    kept: "firewall exports before/after each device",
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
