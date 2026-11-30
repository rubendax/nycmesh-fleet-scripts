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
 * Default is a check that changes nothing. With --apply, each router (one at
 * a time) has the rules that exist but are disabled enabled in place (see
 * bridge-filter-ssh.ts), then:
 *   1. the filters are read back: the rules must be enabled;
 *   2. a fresh SSH login must work (management still reachable);
 *   3. after --settle seconds (default 60, longer than OSPF's 40 s dead
 *      interval), the router must still have every OSPF neighbour it had in
 *      Full before, and answer pings to 1.1.1.1 if it did before.
 * If a check fails, the rules this run enabled are disabled again, and the
 * router is reported as "reverted". The run then starts no more routers
 * (--keep-going to carry on).
 *
 * Routers whose filters aren't the standard ones (a drop rule on the same
 * bridge with other matchers, no mesh rule at all) are left for a person.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm fix:bridge-filters --host 10.69.2.6,10.69.2.22          # check
 *   pnpm fix:bridge-filters --host 10.69.2.6 --apply             # enable on one
 */

import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../../lib/files.ts";
import { loadFleetConfigs } from "../../lib/fleet-configs.ts";
import {
  failureOutcome,
  haltedLine,
  onCtrlC,
  runDevices,
  runExit,
} from "../../lib/routeros/cli.ts";
import {
  fileSafe,
  looksLikeCommandError,
  parseExportAdds,
  parseKeyValuePrint,
  parseOspfFull,
  parsePing,
} from "../../lib/routeros/parse.ts";
import type { SshLogin } from "../../lib/routeros/readonly-ssh.ts";
import {
  type BridgeFilterCommand,
  type BridgeFilterSession,
  openBridgeFilterSession,
} from "./bridge-filter-ssh.ts";

const CONNECT_TIMEOUT_SEC = 20;
const PRINT_TIMEOUT_SEC = 30;
const PING_TIMEOUT_SEC = 20;
const DEFAULT_SETTLE_SEC = 60;

// ── Rules (pure) ──────────────────────────────────────────────────────────

export type Kind = "mesh" | "wds" | "guest";
export const KINDS: Kind[] = ["mesh", "wds", "guest"];

/** The one matcher each standard rule has besides chain and action. */
const MATCHER: Record<Kind, [string, string]> = {
  mesh: ["in-bridge", "mesh"],
  wds: ["in-bridge", "wds"],
  guest: ["in-interface", "wlan2"],
};

