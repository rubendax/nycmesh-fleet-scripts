/**
 * What every long-running fleet tool shares at the command line: Ctrl-C
 * handling, and how a run that changes devices ends (exit code and summary).
 */

import { HostKeyError } from "./known-hosts.ts";

// ── Ctrl-C ────────────────────────────────────────────────────────────────

/**
 * Ctrl-C for the long-running tools: the first press asks the tool to stop
 * gracefully, a second press quits at once.
 *
 * Run through `pnpm`, one Ctrl-C arrives twice: the terminal sends SIGINT to
 * the whole foreground process group (pnpm and node), and pnpm forwards its
 * own to the script, within the same millisecond. Counted naively, that's
 * "pressed twice" and the tool quits immediately (exit 130) instead of
 * stopping gracefully. So a second SIGINT within `duplicateMs` of the first
 * is the same press.
 */

export type Press = "stop" | "duplicate" | "quit";

/** Classifies each SIGINT. Pure, for testing. */
export function interruptTracker(duplicateMs = 1500, now: () => number = Date.now) {
  let first: number | null = null;
  return {
    press(): Press {
      const t = now();
      if (first === null) {
        first = t;
        return "stop";
      }
      return t - first < duplicateMs ? "duplicate" : "quit";
    },
    stopping: () => first !== null,
  };
}

/**
 * Installs the SIGINT handler. Returns `shouldStop` for the tool to check
 * between steps. `onQuit` runs before exiting on a real second press.
 */
export function onCtrlC(messages: { stop: string; quit?: string }): () => boolean {
  const tracker = interruptTracker();
  process.on("SIGINT", () => {
    const press = tracker.press();
    if (press === "stop") console.error(`\n${messages.stop}`);
    else if (press === "quit") {
      if (messages.quit) console.error(`\n${messages.quit}`);
      process.exit(130);
    }
  });
  return tracker.stopping;
}

// ── Exit code ─────────────────────────────────────────────────────────────

/**
 * How the fleet fix tools (fix:graphing, fix:bridge-filters, fix:meshaddr-accept)
 * end a run: the exit code, and one plain line saying why.
 *
 * Exit code 3 only when something needs a look after this run: a change that
 * was undone ("reverted"), or an "error" on a device that answered (a command
 * failed, or a change didn't read back as expected). Devices that couldn't be
 * reached at all ("unreachable": stale addresses, offline nodes) and ones the
 * tool deliberately leaves alone ("needs-a-person": known unusual configs) are
 * listed in the closing line and results.csv, but don't fail the run, so a
 * fleet-wide run where every reachable device went fine exits 0.
 */

export interface RunCounts {
  reverted?: number;
  error: number;
  unreachable: number;
  needsAPerson: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function runExit(counts: RunCounts, resultsCsv: string): { code: 0 | 3; line: string } {
  const problems = [
    counts.reverted ? plural(counts.reverted, "reverted", "reverted") : "",
    counts.error ? plural(counts.error, "error") : "",
  ].filter(Boolean);
  const notes = [
    counts.unreachable ? `${counts.unreachable} unreachable` : "",
    counts.needsAPerson ? `${counts.needsAPerson} left for a person` : "",
  ].filter(Boolean);
  const also = notes.length > 0 ? ` Not touched: ${notes.join(", ")}.` : "";
  return problems.length > 0
    ? {
        code: 3,
        line: `Exit code 3: ${problems.join(", ")} need a look; see ${resultsCsv}.${also}`,
      }
    : { code: 0, line: `Every device that answered is done.${also}` };
}

/**
 * What a failure becomes: "unreachable" if the device never answered, else
 * "error". A host key that changed is an "error" too, though nothing logged
 * in: something else may be answering at that address, so a person looks (and
 * a run with --apply stops). A key never recorded stays "unreachable".
 */
export const failureOutcome = (connected: boolean, error?: unknown) =>
  connected || (error instanceof HostKeyError && error.kind === "changed")
    ? "error"
    : "unreachable";

// ── Stopping at the first failure ─────────────────────────────────────────

/**
 * With --apply, the fix tools start no more devices after the first change
 * that was undone ("reverted") or went wrong on a device that answered
 * ("error"): the same change will likely go wrong the same way on the next
 * device, so a person looks first. Devices already in progress finish.
 * Unreachable devices and ones left for a person don't stop a run.
 * --keep-going turns this off.
 */
export const stopsTheRun = (outcome: string) => outcome === "reverted" || outcome === "error";

export function haltedLine(
  first: { nn: number | null; host: string; outcome: string; detail: string },
  notStarted: number,
): string {
  return [
    `STOPPED after the first failure: ${first.outcome} on NN ${first.nn ?? "?"} ${first.host}: ${first.detail}`,
    `${notStarted} device${notStarted === 1 ? "" : "s"} not started. Look at it, then run the same command again`,
    "(devices already done are left alone), or add --keep-going to carry on past failures.",
  ].join("\n");
}

export interface DeviceRunOptions {
  /** Devices at a time. */
  workers: number;
  /** Start no more devices after the first stopsTheRun outcome (--apply without --keep-going). */
  haltOnFailure: boolean;
  /** Ctrl-C: start no more devices. */
  stopping: () => boolean;
}

/**
 * Runs task on each item, `workers` at a time, in order, until done, Ctrl-C,
 * or (with haltOnFailure) the first reverted / error outcome. Devices already
 * in progress always finish. onResult sees each result as it comes in.
 */
export async function runDevices<T, R extends { outcome: string }>(
  items: T[],
  options: DeviceRunOptions,
  task: (item: T) => Promise<R>,
  onResult?: (result: R) => void,
): Promise<{ results: R[]; notStarted: number; firstFailure: R | null }> {
  const results: R[] = [];
  let next = 0;
  let firstFailure: R | null = null;
  const more = () =>
    next < items.length && !options.stopping() && !(options.haltOnFailure && firstFailure);
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, options.workers), items.length) }, async () => {
      while (more()) {
        const result = await task(items[next++]);
        results.push(result);
        if (!firstFailure && stopsTheRun(result.outcome)) firstFailure = result;
        onResult?.(result);
      }
    }),
  );
  return { results, notStarted: items.length - next, firstFailure };
}
