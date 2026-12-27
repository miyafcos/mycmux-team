import { describe, expect, it } from "vitest";
import { findComposer, grokRunningLine, hasBackgroundCommands, matchPromptLine } from "../../src/lib/workingIndicators";

const rule = "─".repeat(40);
const claude = (...above: string[]) => [...above, rule, "❯ ", rule, "  ? for shortcuts"];

describe("work left running, read from the screen", () => {
  it("reads Claude's and Codex's rows above the input box", () => {
    expect(hasBackgroundCommands(claude("✻ Cooked for 2m 3s · done · 1 shell still running"))).toBe(true);
    expect(hasBackgroundCommands(claude("  1 background terminal running"))).toBe(true);
    expect(hasBackgroundCommands(claude("✻ Cooked for 2m 3s · done"))).toBe(false);
  });
  it("ignores the same words typed into the input box", () => {
    expect(hasBackgroundCommands([rule, "❯ 1 background terminal running", rule, "  ? for shortcuts"])).toBe(false);
    expect(findComposer(claude("output"))?.input).toBe("");
  });
  it("knows the words of an empty Codex box cut off by a narrow terminal", () => {
    const box = (text: string, width: number) => ["─".repeat(width), `› ${text}`, "─".repeat(width), "  gpt-6 low"];
    expect(findComposer(box("Ask Codex to do anyth", 23))).toMatchObject({ input: "", codexPlaceholder: true });
    expect(findComposer(box("Ask a follow-up", 18))).toMatchObject({ input: "", codexPlaceholder: true });
    expect(findComposer(box("Ask Codex to do anyth", 40))).toMatchObject({ input: "Ask Codex to do anyth" });
    expect(findComposer(box("Ask Codex to do nothing", 25))).toMatchObject({ input: "Ask Codex to do nothing" });
  });
  it("reads the Ultra editor and separates its draft from the running commands", () => {
    expect(matchPromptLine("  » Ask Codex to do anything")).toEqual({ input: "" });
    expect(findComposer([rule, "» Ask a follow-up question", rule])).toMatchObject({ input: "", codexPlaceholder: true });
    expect(findComposer([rule, "» draft", rule])?.input).toBe("draft");
    expect(hasBackgroundCommands([rule, "» first", "1 background terminal running", rule])).toBe(false);
  });
  it("reads Grok's status row above its box", () => {
    const box = ["┌──────┐", "│ >    │", "└──────┘", "  Ctrl+x:shortcuts"];
    expect(grokRunningLine(["◎  1 command still running", ...box])).toBe("◎ 1 command still running");
    expect(grokRunningLine(["plain output", ...box])).toBeNull();
  });
});
