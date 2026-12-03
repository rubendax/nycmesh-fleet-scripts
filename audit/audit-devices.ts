/**
 * Compromise audit: run it before changing devices (logs are lost on reboot)
 * and again afterwards.
 * Read-only: every command is a print (audit-ssh.ts).
 *
 * Looks for the signs CERT Polska and MikroTik describe:
 * - critical: a user named "ops"; log lines from the exploit ("login failure
 *   for user -2", "added by ssh:-2@"); the known attacker addresses in the log;
 *   RouterOS 7's Flagged status;
 * - review: users other than the known ones (SERVICE_ACCOUNTS are known only in
 *   their own group: the same name in another group is still flagged); scheduler
 *   entries and scripts
 *   that are rare across the fleet (on --rare-threshold devices or fewer), since
 *   our own come from shared templates;
 * - info: SSH/WebFig open to any address, bandwidth-test server on.
 *
 * Run it before the upgrade: the log is kept in RAM and a reboot clears it.
 * Run it again afterwards.
 *
 * Usage (from the repo root, with .env present):
 *   pnpm audit:fleet                  # every device in the newest survey inventory
 *   pnpm audit:fleet --nn 227,1934
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { FLEET_DATA_DIR } from "../lib/data-dir.ts";
import { formatStamp, writeFileAtomic } from "../lib/files.ts";
import { type InventoryDevice, loadInventory } from "../lib/inventory.ts";
import { parseExportAdds, parseKeyValuePrint, parseTerse } from "../lib/routeros/parse.ts";
import type { SshLogin } from "../lib/routeros/readonly-ssh.ts";
import { type AuditCommand, type AuditSession, openAuditSession } from "./audit-ssh.ts";

const DEFAULT_FLEET_DATA = FLEET_DATA_DIR;
const PRINT_TIMEOUT_SEC = 30;

/** From CERT Polska's write-up. */
export const ATTACKER_IPS = ["82.192.72.4", "103.102.31.18"];
export const ROGUE_USERS = ["ops"];
/**
 * Accounts our own tooling creates on most devices, with the group each must be
 * in. Matched on name and group, so an attacker reusing the name in another
 * group (e.g. full) is still flagged.
 */
export const SERVICE_ACCOUNTS: Record<string, string> = {
  oxidized: "oxidized-backup",
  "mesh-automation": "mesh-automation-admin",
};
const EXPLOIT_LOG = /login failure for user -2|added by ssh:-2@/i;

// ── Raw data per device ───────────────────────────────────────────────────

export interface DeviceAudit {
  host: string;
  nn: number | null;
  identity: string;
  version: string;
  ok: boolean;
  error?: string;
  users: { name: string; group: string; address: string }[];
  /** Log lines that matter (exploit pattern or attacker IP), not the whole log. */
  suspiciousLog: string[];
  logLines: number;
  scheduler: { name: string; onEvent: string }[];
  scripts: { name: string; sourceHash: string }[];
  flagged: boolean | null;
  openServices: string[];
  bandwidthServer: boolean | null;
}

export function parseAudit(
  base: Pick<DeviceAudit, "host" | "nn">,
  raw: Partial<Record<AuditCommand, string>>,
): DeviceAudit {
  const resource = parseKeyValuePrint(raw.resource ?? "");
  const log = (raw.log ?? "").split("\n").filter((line) => line.trim());
  const deviceMode = parseKeyValuePrint(raw.deviceMode ?? "");
  const btest = parseKeyValuePrint(raw.bandwidthServer ?? "");
  return {
    ...base,
    identity: parseKeyValuePrint(raw.identity ?? "").name ?? "",
    version: resource.version ?? "",
    ok: true,
    users: parseTerse(raw.users ?? "").map((u) => ({
      name: u.fields.name ?? "",
      group: u.fields.group ?? "",
      address: u.fields.address ?? "",
    })),
    suspiciousLog: log.filter(
      (line) => EXPLOIT_LOG.test(line) || ATTACKER_IPS.some((ip) => line.includes(ip)),
    ),
    logLines: log.length,
    scheduler: parseExportAdds(raw.scheduler ?? "").map((s) => ({
      name: s.name ?? "",
      onEvent: s["on-event"] ?? "",
    })),
    scripts: parseExportAdds(raw.scripts ?? "").map((s) => ({
      name: s.name ?? "",
      sourceHash: createHash("sha256")
        .update(s.source ?? "")
        .digest("hex")
        .slice(0, 12),
    })),
    flagged: "flagged" in deviceMode ? /^(yes|true)$/i.test(deviceMode.flagged) : null,
    openServices: parseTerse(raw.services ?? "")
      .filter(
        (s) =>
          !s.flags.includes("X") &&
          ["ssh", "www", "www-ssl", "winbox", "telnet", "ftp", "api", "api-ssl"].includes(
            s.fields.name ?? "",
          ) &&
          !(s.fields.address ?? "").trim(),
      )
      .map((s) => s.fields.name as string)
      .filter((name, index, all) => all.indexOf(name) === index),
    bandwidthServer: "enabled" in btest ? /^(yes|true)$/i.test(btest.enabled) : null,
  };
}

