import { describe, expect, it } from "vitest";

import { judgeUpdate, parseUpdateState, updateStateProblem } from "./pending-update.ts";
import { TEST_VERSIONS } from "./test-versions.ts";

const downloaded = (latest: string) =>
  parseUpdateState(
    `channel: long-term\nlatest-version: ${latest}\nstatus: Downloaded, please reboot router to upgrade it\n`,
  );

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
    expect(updateStateProblem(state)).toBeNull();
    // 7.24.6 is patched (7.24 is fixed from 7.24.3), though not our 7.24.7 target: use it.
    expect(judgeUpdate(state, "7.23.5 (long-term)", TEST_VERSIONS)).toMatchObject({
      kind: "use",
      version: "7.24.6",
    });
  });

  it("can't tell from an error or empty output", () => {
    expect(parseUpdateState("bad command name update (line 1 column 17)\n").kind).toBe("unknown");
    expect(parseUpdateState("").kind).toBe("unknown");
    expect(updateStateProblem(parseUpdateState(""))).toMatch(/couldn't read/);
    expect(judgeUpdate(parseUpdateState(""), "7.20.7", TEST_VERSIONS)).toEqual({ kind: "none" });
  });
});

describe("judgeUpdate", () => {
  const judge = (state: ReturnType<typeof parseUpdateState>, installed: string) =>
    judgeUpdate(state, installed, TEST_VERSIONS);

  it("uses any finished download of a patched release, newer, on the same major version", () => {
    expect(judge(downloaded("7.24.7"), "7.20.7 (long-term)")).toMatchObject({
      kind: "use",
      version: "7.24.7",
    });
    expect(judge(downloaded("7.25.1"), "7.20.7 (long-term)")).toMatchObject({
      kind: "use",
      version: "7.25.1",
    });
    expect(judge(downloaded("7.23.8"), "7.20.7")).toMatchObject({ kind: "use", version: "7.23.8" });
    expect(judge(downloaded("6.49.24"), "6.49.18 (long-term)")).toMatchObject({
      kind: "use",
      version: "6.49.24",
    });
    expect(judge(downloaded("6.49.23"), "6.49.18")).toMatchObject({ kind: "use" });
  });

  it("leaves the device alone for anything else", () => {
    const note = (state: ReturnType<typeof parseUpdateState>, installed: string) => {
      const decision = judge(state, installed);
      expect(decision.kind).toBe("skip");
      return decision.kind === "skip" ? decision.note : "";
    };
    // Still vulnerable: 7.24 is fixed from 7.24.3, v6 from 6.49.23.
    expect(note(downloaded("7.24.2"), "7.20.7")).toMatch(
      /7\.24\.2 pending .*not a patched release/,
    );
    expect(note(downloaded("6.49.22"), "6.49.18")).toMatch(/not a patched release/);
    // No v6 → v7 jump through the updater (the "upgrade" channel).
    expect(note(downloaded("7.25.1"), "6.49.18")).toMatch(/a jump from v6 to v7/);
    // Never older or the same.
    expect(note(downloaded("7.23.8"), "7.24.2")).toMatch(/not newer than 7\.24\.2/);
    expect(note(downloaded("7.25beta2"), "7.20.7")).toMatch(/a testing release/);
    expect(note(downloaded("7.25rc1"), "7.20.7")).toMatch(/a testing release/);
    // Still downloading, even our own target.
    const downloading = parseUpdateState(
      "channel: long-term\nlatest-version: 7.24.7\nstatus: Downloading 7.24.7 (37%)\n",
    );
    expect(downloading.kind).toBe("pending");
    expect(note(downloading, "7.20.7")).toMatch(/not finished downloading.*left alone/);
    // No version given.
    const unnamed = parseUpdateState("channel: stable\nstatus: Downloaded, please reboot router\n");
    expect(note(unnamed, "7.20.7")).toMatch(/a release pending .*a version we can't read/);
  });

  it("has nothing to say when nothing is pending", () => {
    expect(
      judge(parseUpdateState("channel: stable\ninstalled-version: 7.20.7\n"), "7.20.7"),
    ).toEqual({ kind: "none" });
  });
});
