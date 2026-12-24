import type { Terminal } from "@xterm/xterm";
import type { PendingFrontendBatch } from "./terminalCache";

interface OutputRange {
  end: number;
  live: boolean;
}

/** A read may overtake its own channel. The pump skips overlapping bytes later,
 * so answer queries in those live bytes now, exactly once. Offsets are bytes. */
export function snapshotOutputRanges(
  start: number, end: number, spawned: boolean, pending: readonly PendingFrontendBatch[],
): OutputRange[] {
  if (spawned) return [{ end, live: true }];
  const ranges: OutputRange[] = [];
  let cursor = start;
  for (const { batch } of pending) {
    const from = Math.max(cursor, batch.scrollbackStart);
    const to = Math.min(end, batch.scrollbackEnd);
    if (from >= to) continue;
    if (from > cursor) ranges.push({ end: from, live: false });
    if (ranges[ranges.length - 1]?.live) ranges[ranges.length - 1].end = to;
    else ranges.push({ end: to, live: true });
    cursor = to;
  }
  if (cursor < end) ranges.push({ end, live: false });
  return ranges;
}

interface WriteTicket { history: boolean; focusReports: number; colorReports: number }
const writes = new WeakMap<Terminal, WriteTicket[]>();

/** xterm parses asynchronously, in write order. Its callback (not our ACK
 * timeout, a mount, or the duration of the IPC read) ends each parser scope. */
export function writeTerminalChunk(
  term: Terminal, data: string | Uint8Array, history: boolean, parsed: () => void,
): void {
  const queue = writes.get(term) ?? [];
  if (!writes.has(term)) {
    writes.set(term, queue);
    const historical = () => !!queue[0]?.history;
    // Consume pure requests at the parser, never by matching keystrokes
    // (e.g. Shift+F3 is indistinguishable from a cursor report on onData).
    const handlers = [
      ...[
        { final: "n" }, { prefix: "?", final: "n" }, // DSR
        { final: "c" }, { prefix: ">", final: "c" }, // DA
        { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }, // DECRQM
        { prefix: ">", final: "q" }, // XTVERSION
      ].map(id => term.parser.registerCsiHandler(id, historical)),
      term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, historical), // DECRQSS
      term.parser.registerCsiHandler({ final: "t" }, p => historical() && [14, 16, 18].includes(Number(p[0]))),
      ...[4, 10, 11, 12].map(id => term.parser.registerOscHandler(id, data => {
        if (historical()) queue[0].colorReports += data.split(";").filter(p => p === "?").length;
        return false;
      })),
      term.parser.registerCsiHandler({ prefix: "?", final: "h" }, params => {
        // DECSET 1004 also reports focus synchronously. Apply the mode itself.
        if (historical()) queue[0].focusReports += params.filter(p => p === 1004).length;
        return false;
      }),
    ];
    term.loadAddon({ activate() {}, dispose() { for (const h of handlers) h.dispose(); } });
  }
  const ticket = { history, focusReports: 0, colorReports: 0 };
  queue.push(ticket);
  try {
    term.write(data, () => {
      queue.shift();
      parsed();
    });
  } catch (error) {
    const index = queue.indexOf(ticket);
    if (index !== -1) queue.splice(index, 1);
    throw error;
  }
}

/** OSC can mix sets and queries in one sequence. Leave the palette changes
 * intact and discard only the automatic RGB reports, before input tracking. */
export function isReplayReport(term: Terminal, data: string): boolean {
  const ticket = writes.get(term)?.[0];
  if (!ticket?.history) return false;
  if (ticket.focusReports && /^\x1b\[[IO]$/.test(data)) {
    ticket.focusReports--;
    return true;
  }
  if (ticket.colorReports && /^\x1b\](?:4;\d+|1[012]);rgb:[0-9a-f/]+\x1b\\$/i.test(data)) {
    ticket.colorReports--;
    return true;
  }
  return false;
}