// ── Findings ──────────────────────────────────────────────────────────────

export type Severity = "critical" | "review" | "info";

export interface Finding {
  severity: Severity;
  host: string;
  nn: number | null;
  identity: string;
  what: string;
}

export function findIssues(
  audits: DeviceAudit[],
  options: {
    knownUsers: string[];
    rareThreshold: number;
    serviceAccounts?: Record<string, string>;
  },
): Finding[] {
  const findings: Finding[] = [];
  const known = new Set(options.knownUsers);
  const serviceAccounts = options.serviceAccounts ?? SERVICE_ACCOUNTS;
  const add = (a: DeviceAudit, severity: Severity, what: string) =>
    findings.push({ severity, host: a.host, nn: a.nn, identity: a.identity, what });

  // How common each scheduler entry and script is across the fleet.
  const schedulerCount = new Map<string, number>();
  const scriptCount = new Map<string, number>();
  for (const a of audits.filter((x) => x.ok)) {
    for (const key of new Set(a.scheduler.map((s) => `${s.name}\u0000${s.onEvent}`))) {
      schedulerCount.set(key, (schedulerCount.get(key) ?? 0) + 1);
    }
    for (const key of new Set(a.scripts.map((s) => `${s.name}\u0000${s.sourceHash}`))) {
      scriptCount.set(key, (scriptCount.get(key) ?? 0) + 1);
    }
  }

  for (const a of audits) {
    if (!a.ok) {
      // A changed SSH host key: the device was replaced or reset, or something else answers there.
      const keyChanged = /host key for .* changed/.test(a.error ?? "");
      add(
        a,
        keyChanged ? "critical" : "review",
        `${keyChanged ? "SSH host key changed, not logged in" : "couldn't audit"}: ${a.error ?? "unknown error"}`,
      );
      continue;
    }
    for (const user of a.users) {
      if (ROGUE_USERS.includes(user.name.toLowerCase())) {
        add(
          a,
          "critical",
          `user "${user.name}" (group ${user.group}): the account the attackers create`,
        );
      } else if (Object.hasOwn(serviceAccounts, user.name)) {
        const expected = serviceAccounts[user.name];
        if (user.group !== expected) {
          add(
            a,
            "review",
            `service account "${user.name}" in group ${user.group}, expected ${expected}`,
          );
        }
      } else if (!known.has(user.name)) {
        add(a, "review", `unknown user "${user.name}" (group ${user.group})`);
      }
    }
    for (const line of a.suspiciousLog) add(a, "critical", `log: ${line.trim()}`);
    if (a.flagged)
      add(a, "critical", "RouterOS reports the device as Flagged (signs of tampering)");
    for (const s of a.scheduler) {
      const n = schedulerCount.get(`${s.name}\u0000${s.onEvent}`) ?? 0;
      if (n <= options.rareThreshold) {
        add(
          a,
          "review",
          `scheduler "${s.name}" (on ${n} device${n === 1 ? "" : "s"}): ${s.onEvent.slice(0, 120)}`,
        );
      }
    }
    for (const s of a.scripts) {
      const n = scriptCount.get(`${s.name}\u0000${s.sourceHash}`) ?? 0;
      if (n <= options.rareThreshold) {
        add(a, "review", `script "${s.name}" (this source on ${n} device${n === 1 ? "" : "s"})`);
      }
    }
    if (a.openServices.length) add(a, "info", `open to any address: ${a.openServices.join(", ")}`);
    if (a.bandwidthServer) add(a, "info", "bandwidth-test server on");
  }

  const order: Severity[] = ["critical", "review", "info"];
  return findings.sort(
    (x, y) => order.indexOf(x.severity) - order.indexOf(y.severity) || (x.nn ?? 0) - (y.nn ?? 0),
  );
}

// ── Per device ────────────────────────────────────────────────────────────

