/** Parsers for the RouterOS text the fleet survey reads. Pure functions, no I/O. */

/** `key: value` output of `/system resource print` and `/system routerboard print`. */
export function parseKeyValuePrint(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const match = /^\s*([\w.-]+):\s?(.*)$/.exec(line);
    if (match) out[match[1]] = match[2].trim();
  }
  return out;
}

export interface TerseRecord {
  /** Flag letters before the first key, e.g. "X" (disabled), "R" (running). */
  flags: string;
  fields: Record<string, string>;
}

/**
 * `print terse` output: one record per line, `<index> <flags> key=value key="quoted value"`.
 */
export function parseTerse(raw: string): TerseRecord[] {
  const records: TerseRecord[] = [];
  for (const line of raw.split("\n")) {
    const head = /^\s*\d+\s+([A-Za-z ]*?)\s*(?=[\w.-]+=)/.exec(line);
    if (!head) continue;
    const fields: Record<string, string> = {};
    const pair = /([\w.-]+)=("(?:[^"\\]|\\.)*"|\S*)/g;
    for (let match = pair.exec(line); match; match = pair.exec(line)) {
      const value = match[2];
      fields[match[1]] = value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value;
    }
    records.push({ flags: head[1].replace(/\s+/g, ""), fields });
  }
  return records;
}

/** "7.14.3 (stable)" → 7; null when it can't be read. */
export function rosMajorVersion(version: string | undefined): number | null {
  const major = Number.parseInt(version ?? "", 10);
  return Number.isFinite(major) ? major : null;
}

/** RouterOS error text that an export with an unknown argument prints instead of a config. */
export function looksLikeCommandError(output: string): boolean {
  return /^(expected end of command|syntax error|bad command name|no such item)/m.test(
    output.trim(),
  );
}

const octets = (ip: string): number[] | null => {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  return parts.length === 4 && parts.every((n) => n >= 0 && n <= 255) ? parts : null;
};

/**
 * NN of the node whose LAN contains `ip`. Templates give each node a /26 in
 * 10.96.0.0/11: 10.(96 + NN>>10).((NN>>2)&255).((NN&3)<<6).
 */
export function nnFromLanAddress(ip: string): number | null {
  const o = octets(ip);
  if (!o || o[0] !== 10 || o[1] < 96 || o[1] > 127) return null;
  return ((o[1] - 96) << 10) | (o[2] << 2) | (o[3] >> 6);
}

/** True for the mesh (10.69/16) and WDS (10.68/16) ranges, which OSPF routers own. */
export function isMeshOrWdsAddress(ip: string): boolean {
  const o = octets(ip);
  return Boolean(o && o[0] === 10 && (o[1] === 68 || o[1] === 69));
}

/** Which radio stacks a device's interface types show. */
export function radioStacks(interfaceTypes: string[]): string[] {
  const stacks = new Set<string>();
  for (const type of interfaceTypes) {
    if (type === "wlan") stacks.add("wireless");
    else if (type === "wifi" || type === "wifiwave2") stacks.add(type);
    else if (type === "w60g" || type.startsWith("wlan60")) stacks.add("w60g");
    else if (type === "lte") stacks.add("lte");
  }
  return [...stacks].sort();
}

/** Safe single path segment for a model name such as "RBLHGG-60ad". */
export function fileSafe(value: string): string {
  return value.replace(/[^\w.+-]+/g, "_").replace(/^_+|_+$/g, "") || "unknown";
}
