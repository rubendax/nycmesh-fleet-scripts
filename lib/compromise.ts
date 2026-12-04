// The critical signs of compromise on a MikroTik, as CERT Polska and MikroTik describe them.
// Shared by the compromise audit (audit/), which reports them, and the upgrade runner
// (upgrade/), which won't reboot a device showing any: an upgrade doesn't remove an account,
// and a reboot clears the log.

import { parseKeyValuePrint, parseTerse } from "./routeros/parse.ts";

/** From CERT Polska's write-up. */
export const ATTACKER_IPS = ["82.192.72.4", "103.102.31.18"];
export const ROGUE_USERS = ["ops"];
const EXPLOIT_LOG = /login failure for user -2|added by ssh:-2@/i;

export interface CompromiseInputs {
  users: { name: string; group: string; address: string }[];
  /** Log lines that matter (exploit pattern or attacker IP), not the whole log. */
  suspiciousLog: string[];
  logLines: number;
  /** RouterOS 7's device-mode "flagged"; null where there's none (RouterOS 6). */
  flagged: boolean | null;
}

/** From `/user print terse`, `/log print without-paging` and `/system device-mode print`. */
export function parseCompromiseInputs(raw: {
  users?: string;
  log?: string;
  deviceMode?: string;
}): CompromiseInputs {
  const log = (raw.log ?? "").split("\n").filter((line) => line.trim());
  const deviceMode = parseKeyValuePrint(raw.deviceMode ?? "");
  return {
    users: parseTerse(raw.users ?? "").map((u) => ({
      name: u.fields.name ?? "",
      group: u.fields.group ?? "",
      address: u.fields.address ?? "",
    })),
    suspiciousLog: log.filter(
      (line) => EXPLOIT_LOG.test(line) || ATTACKER_IPS.some((ip) => line.includes(ip)),
    ),
    logLines: log.length,
    flagged: "flagged" in deviceMode ? /^(yes|true)$/i.test(deviceMode.flagged) : null,
  };
}

/** Whether `name` is the account the attackers create. */
export function isRogueUser(name: string): boolean {
  return ROGUE_USERS.includes(name.toLowerCase());
}

/** The critical signs: the attackers' account, exploit or attacker-address log lines, Flagged. */
export function criticalSigns(
  a: Pick<CompromiseInputs, "users" | "suspiciousLog" | "flagged">,
): string[] {
  const signs: string[] = [];
  for (const user of a.users) {
    if (isRogueUser(user.name)) {
      signs.push(`user "${user.name}" (group ${user.group}): the account the attackers create`);
    }
  }
  for (const line of a.suspiciousLog) signs.push(`log: ${line.trim()}`);
  if (a.flagged) signs.push("RouterOS reports the device as Flagged (signs of tampering)");
  return signs;
}
