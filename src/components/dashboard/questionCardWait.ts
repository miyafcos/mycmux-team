import { useEffect, useState } from "react";

/** A question on the screen becomes a card within this time. Until then nothing else stands in for it. */
export const QUESTION_CARD_WAIT_MS = 1_500;

/** Whether `on` has been true for that long without a break. */
export function useHeldFor(on: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!on) return setHeld(false);
    const timer = window.setTimeout(() => setHeld(true), ms);
    return () => window.clearTimeout(timer);
  }, [on, ms]);
  return on && held;
}
