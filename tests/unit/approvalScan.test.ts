import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  coversPrompt,
  findApprovalMatch,
  findApprovalPromptDetail,
  finishedRows,
  hasPromptComposer,
  isChoiceRow,
  opensCodexQuestion,
  resolveWaitingTransition,
  scanForApproval,
} from "../../src/lib/approvalScan";
import { scanAskQuestion } from "../../src/lib/askQuestionScan";
import { askDialogs } from "./fixtures/askDialog";

describe("scanForApproval", () => {
  it.each([
    "? for shortcuts",
    "1. tabbar redesign (560/600px)",
    "left \u2192 right migration done",
    "Esc to cancel \u00b7 Enter to send",
    "ctrl-g to edit in external editor",
    "press enter to continue reading the log",
    "> 1. まず設定ファイルを開く",
    "see docs/ask user question flow for details",
    "if you type your answer in the form it is saved automatically",
    "the CLI asks: do you trust the contents of this directory?",
    "Codex then asks: Trust this folder? before it runs anything",
    "Field 1/1 of the form is still empty",
    "1. Open the settings",
    "then press enter to confirm or esc to cancel",
    "1. Open link in the browser",
    "Field 1/1 (see below)",
    "tab to add notes | enter to submit answer | esc to interrupt",
    "enter submit   \u2303] skip   \u21e7\u2192 main prompt",
  ])("does not match an idle or finished line: %s", (line) => {
    expect(scanForApproval([line])).toBe(0);
  });

  it.each([
    ["Do you want to proceed?", 2],
    ["\u276F 1. Yes", 9],
    ["  2. No, and tell Claude what to do differently", 9],
    ["Would you like to run the following command?", 4],
    ["Allow Bash to run git push? (y/n)", 1],
    ["Ask User Question", 5],
    ["  \u2502 Ask user question  \u2502", 5],
    ["Overwrite existing file? [y/N]", 11],
    ["Would you like to continue?", 3],
    ["Hook Bash requires confirmation", 6],
    ["Type your response", 7],
    ["Shift + Tab to approve", 8],
    ["Continue? (y/n):", 10],
    ["Do you trust the contents of this directory?", 12],
    ["  Do you trust the contents of this directory? Working with untrusted contents", 12],
    ["\u2502 Do you trust the contents of this project?", 12],
    ["  Trust this folder? Codex can read, edit, and run files here", 12],
    ["  Field 1/1", 13],
    ["Field 2/5 (2 required unanswered)", 13],
    ["\u203a 1. Open restricted", 14],
    ["\u203a 1. Open existing task", 14],
    ["  Press enter to confirm or esc to cancel", 15],
    // A narrow terminal cuts the heading off.
    ["  Field 1/1 (1 required una", 13],
    ["  Field 1/12 (3", 13],
    ["  enter to submit | esc to cancel", 16],
    ["  enter to submit all | \u2190/\u2192 to navigate fields | f6 to decline | esc to cancel", 16],
    ["  \u2303x enter to submit answer | \u2303p / \u2303n change field | esc to cancel", 16],
    ["\u203a 1. Open link", 17],
    ["  1. Open sign-in URL", 17],
    ["\u203a 1. I already signed in", 17],
    ["\u203a 1. I finished", 17],
  ] as const)("matches a real approval line: %s", (line, patternId) => {
    expect(scanForApproval([line])).toBe(patternId);
  });

  it.each([
    [["Trust this", "folder?", "", "\u276F No, exit"], 12],
    [["Do you trust the", "contents of this", "directory?"], 12],
    [["Do you want to", "proceed?"], 2],
    [["Would you like", "to run the", "following", "command?"], 4],
  ] as const)("puts a question back together in a narrow terminal: %j", (rows, patternId) => {
    expect(scanForApproval([...rows], 18)).toBe(patternId);
    expect(scanForApproval([...rows], 80)).toBe(0);
  });

  it("recognizes Grok's folder choices when the trust question is clipped", () => {
    const question = ["Do you trust the contents of this", "C:\\work\\sample"];
    const choices = ["Yes, proceed                 y", "No, quit                     n"];
    const warning = ["Grok Build may run or modify cont", "posing security risks."];
    const footer = "Grok Build 1.0.116 [stable]";

    expect(scanForApproval([...question, ...warning, ...choices, footer], 33)).toBe(12);
    expect(scanForApproval([...question, ...choices], 33)).toBe(0);
    expect(scanForApproval([...question, ...warning, footer], 33)).toBe(0);
  });

  it("joins short choices only across an actual wrap and stops at blank rows", () => {
    expect(scanForApproval(["1.", "No changes"], 40)).toBe(0);
    expect(scanForApproval(["Do you want to", " ", "proceed?"], 40)).toBe(0);
    expect(scanForApproval(["1.", "No, quit"], 4, [false, true])).toBe(9);
  });

  it("does not make a question out of unrelated narrow rows", () => {
    const rows = ["The CLI asks:", "do you trust the", "files here? We", "want to proceed", "with the plan"];
    expect(scanForApproval(rows, 18)).toBe(0);
  });
});

