import path from "node:path";
import { fileURLToPath } from "node:url";

// Where every tool keeps its results (survey runs, plans, staging and upgrade
// logs, exports). Git-ignored: the files list devices and configs.

/** The repo root (this file is in lib/). */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** FLEET_DATA_DIR if set, else data/ in the repo. */
export function resolveFleetDataDir(
  env: Record<string, string | undefined> = process.env,
  root: string = REPO_ROOT,
): string {
  return env.FLEET_DATA_DIR ? path.resolve(env.FLEET_DATA_DIR) : path.join(root, "data");
}

export const FLEET_DATA_DIR = resolveFleetDataDir();
