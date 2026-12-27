import { describe, expect, it } from "vitest";
import { getTabDisplayFullLabel, getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";
import { observedTabMark } from "../../src/lib/tabMark";
import { shownName } from "../../src/lib/autoNameOwnership";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";

describe("pane display priority", () => {
  const tab = { label: "toolx-test-1", labelSource: "ai" as const, displayName: "検査", sessionId: "s", cwd: "C:\\toolx\\work", agentId: "shell-starter" };
  const volatile = { s: { processTitle: "process" } };
  it("prioritizes user labels, then display names, control labels, then service and folder", () => {
    expect(getTabDisplayLabel({ ...tab, labelSource: "user" }, true, {}, volatile)).toBe("toolx-test-1");
    expect(getTabDisplayLabel(tab, true, {}, volatile)).toBe("検査");
    expect(getTabDisplayLabel({ ...tab, displayName: undefined }, true, {}, volatile)).toBe("toolx-test-1");
    expect(getTabDisplayLabel({ ...tab, label: undefined, displayName: undefined }, true, {}, volatile)).toBe("bash · work");
    expect(getTabDisplayLabel({ ...tab, label: "", displayName: undefined })).toBe("bash · work");
    expect(getTabDisplayLabel({ ...tab, label: undefined, displayName: undefined }, false)).toBe("bash · work");
  });
  it("distinguishes the picker from the shell it opened without overriding a name", () => {
    const picker = { type: "launcher" as const, agentId: "shell-starter" };
    const terminal = { ...picker, type: "terminal" as const, launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" } };
    expect(getTabDisplayLabel(picker)).toBe("起動先を選択");
    expect(getTabDisplayLabel(terminal)).toBe("bash");
    expect(getTabDisplayLabel({ ...terminal, label: "確認用", labelSource: "user" })).toBe("確認用");
    expect(getTabDisplayLabel({ ...terminal, cwd: "D:/作業" })).toBe("bash · 作業");
  });
  it.each([
    ["claude", "Claude Code"], ["claude-codex", "claude-codex"], ["codex", "Codex"], ["grok", "Grok"],
  ] as const)("names an unnamed %s tab by its service and folder", (agentKind, service) => {
    const unnamed = { sessionId: "s", agentId: "shell-starter", type: "terminal" as const, agentKind, cwd: "C:\\dev\\mycmux\\" };
    expect(getTabDisplayLabel(unnamed, true, {}, {})).toBe(service + " · mycmux");
  });
  it("names a plain terminal by the shell it runs", () => {
    const plain = { sessionId: "s", agentId: "shell-starter", type: "terminal" as const, cwd: "/Users/x/mycmux" };
    for (const [processTitle, shell] of [["powershell.exe", "PowerShell"], ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "PowerShell"], ["zsh", "zsh"], ["node", "bash"]] as const) {
      expect(getTabDisplayLabel(plain, true, {}, { s: { processTitle } })).toBe(shell + " · mycmux");
    }
    // A CLI that was seen to leave outranks the saved kind.
    expect(getTabDisplayLabel({ ...plain, agentKind: "codex" }, true, {}, { s: { processTitle: "zsh", ptyAlive: true, liveAgentKind: null, liveAgentSeen: true } })).toBe("zsh · mycmux");
  });
  it("keeps the service it was opened for while the CLI starts in a shell", () => {
    const opened = { sessionId: "s", agentId: "shell-starter", type: "terminal" as const, cwd: "D:/mycmux", launchEnv: { MYCMUX_LAUNCH_TARGET: "claude" } };
    for (const processTitle of ["bash.exe", "cmd.exe", "node"]) {
      for (const live of [{ liveAgentKind: null, liveAgentObservationKnown: true }, { liveAgentKind: undefined, liveAgentObservationKnown: false }]) {
        expect(getTabDisplayLabel(opened, true, {}, { s: { processTitle, ptyAlive: true, ...live } })).toBe("Claude Code · mycmux");
        expect(getTabDisplayLabel({ ...opened, launchEnv: undefined, agentKind: "codex" }, true, {}, { s: { processTitle, ptyAlive: true, ...live } })).toBe("Codex · mycmux");
        expect(observedTabMark({ ...opened, agentKind: "claude" }, { ptyAlive: true, ...live })).toMatchObject({ kind: "claude", dormant: false });
      }
    }
    expect(getTabDisplayLabel(opened, true, {}, { s: { processTitle: "bash.exe", ptyAlive: true, liveAgentKind: null, liveAgentSeen: true } })).toBe("bash · mycmux");
    expect(observedTabMark({ ...opened, agentKind: "claude" }, { ptyAlive: true, liveAgentKind: null, liveAgentSeen: true })).toBeNull();
    expect(observedTabMark({ ...opened, agentKind: "claude" }, { ptyAlive: false })).toMatchObject({ kind: "claude", dormant: true });
  });
  it("never shows the placeholder that automatic naming saves", () => {
    const unknown = { sessionId: "s", agentId: "shell-starter", type: "terminal" as const, agentKind: "codex" as const, cwd: "D:/mycmux",
      displayName: "作業内容未取得・3", displayNameSource: "auto" as const };
    expect(getTabDisplayLabel(unknown, true, {}, {})).toBe("Codex · mycmux");
    expect(getTabDisplayFullLabel(unknown, true, {}, {})).toBe("Codex · mycmux");
    expect(getTabDisplayLabel({ ...unknown, label: "ひかりスタ", labelSource: "launch" }, true, {}, {})).toBe("ひかりスタ");
    expect(unknown.displayName).toBe("作業内容未取得・3");
    expect(shownName("作業内容未取得・ほか2")).toBe("名前未定・ほか2");
  });
  it("does not cut a long service and folder name into the placeholder", () => {
    const long = { sessionId: "s", agentId: "shell-starter", type: "terminal" as const, agentKind: "claude-codex" as const,
      cwd: "D:/a-very-long-project-folder-name", displayName: "作業内容未取得", displayNameSource: "auto" as const };
    expect(getTabDisplayLabel(long, true, {}, {})).toBe("claude-codex · a-very-long-project-folder-name");
  });
  it("gives the same name to a caller that passes no metadata", () => {
    const unnamed = { sessionId: "shared", agentId: "shell-starter", type: "terminal" as const, agentKind: "codex" as const };
    usePaneMetadataStore.setState({ metadata: { shared: { cwd: "D:/mycmux" } } });
    try {
      expect(getTabDisplayLabel(unnamed)).toBe("Codex · mycmux");
    } finally { usePaneMetadataStore.setState({ metadata: {} }); }
  });
  it("never changes input control fields", () => {
    const before = structuredClone(tab);
    getTabDisplayLabel(tab);
    expect(tab).toEqual(before);
  });
});
