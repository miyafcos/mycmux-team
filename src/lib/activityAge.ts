/** A terminal without an observation reports timestamp 0. A real
 * observation in the current minute, however, has a valid age of 0. */
export function activityAgeMs(at: number | null | undefined, now: number): number | null {
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? Math.max(0, now - at) : null;
}

export function activityAgeMinutes(at: number | null | undefined, now: number): number | null {
  const age = activityAgeMs(at, now);
  return age === null ? null : Math.floor(age / 60_000);
}
