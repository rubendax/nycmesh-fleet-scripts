import { describe, expect, it } from "vitest";

import { parseUpdateState, pendingUpdateNote, updateStateProblem } from "./pending-update.ts";

describe("parseUpdateState", () => {
  it("is clear with nothing downloaded (RouterOS 7, as printed by NN4462)", () => {
    const raw = `            channel: stable
               mode: https
  check-certificate: yes
         ip-version: auto
  installed-version: 7.25.1
`;
    expect(parseUpdateState(raw)).toEqual({ kind: "clear" });
    expect(updateStateProblem(parseUpdateState(raw))).toBeNull();
  });

  it("is clear when a newer release is only available, not downloaded", () => {
    const raw = `channel: long-term
installed-version: 6.49.23
latest-version: 6.49.24
status: New version is available
`;
    expect(parseUpdateState(raw)).toEqual({ kind: "clear" });
  });

  it("finds a downloaded release waiting for the reboot (real output, NN730, 2026-12-01)", () => {
    // After `/system package update download`. `/file print` showed only skins and
    // auto-before-reset.backup: the download isn't a file we could see or delete.
    const raw = `            channel: long-term
               mode: https
  check-certificate: yes
         ip-version: auto
  installed-version: 7.23.5
     latest-version: 7.24.6
             status: Downloaded, please reboot router to upgrade it
`;
    const state = parseUpdateState(raw);
    expect(state).toEqual({
      kind: "pending",
      latest: "7.24.6",
      status: "Downloaded, please reboot router to upgrade it",
    });
    expect(pendingUpdateNote(state)).toMatch(/7\.24\.6 downloaded .*installs on the next reboot/);
    expect(updateStateProblem(state)).toBeNull();
  });

  it("counts a download in progress as pending", () => {
    const raw = "channel: stable\ninstalled-version: 7.20.7\nstatus: Downloading 7.25.1 (37%)\n";
    expect(parseUpdateState(raw).kind).toBe("pending");
  });

  it("can't tell from an error or empty output", () => {
    expect(parseUpdateState("bad command name update (line 1 column 17)\n").kind).toBe("unknown");
    expect(parseUpdateState("").kind).toBe("unknown");
    expect(updateStateProblem(parseUpdateState(""))).toMatch(/couldn't read/);
  });
});
