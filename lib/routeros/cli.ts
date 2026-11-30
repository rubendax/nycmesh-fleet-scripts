/**
 * What every long-running fleet tool shares at the command line: Ctrl-C
 * handling, and how a run that changes devices ends (exit code and summary).
 */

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

/** What a failure becomes: "unreachable" if the device never answered, else "error". */
export const failureOutcome = (connected: boolean) => (connected ? "error" : "unreachable");
