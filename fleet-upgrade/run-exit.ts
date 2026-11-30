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