export async function auditDevice(
  device: Pick<InventoryDevice, "host" | "nn">,
  login: SshLogin,
  port = 22,
  connectHost = device.host,
): Promise<DeviceAudit> {
  let session: AuditSession | null = null;
  try {
    session = await openAuditSession(connectHost, login, 20, port);
    const raw: Record<string, string> = {};
    for (const key of [
      "identity",
      "resource",
      "users",
      "log",
      "scheduler",
      "scripts",
      "deviceMode",
      "services",
      "bandwidthServer",
    ] as const) {
      raw[key] = await session.run(key, PRINT_TIMEOUT_SEC);
    }
    return parseAudit({ host: device.host, nn: device.nn }, raw);
  } catch (error) {
    return {
      host: device.host,
      nn: device.nn,
      identity: "",
      version: "",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      users: [],
      suspiciousLog: [],
      logLines: 0,
      scheduler: [],
      scripts: [],
      flagged: null,
      openServices: [],
      bandwidthServer: null,
    };
  } finally {
    session?.close();
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────

export function toMarkdown(findings: Finding[], audits: DeviceAudit[], when: Date): string {
  const lines = [
    `# Compromise audit ${when.toISOString()}`,
    "",
    `${audits.filter((a) => a.ok).length} of ${audits.length} devices audited. Read-only.`,
    "",
  ];
  for (const severity of ["critical", "review", "info"] as const) {
    const group = findings.filter((f) => f.severity === severity);
    lines.push(`## ${severity} (${group.length})`, "");
    if (severity === "info" && group.length > 20) {
      const counts = new Map<string, number>();
      for (const f of group) counts.set(f.what, (counts.get(f.what) ?? 0) + 1);
      for (const [what, n] of [...counts].sort((a, b) => b[1] - a[1]))
        lines.push(`- ${n} devices: ${what}`);
    } else {
      for (const f of group) lines.push(`- NN ${f.nn ?? "?"} ${f.host} ${f.identity}: ${f.what}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      inventory: { type: "string" },
      nn: { type: "string" },
      host: { type: "string" },
      "known-users": { type: "string" },
      "rare-threshold": { type: "string", default: "3" },
      workers: { type: "string", default: "16" },
      "output-dir": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    } as const,
  });
  if (args.help) {
    console.log(`Usage: pnpm audit:fleet [--nn 227,1934] [--host 10.69.2.27] [options]

Read-only compromise audit of every device in the survey inventory (or the ones selected).

  --inventory FILE       survey inventory.json (default: newest in data)
  --known-users a,b      users that are expected (default: the SSH login user and admin);
                         ${Object.entries(SERVICE_ACCOUNTS)
                           .map(([u, g]) => `${u} (group ${g})`)
                           .join(", ")} always are
  --rare-threshold N     flag scheduler entries/scripts on N devices or fewer (default 3)
  --workers N            devices at a time (default 16)
  --output-dir DIR       default data/audit-<stamp>`);
    return;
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

  const { file: inventoryPath, devices: inventory } = loadInventory(
    args.inventory,
    DEFAULT_FLEET_DATA,
  );
  const nns = new Set((args.nn ?? "").split(",").filter(Boolean).map(Number));
  const hosts = new Set((args.host ?? "").split(",").filter(Boolean));
  const seen = new Set<string>();
  const devices = inventory.filter((d) => {
    if (seen.has(d.host)) return false;
    seen.add(d.host);
    return (
      (nns.size === 0 || (d.nn !== null && nns.has(d.nn))) &&
      (hosts.size === 0 || hosts.has(d.host))
    );
  });

  const knownUsers = args["known-users"]
    ? args["known-users"].split(",").map((u) => u.trim())
    : [...new Set([username, "admin"])];
  const when = new Date();
  const outDir = path.resolve(
    args["output-dir"] ?? path.join(DEFAULT_FLEET_DATA, `audit-${formatStamp(when)}`),
  );
  mkdirSync(outDir, { recursive: true });
  console.log(
    `Auditing ${devices.length} devices from ${inventoryPath} (read-only); known users: ${knownUsers.join(", ")}`,
  );

  const audits: DeviceAudit[] = [];
  let next = 0;
  const workers = Math.max(1, Number.parseInt(args.workers, 10) || 16);
  await Promise.all(
    Array.from({ length: Math.min(workers, devices.length) }, async () => {
      while (next < devices.length) {
        const device = devices[next++];
        const audit = await auditDevice(device, { username, password });
        audits.push(audit);
        if (audits.length % 50 === 0) console.log(`  ${audits.length}/${devices.length}`);
      }
    }),
  );

  const findings = findIssues(audits, {
    knownUsers,
    rareThreshold: Number.parseInt(args["rare-threshold"], 10),
  });
  writeFileAtomic(path.join(outDir, "audits.json"), `${JSON.stringify(audits, null, 2)}\n`);
  writeFileAtomic(path.join(outDir, "findings.json"), `${JSON.stringify(findings, null, 2)}\n`);
  writeFileAtomic(path.join(outDir, "findings.md"), toMarkdown(findings, audits, when));

  const count = (s: Severity) => findings.filter((f) => f.severity === s).length;
  console.log(`\ncritical ${count("critical")}, review ${count("review")}, info ${count("info")}`);
  for (const f of findings.filter((x) => x.severity === "critical")) {
    console.log(`  CRITICAL NN ${f.nn} ${f.host} ${f.identity}: ${f.what}`);
  }
  console.log(`\nWrote ${outDir}/findings.md`);
  if (count("critical") > 0) process.exitCode = 3;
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
