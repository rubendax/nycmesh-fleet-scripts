/**
 * RouterOS's own updater (`/system package update`) can have a release
 * downloaded and waiting, which RouterOS then installs on the next reboot
 * instead of (or on top of) the package we staged. Those downloads don't show
 * up in the root file listing over SFTP, so the `.npk` check misses them
 * (NN4462, Dec 2026: we staged 7.24.7, it came back on 7.25.1). Such a
 * download can't be reliably unstaged, so the tools skip the device instead
 * of failing it.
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

export type UpdateState =
  | { kind: "clear" }
  /** Something is downloaded (or downloading) and would install on the next reboot. */
  | { kind: "pending"; latest: string | null; status: string }
  /** The print didn't look like one: we can't tell. */
  | { kind: "unknown"; output: string };

/** Downloaded, Downloading…, "please reboot router to upgrade it". */
const PENDING_STATUS = /download|reboot/i;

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

/**
 * Why a device with a pending download is left alone, or null if nothing is waiting.
 * There's no reliable way to take such a download back, so it isn't something
 * to fix: the device is skipped, and installs that release on its next reboot.
 */
export function pendingUpdateNote(state: UpdateState): string | null {
  if (state.kind !== "pending") return null;
  return `RouterOS's updater has ${state.latest ?? "a release"} downloaded (status: "${state.status}"); it installs on the next reboot and can't be unstaged, so this device is left alone`;
}

/** A problem only when we can't tell; a pending download is a skip, not a problem. */
export function updateStateProblem(state: UpdateState): string | null {
  if (state.kind !== "unknown") return null;
  return `couldn't read /system package update, so can't rule out a downloaded update waiting to install: ${state.output || "(no output)"}`;
}
