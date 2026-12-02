/**
 * After-upgrade check (see the runbook in upgrade/README.md): for
 * each selected device in the plan, confirm it's reachable, has an active
 * default route, and can reach the internet itself (ping 1.1.1.1, then
 * 8.8.8.8), and report its version. A device not on the target version yet
 * (the runner skipped it, e.g. not staged) is listed as "old", not a failure:
 * only reachability and internet fail a device (exit code 3). Changes nothing.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm check:fleet-upgrade --phase canary
 *   pnpm check:fleet-upgrade --nn 308,4126
 */

import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../lib/files.ts";
import { warnIfStale } from "../lib/freshness.ts";
import { parseKeyValuePrint, parsePing, parseTerse, parseUptime } from "../lib/routeros/parse.ts";
import type { SshLogin } from "../lib/routeros/readonly-ssh.ts";
import { type CheckSession, openCheckSession } from "./check-ssh.ts";
import { type Selection, describePlan, resolvePlan, selectDevices } from "./plan.ts";
import { loadKnownMoves } from "./run-upgrade.ts";
import { type VersionPolicy, planVersionPolicy, upgradeNeed, upgradeTarget } from "./versions.ts";
import type { PlannedDevice, UpgradePlan } from "./wave-planner.ts";

const DEFAULT_FLEET_DATA = FLEET_DATA_DIR;
const PRINT_TIMEOUT_SEC = 25;
const PING_TIMEOUT_SEC = 20;

// ── Parsing (pure) ────────────────────────────────────────────────────────

/** The active default route's gateway (and whether it's from OSPF); null if none is active. */
export function parseDefaultRoute(raw: string): { gateway: string; ospf: boolean } | null {
  const active = parseTerse(raw).find(
    (r) =>
      r.flags.includes("A") && !r.flags.includes("X") && r.fields["dst-address"] === "0.0.0.0/0",
  );
  if (!active) return null;
  return { gateway: active.fields.gateway ?? "?", ospf: active.flags.includes("o") };
}

// ── Per device ────────────────────────────────────────────────────────────

export interface CheckRow {
  nn: number | null;
  host: string;
  identity: string;
  /** Reachable, the right device, with a default route and internet. Says nothing about the version. */
  ok: boolean;
  /** On the target version. A device the runner skipped (not staged) isn't, and that's not a failure. */
  upgraded: boolean;
  version: string;
  uptimeSec: number | null;
  gateway: string;
  internet: string;
  problems: string[];
}

