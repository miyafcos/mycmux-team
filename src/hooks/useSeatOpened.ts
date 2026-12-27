import { useEffect } from "react";
import { markSeatsOpened } from "../lib/ipc";
import { isUserPresent } from "../lib/userPresence";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";

const LOOK_EVERY_MS = 250;
/** Passing by a tab does not count as reading it. */
const SHOWN_MS = 1_000;

/**
 * Tells the backend that the user has had a finished reply in front of them. `shown`
 * says whether the conversation is on this screen, `isReadable` whether its text is
 * there yet. A reply that ends while nobody is at the PC stays unread, although it is
 * on the screen.
 */
export function useSeatOpened(
  sessionId: string, shown: boolean, isReadable?: () => boolean, agentSessionId?: string | null,
): void {
  // A newer reply, or another conversation in the same tab, has to be seen for itself.
  const endedAt = useSessionAttentionStore((state) => {
    const seat = state.seatBySession[sessionId];
    return seat?.unread ? seat.turn_ended_at : null;
  });
  const attentionId = useSessionAttentionStore((state) => state.attentionBySession[sessionId]?.attentionId ?? null);
  // Background work can outlive a reply without a notification identifying its conversation.
  const conversation = attentionId === null ? agentSessionId : undefined;
  useEffect(() => {
    if (!shown || endedAt === null) return;
    let shownAt: number | null = null;
    const reset = () => { shownAt = null; };
    const check = () => {
      if (document.visibilityState !== "visible" || !isUserPresent() || (isReadable && !isReadable())) {
        reset();
        return;
      }
      const now = performance.now();
      shownAt ??= now;
      if (now - shownAt < SHOWN_MS) return;
      // Asked again after another second if this did not arrive.
      shownAt = now;
      const reply = {
        turn_ended_at: endedAt, attention_id: attentionId,
        ...(conversation && { agent_session_id: conversation }),
      };
      void (async () => markSeatsOpened([sessionId], [reply]))().catch((error: unknown) => {
        console.warn("[mycmux] could not record that a conversation was opened:", error);
      });
    };
    check();
    const timer = window.setInterval(check, LOOK_EVERY_MS);
    document.addEventListener("visibilitychange", reset);
    window.addEventListener("blur", reset);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", reset);
      window.removeEventListener("blur", reset);
    };
  }, [sessionId, shown, endedAt, attentionId, conversation, isReadable]);
}
