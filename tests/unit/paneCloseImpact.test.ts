import { describe, expect, it } from "vitest";
import type { Pane } from "../../src/types";
import { closingTabLabel } from "../../src/lib/closingTabLabel";
import { collectLiveAgentTabs, collectPaneCloseVictims, paneCloseImpactMessage } from "../../src/lib/paneCloseImpact";
import { sampleSeat } from "../helpers/sampleSeat";

function pane(tabs: Pane["tabs"], activeTabId = tabs[0]?.id ?? ""): Pane {
  return { id: "pane-1", agentId: "shell", sessionId: tabs[0]?.sessionId ?? "", tabs, activeTabId };
}

function tab(id: string, overrides: Partial<Pane["tabs"][number]> = {}) {
  return { id, sessionId: `session-${id}`, agentId: "shell", label: id, ...overrides };
}

describe("collectPaneCloseVictims", () => {
  it("returns no victims for idle shell tabs", () => {
    expect(collectPaneCloseVictims([pane([tab("idle")])], {})).toEqual([]);
  });

  it("includes a working tab", () => {
    expect(collectPaneCloseVictims([pane([tab("working")])], {
      "session-working": { processIsShell: false },
    }, {}, { "session-working": sampleSeat("working") })).toEqual([{ sessionId: "session-working", label: "working", reason: "working" }]);
  });

  it("includes an agent tab even when it is not currently working", () => {
    expect(collectPaneCloseVictims([pane([tab("agent", { agentKind: "codex" })])], {}))
      .toEqual([{ sessionId: "session-agent", label: "agent", reason: "agent" }]);
  });

  it("handles mixed tabs and includes the active tab", () => {
    const tabs = [tab("active", { agentKind: "claude" }), tab("working"), tab("idle")];
    expect(collectPaneCloseVictims([pane(tabs, "active")], {
      "session-working": { processIsShell: false },
    }, {}, { "session-working": sampleSeat("working") })).toEqual([
      { sessionId: "session-active", label: "active", reason: "agent" },
      { sessionId: "session-working", label: "working", reason: "working" },
    ]);
  });

  it("keeps the running count in the warning without repeating the tab list", () => {
    const tabs = ["a", "b", "c", "d", "e", "f"].map(id => tab(id, { agentKind: "codex" }));
    const victims = collectPaneCloseVictims([pane(tabs)], {});
    expect(paneCloseImpactMessage(victims)).toBe("稼働中のタブが 6 個あります。閉じると、まとめて終了します。");
    expect(tabs.map(row => closingTabLabel(row, {}, {}))).toEqual(tabs.map(row => row.label + "（Codex）"));
  });

  it("uses the live service, falling back to the saved or declared one for a stopped or unopened tab", () => {
    const saved = tab("A", { agentKind: "claude" });
    expect(closingTabLabel(saved, {}, { "session-A": { liveAgentKind: "grok", ptyAlive: true } })).toBe("A（Grok）");
    expect(closingTabLabel(saved, {}, { "session-A": { liveAgentKind: "grok", ptyAlive: false } })).toBe("A（Claude Code）");
    expect(closingTabLabel(tab("B", { agentKind: "claude-codex" }), {}, {
      "session-B": { liveAgentKind: "claude", ptyAlive: true },
    })).toBe("B（claude-codex）");
    expect(closingTabLabel(tab("C"), { "session-C": { agentKind: "codex" } }, {})).toBe("C（Codex）");
    expect(closingTabLabel(tab("D", { lastProcess: "agy" }), {}, {})).toBe("D（agy）");
    expect(closingTabLabel(tab("E", { lifecycle: "declared", declaredTarget: "grok" }), {}, {})).toBe("E（Grok）");
    expect(closingTabLabel(tab("F", { type: "web", presetId: "gemini" }), {}, {})).toBe("F（Gemini）");
    expect(closingTabLabel(tab("G", { launchEnv: { MYCMUX_RESUME: "claude-codex" } }), {}, {})).toBe("G（claude-codex）");
    expect(closingTabLabel(tab("H", { agentId: "gemini" }), {}, {})).toBe("H（Gemini CLI）");
    expect(closingTabLabel(tab("Codex", { agentKind: "codex" }), {}, {})).toBe("Codex");
  });

  it("counts active and background live agent tabs for a pane close", () => {
    const tabs = [tab("active", { agentKind: "claude" }), tab("codex", { agentKind: "codex" }), tab("shell")];
    expect(collectLiveAgentTabs([pane(tabs, "active")], {
      "session-active": { agentKind: "claude", processIsShell: false },
      "session-codex": { agentKind: "codex", processIsShell: false },
      "session-shell": { processIsShell: false },
    })).toEqual([
      { sessionId: "session-active", label: "active", reason: "agent" },
      { sessionId: "session-codex", label: "codex", reason: "agent" },
    ]);
  });

  it("counts an agy tab, known only from the live observation, beside other agents", () => {
    const tabs = [tab("claude", { agentKind: "claude" }), tab("agy")];
    expect(collectLiveAgentTabs([pane(tabs, "claude")], {}, {
      "session-agy": { liveAgentKind: "antigravity", ptyAlive: true },
    }).map((victim) => victim.label)).toEqual(["claude", "agy"]);
  });
});
