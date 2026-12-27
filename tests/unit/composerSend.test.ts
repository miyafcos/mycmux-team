import { describe, expect, it } from "vitest";

import {
  buildComposerPayload,
  composerKeyIntent,
  expandCodexTabs,
  normalizeComposerText,
  resolveComposerAgentLabelKind,
  resolveComposerTarget,
  shiftEnterSequence,
  startsAsAgentTui,
} from "../../src/lib/composerSend";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const CODEX_SHIFT_ENTER = "\x1b[13;2u";

describe("resolveComposerTarget", () => {
  it("keeps Cursor input as one bracketed paste and labels it Cursor", () => {
    for (const input of [
      { command: "powershell.exe", launchEnv: { MYCMUX_LAUNCH_TARGET: "cursor" } },
      { command: "C:/Tools/cursor-agent.cmd" },
    ]) {
      expect(resolveComposerTarget(input)).toBe("claude");
      expect(resolveComposerAgentLabelKind(input)).toBe("cursor");
      expect(buildComposerPayload({ text: "one\ntwo", target: resolveComposerTarget(input) }).body)
        .toBe(`${PASTE_START}one\ntwo${PASTE_END}`);
    }
    expect(resolveComposerTarget({ command: "agent.exe" })).toBe("shell");
  });

  it("trusts the declared agent kind first", () => {
    expect(resolveComposerTarget({ command: "pwsh.exe", agentKind: "claude" })).toBe("claude");
    expect(resolveComposerTarget({ command: "pwsh.exe", agentKind: "codex" })).toBe("codex");
  });

  it("routes claude-codex to the Claude input shape", () => {
    expect(resolveComposerTarget({ command: "pwsh.exe", agentKind: "claude-codex" })).toBe("claude");
  });

  it("reads the launch environment when nothing is declared", () => {
    expect(resolveComposerTarget({ command: "pwsh.exe", launchEnv: { MYCMUX_RESUME: "codex" } })).toBe("codex");
  });

  it("falls back to the command, its arguments and the live process title", () => {
    expect(resolveComposerTarget({ command: "C:/bin/claude.exe" })).toBe("claude");
    expect(resolveComposerTarget({ command: "cmd.exe", args: ["/c", "codex"] })).toBe("codex");
    expect(resolveComposerTarget({ command: "pwsh.exe", processTitle: "C:/bin/codex.exe" })).toBe("codex");
  });

  it("routes exact omp launch targets and executable names through Claude paste", () => {
    const launched = { command: "powershell.exe", launchEnv: { MYCMUX_LAUNCH_TARGET: "omp" } };
    const executable = { command: "C:/Users/me/AppData/Local/omp/omp.exe" };
    for (const input of [launched, executable]) {
      expect(resolveComposerTarget(input)).toBe("claude");
      expect(resolveComposerAgentLabelKind(input)).toBe("omp");
      expect(startsAsAgentTui(input)).toBe(true);
      expect(buildComposerPayload({ text: "one\ntwo", target: resolveComposerTarget(input) })).toEqual({
        body: `${PASTE_START}one\ntwo${PASTE_END}`, submitKey: "\r", foldedNewlines: false,
      });
    }
    expect(resolveComposerTarget({ command: "prompt.exe" })).toBe("shell");
    expect(resolveComposerAgentLabelKind({ command: "powershell.exe" })).toBe("shell");
  });

  it("treats an ordinary shell as a shell", () => {
    expect(resolveComposerTarget({ command: "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe" })).toBe("shell");
    expect(startsAsAgentTui({ command: "powershell.exe" })).toBe(false);
    expect(startsAsAgentTui({ command: "claude" })).toBe(true);
  });
});

