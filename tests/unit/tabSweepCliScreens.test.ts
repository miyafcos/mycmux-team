import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  getQueuedInputPreview,
  hasIdlePrompt,
  hasQueuedInput,
  lastMeaningfulTailLine,
  scanTabs,
  TAB_SWEEP_SCREEN_LINES,
  TAB_SWEEP_TAIL_LINES,
} from "../../src/components/layout/tabSweep";

// Screens read from Grok 1.0.116, agy 1.6.2, Codex 0.177.4 and the Claude Code wrappers.
const screens: Record<string, string[]> = JSON.parse(readFileSync(new URL("../fixtures/liveTail/cliScreens.json", import.meta.url), "utf8"));
const tail = (name: string) => screens[name].slice(-TAB_SWEEP_SCREEN_LINES);
const RULE = "\u2500".repeat(40);

/** One quiet background tab showing these rows, read the way the sweep reads it. */
async function sweep(screen: string[]) {
  const report = await scanTabs({
    workspaces: [{ id: "w", name: "w", gridTemplateId: "1x1", status: "running", createdAt: 0,
      panes: [{ id: "p", agentId: "shell-starter", activeTabId: "shown", tabs: [
        { id: "shown", sessionId: "s-shown", agentId: "shell-starter", type: "terminal" },
        { id: "quiet", sessionId: "s-quiet", agentId: "shell-starter", type: "terminal" },
      ] }],
    }],
    activeWorkspaceId: "w",
    activeSessionId: null,
    metadata: {},
    processMetadata: { "s-shown": {}, "s-quiet": {} } as never,
    processMetadataAvailable: true,
    lastOutputBySession: {},
    isScreenObserved: () => false,
    readTail: async (_sessionId, lines) => screen.slice(-lines),
    now: 0,
  }, new Set(["quiet"]));
  return report.tabs[0];
}

// The frame is a captured Grok 1.0.116 screen; the running rows are written from the wording of its
// user guide ("Still-Running Status Line"), not captured.
describe("tab sweep: work Grok left running", () => {
  const done = screens.grok_done;
  const offerAt = done.findIndex(row => row.startsWith("Help improve Grok"));
  const boxAt = done.findIndex(row => row.startsWith("\u250c"));
  const insert = (at: number, ...rows: string[]) => [...done.slice(0, at), ...rows, ...done.slice(at)];
  const STATUS = "\u25ce  1 command \u00b7 2 monitors \u00b7 1 loop \u00b7 1 subagent still running";
  const shown = STATUS.replace(/\s+/g, " ");

  it.each([
    ["a command", insert(offerAt, "\u25ce  1 command still running"), "\u25ce 1 command still running"],
    ["every kind", insert(offerAt, STATUS), shown],
    ["a monitor and a blank row", insert(offerAt, "  \u25ce  1 monitor still running", ""), "\u25ce 1 monitor still running"],
    ["a loop", insert(offerAt, "\u25ce  1 loop still running"), "\u25ce 1 loop still running"],
    ["a subagent the turn waits on", insert(offerAt, "\u25ce  1 subagent still running \u00b7 send a message to interrupt"), "\u25ce 1 subagent still running"],
    ["a wrapped row", insert(offerAt, "\u25ce  1 command \u00b7 2 monitors \u00b7 1 loop \u00b7 1 subagent still", "running"), shown],
    ["a row under the offer", insert(boxAt, "\u25ce  1 command still running"), "\u25ce 1 command still running"],
    ["the newest Worked for row", done.map(row => row.startsWith("Worked for") ? "Worked for 2.0s \u00b7 1 command still running" : row), "Worked for 2.0s \u00b7 1 command still running"],
    ["a Worked for row under the offer", insert(boxAt, "Worked for 2s · 1 command still running"), "Worked for 2s · 1 command still running"],
    ["a wrapped Worked for row", insert(offerAt, "Worked for 2s · 1 command still", "running"), "Worked for 2s · 1 command still running"],
    // The symbol moves with time. The "Worked for" row of this screen carries no count, so only the status row can tell.
    ...["\u25cb", "\u25c9", "\u00b7", "\u2022"].map((symbol): [string, string[], string] =>
      [`the status row drawn with ${symbol}`, insert(offerAt, `${symbol}  1 command still running`), "\u25ce 1 command still running"]),
    ["a wrapped row going on with a middle dot, fewer symbols", insert(offerAt, "\u00b7  1 command \u00b7 2 monitors", "\u00b7 1 loop \u00b7 1 subagent still running"), shown],
    ["a wrapped row going on with a middle dot", insert(offerAt, "\u25c9  1 command \u00b7 2 monitors", "\u00b7 1 loop \u00b7 1 subagent still running"), shown],
    ["a row wrapped twice", insert(offerAt, "\u25cb  1 command \u00b7 2 monitors", "\u00b7 1 loop \u00b7 1 subagent", "still running"), shown],
  ])("does not offer a tab with %s", async (_name, screen, line) => {
    expect(hasIdlePrompt(screen)).toBe(false);
    expect(await sweep(screen)).toMatchObject({ category: "LOCKED", lockReasons: ["background_work"], runningLine: line });
  });

  it.each([
    ["the status words quoted in the reply", insert(offerAt - 6, "\u25ce  1 command still running")],
    ["the marker words quoted in the reply", insert(offerAt - 6, "Worked for 2.0s \u00b7 1 command still running")],
    ["a standalone marker followed only by more prose", insert(offerAt, "Worked for 2s · 1 command still running", "The reply continues here.")],
    ["the status words quoted with another symbol", insert(offerAt - 6, "\u2022  1 command still running")],
    ["the words inside a sentence", insert(offerAt, "\u753b\u9762\u306b\u306f \u25ce 1 command still running \u3068\u51fa\u307e\u3059")],
  ])("still offers a tab with %s", async (_name, screen) => {
    expect(await sweep(screen)).toMatchObject({ category: "CANDIDATE", lockReasons: [] });
  });

  it("keeps the unsent draft as a second reason", async () => {
    const screen = insert(offerAt, "\u25ce  1 command still running").map(row => /^\u2502 > /.test(row) ? "\u2502 > next \u2502" : row);
    expect(await sweep(screen)).toMatchObject({ lockReasons: ["background_work", "queued_input"] });
  });
});

