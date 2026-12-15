/**
 * pnpm doctor: check this machine is set up to run the fleet tools.
 *
 * It reads only: no device is changed and no login is sent anywhere except the
 * LSDB source the planner and survey already use. Run it after cloning, after
 * editing .env, and when something that worked before stops working.
 */

import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { STALE_DAYS, dataAgeDays, dataDate, formatDataDay } from "../lib/freshness.ts";
import { newestInventoryFile } from "../lib/inventory.ts";
import { fetchLiveLsdb, lsdbRouters } from "../lib/lsdb.ts";
import { buildTopology } from "../lib/ospf.ts";
import { KnownHosts, knownHostsFile } from "../lib/routeros/known-hosts.ts";

export type Level = "ok" | "warn" | "fail";

export interface Check {
  level: Level;
  name: string;
  detail: string;
}

/** Node 22.6 is the first with --experimental-strip-types (see package.json). */
export const MIN_NODE = [22, 6] as const;
/** The LSDB check gives up after this, so doctor doesn't hang on a broken network. */
const LSDB_TIMEOUT_MS = 45_000;

const HELP = `Usage: pnpm doctor [--offline]

Checks this machine can run the fleet tools:
  - Node is new enough (${MIN_NODE.join(".")}+)
  - .env exists, with the SSH login and FLEET_MGMT_NN
  - this machine looks like it's on the mesh (a 10.68/10.69 address)
  - the OSPF LSDB answers, and your FLEET_MGMT_NN is a router in it
  - there is a recent full survey, and the SSH host keys it recorded
  - each OSPF_LSDB_ROUTERS router (the LSDB fallback) has a recorded host key

  --offline   skip the LSDB check (no network)

Read-only: it changes nothing. Exit code 1 if something must be fixed.`;

// ── Checks (pure) ─────────────────────────────────────────────────────────

export function checkNode(version: string): Check {
  const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10));
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  return {
    level: ok ? "ok" : "fail",
    name: "Node",
    detail: ok
      ? `${version} (need ${MIN_NODE.join(".")}+)`
      : `${version} is too old: install Node ${MIN_NODE.join(".")} or newer (see .nvmrc if there is one, else nodejs.org)`,
  };
}

export function checkEnvFile(file: string, exists: boolean): Check {
  return exists
    ? { level: "ok", name: ".env", detail: file }
    : {
        level: "fail",
        name: ".env",
        detail: `missing: copy the template from README.md into ${file} and fill it in`,
      };
}

const REQUIRED = ["MIKROTIK_SSH_USER", "MIKROTIK_SSH_PASSWORD", "FLEET_MGMT_NN"] as const;

export function checkRequiredEnv(env: Record<string, string | undefined>): Check {
  const missing = REQUIRED.filter((key) => !env[key]?.trim());
  return missing.length === 0
    ? { level: "ok", name: "Settings", detail: REQUIRED.join(", ") }
    : {
        level: "fail",
        name: "Settings",
        detail: `missing: ${missing.join(", ")} (set them in .env; see README.md's template)`,
      };
}

export function checkMgmtNn(value: string | undefined): Check {
  const nn = Number(value);
  if (!value?.trim()) {
    return { level: "fail", name: "Runner's NN", detail: "FLEET_MGMT_NN is not set" };
  }
  if (!Number.isInteger(nn) || nn <= 0) {
    return {
      level: "fail",
      name: "Runner's NN",
      detail: `FLEET_MGMT_NN=${value} isn't an NN (a positive whole number, e.g. 2481)`,
    };
  }
  return { level: "ok", name: "Runner's NN", detail: `NN ${nn}` };
}

/** Addresses that look like a machine on the mesh: 10.68/10.69 (see README's assumptions). */
export function meshAddresses(addresses: string[]): string[] {
  return addresses.filter((address) => /^10\.(68|69)\.\d{1,3}\.\d{1,3}$/.test(address));
}

export function checkMesh(addresses: string[]): Check {
  const mesh = meshAddresses(addresses);
  return mesh.length > 0
    ? { level: "ok", name: "On the mesh", detail: mesh.join(", ") }
    : {
        level: "warn",
        name: "On the mesh",
        detail:
          "no 10.68/10.69 address here. Fine if this machine reaches the mesh another way (VPN, routed network); otherwise connect to the mesh first.",
      };
}

export function checkMgmtNnInLsdb(nn: number, routerNns: number[]): Check {
  return routerNns.includes(nn)
    ? { level: "ok", name: "Runner's NN in LSDB", detail: `NN ${nn} is a router` }
    : {
        level: "warn",
        name: "Runner's NN in LSDB",
        detail: `NN ${nn} isn't a router in the live LSDB. Make sure it's where this machine joins the mesh; the planner's outage model depends on it.`,
      };
}

export function checkSurvey(file: string | null, now: Date = new Date()): Check {
  if (!file) {
    return {
      level: "warn",
      name: "Survey",
      detail: "no full survey yet: run pnpm survey:fleet (the other tools need one)",
    };
  }
  const age = dataAgeDays(file, now);
  if (age > STALE_DAYS) {
    return {
      level: "warn",
      name: "Survey",
      detail: `${file} is ${Math.floor(age)} days old (made ${formatDataDay(dataDate(file))}); re-run pnpm survey:fleet before planning`,
    };
  }
  return { level: "ok", name: "Survey", detail: file };
}

