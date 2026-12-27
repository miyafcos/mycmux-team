import { useCallback, useMemo, useState } from "react";
import type { ArchiveItem } from "../../lib/livebrief";
import { finishedReplies, type FinishedReply } from "./conversationRows";

const NOTHING: ReadonlySet<string> = new Set();
const NO_REPLIES: ReadonlyMap<string, FinishedReply> = new Map();

export interface ConversationRows {
  /** Without the progress reports that are folded away. */
  rows: readonly ArchiveItem[];
  replies: ReadonlyMap<string, FinishedReply>;
  /** Files follow the last block of a reply. */
  endings: ReadonlyMap<string, FinishedReply>;
  /** The finished reply whose line is drawn above this row. */
  lines: ReadonlyMap<string, FinishedReply>;
  /** Progress reports of an opened reply. */
  steps: ReadonlySet<string>;
  /** The row that carries the reply's line once it is switched, and whether it will be open. */
  toggle: (head: string) => { row: string; open: boolean } | null;
  /** Opens the reply that hides this row. False when nothing hides it. */
  reveal: (id: string) => boolean;
}

/** Folds the reports an AI writes on the way to each reply, unless the reader has them on screen. */
export function useConversationRows(items: readonly ArchiveItem[], { enabled, startLoaded, active, following }: {
  enabled: boolean; startLoaded: boolean; active: boolean; following: boolean;
}): ConversationRows {
  const replies = useMemo(() => enabled ? finishedReplies(items, { startLoaded, active }) : NO_REPLIES,
    [enabled, items, startLoaded, active]);
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
  // Finishing a reply must not pull its reports from under someone who scrolled up to read them.
  const [before, setBefore] = useState({ items, replies, held: NOTHING });
  let held = before.held;
  if (following) held = NOTHING;
  else if (before.replies !== replies) {
    const drawn = new Set(before.items.map(item => item.occurrenceId));
    for (const reply of before.replies.values()) {
      if (held.has(reply.head) || choices.get(reply.head)) continue;
      for (const id of reply.folded) drawn.delete(id);
    }
    const kept = [...replies.values()].filter(reply => !before.replies.has(reply.head)
      && (drawn.has(reply.head) || reply.folded.some(id => drawn.has(id))));
    if (kept.length) held = new Set([...held, ...kept.map(reply => reply.head)]);
  }
  if (before.replies !== replies || before.held !== held) setBefore({ items, replies, held });

  const drawn = useMemo(() => {
    const folded = new Set<string>(), steps = new Set<string>();
    const lines = new Map<string, FinishedReply>(), endings = new Map<string, FinishedReply>();
    for (const reply of replies.values()) {
      // Even an open fold changes the line width and shifts the paragraph being read.
      if (held.has(reply.head)) continue;
      const open = choices.get(reply.head);
      endings.set(reply.parts[reply.parts.length - 1].occurrenceId, reply);
      for (const id of reply.folded) (open ? steps : folded).add(id);
      lines.set(open && reply.folded.length ? reply.folded[0] : reply.head, reply);
    }
    return { rows: folded.size ? items.filter(item => !folded.has(item.occurrenceId)) : items, lines, endings, steps, folded };
  }, [items, replies, choices, held]);

  const toggle = useCallback((head: string) => {
    const reply = replies.get(head);
    if (!reply?.folded.length) return null;
    const open = !drawn.steps.has(reply.folded[0]);
    setChoices(old => new Map(old).set(head, open));
    return { row: open ? reply.folded[0] : head, open };
  }, [replies, drawn]);
  const reveal = useCallback((id: string) => {
    if (!drawn.folded.has(id)) return false;
    const reply = [...replies.values()].find(candidate => candidate.folded.includes(id));
    if (reply) setChoices(old => new Map(old).set(reply.head, true));
    return Boolean(reply);
  }, [replies, drawn]);
  return { rows: drawn.rows, replies, endings: drawn.endings, lines: drawn.lines, steps: drawn.steps, toggle, reveal };
}