describe("the CLI that runs in the pane now", () => {
  const seen = (liveAgentKind: string | null) => ({ liveAgentKind, liveAgentSeen: true });
  const opened = (kind: string) => ({ command: "pwsh.exe", agentId: kind, agentKind: kind,
    launchEnv: { MYCMUX_LAUNCH_TARGET: kind }, processTitle: "pwsh.exe" });

  it.each([
    ["grok", "claude", "claude", "claude"],
    ["claude-codex", "claude", "claude", "claude"],
    ["codex", "claude", "claude", "claude"],
    ["grok", "codex", "codex", "codex"],
    ["claude-codex", "codex", "codex", "codex"],
    ["grok", "claude-codex", "claude", "claude-codex"],
    ["codex", "grok", "claude", "grok"],
  ] as const)("replaces a %s launch record with %s", (launched, live, target, label) => {
    const input = { ...opened(launched), live: seen(live) };
    expect(resolveComposerTarget(input)).toBe(target);
    expect(resolveComposerAgentLabelKind(input)).toBe(label);
  });

  it.each(["claude", "codex", "claude-codex", "grok"])("keeps the %s record until the monitor has seen a CLI", kind => {
    const unseen = { ...opened(kind), live: { liveAgentKind: null } };
    expect(resolveComposerTarget(unseen)).toBe(resolveComposerTarget(opened(kind)));
    expect(resolveComposerAgentLabelKind(unseen)).toBe(kind);
  });

  it.each(["claude", "codex", "claude-codex", "grok"])("treats the pane as a shell once %s has exited", kind => {
    const exited = { ...opened(kind), live: seen(null) };
    expect(resolveComposerTarget(exited)).toBe("shell");
    expect(resolveComposerAgentLabelKind(exited)).toBe("shell");
    expect(startsAsAgentTui(exited)).toBe(false);
    expect(shiftEnterSequence(exited)).toBe(`${PASTE_START}\n${PASTE_END}`);
  });

  it("still reads the program in front after an exit, for a CLI the monitor cannot detect", () => {
    const input = { ...opened("claude"), processTitle: "cursor-agent.exe", live: seen(null) };
    expect(resolveComposerAgentLabelKind(input)).toBe("cursor");
  });

  it.each([["codex", "node_repl.exe", "codex"], ["grok", "node.exe", "claude"]] as const)(
    "knows a hand-typed %s under its helper process", (live, processTitle, target) => {
      const input = { command: "pwsh.exe", processTitle, live: seen(live) };
      expect(resolveComposerTarget(input)).toBe(target);
      expect(resolveComposerAgentLabelKind(input)).toBe(live);
    });
});

describe("agy", () => {
  it.each([
    { command: "powershell.exe", launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } },
    { command: "pwsh.exe", agentKind: "antigravity" },
    { command: "pwsh.exe", agentKind: "gemini" },
    { command: "C:/Users/me/AppData/Local/agy/bin/agy.exe" },
    { command: "pwsh.exe", processTitle: "agy.exe" },
    { command: "pwsh.exe", live: { liveAgentKind: "antigravity", liveAgentSeen: true } },
  ])("keeps several lines as one paste and names it Antigravity (%#)", input => {
    const target = resolveComposerTarget(input);
    expect(target).toBe("claude");
    expect(resolveComposerAgentLabelKind(input)).toBe("antigravity");
    expect(buildComposerPayload({ text: "one\ntwo", target }).body).toBe(`${PASTE_START}one\ntwo${PASTE_END}`);
  });
});

describe("shiftEnterSequence", () => {
  it("keeps the per-target sequences the terminal already relied on", () => {
    expect(shiftEnterSequence({ command: "codex" })).toBe(CODEX_SHIFT_ENTER);
    expect(shiftEnterSequence({ command: "claude" })).toBe(`${PASTE_START}\n${PASTE_END}`);
    expect(shiftEnterSequence({ command: "pwsh" })).toBe(`${PASTE_START}\n${PASTE_END}`);
  });
});

describe("normalizeComposerText", () => {
  it("normalises line endings, trailing spaces and the trailing newline", () => {
    expect(normalizeComposerText("a  \r\nb\t\r\n\n")).toBe("a\nb");
  });

  it("leaves multibyte text intact", () => {
    expect(normalizeComposerText("日本語のテキスト 🐈")).toBe("日本語のテキスト 🐈");
  });

  it("keeps blank lines inside the body", () => {
    expect(normalizeComposerText("a\n\nb")).toBe("a\n\nb");
  });
});

describe("expandCodexTabs", () => {
  it("keeps the original length until the sender knows the live target", () => {
    const body = buildComposerPayload({ text: "\tfirst\t\tlast\nx\ty", target: "codex" }).body;
    expect(body).toBe("\tfirst\t\tlast" + CODEX_SHIFT_ENTER + "x\ty");
    expect(expandCodexTabs(body)).toBe("    first        last" + CODEX_SHIFT_ENTER + "x    y");
  });

  it.each(["\t", "\t\t", "\x1b[B\t\r", "a\t\x13b", "\x1b[200~a\tb\x1b[201~"])(
    "leaves literal keys and terminal control sequences unchanged (case %#)", text => {
      expect(expandCodexTabs(text)).toBe(text);
    },
  );
});