describe("a prompt left by a CLI that ended", () => {
  const trust = ["Trust this folder?", "D:\\work", "\u276f No, exit", "Yes, I trust this folder", "enter to confirm \u00b7 esc to cancel"];
  const codex = ["Would you like to proceed?", "\u203a 1. Yes", "2. No", "Press enter to confirm or esc to cancel"];

  it.each([
    ["Claude Code didn't start because this folder isn't trusted."],
    ["sample@PC MINGW64 /d/work", "$"],
    ["$ ls", "README.md"],
    ["sample@Mac work % ls", "README.md"],
    ["PS D:\\work> dir", "README.md"],
    ["D:\\work>"],
    ["\u279c  work git:(main) ls", "README.md"],
    ["~/work main", "\u276f"],
    ["\u276f codex", ">_ OpenAI Codex (v0.180.0)"],
    ["[sample@PC work]$ claude --continue", "Claude Code v2.1.358"],
  ])("asks nothing above %s", (...shell) => {
    for (const prompt of [trust, codex]) {
      expect(scanForApproval([...prompt, ...shell], 80)).toBe(0);
      // The one that is asked now is below the shell.
      expect(scanForApproval([...prompt, ...shell, "$ claude", ...trust], 80)).toBe(12);
      expect(scanForApproval([...prompt, ...shell, "$ codex", ...codex], 80)).toBe(3);
    }
  });

  it("does not take rows of a prompt for the shell", () => {
    const command = [
      "\u203a 1. \u8868\u3092\u76f4\u3057\u3066", "Would you like to run the following command?", "$ claude --version",
      "\u203a 1. Yes, proceed (y)", "2. Yes, and don't ask again for commands that start with $ claude --version (p)", "3. No (esc)",
      "Press enter to confirm or esc to cancel",
    ];
    expect(scanForApproval(command, 80)).toBe(9);
    expect(finishedRows(command.slice(1))).toBe(0);
    expect(finishedRows(["$ claude", ...trust])).toBe(0);
    expect(finishedRows([...trust, "", ""])).toBe(0);
    expect(finishedRows(["$ claude", "a reply"])).toBe(0);
    for (const { steps } of Object.values(askDialogs)) for (const { rows } of steps) expect(finishedRows(rows)).toBe(0);
  });

  it("keeps the wrapped rows of a narrow terminal in step", () => {
    const rows = [...trust, "$ codex", "Trust this", "folder?", "\u203a 1.", "Yes, continue"];
    expect(scanForApproval(rows, 20, rows.map((_, index) => index === rows.length - 1))).toBe(12);
    expect(scanForApproval([...trust, "$ codex", "1.", "Yes"], 4, [...trust, "$ codex", "1."].map(() => false).concat(true))).toBe(9);
  });
});

