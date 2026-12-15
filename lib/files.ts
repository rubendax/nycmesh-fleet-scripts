import { renameSync, writeFileSync } from "node:fs";

/** Write via a temp file and rename, so readers never see a half-written file. */
export function writeFileAtomic(filePath: string, contents: string | Uint8Array): void {
  const tempPath = `${filePath}.tmp`;
  writeFileSync(tempPath, contents);
  renameSync(tempPath, filePath);
}

/** Local time as YYYYMMDD-HHMMSS, the stamp in result file and directory names. */
export function formatStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