describe("tab sweep: idle prompts of each CLI", () => {
  it.each(["codex_done", "claude_done", "agy_idle", "agy_done", "grok_done", "grok_suggestion"])("offers the waiting %s screen", name => {
    expect(hasQueuedInput(tail(name))).toBe(false);
    expect(hasIdlePrompt(tail(name))).toBe(true);
  });

  it.each(["claude_codex_done", "grok_draft", "grok_wrapped_draft"])("keeps the draft of %s", name => {
    expect(hasQueuedInput(tail(name))).toBe(true);
    expect(hasIdlePrompt(tail(name))).toBe(false);
  });

  it.each([
    "agy_generating", "agy_thinking_summary", "agy_summary_elapsed", "agy_tool",
    "grok_waiting", "grok_thinking", "grok_responding", "grok_hooks",
  ])("never takes the running %s screen for a waiting one", name => {
    expect(hasIdlePrompt(tail(name))).toBe(false);
    expect(hasQueuedInput(tail(name))).toBe(false);
  });

  it("does not offer a running Codex or Claude turn that shows an empty box", () => {
    const codex = ["\u2022 Working (12s \u2022 esc to interrupt)", RULE, "\u203a Ask Codex to do anything", RULE, "Context 2% used \u00b7 x \u00b7 Working"];
    const claude = ["\u273b Thinking\u2026 (12s \u00b7 \u2193 1k tokens)", RULE, "\u276f", RULE, "status"];
    expect(hasIdlePrompt(codex)).toBe(false);
    expect(hasIdlePrompt(claude)).toBe(false);
  });

  it.each([
    [[RULE, "\u203a fix the test", RULE, "Context 2% used \u00b7 x \u00b7 Ready"]],
    [[RULE, "\u203a first", "  second", RULE, "Context 2% used \u00b7 x \u00b7 Ready"]],
    [[RULE, "\u203a", "  second", RULE, "Context 2% used \u00b7 x \u00b7 Ready"]],
    [[RULE, "> fix the test", RULE, "? for shortcuts"]],
    [[RULE, ">", "  second", RULE, "? for shortcuts"]],
    [[RULE, "\u276f", "  second", RULE, "status"]],
    [["\u203a 1. Yes, proceed", "  2. No"]],
  ])("does not take %j for an empty box", rows => {
    expect(hasIdlePrompt(rows)).toBe(false);
  });

  it("reads an unframed Codex composer", () => {
    expect(hasIdlePrompt(["\u203a Ask a follow-up question", "? for shortcuts    100% context left"])).toBe(true);
    expect(hasIdlePrompt(["\u203a explain this", "? for shortcuts"])).toBe(false);
  });

  it("does not let an old box hide what the shell below it is doing", () => {
    const rows = [RULE, "\u276f", RULE, "PS C:\\work> npm run dev", "listening"];
    expect(hasIdlePrompt(rows)).toBe(false);
    expect(hasQueuedInput(rows)).toBe(true);
  });

  it("sees a Claude spinner above its task list and a tall status line", async () => {
    const screen = [
      "\u273d Running the unit tests\u2026 (2m 5s \u00b7 \u2193 3k tokens)",
      "\u23bf  \u25fc Run the unit tests", "   \u25fb Write the report",
      RULE, "\u276f", RULE,
      "Opus (xhigh) \u2502 ~ \u2502 CTX 12%", "sess 6m \u2502 sid 00000000", "-- INSERT -- \u23f5\u23f5 auto mode on",
    ].map(row => row.trim());
    expect(hasIdlePrompt(screen)).toBe(false);
    expect(await sweep(screen)).toMatchObject({ category: "LOCKED", lockReasons: ["working"] });
  });

  it.each([
    ["Claude", ["✻ Cooked for 9m 2s · done 09:45 · 3 shells still running", RULE, "❯", RULE, "Opus (xhigh) │ ~", "sess 6m", "-- INSERT --"]],
    ["narrow Claude", ["✻ Cooked for 9m 2s · done 09:45 ·", "3 shells still running", RULE, "❯", RULE, "sess 6m"]],
    ["Codex", ["• Started the server.", "2 background terminals running · /ps to view · /stop to close", RULE, "› Ask Codex to do anything", RULE, "Context 2% used · x · Ready"]],
  ])("does not offer an idle %s tab with commands still running", async (_name, screen) => {
    expect(await sweep(screen)).toMatchObject({ category: "LOCKED", lockReasons: ["working"] });
  });

  it("offers the tab once the latest turn ended with nothing running", async () => {
    const screen = [
      "✻ Brewed for 97s · done 21:17 · 1 shell still running", "❯ stop the server", "⏺ Stopped it.",
      "✻ Cooked for 28s · done 21:20", RULE, "❯", RULE, "sess 6m",
    ];
    expect(hasIdlePrompt(screen)).toBe(true);
    expect(await sweep(screen)).toMatchObject({ category: "CANDIDATE" });
  });

  it("reads a spinner whose closing bracket wrapped to the next row", () => {
    expect(hasIdlePrompt(["✻ Pondering… (8m 15s · ↓ 57k tokens · thought for 1s", ")", RULE, "❯", RULE, "sess 6m"])).toBe(false);
  });

  it("sees Grok's running row above the offer when the footer has no cancel hint", async () => {
    const screen = [...screens.grok_waiting.slice(0, -1), "Shift+Tab:mode  \u2502  Ctrl+x:shortcuts"];
    expect(await sweep(screen)).toMatchObject({ category: "LOCKED", lockReasons: ["working"] });
  });

  it("offers a finished Grok tab and shows the output above its offer and box", async () => {
    const row = await sweep(screens.grok_done);
    expect(row).toMatchObject({ category: "CANDIDATE", lockReasons: [] });
    expect(row.tail).toHaveLength(TAB_SWEEP_TAIL_LINES);
    expect(row.tail.join("\n")).not.toMatch(/Help improve Grok|Ctrl\+x:shortcuts|\u2502 >/);
    expect(lastMeaningfulTailLine(row.tail)).toBe("Worked for 2m32s");
  });

  it("keeps the rows themselves when nothing is drawn above the box", async () => {
    const row = await sweep([RULE, "\u276f", RULE, "status"]);
    expect(row).toMatchObject({ category: "CANDIDATE", tail: [RULE, "\u276f", RULE, "status"] });
  });

  it("does not call a long-running command unsent input because its prompt is far up", async () => {
    const screen = ["PS C:\\work> npm run dev", ...Array.from({ length: 12 }, (_, index) => `request ${index}`)];
    expect(await sweep(screen)).toMatchObject({ category: "LOCKED", lockReasons: ["not_at_prompt"] });
  });

  it("shows output rather than the box and its footer", () => {
    expect(lastMeaningfulTailLine(tail("claude_done"))).not.toMatch(/auto mode|CTX|sess /);
    expect(lastMeaningfulTailLine(tail("codex_done"))).toMatch(/^Worked for 9s/);
    expect(lastMeaningfulTailLine(tail("grok_done"))).toBe("Worked for 2m32s");
    expect(lastMeaningfulTailLine(tail("agy_idle"))).toBe("\u306f\u3044 2");
    expect(getQueuedInputPreview(tail("grok_draft"))).toContain("\u8a66\u7528\u7248 04");
  });
});
