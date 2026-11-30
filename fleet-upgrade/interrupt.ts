/**
 * Ctrl-C for the long-running fleet-upgrade tools: the first press asks the
 * tool to stop gracefully, a second press quits at once.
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
