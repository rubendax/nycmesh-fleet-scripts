import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inspect, report } from "./report.ts";

it.each([
  ["6.49.23 (stable)", "", "6-long-term"],
  ["7.24.7 (long-term)", "", "7-stable"],
  ["7.25.3", "/system package update\nset channel=long-term", "7-long-term"],
  ["7.25.3", "", "7-stable"],
  ["7.24.7 (long-term)", "/system package update set channel=stable", "7-stable"],
  ["7.26rc2", '/system package update\nset channel="development"', "7-development"],
  ["7.26rc2", "", "7-stable"],
  ["7.25junk", "", null],
])("assigns %s with %s", (version, config, channel) => {
  expect(inspect(`#                   version: ${version}\n${config}`)?.channel).toBe(channel);
});

let dir: string;
const feeds = {
  "NEWEST6.long-term": "6.49.24",
  "NEWESTa7.long-term": "7.24.8",
  "NEWESTa7.stable": "7.25.3",
  "NEWESTa7.development": "7.26rc10",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "upgrade-report-"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const feed = new URL(url).pathname.split("/").pop() as keyof typeof feeds;
      return new Response(`${feeds[feed]} 1796722198\n`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it("fetches each channel once, lists exceptions and counts current backups", async () => {
  for (const version of ["7.26alpha1", "7.26beta5", "7.26rc2", "7.26rc10", "7.26"]) {
    writeFileSync(
      join(dir, version),
      `# version: ${version}\n/system package update\nset channel=development`,
    );
  }
  writeFileSync(
    join(dir, "unknown"),
    "# version: 7.25\n/system package update set channel=testing",
  );
  writeFileSync(join(dir, "old"), "# version: 6.49.9 (stable)");
  const output = await report(dir);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(output).toMatch(/7-development\s+7\.26rc10\s+1\s+3\s+1/);
  expect(output).toMatch(/old.*6\.49\.24.*behind/);
  expect(output).toMatch(/7\.26\s+7\.26\s+7-development.*ahead/);
  expect(output).toMatch(/unknown.*review/);
  expect(output).toMatch(/Backups: 7 {2}Review: 1$/);
});

it("rejects an unrelated directory before contacting MikroTik", async () => {
  writeFileSync(join(dir, "README"), "RouterOS 7.25.3");
  await expect(report(dir)).rejects.toThrow("No RouterOS backups");
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["0.00", "7.25.3", "6.49.24rc1", "6.49.24 junk"])(
  "rejects invalid v6 feed %s",
  async (body) => {
    writeFileSync(join(dir, "router"), "# version: 6.49.23");
    vi.mocked(fetch).mockResolvedValueOnce(new Response(body));
    await expect(report(dir)).rejects.toThrow(/6-long-term.*invalid release/);
  },
);