describe("hasPromptComposer", () => {
  it("distinguishes the Ultra editor below an old approval from a selected choice", () => {
    const old = ["Would you like to proceed?", "› 1. Yes", "2. No"];
    expect(hasPromptComposer([...old, "» 1. Yes", "98% context left"])).toBe(true);
    expect(isChoiceRow("» 1. Yes")).toBe(false);
    expect(isChoiceRow("› 1. Yes")).toBe(true);
  });

  it.each([40, 60, 120])("separates choices from the editor at %i columns", cols => {
    const rule = "\u2500".repeat(cols);
    const quote = ["Would you like to proceed?", "\u203a 1. Yes", "2. No"];
    for (const hint of ["? for shortcuts", "-- INSERT -- auto mode on", "-- NORMAL --"]) {
      const status = ["Model", "context", "session", "cost", hint];
      expect(hasPromptComposer([...quote, rule, "\u276f draft", rule, ...status])).toBe(true);
      expect(hasPromptComposer([...quote, rule, "\u276f a", "b", rule, hint])).toBe(true);
      expect(hasPromptComposer([...quote, "\u276f draft", hint])).toBe(true);
    }
    expect(hasPromptComposer([...quote, rule, "\u203a", rule])).toBe(true);
    expect(hasPromptComposer([...quote, "\u203a Ask a follow-up question", "? for shortcuts"])).toBe(true);
    expect(hasPromptComposer([...quote, "\u203a draft", "Context 2% used \u00b7 Ready"])).toBe(true);
    expect(hasPromptComposer([...quote, "Enter to confirm"])).toBe(false);
    expect(hasPromptComposer([...quote, "\u203a 2. No"])).toBe(false);
    expect(hasPromptComposer([rule, "\u276f", rule, "\u276f 1. Yes", "2. No"])).toBe(false);
    expect(hasPromptComposer(["Trust this folder?", "\u203a Yes, I trust this folder"])).toBe(false);
    // A draft can read like a choice. The box, or the line Codex keeps under its editor, says what it is.
    for (const below of [[rule], [rule, "-- INSERT -- auto mode on"], [rule, "Model", "? for shortcuts"]]) {
      expect(hasPromptComposer([...quote, rule, "\u276f 1. 表を直す", "2. 図を直す", "> 3. 引用", ...below])).toBe(true);
    }
    for (const draft of [["\u203a yes"], ["\u203a No, 図も直す"], ["\u203a 1. 表を直す", "2. 図を直す"]]) {
      for (const footer of ["? for shortcuts", "98% context left", "gpt-6.3-astra low \u00b7 D:\\work", "tab to queue message", "tab to queue"]) {
        expect(hasPromptComposer([...quote, ...draft, footer])).toBe(true);
      }
      expect(hasPromptComposer([...quote, ...draft, "Press enter to confirm or esc to cancel"])).toBe(false);
    }
    expect(hasPromptComposer([rule, "Ask", "\u276f 1. 国語", "2. 数学", rule, "\u276f 3. Chat about this", "Enter to select"])).toBe(false);
  });

  it.each([
    "? for shortcuts  Plan mode (⇧tab to cycle) · ⚠ 2 warnings · f2 to view",
    "← for agents  NORMAL · Plan mode · IDE context · ⚠ 2 · f2",
    "tab to queue  NORMAL · IDE",
    "INSERT · 100% context left",
    "Plan mode",
    "Pursuing goal (3m)",
    "esc esc to edit previous message",
    "⌃c again to quit",
    "? / esc close",
  ])("knows the Codex editor without rules by the row under it: %s", (under) => {
    const quote = ["Would you like to proceed?", "› 1. Yes", "2. No"];
    expect(hasPromptComposer([...quote, "› Ask Codex to do anything", under])).toBe(true);
    expect(hasPromptComposer([...quote, "› 1. 表を直す", "2. 図を直す", under])).toBe(true);
    // The first row of a long draft can be out of sight.
    expect(hasPromptComposer([...quote, "2. 図を直す", "3. 引用を直す", under])).toBe(true);
  });

  it.each([
    [["tab to add notes | enter to submit answer | esc to interrupt"]],
    [["tab to add notes | enter to submit answer", "←/→ to navigate questions | esc to interrupt"]],
    [["⌃j to submit answer | esc to interrupt"]],
    [["enter to submit | f6 to decline | esc to cancel"]],
    [["⌃p / ⌃n change field | f6 to decline |", "esc to cancel"]],
    [["enter select · esc back"]],
    [["enter continue · esc back"]],
  ])("does not take what Codex asks for its editor: %j", (under) => {
    expect(hasPromptComposer(["Which one?", "› 1. Compact", "2. Roomy", ...under])).toBe(false);
    expect(hasPromptComposer(["Which one?", "› Type your answer", ...under])).toBe(false);
  });

  it("takes a draft about the keys of a menu for a draft", () => {
    const draft = ["Do you want to proceed?", "\u203a 1. Yes, press Enter to submit", "100% context left"];
    expect(hasPromptComposer(draft)).toBe(true);
    expect(hasPromptComposer([...draft.slice(0, 2), "  2. No", "press enter to submit"])).toBe(false);
  });

  it("never takes a question on the screen for the editor", () => {
    let seen = 0;
    for (const [scene, { steps }] of Object.entries(askDialogs)) {
      steps.forEach(({ rows }, step) => {
        if (!scanAskQuestion(rows)) return;
        seen += 1;
        expect(hasPromptComposer(rows), `${scene} ${step}`).toBe(false);
      });
    }
    expect(seen).toBeGreaterThan(30);
  });
});