const ENABLE: Record<Kind, BridgeFilterCommand> = {
  mesh: "enableMesh",
  wds: "enableWds",
  guest: "enableGuest",
};
const DISABLE: Record<Kind, BridgeFilterCommand> = {
  mesh: "disableMesh",
  wds: "disableWds",
  guest: "disableGuest",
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

export interface DeviceResult {
  host: string;
  nn: number | null;
  identity: string;
  version: string;
  outcome: Outcome;
  detail: string;
  enabled: Kind[];
  ospfBefore: string[];
  ospfAfter: string[];
}

export interface FixOptions {
  apply: boolean;
  /** Seconds to wait after enabling before the OSPF and ping checks. */
  settleSec: number;
  /** The identity the device should answer with (from the fleet exports); skipped if it differs. */
  expectedIdentity?: string;
  saveExport?: (when: "before" | "after" | "reverted", text: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

const pingOk = (raw: string) => (parsePing(raw)?.received ?? 0) > 0;

export async function fixDevice(
  host: string,
  nn: number | null,
  login: SshLogin,
  options: FixOptions,
  /** Tests only. */
  port = 22,
): Promise<DeviceResult> {
  const result: DeviceResult = {
    host,
    nn,
    identity: "",
    version: "",
    outcome: "error",
    detail: "",
    enabled: [],
    ospfBefore: [],
    ospfAfter: [],
  };
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let session: BridgeFilterSession | null = null;
  let check: BridgeFilterSession | null = null;
  let connected = false;
  try {
    session = await openBridgeFilterSession(host, login, CONNECT_TIMEOUT_SEC, port);
    connected = true;
    const s = session;
    result.identity = parseKeyValuePrint(await s.run("identity", PRINT_TIMEOUT_SEC)).name ?? "";
    const resource = parseKeyValuePrint(await s.run("resource", PRINT_TIMEOUT_SEC));
    result.version = resource.version ?? "";
    if (!resource.version || !resource["board-name"]) {
      result.outcome = "skipped";
      result.detail = "not RouterOS (no version / board-name in /system resource print)";
      return result;
    }
    if (options.expectedIdentity && result.identity !== options.expectedIdentity) {
      result.outcome = "skipped";
      result.detail = `${result.identity || "a device with no identity"} answers, not ${options.expectedIdentity}`;
      return result;
    }

    const before = await s.run("filterExport", PRINT_TIMEOUT_SEC);
    options.saveExport?.("before", before);
    const assessment = assess(before);
    result.outcome = assessment.verdict;
    result.detail = assessment.detail;
    result.ospfBefore = parseOspfFull(await s.run("ospfNeighbors", PRINT_TIMEOUT_SEC)).map(
      (n) => n.id,
    );
    if (assessment.verdict !== "needs-enable" || !options.apply) return result;

    const pingedBefore = pingOk(await s.run("ping", PING_TIMEOUT_SEC));

    // Enable, then read back.
    // RouterOS says nothing when a command works; anything it prints is kept for the report.
    const replies: string[] = [];
    for (const kind of assessment.toEnable) {
      const reply = (await s.run(ENABLE[kind], PRINT_TIMEOUT_SEC)).trim();
      if (reply) replies.push(`${kind}: ${reply.replace(/\s+/g, " ")}`);
      result.enabled.push(kind);
    }
    const after = await s.run("filterExport", PRINT_TIMEOUT_SEC);
    options.saveExport?.("after", after);
    const readBack = assess(after);
    const problems: string[] = [];
    const notOn = assessment.toEnable.filter((kind) => readBack.states[kind] !== "on");
    if (notOn.length > 0) {
      problems.push(
        `${notOn.join(", ")} still not enabled after the enable${replies.length > 0 ? ` (RouterOS said: ${replies.join(" | ")})` : " (RouterOS said nothing)"}`,
      );
    }

    // Management: a fresh login.
    if (problems.length === 0) {
      try {
        check = await openBridgeFilterSession(host, login, CONNECT_TIMEOUT_SEC, port);
        await check.run("identity", PRINT_TIMEOUT_SEC);
      } catch (error) {
        problems.push(
          `a fresh SSH login failed (${error instanceof Error ? error.message : error})`,
        );
      }
    }

    // Routing and internet, once OSPF has had time to notice anything.
    if (problems.length === 0) {
      await sleep(options.settleSec * 1000);
      const live = check ?? s;
      result.ospfAfter = parseOspfFull(await live.run("ospfNeighbors", PRINT_TIMEOUT_SEC)).map(
        (n) => n.id,
      );
      const lost = result.ospfBefore.filter((id) => !result.ospfAfter.includes(id));
      if (lost.length > 0) problems.push(`lost OSPF neighbours ${lost.join(", ")}`);
      if (pingedBefore && !pingOk(await live.run("ping", PING_TIMEOUT_SEC))) {
        problems.push("pings to 1.1.1.1 stopped answering");
      }
    }

    if (problems.length === 0) {
      result.outcome = "enabled";
      result.detail = `enabled ${result.enabled.join(", ")}; still has its ${result.ospfAfter.length} OSPF neighbours`;
      return result;
    }

    // Undo exactly what this run enabled.
    const undo = check ?? s;
    for (const kind of result.enabled) await undo.run(DISABLE[kind], PRINT_TIMEOUT_SEC);
    const reverted = await undo.run("filterExport", PRINT_TIMEOUT_SEC);
    options.saveExport?.("reverted", reverted);
    const stillOn = result.enabled.filter((kind) => assess(reverted).states[kind] !== "off");
    result.outcome = stillOn.length === 0 ? "reverted" : "error";
    const undone =
      stillOn.length === 0
        ? `disabled ${result.enabled.join(", ")} again`
        : `tried to disable ${result.enabled.join(", ")} again, but ${stillOn.join(", ")} is still on; look at it by hand`;
    result.detail = `${problems.join("; ")}: ${undone}`;
    return result;
  } catch (error) {
    result.outcome = failureOutcome(connected);
    result.detail = `${error instanceof Error ? error.message : String(error)}${
      result.enabled.length > 0
        ? ` (after enabling ${result.enabled.join(", ")}; look at it by hand)`
        : ""
    }`;
    return result;
  } finally {
    session?.close();
    check?.close();
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────

const HELP = `Check (default) or, with --apply, re-enable the standard bridge isolation filters
(mesh, wds, wlan2) that are present but disabled.

Options:
  --host 10.69.2.6,10.69.2.22   routers to look at (required)
  --apply                       enable them, one router at a time (default: check only)
  --settle <seconds>            wait before checking OSPF and ping after enabling (default ${DEFAULT_SETTLE_SEC})
  --keep-going                  with --apply, carry on after a router is reverted or errors (default: stop)`;

/** Each host's NN and identity, from its newest fleet export. */
function knownDevices(): Map<string, { nn: number; identity: string }> {
  const known = new Map<string, { nn: number; identity: string }>();
  for (const device of loadFleetConfigs(FLEET_DATA_DIR)?.devices ?? []) {
    const match = /^\/system identity set name=("(?:[^"\\]|\\.)*"|\S+)/m.exec(
      readFileSync(device.file, "utf8"),
    );
    known.set(device.host, {
      nn: device.nn,
      identity: match ? match[1].replace(/^"|"$/g, "") : "",
    });
  }
  return known;
}

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      host: { type: "string" },
      apply: { type: "boolean", default: false },
      settle: { type: "string" },
      "keep-going": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }
  const hosts = (args.host ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (hosts.length === 0) throw new Error("Pass the routers with --host (see --help)");
  const settleSec = Number.parseInt(args.settle ?? "", 10);

  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }
  const username = process.env.MIKROTIK_SSH_USER;
  const password = process.env.MIKROTIK_SSH_PASSWORD;
  if (!username || !password)
    throw new Error("MIKROTIK_SSH_USER and MIKROTIK_SSH_PASSWORD are required");

  const known = knownDevices();
  const outDir = path.join(
    FLEET_DATA_DIR,
    `bridge-filters-${formatStamp(new Date())}${args.apply ? "-apply" : "-check"}`,
  );
  mkdirSync(outDir, { recursive: true });
  console.log(
    `${args.apply ? "Enabling disabled bridge filters on" : "Checking (no changes)"} ${hosts.length} routers, one at a time\n`,
  );
  const stopping = onCtrlC({
    stop: "Finishing the router in progress, then stopping. (Press Ctrl-C again to quit now.)",
    quit: "Quitting now. Check the router in progress by hand.",
  });

  const halt = args.apply && !args["keep-going"];
  const { results, notStarted, firstFailure } = await runDevices(
    hosts,
    { workers: 1, haltOnFailure: halt, stopping },
    (host) => {
      const device = known.get(host);
      const base = `${device?.nn ?? "x"}-${fileSafe(host)}`;
      return fixDevice(
        host,
        device?.nn ?? null,
        { username, password },
        {
          apply: args.apply,
          settleSec: Number.isFinite(settleSec) && settleSec >= 0 ? settleSec : DEFAULT_SETTLE_SEC,
          expectedIdentity: device?.identity || undefined,
          saveExport: (when, text) =>
            writeFileAtomic(path.join(outDir, `${base}-filter-${when}.rsc`), text),
        },
      );
    },
    (result) =>
      console.log(
        `  ${result.outcome.padEnd(14)} NN ${String(result.nn ?? "?").padEnd(5)} ${result.host.padEnd(15)} ${result.identity.padEnd(26)} ${result.detail}`,
      ),
  );

  writeFileAtomic(
    path.join(outDir, "results.json"),
    `${JSON.stringify({ apply: args.apply, notStarted, results }, null, 2)}\n`,
  );
  const quote = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  writeFileAtomic(
    path.join(outDir, "results.csv"),
    `${[
      "outcome,nn,host,identity,version,enabled,ospf_before,ospf_after,detail",
      ...results.map((r) =>
        [
          r.outcome,
          r.nn ?? "",
          r.host,
          r.identity,
          r.version,
          r.enabled.join(" "),
          r.ospfBefore.length,
          r.ospfAfter.length,
          r.detail,
        ]
          .map((v) => quote(String(v)))
          .join(","),
      ),
    ].join("\n")}\n`,
  );

  const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
  console.log(
    `\n  ok ${count("ok")}   ${args.apply ? `enabled ${count("enabled")}   reverted ${count("reverted")}` : `needs enabling ${count("needs-enable")}`}   needs a person ${count("needs-a-person")}   skipped ${count("skipped")}   unreachable ${count("unreachable")}   error ${count("error")}`,
  );
  if (halt && firstFailure) console.log(`\n${haltedLine(firstFailure, notStarted)}\n`);
  else if (stopping()) console.log("Stopped (Ctrl-C) before every router was done.");
  console.log(`Wrote ${outDir} (bridge filter exports before/after each router are kept there)`);
  const exit = runExit(
    {
      reverted: count("reverted"),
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
