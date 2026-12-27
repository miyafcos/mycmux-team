import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cropLiveTail, isLiveTailDoneRow, liveTailBodyRows } from "../../src/lib/liveTail/crop";
import { fingerprintLiveTail } from "../../src/lib/liveTail/facts";

// Screens read from Grok 1.0.116, agy 1.6.2, Codex 0.177.4 and the Claude Code wrappers.
const screens: Record<string, string[]> = JSON.parse(readFileSync(new URL("../fixtures/liveTail/cliScreens.json", import.meta.url), "utf8"));
const chrome = /esc to cancel|\? for shortcuts|Ctrl\+x:shortcuts|Help improve Grok|Read Terms|\u2502 >|^>\s*$|for agents|Context \d+% used/;

describe("live tail crop: Grok screens", () => {
  it.each([
    ["grok_waiting", "/ Waiting for response\u2026 0.5s", 0],
    ["grok_thinking", "\\ Thinking\u2026 1.3s", 35],
    ["grok_responding", "/ Responding\u2026 0.3s", 40],
    ["grok_hooks", "- Running 3 pre_tool_use hooks\u2026 1.6s", 44],
  ])("reads %s as working with the turn's clock", (name, start, elapsed) => {
    const crop = cropLiveTail(screens[name], "grok");
    expect(crop).toMatchObject({ readable: true, state: "working", elapsedSec: elapsed, tokens: null });
    expect(crop.marker!.startsWith(start)).toBe(true);
    for (const row of crop.rows) expect(screens[name]).toContain(row);
  });

  it("shows the event above the status row", () => {
    expect(cropLiveTail(screens.grok_hooks, "grok").rows[0]).toBe("\u2666 Running create made.txt containing ok");
  });

  it.each([["grok_done", 152], ["grok_suggestion", 33], ["grok_draft", 33]])("reads %s as a completed turn", (name, seconds) => {
    const crop = cropLiveTail(screens[name], "grok");
    expect(crop).toMatchObject({ state: "done", doneElapsedSec: seconds, doneAt: null });
    expect(crop.marker).toMatch(/^Worked for /);
    expect(isLiveTailDoneRow(crop.marker!, "grok")).toBe(true);
    // Hook complaints are not the answer the turn ended with.
    expect(crop.rows.join("\n")).not.toContain("failed, ignored");
  });

  it("does not report an earlier completion after a newer prompt", () => {
    expect(cropLiveTail(["Worked for 3s", "> next question        1:00 PM"], "grok").state).toBe("unknown");
  });

  it.each(["grok_waiting", "grok_thinking", "grok_done", "grok_suggestion", "grok_wrapped_draft"])(
    "leaves the input box and offers out of the body of %s", name => {
      const body = liveTailBodyRows(screens[name], "grok", 20);
      expect(body.length).toBeGreaterThan(0);
      for (const row of body) expect(row).not.toMatch(chrome);
    });
});

describe("live tail crop: agy screens", () => {
  it.each([
    ["agy_generating", "\u28f7 Generating...", null],
    ["agy_thinking_summary", "\u28ef Target path requires", null],
    ["agy_summary_elapsed", "\u287f Plan requires", 31],
    ["agy_tool", "\u28f7 Working... 1s", 1],
  ])("reads %s as working", (name, start, elapsed) => {
    for (const kind of ["antigravity", "agy"]) {
      const crop = cropLiveTail(screens[name], kind);
      expect(crop).toMatchObject({ state: "working", elapsedSec: elapsed });
      expect(crop.marker!.startsWith(start)).toBe(true);
    }
  });

  it("shows the newest event above the spinner", () => {
    expect(cropLiveTail(screens.agy_tool, "antigravity").rows[0]).toContain("Used ExitPlanMode");
  });

  it("does not borrow a tool row from the turn before the latest prompt", () => {
    const rows = ["\u25cf Used Old", "done", "\u2500".repeat(40), "> new question", "\u28f7 Generating..."];
    expect(cropLiveTail(rows, "antigravity").rows).not.toContain("\u25cf Used Old");
  });

  it.each(["agy_idle", "agy_done"])("shows the answer of %s, not the input box or footer", name => {
    const crop = cropLiveTail(screens[name], "antigravity");
    expect(crop).toMatchObject({ readable: true, state: "unknown", marker: null });
    for (const row of [...crop.rows, ...liveTailBodyRows(screens[name], "antigravity", 8)]) {
      expect(row).not.toMatch(chrome);
      expect(row).not.toMatch(/^\u2500+$/);
    }
    expect(crop.rows[crop.rows.length - 1]).toBe(name === "agy_idle" ? "\u306f\u3044 2" : screens[name][screens[name].length - 5]);
  });
});

describe("live tail crop: Codex composer", () => {
  it.each(["\u203a", "\u00bb"])("drops the composer (%s) and its new footer lines from the body", marker => {
    const screen = screens.codex_done.map(row => row.replace("\u203a Ask", `${marker} Ask`));
    const body = liveTailBodyRows(screen, "codex", 8);
    expect(body[body.length - 1]).toMatch(/^Worked for 9s/);
    for (const row of body) expect(row).not.toMatch(chrome);
    expect(cropLiveTail(screen, "codex")).toMatchObject({ state: "done", doneElapsedSec: 9 });
  });

  it.each(["\u203a", "\u00bb"])("keeps a multiline draft (%s) private", marker => {
    const rows = ["\u2022 answer", "\u2500".repeat(40), `${marker} first`, "  private second line", "\u2500".repeat(40), "Context 2% used \u00b7 x"];
    expect(liveTailBodyRows(rows, "codex", 8)).toEqual(["\u2022 answer"]);
  });

  it.each(["claude", "claude-codex"])("reads the %s wrapper screen as done", kind => {
    expect(cropLiveTail(screens[kind === "claude" ? "claude_done" : "claude_codex_done"], kind).state).toBe("done");
  });
});

describe("live tail fingerprint: spinner frames", () => {
  const print = (rows: string[], kind: string) => fingerprintLiveTail(cropLiveTail(rows, kind));
  it("ignores Grok's spinner and fractional clocks", () => {
    const frame = (glyph: string, phase: string) => ["answer", `${glyph} Thinking\u2026 ${phase}      35s \u219343.9k [stop]`];
    expect(print(frame("/", "1.3s"), "grok")).toBe(print(frame("|", "2.5s"), "grok"));
  });
  it("ignores agy's spinner", () => {
    expect(print(["answer", "\u28f7 Working... 1s"], "agy")).toBe(print(["answer", "\u28ef Working... 2s"], "agy"));
  });
});