describe("coversPrompt", () => {
  const scroll = " ↑/↓ to scroll · pgup/pgdn to page · home/end to jump";

  it("knows a diff or a transcript that takes the whole screen of Codex", () => {
    expect(coversPrompt(["/ P A T C H / / / / /", "  src/lib/a.ts (+1 -1)", scroll, " q close"])).toBe(true);
    expect(coversPrompt(["/ T R A N S C R I P T / /", "› 表を直して", scroll, " q close · f3 find · esc browse prompts", "", ""])).toBe(true);
    expect(coversPrompt(["Would you like to make the following edits?", "› 1. Yes, proceed (y)", "Press enter to confirm or esc to cancel"])).toBe(false);
    expect(coversPrompt(["q close", "• 直しました。", "› Ask Codex to do anything", "? for shortcuts"])).toBe(false);
    expect(coversPrompt([])).toBe(false);
  });

  it("knows it by any key that closes it", () => {
    expect(coversPrompt(["  src/lib/a.ts (+1 -1)", scroll, " ctrl + c close"])).toBe(true);
    expect(coversPrompt(["› 表を直して", scroll, " ⌃c close · f3 find · esc browse prompts"])).toBe(true);
    // A menu closes with a key too, but nothing scrolls above it.
    expect(coversPrompt(["› 1. Open link", "  2. Back", "tab / ↑ ↓ move · enter select · esc close"])).toBe(false);
    expect(coversPrompt([scroll, "  2. Back", "esc close"])).toBe(false);
  });
});

