import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  beginTerminalBufferWrite, isTerminalBufferWritePending, isTerminalDrawing, isTerminalParsingCurrentOutput,
  liveTerms, markTerminalBufferReady, pendingTerminalBufferWrites, registerCurrentOutputParser,
  termCache, type CachedTerm,
} from "../../src/components/terminal/terminalCache";
import {
  __resetPtyReadGenerationsForTests, invalidatePtyReads, ptyReadGeneration, retainPtyReads,
} from "../../src/lib/ptyReadGeneration";

let release: () => void;
let finish: ((parsed: boolean) => boolean)[] = [];
const sessionId = "pending-parse-fixture";
const term = () => liveTerms.get(sessionId)!;
function submit() {
  const done = beginTerminalBufferWrite(sessionId, term(), ptyReadGeneration(sessionId));
  finish.push(done); return done;
}
beforeEach(() => {
  __resetPtyReadGenerationsForTests();
  release = retainPtyReads(sessionId);
  liveTerms.set(sessionId, {} as CachedTerm["term"]);
  markTerminalBufferReady(term());
  // XTermWrapper's real pump also returns false while a batch is parsing.
  registerCurrentOutputParser(sessionId, term(), () => !pendingTerminalBufferWrites(term(), ptyReadGeneration(sessionId)));
});
afterEach(() => {
  finish.forEach(done => done(false)); finish = [];
  liveTerms.clear(); termCache.clear(); release(); __resetPtyReadGenerationsForTests();
});
describe("read-only pending parse classification", () => {
  it("recognizes only an existing parsed current terminal's submitted write without authorizing a read", () => {
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true);
    expect(isTerminalBufferWritePending(sessionId)).toBe(false);
    const done = submit();
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
    expect(isTerminalBufferWritePending(sessionId)).toBe(true);
    expect(pendingTerminalBufferWrites(term(), ptyReadGeneration(sessionId))).toBe(1);
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
    done(true);
    expect(isTerminalBufferWritePending(sessionId)).toBe(false);
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true);
  });
  it("knows whether the application is between the start and the end of a redraw", async () => {
    const { Terminal } = await import("@xterm/headless");
    const terminal = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
    const write = (text: string) => new Promise<void>(resolve => terminal.write(text, resolve));
    expect(isTerminalDrawing(sessionId)).toBe(false);
    liveTerms.set(sessionId, terminal as unknown as CachedTerm["term"]);
    expect(isTerminalDrawing(sessionId)).toBe(false);
    await write("\x1b[?2026h\x1b[2;1H\x1b[J");
    expect(isTerminalDrawing(sessionId)).toBe(true);
    await write("› 書きかけ\x1b[?2026l");
    expect(isTerminalDrawing(sessionId)).toBe(false);
    expect(isTerminalDrawing("missing")).toBe(false);
    terminal.dispose();
  });
  it.each(["missing", "cached", "unready", "failed", "generation", "unregistered", "parked"])(
    "does not mistake a %s terminal for a temporary parse backlog", reason => {
      if (reason === "unready" || reason === "unregistered") {
        liveTerms.set(sessionId, {} as CachedTerm["term"]);
        if (reason === "unregistered") markTerminalBufferReady(term());
        else registerCurrentOutputParser(sessionId, term(), () => true);
      }
      if (reason === "generation") invalidatePtyReads(sessionId, true);
      if (reason !== "parked") submit();
      if (reason === "missing") liveTerms.delete(sessionId);
      if (reason === "cached") termCache.set(sessionId, { term: term() } as CachedTerm);
      if (reason === "failed") { submit()(false); }
      if (reason === "parked") registerCurrentOutputParser(sessionId, term(), () => false);
      expect(isTerminalBufferWritePending(sessionId)).toBe(false);
      expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
    });
});
