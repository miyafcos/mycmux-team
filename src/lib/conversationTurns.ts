export interface TurnItem { id: string; kind: "user" | "agent" | "other"; at: number | null; turnEnd?: boolean }

export interface TurnFold {
  /** The reply the fold line sits above. */
  head: string;
  /** Replies written on the way to it, oldest first. Empty when there was none. */
  folded: string[];
  /** From the person's message to the end of the reply. Null when it cannot be known. */
  durationMs: number | null;
  /** The start of this turn is not loaded, so neither the count nor the time is final. */
  partial: boolean;
}

/** One message of the person and what the AI wrote until the next one. */
interface Exchange { asked: TurnItem | null; replies: TurnItem[] }

function exchanges(items: readonly TurnItem[]): Exchange[] {
  const out: Exchange[] = [];
  let current: Exchange = { asked: null, replies: [] };
  for (const item of items) {
    if (item.kind === "agent") current.replies.push(item);
    if (item.kind !== "user") continue;
    if (current.replies.length) {
      out.push(current);
      current = { asked: item, replies: [] };
    } else current.asked = item;
  }
  // A message still waiting for its reply counts too: it closes the exchange before it.
  if (current.asked || current.replies.length) out.push(current);
  return out;
}

/** Cuts after every reply that handed back to the person; the rest is the unfinished tail. */
function segments(replies: TurnItem[]): TurnItem[][] {
  const out: TurnItem[][] = [];
  let start = 0;
  replies.forEach((reply, index) => {
    if (reply.turnEnd !== true && index < replies.length - 1) return;
    out.push(replies.slice(start, index + 1));
    start = index + 1;
  });
  return out;
}

function elapsed(from: number | null | undefined, to: number | null): number | null {
  return from == null || to === null || to < from ? null : to - from;
}

export function foldConversationTurns(items: readonly TurnItem[], options: { startLoaded: boolean; active: boolean }): TurnFold[] {
  const all = exchanges(items);
  return all.flatMap((exchange, turn) => {
    const marked = exchange.replies.some(reply => reply.turnEnd !== undefined);
    const cut = turn === 0 && !options.startLoaded && !exchange.asked;
    return segments(exchange.replies).flatMap((segment, index): TurnFold[] => {
      const head = segment[segment.length - 1];
      // The AI is still on it: everything stays in view.
      if (head.turnEnd !== true && options.active && turn === all.length - 1) return [];
      return [{
        head: head.id,
        // Without any mark in the exchange nothing tells the replies apart, so the last one stands for the end.
        folded: segment.slice(0, -1).filter(reply => !marked || reply.turnEnd === false).map(reply => reply.id),
        // Later segments follow a background notice, so their time would include the wait for it.
        durationMs: index === 0 && !cut ? elapsed(exchange.asked?.at, head.at) : null,
        partial: index === 0 && cut,
      }];
    });
  });
}
