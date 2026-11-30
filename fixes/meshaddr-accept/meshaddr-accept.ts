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
 * the rule gets it (one `add ... place-before=`; see firewall-ssh.ts), and the
 * tool reads the rules back to confirm it's in place. Anything unusual (no
 * meshaddr list, more than one such drop rule, drop rules but none on
 * !meshaddr) is left for a person.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm fix:meshaddr-accept                 # check every non-v6 device in the newest survey
 *   pnpm fix:meshaddr-accept --nn 527,648    # check some
 *   pnpm fix:meshaddr-accept --nn 527 --apply
 */

import { mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../../lib/files.ts";
import { type InventoryDevice, loadInventory } from "../../lib/inventory.ts";
import { failureOutcome, onCtrlC, runExit } from "../../lib/routeros/cli.ts";
import {
  fileSafe,
  looksLikeCommandError,
  parseExportAdds,
  parseKeyValuePrint,
  rosMajorVersion,
} from "../../lib/routeros/parse.ts";
import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import { ACCEPT_COMMENT, type FirewallSession, openFirewallSession } from "./firewall-ssh.ts";

const DEFAULT_FLEET_DATA = FLEET_DATA_DIR;
const CONNECT_TIMEOUT_SEC = 20;
const PRINT_TIMEOUT_SEC = 30;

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

// ── Per device ────────────────────────────────────────────────────────────

export type Outcome = Verdict | "added" | "skipped" | "unreachable" | "error";

export interface DeviceResult {
  nn: number | null;
  host: string;
  identity: string;
  version: string;
  outcome: Outcome;
  detail: string;
  dropsAbove: string[];
}

export async function fixDevice(
  device: Target,
  login: SshLogin,
  options: { apply: boolean; saveExport?: (when: "before" | "after", text: string) => void },
  /** Tests only. */
  port = 22,
): Promise<DeviceResult> {
  const result: DeviceResult = {
    nn: device.nn,
    host: device.host,
    identity: device.identity,
    version: "",
    outcome: "error",
    detail: "",
    dropsAbove: [],
  };
  let session: FirewallSession | null = null;
  let connected = false;
  try {
    session = await openFirewallSession(device.host, login, CONNECT_TIMEOUT_SEC, port);
    connected = true;
    const identity =
      parseKeyValuePrint(await session.run("identity", PRINT_TIMEOUT_SEC)).name ?? "";
    result.version =
      parseKeyValuePrint(await session.run("resource", PRINT_TIMEOUT_SEC)).version ?? "";
    if (device.identity && identity !== device.identity) {
      result.outcome = "skipped";
      result.detail = `${identity || "a device with no identity"} answers, not ${device.identity}`;
      return result;
    }
    result.identity = identity;
    if (rosMajorVersion(result.version) !== 7) {
      result.outcome = "skipped";
      result.detail = `not RouterOS 7 (${result.version || "unknown version"})`;
      return result;
    }
    const filters = await session.run("filterExport", PRINT_TIMEOUT_SEC);
    options.saveExport?.("before", filters);
    const lists = await session.run("addressListExport", PRINT_TIMEOUT_SEC);
    const before = assess(filters, lists);
    Object.assign(result, {
      outcome: before.verdict,
      detail: before.detail,
      dropsAbove: before.dropsAbove,
    });
    if (before.verdict !== "needs-rule" || !options.apply) return result;

    const reply = (await session.run("addAccept", PRINT_TIMEOUT_SEC)).trim();
    const after = await session.run("filterExport", PRINT_TIMEOUT_SEC);
    options.saveExport?.("after", after);
    if (addedInPlace(after)) {
      result.outcome = "added";
      result.detail = "added accept meshaddr directly above the !meshaddr drop";
    } else {
      result.outcome = "error";
      result.detail = `the rule isn't in place after adding it${reply ? ` (RouterOS said: ${reply})` : ""}; look at it by hand`;
    }
    return result;
  } catch (error) {
    result.outcome = failureOutcome(connected);
    result.detail = error instanceof Error ? error.message : String(error);
    return result;
  } finally {
    session?.close();
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────

/** A device to check: where to reach it, and the identity the survey saw (checked on connecting). */
export interface Target {
  nn: number | null;
  host: string;
  identity: string;
}

/**
 * Devices to look at: every one in the inventory that may be on RouterOS 7
 * (on 7, or not reached by the survey), once per address, narrowed by --nn / --host.
 */
export function selectTargets(
  devices: InventoryDevice[],
  nns: number[],
  hosts: string[],
): Target[] {
  const seen = new Set<string>();
  return devices
    .filter((d) => rosMajorVersion(d.rosVersion) !== 6)
    .filter((d) => nns.length === 0 || nns.includes(d.nn as number))
    .filter((d) => hosts.length === 0 || hosts.includes(d.host))
    .filter((d) => !seen.has(d.host) && Boolean(seen.add(d.host)))
    .map((d) => ({ nn: d.nn, host: d.host, identity: d.identity ?? "" }))
    .sort((a, b) => (a.nn ?? 0) - (b.nn ?? 0) || a.host.localeCompare(b.host));
}

const HELP = `Check (default) or add, with --apply, an input rule accepting meshaddr above the
"drop src-address-list=!meshaddr" rule on RouterOS 7 devices, before their upgrade.

Options:
  --nn 527,648         --host 10.69.5.27     only these (default: every device in the inventory that
                                             isn't on RouterOS 6, including ones the survey didn't reach)
  --apply              add the rule where it's missing (default: check only, changes nothing)
  --inventory <file>   survey inventory.json or run directory (default: the newest under data/)
  --workers <n>        devices at a time (default 4)`;

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      inventory: { type: "string" },
      nn: { type: "string" },
      host: { type: "string" },
      apply: { type: "boolean", default: false },
      workers: { type: "string", default: "4" },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }
  const inventory = loadInventory(args.inventory, DEFAULT_FLEET_DATA);
  const devices = selectTargets(
    inventory.devices,
    list(args.nn).map((n) => Number.parseInt(n, 10)),
    list(args.host),
  );
  if (devices.length === 0) {
    throw new Error(`No non-v6 devices match --nn/--host in ${inventory.file}`);
  }

  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }
  const username = process.env.MIKROTIK_SSH_USER;
  const password = process.env.MIKROTIK_SSH_PASSWORD;
  if (!username || !password)
    throw new Error("MIKROTIK_SSH_USER and MIKROTIK_SSH_PASSWORD are required");

  const outDir = path.join(
    DEFAULT_FLEET_DATA,
    `meshaddr-accept-${formatStamp(new Date())}${args.apply ? "-apply" : "-check"}`,
  );
  mkdirSync(outDir, { recursive: true });
  console.log(`Inventory: ${inventory.file}`);
  console.log(
    `${args.apply ? "Adding the rule where it's missing on" : "Checking (no changes)"} ${devices.length} devices\n`,
  );
  const stopping = onCtrlC({
    stop: "Finishing the devices in progress, then stopping. (Press Ctrl-C again to quit now.)",
    quit: "Quitting now. Check the devices in progress by hand.",
  });

  const results: DeviceResult[] = [];
  let next = 0;
  const workers = Math.max(1, Number.parseInt(args.workers, 10) || 4);
  await Promise.all(
    Array.from({ length: Math.min(workers, devices.length) }, async () => {
      while (!stopping() && next < devices.length) {
        const device = devices[next++];
        const base = `${device.nn ?? "x"}-${fileSafe(device.host)}`;
        const result = await fixDevice(
          device,
          { username, password },
          {
            apply: args.apply,
            saveExport: (when, text) =>
              writeFileAtomic(path.join(outDir, `${base}-filter-${when}.rsc`), text),
          },
        );
        results.push(result);
        console.log(
          `  ${result.outcome.padEnd(14)} NN ${String(result.nn).padEnd(5)} ${result.host.padEnd(15)} ${result.identity.padEnd(28)} ${result.version.padEnd(18)} ${result.detail}`,
        );
      }
    }),
  );

  results.sort((a, b) => (a.nn ?? 0) - (b.nn ?? 0));
  writeFileAtomic(
    path.join(outDir, "results.json"),
    `${JSON.stringify({ inventory: inventory.file, apply: args.apply, results }, null, 2)}\n`,
  );
  const quote = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  writeFileAtomic(
    path.join(outDir, "results.csv"),
    `${[
      "outcome,nn,host,identity,version,detail,drops_kept_above",
      ...results.map((r) =>
        [r.outcome, r.nn ?? "", r.host, r.identity, r.version, r.detail, r.dropsAbove.join("; ")]
          .map((v) => quote(String(v)))
          .join(","),
      ),
    ].join("\n")}\n`,
  );

  const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
  console.log(
    `\n  ok ${count("ok")}   ${args.apply ? `added ${count("added")}` : `needs the rule ${count("needs-rule")}`}   no input firewall ${count("no-firewall")}   needs a person ${count("needs-a-person")}   skipped ${count("skipped")}   unreachable ${count("unreachable")}   error ${count("error")}`,
  );
  if (!args.apply && count("needs-rule")) {
    const hosts = results.filter((r) => r.outcome === "needs-rule").map((r) => r.host);
    console.log(`To add it: pnpm fix:meshaddr-accept --apply --host ${hosts.join(",")}`);
  }
  if (stopping()) console.log("Stopped (Ctrl-C) before every device was done.");
  console.log(`Wrote ${outDir} (firewall exports before/after each device are kept there)`);
  const exit = runExit(
    {
      error: count("error"),
      unreachable: count("unreachable"),
      needsAPerson: count("needs-a-person"),
    },
    path.join(outDir, "results.csv"),
  );
  console.log(exit.line);
  process.exitCode = exit.code;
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