describe("opensCodexQuestion", () => {
  // Codex 0.172.0 to 0.180.0 draw these below the question.
  it.each([
    [["enter submit   ⌃] skip   ⇧→ main prompt"]],
    [["enter submit   ctrl + ] skip   shift + → main prompt   shift + ← next question"]],
    [["enter submit   ⌃] skip   ⌥↓ main prompt   ⌥↑ next question"]],
    [["enter submit   ⌃] skip   ⇧→ prev question   ⇧← queued messages"]],
    [["enter submit   ⌃] skip   option 13/13", "⇧→ prev question"]],
    [["f9 submit   ⌃] skip   option 1/13", "⇧→ prev question"]],
    [["enter submit   ⌃] skip", "⇧→ main prompt"]],
    [["enter submit   ⌃] skip", "option 2/3   ⇧→ main prompt"]],
    [["enter submit", "⌃] skip   ⇧→ main prompt", "⇧← next question"]],
  ])("knows the question by its keys: %j", (keys) => {
    const rows = ["Which way?", "", "› 1. Yes", "  2. Other", "", ...keys, ""];
    expect(opensCodexQuestion(rows)).toBe(true);
    expect(hasPromptComposer(rows)).toBe(false);
    expect(findApprovalMatch(rows, 80, [])).toBeNull();
    expect(findApprovalMatch(["Which way?", "Type your answer", ...keys], 80, [])).toBeNull();
    // The keys above the editor belong to the conversation.
    expect(opensCodexQuestion([...rows, "› Ask Codex to do anything", "? for shortcuts", "100% context left"])).toBe(false);
  });

  it.each([
    [["? 2 questions · 15s", "⇧← to answer", "› Ask Codex to do anything", "? for shortcuts"]],
    [["› 1. Yes, proceed (y)", "Press enter to confirm or esc to cancel"]],
    [["› 1. Update now", "2. Skip", "3. Skip until next version", "enter continue · esc skip"]],
    [["tab to add notes | enter to submit answer | esc to interrupt"]],
    [["skip", "main prompt"]],
    [[]],
  ])("does not find one in: %j", (rows) => {
    expect(opensCodexQuestion(rows)).toBe(false);
  });
});

describe("resolveWaitingTransition", () => {
  it("clears exactly on the second consecutive pattern-free scan", () => {
    let state = resolveWaitingTransition(
      { waiting: false, absentStreak: 0 },
      1,
    );
    expect(state).toEqual({ waiting: true, absentStreak: 0, clear: false });

    state = resolveWaitingTransition(state, 0);
    expect(state).toEqual({ waiting: true, absentStreak: 1, clear: false });

    state = resolveWaitingTransition(state, 0);
    expect(state).toEqual({ waiting: false, absentStreak: 2, clear: true });
  });

  it("resets the absent streak when a pattern returns", () => {
    let state = resolveWaitingTransition(
      { waiting: false, absentStreak: 0 },
      1,
    );
    state = resolveWaitingTransition(state, 0);
    expect(state.clear).toBe(false);

    state = resolveWaitingTransition(state, 2);
    expect(state).toEqual({ waiting: true, absentStreak: 0, clear: false });
  });
});

describe("findApprovalPromptDetail", () => {
  it("returns the first matched prompt as one line", () => {
    const lines = ["noise", "Allow this command? (y/n)\r\n", "more noise"];
    const patternId = scanForApproval(lines);

    expect(findApprovalPromptDetail(lines, patternId)).toBe("Allow this command? (y/n)");
  });

  it("returns null when there is no matched pattern", () => {
    expect(findApprovalPromptDetail(["plain output"], 0)).toBeNull();
  });
});

describe("approvalScan source", () => {
  it("contains only ASCII source characters", () => {
    const source = readFileSync(
      new URL("../../src/lib/approvalScan.ts", import.meta.url),
      "utf8",
    );
    const nonAscii = Array.from(source).filter((char) => char.charCodeAt(0) >= 128);

    expect(nonAscii).toEqual([]);
  });

  it("keeps question evidence separate from generic approval scans", () => {
    const source = readFileSync(
      new URL("../../src/components/terminal/XTermWrapper.tsx", import.meta.url),
      "utf8",
    );

    expect(source).toContain('emit("mycmux:session-state-evidence"');
    expect(source).toContain('if (prevStatus !== "waiting" && !askScreen)');
    expect(source).toMatch(/publishAskQuestionEvidence\(\s*sessionId,\s*askScreen,\s*observedAt,/);
    expect(source).toContain("clearAskQuestionEvidence(sessionId, observedAt)");
  });
});
