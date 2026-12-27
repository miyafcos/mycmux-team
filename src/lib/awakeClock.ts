import { getAwakeMs } from "./ipc";

// The two clocks of the window run past the awake clock by more than this only across a sleep.
const SLEEP_GAP_MS = 30_000;

let last: { at: number; wall: number; page: number } | undefined;
let sleeps = 0;

/**
 * The backend's awake clock, and how many sleeps of the PC were noticed so far. What was
 * judged before the latest sleep is old. A clock set forward counts as one too, which only
 * means reading once more.
 */
export async function readAwake(): Promise<{ at: number; sleeps: number }> {
  const at = await getAwakeMs();
  const wall = Date.now();
  const page = performance.now();
  if (last && Math.max(wall - last.wall, page - last.page) - (at - last.at) > SLEEP_GAP_MS) sleeps += 1;
  last = { at, wall, page };
  return { at, sleeps };
}
