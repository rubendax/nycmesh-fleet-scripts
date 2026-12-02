import { describe, expect, it } from "vitest";

import {
  estimateDownloadBytes,
  judgeUpdate,
  parseUpdateState,
  releaseProblem,
  updateStateProblem,
} from "./pending-update.ts";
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
    expect(parseUpdateState(raw)).toEqual({
      kind: "clear",
      channel: "stable",
      latest: null,
      status: "",
    });
    expect(updateStateProblem(parseUpdateState(raw))).toBeNull();
  });

  it("is clear when a newer release is only available, not downloaded", () => {
    const raw = `channel: long-term
installed-version: 6.49.23
latest-version: 6.49.24
status: New version is available
`;
    // What a check for updates leaves: the release on offer, before downloading it.
    expect(parseUpdateState(raw)).toEqual({
      kind: "clear",
      channel: "long-term",
      latest: "6.49.24",
      status: "New version is available",
    });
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
      channel: "long-term",
      latest: "7.24.6",
      status: "Downloaded, please reboot router to upgrade it",
    });
    expect(updateStateProblem(state)).toBeNull();
    // 7.24.6 is patched (7.24 is fixed from 7.24.3), though not our 7.24.7 target: use it.
    expect(judgeUpdate(state, "7.23.5 (long-term)", TEST_VERSIONS, "long-term")).toMatchObject({
      kind: "use",
      version: "7.24.6",
    });
  });

  it("can't tell from an error or empty output", () => {
    expect(parseUpdateState("bad command name update (line 1 column 17)\n").kind).toBe("unknown");
    expect(parseUpdateState("").kind).toBe("unknown");
    expect(updateStateProblem(parseUpdateState(""))).toMatch(/couldn't read/);
    expect(judgeUpdate(parseUpdateState(""), "7.20.7", TEST_VERSIONS, "long-term")).toEqual({
      kind: "none",
    });
  });
});

describe("judgeUpdate", () => {
  const judge = (state: ReturnType<typeof parseUpdateState>, installed: string) =>
    judgeUpdate(state, installed, TEST_VERSIONS, "long-term");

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

  it("won't use a patched download from another channel than ours", () => {
    const stable = parseUpdateState(
      "channel: stable\nlatest-version: 7.25.2\nstatus: Downloaded, please reboot router to upgrade it\n",
    );
    expect(judge(stable, "7.20.7")).toMatchObject({
      kind: "other-channel",
      version: "7.25.2",
      from: "stable",
    });
    expect(judgeUpdate(stable, "7.20.7", TEST_VERSIONS, "stable")).toMatchObject({ kind: "use" });
  });

  it("has nothing to say when nothing is pending", () => {
    expect(
      judge(parseUpdateState("channel: stable\ninstalled-version: 7.20.7\n"), "7.20.7"),
    ).toEqual({ kind: "none" });
  });
});

describe("releaseProblem", () => {
  it("accepts patched releases newer than installed, on the same major version", () => {
    expect(releaseProblem("6.49.23", "6.49.18 (long-term)", TEST_VERSIONS)).toBeNull();
    expect(releaseProblem("7.24.7", "7.20.7", TEST_VERSIONS)).toBeNull();
    expect(releaseProblem("7.24.6", "7.23rc3 (testing)", TEST_VERSIONS)).toBeNull();
  });

  it("says why anything else isn't", () => {
    expect(releaseProblem("6.49.22", "6.49.18", TEST_VERSIONS)).toBe("not a patched release");
    expect(releaseProblem("7.24.7", "6.49.18", TEST_VERSIONS)).toBe("a jump from v6 to v7");
    expect(releaseProblem("7.24.7", "7.26beta5", TEST_VERSIONS)).toBe("not newer than 7.26beta5");
    expect(releaseProblem("7.25rc1", "7.20.7", TEST_VERSIONS)).toBe("a testing release");
    expect(releaseProblem(null, "7.20.7", TEST_VERSIONS)).toBe("a version we can't read");
  });
});

describe("estimateDownloadBytes", () => {
  it("counts the main package for the architecture plus the extra packages", () => {
    const MiB = 1024 * 1024;
    expect(estimateDownloadBytes(6, "mipsbe", [])).toBe(12 * MiB);
    expect(estimateDownloadBytes(6, "mipsbe", ["gps", "tr069-client"])).toBe(18 * MiB);
    expect(estimateDownloadBytes(7, "arm", ["wifi-qcom"])).toBe(24 * MiB);
    expect(estimateDownloadBytes(7, "sparc", [])).toBe(17 * MiB);
  });
});