export async function checkDevice(
  /** keyOf: the plan address, when `host` is where the device moved to (its host key is checked against that). */
  device: Pick<PlannedDevice, "nn" | "host" | "identity"> & { keyOf?: string },
  login: SshLogin,
  targetVersion: string,
  /** Tests only. */
  port = 22,
  /**
   * Also counts any patched version as upgraded: RouterOS's own updater may have
   * installed a patched release other than the target.
   */
  policy?: VersionPolicy,
): Promise<CheckRow> {
  const row: CheckRow = {
    nn: device.nn,
    host: device.host,
    identity: device.identity,
    ok: false,
    upgraded: false,
    version: "",
    uptimeSec: null,
    gateway: "",
    internet: "",
    problems: [],
  };
  let session: CheckSession | null = null;
  try {
    session = await openCheckSession(device.host, login, 20, port, device.keyOf ?? device.host);
    const identity =
      parseKeyValuePrint(await session.run("identity", PRINT_TIMEOUT_SEC)).name ?? "";
    const resource = parseKeyValuePrint(await session.run("resource", PRINT_TIMEOUT_SEC));
    row.version = resource.version ?? "";
    row.uptimeSec = parseUptime(resource.uptime);
    if (device.identity && identity !== device.identity) {
      row.problems.push(`identity is "${identity}", the plan says "${device.identity}"`);
    }
    row.upgraded =
      (targetVersion !== "" && row.version.split(/\s+/)[0] === targetVersion) ||
      (policy !== undefined && upgradeNeed(row.version, policy) === "fixed");

    const route = parseDefaultRoute(await session.run("defaultRoute", PRINT_TIMEOUT_SEC));
    if (route) row.gateway = `${route.gateway}${route.ospf ? " (ospf)" : ""}`;
    else row.problems.push("no active default route");

    for (const key of ["pingCloudflare", "pingGoogle"] as const) {
      const ping = parsePing(await session.run(key, PING_TIMEOUT_SEC));
      const target = key === "pingCloudflare" ? "1.1.1.1" : "8.8.8.8";
      if (ping && ping.received > 0) {
        row.internet = `${target} ${ping.received}/${ping.sent} ${ping.avgRtt}`;
        break;
      }
      row.internet = `${target} ${ping ? `${ping.received}/${ping.sent}` : "no reply"}`;
    }
    if (!/ [1-9]\d*\//.test(row.internet)) row.problems.push(`no internet: ${row.internet}`);
  } catch (error) {
    row.problems.push(error instanceof Error ? error.message : String(error));
  } finally {
    session?.close();
  }
  row.ok = row.problems.length === 0;
  return row;
}

// ── CLI ───────────────────────────────────────────────────────────────────

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
const numbers = (value: string | undefined) =>
  list(value)
    .map((part) => Number.parseInt(part, 10))
    .filter((n) => Number.isFinite(n));

const HELP = `Usage: pnpm check:fleet-upgrade [selection] [--plan PLAN] [--workers N]

Checks devices after the upgrade: target version, an active default route, and a ping to 1.1.1.1
(or 8.8.8.8) from the device itself. Changes nothing.

Selection (at least one; all given filters must match):
  --phase canary,automatic,attended   --night 2   --wave 4,5   --nn 227   --host 10.69.2.27`;

const fmtUptime = (sec: number | null) =>
  sec === null
    ? "?"
    : sec < 3600
      ? `${Math.round(sec / 60)}m`
      : `${Math.floor(sec / 3600)}h${Math.round((sec % 3600) / 60)}m`;

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      plan: { type: "string" },
      phase: { type: "string" },
      night: { type: "string" },
      wave: { type: "string" },
      nn: { type: "string" },
      host: { type: "string" },
      workers: { type: "string", default: "8" },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }
  const selection: Selection = {
    phases: list(args.phase),
    nights: numbers(args.night),
    waves: numbers(args.wave),
    nns: numbers(args.nn),
    hosts: list(args.host),
  };
  if (Object.values(selection).every((v) => v.length === 0)) {
    throw new Error("Select devices with --phase, --night, --wave, --nn or --host");
  }
  const resolvedPlan = resolvePlan(args.plan, DEFAULT_FLEET_DATA);
  const planPath = resolvedPlan.path;
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as UpgradePlan;
  warnIfStale("the plan", planPath, "re-run pnpm plan:fleet-upgrade");
  const policy = planVersionPolicy(plan.options, planPath);
  // Devices the upgrade runner found at another (DHCP) address are checked there.
  const moves = loadKnownMoves(DEFAULT_FLEET_DATA);
  const devices = selectDevices(plan, selection).map((d) => {
    const targetVersion = upgradeTarget(d.rosVersion, policy) ?? "";
    const found = moves.has(d.host);
    return {
      ...d,
      targetVersion,
      ...(found ? { host: moves.get(d.host) as string, keyOf: d.host } : {}),
    };
  });
  if (moves.size) console.log(`Moved addresses from earlier runs: ${moves.size}`);

  try {
    process.loadEnvFile(".env");
  } catch {
    // No .env; rely on the shell environment.
  }
  const username = process.env.MIKROTIK_SSH_USER;
  const password = process.env.MIKROTIK_SSH_PASSWORD;
  if (!username || !password)
    throw new Error("MIKROTIK_SSH_USER and MIKROTIK_SSH_PASSWORD are required");

  console.log(describePlan(resolvedPlan));
  console.log(
    `Checking ${devices.length} devices → v6 ${policy.v6.target}, v7 ${policy.v7.target}\n`,
  );
  const rows: CheckRow[] = [];
  let next = 0;
  const workers = Math.max(1, Number.parseInt(args.workers, 10) || 8);
  await Promise.all(
    Array.from({ length: Math.min(workers, devices.length) }, async () => {
      while (next < devices.length) {
        const device = devices[next++];
        const row = await checkDevice(
          device,
          { username, password },
          device.targetVersion,
          undefined,
          policy,
        );
        rows.push(row);
        console.log(
          `  ${row.ok ? (row.upgraded ? "ok  " : "old ") : "FAIL"} NN ${String(row.nn).padEnd(5)} ${row.host.padEnd(15)} ${row.identity.padEnd(28)} ${row.version.padEnd(17)} up ${fmtUptime(row.uptimeSec).padEnd(7)} gw ${row.gateway.padEnd(20)} ${row.internet}${row.problems.length ? ` — ${row.problems.join("; ")}` : ""}`,
        );
      }
    }),
  );

  const outDir = path.join(DEFAULT_FLEET_DATA, `check-${formatStamp(new Date())}`);
  mkdirSync(outDir, { recursive: true });
  writeFileAtomic(
    path.join(outDir, "results.json"),
    `${JSON.stringify({ planPath, rows }, null, 2)}\n`,
  );
  const failed = rows.filter((r) => !r.ok);
  const old = rows.filter((r) => r.ok && !r.upgraded);
  console.log(
    `\n  ok ${rows.length - failed.length - old.length}   not upgraded (internet ok) ${old.length}   failed ${failed.length}`,
  );
  if (old.length) {
    console.log(
      `Not upgraded yet (skipped by the runner, e.g. not staged): ${old.map((r) => `NN ${r.nn}`).join(", ")}`,
    );
  }
  console.log(`Wrote ${outDir}`);
  if (failed.length) process.exitCode = 3;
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
