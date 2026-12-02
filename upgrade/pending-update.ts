/**
 * RouterOS's own updater (`/system package update`): how the fleet upgrade
 * stages a release. `pnpm stage:fleet-upgrade --download` sets the channel,
 * checks for updates and downloads; the device installs the download on its
 * next reboot, which `pnpm upgrade:fleet` does and checks.
 *
 * What we learned, Dec 2026:
 * - The download upgrades every installed package together: routeros and all
 *   enabled extra packages (wireless, wifi-qcom, gps, tr069-client…). Tested on
 *   v7 (NN168: wifi-qcom; NN4462: wireless) and on v6 (a spare OmniTIK with
 *   gps, iot, ntp, ups, lora, tr069-client, calea, user-manager, openflow and
 *   multicast: all came back on 6.49.23, enabled).
 * - The download isn't a file: `/file print` and SFTP don't list it. On
 *   devices whose root is a RAM disk it's held in RAM until the reboot.
 * - `/system package update cancel` removes a finished download (the spare:
 *   status cleared, RAM freed, still on the old version after a reboot).
 *
 * `/system package update print` after a download (NN730, 2026-12-01):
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

/** The channels the tools set: never "upgrade" (v6 → v7), "testing" or "development". */
export const CHANNELS = ["long-term", "stable"] as const;
export type Channel = (typeof CHANNELS)[number];

export type UpdateState =
  /** Nothing downloaded. `latest` is set once a check for updates found one. */
  | { kind: "clear"; channel: string; latest: string | null; status: string }
  /** Something is downloaded (or downloading) and would install on the next reboot. */
  | { kind: "pending"; channel: string; latest: string | null; status: string }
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
  const common = { channel: fields.channel, latest: fields["latest-version"] ?? null, status };
  return PENDING_STATUS.test(status)
    ? { kind: "pending", ...common }
    : { kind: "clear", ...common };
}

/** "7.24.7 (long-term)" → "7.24.7". */
export const bareVersion = (version: string) => version.trim().split(/\s+/)[0];

/**
 * Whether `release` is one to upgrade a device on `installed` to: a patched
 * release (versions.json), newer than what's installed, on the same major
 * version (no v6 → v7), and not a testing release. Null when it is; otherwise why not.
 */
export function releaseProblem(
  release: string | null,
  installed: string,
  policy: VersionPolicy,
): string | null {
  const latest = parseRosVersion(release ?? undefined);
  const now = parseRosVersion(installed);
  if (!latest || !now) return "a version we can't read";
  if (latest.prerelease) return "a testing release";
  if (latest.major !== now.major) return `a jump from v${now.major} to v${latest.major}`;
  if (compareVersions(latest, now) <= 0) return `not newer than ${bareVersion(installed)}`;
  if (upgradeNeed(release ?? "", policy) !== "fixed") return "not a patched release";
  return null;
}

export type UpdateDecision =
  /** Nothing downloaded, or the state couldn't be read (see updateStateProblem). */
  | { kind: "none" }
  /** A patched release is downloaded: reboot into it, and expect `version` after. */
  | { kind: "use"; version: string; note: string }
  /**
   * A patched release, but downloaded from another channel than ours (someone else's download):
   * never rebooted into. The stager's --download cancels it and downloads from `channel`.
   */
  | { kind: "other-channel"; version: string; from: string; note: string }
  /** Something else is waiting to install: leave the device alone. */
  | { kind: "skip"; note: string };

/**
 * What to do about the updater's state on a device running `installed` (which needs the
 * upgrade), when the fleet upgrade downloads from `channel`.
 */
export function judgeUpdate(
  state: UpdateState,
  installed: string,
  policy: VersionPolicy,
  channel: Channel,
): UpdateDecision {
  if (state.kind !== "pending") return { kind: "none" };
  const what = state.latest ?? "a release";
  const skip = (why: string): UpdateDecision => ({
    kind: "skip",
    note: `RouterOS's updater has ${what} pending (status: "${state.status}"), ${why}; it would install on the next reboot, so this device is left alone (pnpm stage:fleet-upgrade --cancel removes it)`,
  });
  if (!DOWNLOADED.test(state.status)) return skip("not finished downloading");
  const problem = releaseProblem(state.latest, installed, policy);
  if (problem) return skip(problem);
  const version = bareVersion(state.latest as string);
  if (state.channel !== channel) {
    return {
      kind: "other-channel",
      version,
      from: state.channel,
      note: `/system package update has ${version} downloaded from the ${state.channel} channel, not ${channel}; pnpm stage:fleet-upgrade --download replaces it`,
    };
  }
  return {
    kind: "use",
    version,
    note: `staged: /system package update has ${version} downloaded; rebooting installs it`,
  };
}

/** A problem only when we can't tell; a pending download is used or skipped, not a problem. */
export function updateStateProblem(state: UpdateState): string | null {
  if (state.kind !== "unknown") return null;
  return `couldn't read /system package update, so can't rule out a downloaded update waiting to install: ${state.output || "(no output)"}`;
}

/**
 * How much a download takes, before it's made (the updater doesn't say): the
 * main package for the device's major version and architecture (sizes of
 * MikroTik's 6.49.23 and 7.24.7 packages, rounded up) plus its extra packages.
 * Only for deciding whether to start; the real use is measured afterwards.
 */
export function estimateDownloadBytes(major: number, arch: string, extras: string[]): number {
  const MAIN_MIB: Record<string, number> = {
    mipsbe: 12,
    mmips: 11,
    smips: 11,
    arm: major >= 7 ? 12 : 13,
    arm64: major >= 7 ? 14 : 12,
    tile: 17,
    x86: 17,
    ppc: 13,
  };
  const extraMib = extras.reduce((sum, name) => sum + (/^wifi-qcom/.test(name) ? 12 : 3), 0);
  return ((MAIN_MIB[arch] ?? 17) + extraMib) * 1024 * 1024;
}