describe("buildComposerPayload", () => {
  it("wraps Claude input in a bracketed paste", () => {
    expect(buildComposerPayload({ text: "one\ntwo", target: "claude" })).toEqual({
      body: `${PASTE_START}one\ntwo${PASTE_END}`,
      submitKey: "\r",
      foldedNewlines: false,
    });
  });

  it("keeps an empty final column until the Codex writer expands tabs", () => {
    const table = "item\tvalue\na\t1\nb\t\nc\t3\nd\t4";
    const payload = buildComposerPayload({ text: table, target: "codex" });
    expect(payload.body).toBe(table.split("\n").join(CODEX_SHIFT_ENTER));
    expect(expandCodexTabs(payload.body)).toBe(table.replace(/\t/g, "    ").split("\n").join(CODEX_SHIFT_ENTER));
    expect(buildComposerPayload({ text: "\t\t", target: "codex" }).body).toBe("");
    for (const target of ["claude", "shell"] as const) {
      expect(buildComposerPayload({ text: table, target })).toEqual(
        buildComposerPayload({ text: table.replace("b\t", "b"), target }));
    }
  });

  it("sends Codex newlines as its Shift+Enter key report", () => {
    expect(buildComposerPayload({ text: "one\ntwo", target: "codex" }).body)
      .toBe(`one${CODEX_SHIFT_ENTER}two`);
  });

  it("folds newlines to spaces for a shell and says so", () => {
    expect(buildComposerPayload({ text: "git add .\ngit commit", target: "shell" })).toEqual({
      body: "git add . git commit",
      submitKey: "\r",
      foldedNewlines: true,
    });
  });

  it("submits every target with a bare CR", () => {
    // The composers do not send submitKey themselves: they hand the body to
    // pane.send_text with enter:true, and that writes "\r". A target that ever
    // needs a different submit key has to stop using enter:true, so pin the
    // assumption here rather than discovering it as a pane that never submits.
    for (const target of ["claude", "codex", "shell"] as const) {
      expect(buildComposerPayload({ text: "x", target }).submitKey).toBe("\r");
    }
  });

  it("does not claim to have folded a single-line shell command", () => {
    expect(buildComposerPayload({ text: "ls", target: "shell" }).foldedNewlines).toBe(false);
  });

  it("sends nothing at all for empty or whitespace-only text", () => {
    for (const text of ["", "   ", "\n\n"]) {
      expect(buildComposerPayload({ text, target: "claude" })).toEqual({
        body: "",
        submitKey: "",
        foldedNewlines: false,
      });
    }
  });
});

describe("composerKeyIntent", () => {
  it("submits on Enter and breaks the line on Shift+Enter", () => {
    expect(composerKeyIntent({ key: "Enter" })).toBe("submit");
    expect(composerKeyIntent({ key: "Enter", shiftKey: true })).toBe("newline");
  });

  it("never submits while an IME conversion is open", () => {
    expect(composerKeyIntent({ key: "Enter", isComposing: true })).toBe("none");
    expect(composerKeyIntent({ key: "Enter", keyCode: 229 })).toBe("none");
    expect(composerKeyIntent({ key: "Escape", isComposing: true })).toBe("none");
  });

  it("closes on Escape and ignores everything else", () => {
    expect(composerKeyIntent({ key: "Escape" })).toBe("close");
    expect(composerKeyIntent({ key: "a" })).toBe("none");
    expect(composerKeyIntent({ key: "Enter", ctrlKey: true })).toBe("none");
  });
});

describe("resolveComposerAgentLabelKind", () => {
  it("names the agent even when it borrows another agent's input shape", () => {
    // Grok Build takes Claude's bracketed paste, but the composer must not
    // tell the operator they are typing at Claude.
    expect(resolveComposerTarget({ command: "pwsh.exe", agentKind: "grok" })).toBe("claude");
    expect(resolveComposerAgentLabelKind({ command: "pwsh.exe", agentKind: "grok" })).toBe("grok");
    expect(resolveComposerAgentLabelKind({ command: "pwsh.exe", agentKind: "claude-codex" })).toBe("claude-codex");
  });

  it("recognises grok from the launch command and resume env too", () => {
    expect(resolveComposerAgentLabelKind({ command: "C:/Users/x/.grok/bin/grok.exe" })).toBe("grok");
    expect(resolveComposerAgentLabelKind({ command: "pwsh.exe", launchEnv: { MYCMUX_RESUME: "grok" } })).toBe("grok");
  });

  it("falls back to the input shape for everything else", () => {
    expect(resolveComposerAgentLabelKind({ command: "pwsh.exe", agentKind: "claude" })).toBe("claude");
    expect(resolveComposerAgentLabelKind({ command: "pwsh.exe", agentKind: "codex" })).toBe("codex");
    expect(resolveComposerAgentLabelKind({ command: "pwsh.exe" })).toBe("shell");
  });
});
