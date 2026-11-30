/**
 * How old the survey or plan a tool starts from is.
 *
 * Run files carry a local-time YYYYMMDD-HHMMSS stamp in their path (data/<stamp>/
 * for a survey, data/<stamp>/upgrade-plan-<stamp>.json for a plan), which is when
 * the run was made, not when it was copied. Anything without a stamp falls back
 * to the file's modification time.
 */

import { statSync } from "node:fs";

/** Warn past this many days: a week of fleet changes is enough for a plan to drift. */
export const STALE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const STAMP = /(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/g;

/** When the run that wrote `file` was made: from its path stamp, else its mtime. */
export function dataDate(file: string): Date {
  const last = [...file.matchAll(STAMP)].at(-1);
  if (last) {
    const [, year, month, day, hour, minute, second] = last;
    const date = new Date(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    );
    if (!Number.isNaN(date.getTime())) return date;
  }
  return statSync(file).mtime;
}

/** Whole days since the run was made; fractional (may be negative) for tests and odd clocks. */
export function dataAgeDays(file: string, now: Date = new Date()): number {
  return (now.getTime() - dataDate(file).getTime()) / DAY_MS;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** The run's date, local time: 2026-11-30. */
export function formatDataDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * A warning line if the run that wrote `file` is older than `days`, else null.
 * `what` names it ("the survey", "the plan") and `advice` says how to refresh it.
 */
export function staleWarning(
  what: string,
  file: string,
  advice: string,
  now: Date = new Date(),
  days: number = STALE_DAYS,
): string | null {
  const age = dataAgeDays(file, now);
  if (age < days) return null;
  return (
    `WARNING: ${what} (${file}) is ${Math.floor(age)} days old, made ${formatDataDay(dataDate(file))}: ` +
    `${advice} if the fleet has changed since.`
  );
}

/** Prints staleWarning() if there is one, and says whether it did. */
export function warnIfStale(
  what: string,
  file: string,
  advice: string,
  now: Date = new Date(),
  days: number = STALE_DAYS,
): boolean {
  const warning = staleWarning(what, file, advice, now, days);
  if (warning) console.warn(warning);
  return warning !== null;
}