export function checkKnownHosts(file: string): Check {
  if (!existsSync(file)) {
    return {
      level: "warn",
      name: "SSH host keys",
      detail: `${file} doesn't exist yet: run pnpm survey:fleet to record each device's key`,
    };
  }
  try {
    const entries = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!entries || typeof entries !== "object" || Array.isArray(entries))
      throw new Error("not an object");
    const count = Object.keys(entries).length;
    return {
      level: count > 0 ? "ok" : "warn",
      name: "SSH host keys",
      detail:
        count > 0
          ? `${count} device${count === 1 ? "" : "s"} in ${file}`
          : `${file} is empty: run pnpm survey:fleet to record each device's key`,
    };
  } catch (error) {
    return {
      level: "fail",
      name: "SSH host keys",
      detail: `${file} can't be read (${error instanceof Error ? error.message : String(error)}): move it aside and run pnpm survey:fleet`,
    };
  }
}

/**
 * The LSDB's router fallback (OSPF_LSDB_ROUTERS) only logs in to routers with a recorded host
 * key: one without is skipped, so the fallback isn't there when the API is down.
 */
export function checkLsdbRouterKeys(
  routers: string[],
  isRecorded: (host: string) => boolean,
): Check {
  const name = "LSDB fallback routers";
  if (routers.length === 0) {
    return { level: "ok", name, detail: "OSPF_LSDB_ROUTERS isn't set: the OSPF API only" };
  }
  const missing = routers.filter((host) => !isRecorded(host));
  if (missing.length === 0) {
    return { level: "ok", name, detail: `${routers.join(", ")}: host keys recorded` };
  }
  return {
    level: "warn",
    name,
    detail: `no recorded host key for ${missing.join(", ")} (OSPF_LSDB_ROUTERS): the fallback won't log in to ${missing.length === 1 ? "it" : "them"} until a survey has reached ${missing.length === 1 ? "it" : "them"}. Run pnpm survey:fleet while the OSPF API works, and check the address is a router near you`,
  };
}

// ── IO ────────────────────────────────────────────────────────────────────

const ipv4 = () =>
  Object.values(networkInterfaces())
    .flat()
    .map((iface) => iface?.address ?? "")
    .filter(Boolean);

function print(check: Check): void {
  const label = check.level === "ok" ? "ok  " : check.level === "fail" ? "FAIL" : "warn";
  console.log(`${label}  ${check.name}: ${check.detail}`);
}

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      offline: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(HELP);
    return;
  }

  const envFile = path.resolve(".env");
  const envExists = existsSync(envFile);
  let envProblem: string | null = null;
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    // A missing file is checkEnvFile's job; one that's there but unreadable is a problem of its own.
    if (envExists) envProblem = error instanceof Error ? error.message : String(error);
  }

  const checks: Check[] = [checkNode(process.versions.node), checkEnvFile(envFile, envExists)];
  if (envProblem) {
    checks.push({
      level: "fail",
      name: ".env",
      detail: `${envFile} exists but can't be read (${envProblem}): check its permissions`,
    });
  }
  checks.push(
    checkRequiredEnv(process.env),
    checkMgmtNn(process.env.FLEET_MGMT_NN),
    checkMesh(ipv4()),
  );

  if (!args.offline) {
    let lsdb: Awaited<ReturnType<typeof fetchLiveLsdb>> | null = null;
    try {
      lsdb = await fetchLiveLsdb({ signal: AbortSignal.timeout(LSDB_TIMEOUT_MS) });
      checks.push({
        level: "ok",
        name: "OSPF LSDB",
        detail: `${Object.keys(lsdb.lsdb.areas?.["0.0.0.0"]?.routers ?? {}).length} routers from ${lsdb.source}`,
      });
    } catch (error) {
      checks.push({
        level: "fail",
        name: "OSPF LSDB",
        detail: `${error instanceof Error ? error.message : String(error)} (set OSPF_LSDB_ROUTERS in .env, or use --offline)`,
      });
    }
    const nn = Number(process.env.FLEET_MGMT_NN);
    if (lsdb && Number.isInteger(nn) && nn > 0) {
      const routerNns = [...buildTopology(lsdb.lsdb).routers.values()]
        .map((router) => router.nn)
        .filter((routerNn): routerNn is number => routerNn !== null);
      checks.push(checkMgmtNnInLsdb(nn, routerNns));
    }
  } else {
    checks.push({ level: "ok", name: "OSPF LSDB", detail: "skipped (--offline)" });
  }

  let surveyFile: string | null = null;
  try {
    surveyFile = newestInventoryFile(FLEET_DATA_DIR);
  } catch {
    // checkSurvey says what to do.
  }
  checks.push(checkSurvey(surveyFile));
  const keys = checkKnownHosts(knownHostsFile());
  checks.push(keys);
  if (keys.level !== "fail") {
    const store = new KnownHosts(knownHostsFile());
    checks.push(checkLsdbRouterKeys(lsdbRouters(), (host) => store.get(host) !== undefined));
  }

  for (const check of checks) print(check);
  const failed = checks.filter((c) => c.level === "fail").length;
  const warned = checks.filter((c) => c.level === "warn").length;
  console.log(
    failed > 0
      ? `\n${failed} problem${failed === 1 ? "" : "s"} to fix${warned ? `, ${warned} warning${warned === 1 ? "" : "s"}` : ""}.`
      : warned > 0
        ? `\nReady, with ${warned} warning${warned === 1 ? "" : "s"}.`
        : "\nReady.",
  );
  if (failed > 0) process.exitCode = 1;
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
