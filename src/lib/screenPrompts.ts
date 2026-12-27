import { emit, listen } from "@tauri-apps/api/event";
import { isTerminalParsingCurrentOutput, terminalSizeCache } from "../components/terminal/terminalCache";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { coversPrompt, findApprovalMatch, hasPromptComposer, isChoiceRow, NARROW_COLS } from "./approvalScan";
import { publishedAskQuestionAttentionId } from "./askQuestionEvidence";
import { scanAskQuestion } from "./askQuestionScan";
import { isTurnOver, type Seat, type SeatAskKind } from "./seat";
import { findComposer } from "./workingIndicators";

// A drawn terminal tells what its CLI asks as it changes (XTermWrapper). Nobody reads the
// others, and what was told is lost when the backend makes its values anew. So the backend
// names the terminals it knows nothing else about, and this window reads them once
// (`ask_screens` in seat_worker.rs).

interface ScreenToRead {
  session_id: string;
  cli: string;
}

const ASK_ROWS = 60;
const PROMPT_ROWS = 16;
const LOOKS = 3;
const LOOK_AGAIN_MS = 400;
const LONGEST_REST_MS = 2_000;

/** What the CLI asks on these rows, by the rules the drawn terminal uses. */
export function promptOnScreen(lines: readonly string[], cols: number, cli: string, seat?: Seat): SeatAskKind | null {
  const claude = cli === "claude" || cli === "claude-codex";
  if (claude && scanAskQuestion(lines)) return "input";
  const count = cols < NARROW_COLS ? Math.ceil(PROMPT_ROWS * 80 / cols) : PROMPT_ROWS;
  let rows = lines.map((line) => line.trim()).filter(Boolean).slice(-count);
  const tracksTurns = claude || cli === "codex";
  // A draft in Grok's box can read like the answer to what its reply says.
  if (!tracksTurns) rows = rows.slice(0, findComposer(rows)?.start);
  const choice = rows.some(isChoiceRow);
  const matched = findApprovalMatch(rows, cols, [], tracksTurns && !choice);
  if (!matched) return null;
  // Grok's replies can hold the same words, and nothing here tells them from a prompt.
  if (!tracksTurns) return choice || matched.patternId === 12 ? "approval" : null;
  return !hasPromptComposer(rows) && (choice || !isTurnOver(seat)) ? "approval" : null;
}

/** What the drawn terminal told last. */
function promptTold(sessionId: string): SeatAskKind | null {
  if (publishedAskQuestionAttentionId(sessionId)) return "input";
  return usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus === "waiting" ? "approval" : null;
}

function isShownHere(sessionId: string): boolean {
  return useWorkspaceListStore.getState().workspaces.some((workspace) =>
    workspace.panes.some((pane) => pane.tabs.some((tab) => tab.sessionId === sessionId)));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Read {
  cli: string;
  look: number;
  /** Not before then. */
  at: number;
}

/** Answers the backend, one terminal after the other. One that cannot be read is left out: it is asked for again. */
export function answerScreenReads(readTail: (sessionId: string, lines: number) => Promise<string[]>): () => void {
  const waiting = new Map<string, Read>();
  const asking = new Set<string>();
  let running = false;
  let stopped = false;
  let wake = () => {};

  const read = async (sessionId: string, { cli, look }: Read): Promise<void> => {
    const lines = await readTail(sessionId, ASK_ROWS);
    const cols = terminalSizeCache.get(sessionId)?.cols ?? 80;
    const seen = promptOnScreen(lines, cols, cli, useSessionAttentionStore.getState().seatBySession[sessionId]);
    const drawn = isTerminalParsingCurrentOutput(sessionId);
    const covered = cli === "codex" && coversPrompt(lines);
    const prompt = drawn ? promptTold(sessionId) : seen;
    // What it asks is behind that. The backend goes on with what it knows.
    if (stopped || (covered && !(drawn && prompt))) return;
    // A tab that was just opened has not told anything yet, and a redraw can leave a prompt out for a moment.
    const sure = covered || (drawn ? prompt === seen : prompt !== null || !asking.has(sessionId));
    if (!sure && look < LOOKS) {
      waiting.set(sessionId, { cli, look: look + 1, at: performance.now() + LOOK_AGAIN_MS });
      return;
    }
    if (prompt) asking.add(sessionId);
    else asking.delete(sessionId);
    const composer = !prompt && hasPromptComposer(lines);
    await emit("mycmux:screen-read", { session_id: sessionId, prompt, drawn, composer });
  };

  const run = async () => {
    if (running) return;
    running = true;
    while (waiting.size && !stopped) {
      // The others are read while one waits to be looked at again.
      const [sessionId, next] = [...waiting].reduce((first, other) => other[1].at < first[1].at ? other : first);
      const began = performance.now();
      if (next.at > began) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, next.at - began);
        });
        continue;
      }
      waiting.delete(sessionId);
      // Leave the thread to whoever is typing. Waiting for a terminal that did not answer took none of it.
      const done = await read(sessionId, next).then(() => true, () => false);
      if (done) await sleep(Math.min(3 * (performance.now() - began), LONGEST_REST_MS));
    }
    running = false;
  };

  const unlisten = listen<ScreenToRead[]>("mycmux://read-screens", ({ payload }) => {
    for (const { session_id, cli } of payload) {
      if (isShownHere(session_id) && !waiting.has(session_id)) waiting.set(session_id, { cli, look: 1, at: performance.now() });
    }
    wake();
    void run();
  });
  return () => {
    stopped = true;
    wake();
    void unlisten.then((stop) => stop()).catch(() => {});
  };
}
