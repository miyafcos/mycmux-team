import { describe, expect, it } from "vitest";
import { backgroundTerminalCount } from "../../src/lib/backgroundTerminals";
import { hasBackgroundCommands } from "../../src/lib/workingIndicators";

const RULE = "─".repeat(40);
const box = [RULE, "› Ask Codex to do anything", RULE, "Context 2% used · Ready"];

describe("backgroundTerminalCount", () => {
  it("reads the footer above the input box", () => {
    const footer = "2 background terminals running · /ps to view · /stop to close";
    expect(backgroundTerminalCount(["• Started the server.", footer, ...box])).toBe(2);
  });

  it("reads the working row, also when the pane cut its end", () => {
    const row = "• Working (12s • esc to interrupt) · 1 background terminal running · /ps…";
    expect(backgroundTerminalCount([row, ...box])).toBe(1);
  });

  it("reads the footer above an input box that holds a long draft", () => {
    const draft = [RULE, "› one", "  two", "  three", "  four", "  five", "  six", RULE, "Context 2% used · Ready"];
    const footer = "1 background terminal running · /ps to view · /stop to close";
    expect(backgroundTerminalCount(["• Started the server.", footer, ...draft])).toBe(1);
    expect(hasBackgroundCommands(["• Started the server.", footer, ...draft])).toBe(true);
    expect(backgroundTerminalCount(["• Done.", RULE, "› " + footer, "  two", RULE, "Context 2% used · Ready"])).toBe(0);
  });

  it("reads a row the pane cut right after the words", () => {
    expect(backgroundTerminalCount(["• Working (12s) · 1 background terminal running…", ...box])).toBe(1);
  });

  it("ignores the words inside a reply and an old row far above", () => {
    expect(backgroundTerminalCount(["• There is 1 background terminal running now.", ...box])).toBe(0);
    const old = "1 background terminal running · /ps to view";
    expect(backgroundTerminalCount([old, "a", "b", "c", "d", ...box])).toBe(0);
  });
});
