/**
 * RouterOS's own updater (`/system package update`) can have a release
 * downloaded and waiting, which RouterOS then installs on the next reboot
 * instead of (or on top of) the package we staged. Those downloads don't show
 * up in the root file listing over SFTP, so the `.npk` check misses them
 * (NN4462, Dec 2026: we staged 7.24.7, it came back on 7.25.1). Such a
 * download can't be reliably unstaged.
 *
 * Volunteers then ran `/system package update download` on the long-term
 * channel across part of the fleet (Dec 2026). So a download is trusted, and
 * the device rebooted into it, when it's a finished download of a patched
 * release (versions.json), newer than what's installed, on the same major
 * version. Anything else pending: the device is left alone, not failed.
 *
 * Only the updater's own download is trusted this way, as RouterOS reports it
 * here. A `.npk` file we didn't upload still blocks the device, whatever its
 * version.
 *
 * `/system package update print` after `/system package update download`
 * (NN730, 2026-12-01; `/file print` then listed no package at all):
 *
 *               channel: long-term
 *                  mode: https
 *     check-certificate: yes
 *            ip-version: auto
 *     installed-version: 7.23.5
 *        latest-version: 7.24.6
 *                status: Downloaded, please reboot router to upgrade it
 */

import { looksLikeCommandError, parseKeyValuePrint } from "../lib/routeros/parse.ts";
import { type VersionPolicy, compareVersions, parseRosVersion, upgradeNeed } from "./versions.ts";

export type UpdateState =
  | { kind: "clear" }
  /** Something is downloaded (or downloading) and would install on the next reboot. */
  | { kind: "pending"; latest: string | null; status: string }
  /** The print didn't look like one: we can't tell. */
  | { kind: "unknown"; output: string };

/** Downloaded, Downloading…, "please reboot router to upgrade it". */
const PENDING_STATUS = /download|reboot/i;

/** Finished downloading; "Downloading…" is still in progress. */
const DOWNLOADED = /^downloaded\b/i;

export function parseUpdateState(raw: string): UpdateState {
  const fields = parseKeyValuePrint(raw);
  if (looksLikeCommandError(raw) || fields.channel === undefined) {
    return { kind: "unknown", output: raw.trim().slice(0, 120) };
  }
  const status = fields.status ?? "";
  if (PENDING_STATUS.test(status)) {
    return { kind: "pending", latest: fields["latest-version"] ?? null, status };
  }
  return { kind: "clear" };
}

export type UpdateDecision =
  /** Nothing downloaded, or the state couldn't be read (see updateStateProblem). */
  | { kind: "none" }
  /** A patched release the updater downloaded: reboot into it, and expect `version` after. */
  | { kind: "use"; version: string; note: string }
  /** Something else is waiting to install: leave the device alone. */
  | { kind: "skip"; note: string };

/** What to do about the updater's state on a device running `installed` (which needs the upgrade). */
export function judgeUpdate(
  state: UpdateState,
  installed: string,
  policy: VersionPolicy,
): UpdateDecision {
  if (state.kind !== "pending") return { kind: "none" };
  const what = state.latest ?? "a release";
  const skip = (why: string): UpdateDecision => ({
    kind: "skip",
    note: `RouterOS's updater has ${what} pending (status: "${state.status}"), ${why}; it installs on the next reboot and can't be unstaged, so this device is left alone`,
  });
  if (!DOWNLOADED.test(state.status)) return skip("not finished downloading");
  const latest = parseRosVersion(state.latest ?? undefined);
  const now = parseRosVersion(installed);
  if (!latest || !now) return skip("a version we can't read");
  if (latest.prerelease) return skip("a testing release");
  if (latest.major !== now.major) return skip(`a jump from v${now.major} to v${latest.major}`);
  if (compareVersions(latest, now) <= 0) return skip(`not newer than ${installed.split(" ")[0]}`);
  if (upgradeNeed(state.latest ?? "", policy) !== "fixed") return skip("not a patched release");
  const version = (state.latest as string).trim().split(/\s+/)[0];
  return {
    kind: "use",
    version,
    note: `staged by RouterOS's own updater: /system package update has ${version} downloaded, a patched release; rebooting installs it`,
  };
}

/** A problem only when we can't tell; a pending download is used or skipped, not a problem. */
export function updateStateProblem(state: UpdateState): string | null {
  if (state.kind !== "unknown") return null;
  return `couldn't read /system package update, so can't rule out a downloaded update waiting to install: ${state.output || "(no output)"}`;
}
