import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface Recording {
  columns: number;
  steps: RecordedStep[];
}

/** What one press did in the recording; the first screen has none. */
export interface RecordedStep {
  send?: { text?: string; key?: string };
  rows: string[];
}

/** Claude Code 2.1.358, recorded step by step in a terminal of `columns`. */
export const askDialogs = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../fixtures/askDialogScreens.json"), "utf8"),
) as Record<string, Recording>;

export const rowsOf = (scene: string, step = 0) => askDialogs[scene].steps[step].rows;

/** The same recording with something else typed in it. */
export const retyped = (scene: string, from: string, to: string): Recording => JSON.parse(
  JSON.stringify(askDialogs[scene]).replaceAll(from, to),
);

const PASTE = /\x1b\[20[01]~/g;

/** Plays a recording back. A press gets to the next screen only when it is the one that was made there. */
export function playback(scene: string | Recording, from = 0) {
  const { steps } = typeof scene === "string" ? askDialogs[scene] : scene;
  const sent: Record<string, unknown>[] = [];
  let at = from;
  return {
    /** Everything that was sent, with what the recording did not take. */
    sent,
    /** How much of it the terminal took. */
    taken: () => at - from,
    rows: () => steps[at].rows,
    at: () => at,
    /** The presses made after the first screen. */
    presses: () => steps.slice(from + 1).map((step) => step.send),
    send: async (args: Record<string, unknown>) => {
      const press = args.key ? { key: String(args.key) } : { text: String(args.text).replace(PASTE, "") };
      sent.push(args);
      if (JSON.stringify(press) !== JSON.stringify(steps[at + 1]?.send)) {
        throw new Error(`${JSON.stringify(press)} instead of ${JSON.stringify(steps[at + 1]?.send)}`);
      }
      at += 1;
      return { unverified: true };
    },
  };
}

export const pressesOf = (sent: readonly Record<string, unknown>[]) => sent.map((args) => (
  args.key ? { key: args.key } : { text: String(args.text).replace(PASTE, "") }
));
