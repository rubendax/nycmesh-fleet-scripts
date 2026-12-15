import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseExport } from "../lib/routeros-export.ts";

// NEWEST7 serves intermediate upgrades. NEWESTa7 serves the current v7 releases.
const feeds = {
  "6-long-term": "NEWEST6.long-term",
  "7-long-term": "NEWESTa7.long-term",
  "7-stable": "NEWESTa7.stable",
  "7-development": "NEWESTa7.development",
};

// The upgrade policy compares only major/minor/patch. Here rc2 < rc10 < final.
function versionKey(version: string) {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?(?:(alpha|beta|rc)(\d+))?$/.exec(version);
  if (!m) return null;
  const major = Number(m[1]);
  const stage = ["alpha", "beta", "rc", "final"].indexOf(m[4] ?? "final");
  const parts = [major, Number(m[2]), Number(m[3] ?? 0), stage, Number(m[5] ?? 0)];
  return { major, prerelease: Boolean(m[4]), parts };
}

export function inspect(text: string) {
  const raw = /^#[ \t]*version:[ \t]*(.*)$/im.exec(text)?.[1]?.trim();
  if (raw === undefined) return null;
  const version = raw.split(/\s+/)[0];
  const key = versionKey(version);
  if (!key || (key.major !== 6 && key.major !== 7))
    return { version: raw || "unknown", key, channel: null };
  if (key.major === 6) return { version, key, channel: "6-long-term" };

  const configured = parseExport(text)
    .reverse()
    .find(
      (cmd) => cmd.path === "/system package update" && cmd.action === "set" && cmd.props.channel,
    )?.props.channel;
  return { version, key, channel: `7-${configured ?? "stable"}` };
}

async function latest([channel, feed]: [string, string]) {
  try {
    const response = await fetch(`https://upgrade.mikrotik.com/routeros/${feed}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.text()).trim();
    const version = /^(\S+)(?:\s+\d+)?$/.exec(body)?.[1] ?? "";
    const key = versionKey(version);
    if (
      !key ||
      key.major !== Number(channel[0]) ||
      (key.prerelease && channel !== "7-development")
    ) {
      throw new Error("invalid release");
    }
    return { channel, version, key, current: 0, behind: 0, ahead: 0 };
  } catch (error) {
    throw new Error(`Cannot get the latest release for ${channel}: ${String(error)}`);
  }
}

export async function report(dir: string) {
  const backups = [];
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile() || file.name.startsWith(".")) continue;
    const backup = inspect(readFileSync(join(dir, file.name), "utf8"));
    if (backup) backups.push({ name: file.name, ...backup });
  }
  if (!backups.length) throw new Error(`No RouterOS backups found in ${dir}`);

  const targets = await Promise.all(Object.entries(feeds).map(latest));
  const width = Math.max(6, ...backups.map((b) => b.name.length)) + 2;
  const row = (name: string, version: string, channel: string, target: string, status: string) =>
    name.padEnd(width) + version.padEnd(24) + channel.padEnd(16) + target.padEnd(12) + status;
  const lines = [row("Backup", "Last backed-up version", "Channel", "Target", "Status")];
  let review = 0;
  for (const { name, version, channel, key } of backups) {
    const target = targets.find((t) => t.channel === channel);
    if (!target || !key) {
      lines.push(row(name, version, channel ?? "unknown", "-", "review"));
      review++;
      continue;
    }
    const i = key.parts.findIndex((part, index) => part !== target.key.parts[index]);
    const status = i === -1 ? "current" : key.parts[i] < target.key.parts[i] ? "behind" : "ahead";
    target[status]++;
    if (status !== "current")
      lines.push(row(name, version, target.channel, target.version, status));
  }

  lines.push("", "Channel         Latest       Current  Behind   Ahead");
  for (const t of targets) {
    lines.push(
      t.channel.padEnd(16) +
        t.version.padEnd(12) +
        [t.current, t.behind, t.ahead].map((n) => String(n).padStart(8)).join(""),
    );
  }
  lines.push(`Backups: ${backups.length}  Review: ${review}`);
  return lines.join("\n");
}

async function main() {
  if (process.argv.includes("--help")) {
    console.log("pnpm upgrade:report compares FLEET_OXIDIZED_BACKUPS with MikroTik releases.");
    return;
  }
  if (existsSync(".env")) process.loadEnvFile(".env");
  const dir = process.env.FLEET_OXIDIZED_BACKUPS;
  if (!dir) throw new Error("Set FLEET_OXIDIZED_BACKUPS to your local Oxidized checkout.");
  console.log(await report(dir));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
