// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseOlderNames, TAB_NAME_VERSION } from "../../src/lib/autoNameOwnership";
import * as ipc from "../../src/lib/ipc";
import type { StoredTabName, WorkspaceConfig } from "../../src/lib/ipc";
import { getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";
import { useTabNameStore } from "../../src/lib/tabNameStore";
import { applyTabNames, commandName, keepCommandName, keepTabNames, loadKeptTabNames, namesHeld, namingObservation, shownTabName, startTabNames, tabNameKey } from "../../src/lib/tabNames";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { PaneTab, Workspace } from "../../src/types";

vi.mock("@tauri-apps/api/event", async original => ({
  ...await original<typeof import("@tauri-apps/api/event")>(),
  listen: async () => () => {},
}));

const kept = (name: string, project = "", number = 0): StoredTabName => ({
  name, number, project, attribute: "", previous: "", namedAt: 1, askedAt: 1, textAt: 1, count: 1, countedTo: 1,
});
const terminal = (id: string, over: Partial<PaneTab> = {}): PaneTab =>
  ({ id, sessionId: `pty-${id}`, agentId: "claude", type: "terminal", agentSessionId: `c-${id}`, ...over });

function open(tabs: PaneTab[]) {
  const workspace: Workspace = {
    id: "w1", name: "作業", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "p1", agentId: "claude", sessionId: tabs[0].sessionId, tabs, activeTabId: tabs[0].id }],
  };
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: "w1" });
}
const shown = () => useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.map(tab => tab.displayName);

beforeEach(() => {
  window.localStorage.clear();
  useSettingsStore.setState({ autoPaneNamingEnabled: true });
  useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: null });
  useTabNameStore.setState({ names: {}, presses: {} });
  useWorkspaceListStore.setState({ workspaces: [] });
  applyTabNames();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("names on the tabs of a window", () => {
  it("puts the kept name on its conversation and leaves a person's name alone", () => {
    open([terminal("a"), terminal("b", { label: "私の名前", labelSource: "user" })]);
    useTabNameStore.setState({ names: { [tabNameKey(terminal("a"))]: kept("国語の動画直し", "ひかりスタ"), [tabNameKey(terminal("b"))]: kept("別の名前") } });
    applyTabNames();
    expect(shown()).toEqual(["国語の動画直し · ひかりスタ", undefined]);
  });

  it("keeps the name of a reopened conversation until the CLI exit clears its ID", () => {
    const tab = terminal("a", { agentKind: "codex", agentId: "shell-starter" });
    open([tab]);
    useTabNameStore.setState({ names: { [tabNameKey(tab)]: kept("国語の動画直し", "ひかりスタ") } });
    applyTabNames();
    const live = (liveAgentKind: string | null, liveAgentSeen?: boolean) => {
      usePaneMetadataStore.setState({ volatileMetadata: { [tab.sessionId]: {
        ptyAlive: true, liveAgentObservationKnown: true, liveAgentKind, liveAgentSeen,
      } } });
      applyTabNames();
      return shown()[0];
    };
    try {
      expect(live(null)).toBe("国語の動画直し · ひかりスタ");
      expect(live("codex", true)).toBe("国語の動画直し · ひかりスタ");
      expect(live(null, true)).toBe("国語の動画直し · ひかりスタ");
      // A confirmed exit clears the conversation on the tab as well.
      useWorkspaceListStore.getState().setPaneAgentSessionFromMetadata(tab.sessionId, null, "confirmed-exit");
      expect(live(null, true)).toBeUndefined();
    } finally {
      usePaneMetadataStore.setState({ volatileMetadata: {} });
    }
  });

  it("keeps the conversation name through a shell reading while the saved ID is still on the tab", () => {
    const tab = terminal("opening", { agentId: "shell-starter", agentKind: "claude", agentAccountId: "first", cwd: "D:/work" });
    const key = tabNameKey(tab);
    const entry = kept("数学模試の点検項目整理", "北斗学院");
    const label = "数学模試の点検項目整理 · 北斗学院";
    open([tab]);
    useTabNameStore.setState({ names: { [key]: entry } });
    applyTabNames();
    const shell = namingObservation({ session_id: tab.sessionId, cwd: tab.cwd!, process_name: "cmd.exe",
      agent_active: false, live_agent_kind: null });
    try {
      usePaneMetadataStore.setState({ volatileMetadata: { [tab.sessionId]: { ...shell, processTitle: "cmd.exe" } } });
      applyTabNames();
      expect(shown()).toEqual([label]);
      expect(tabNameKey(tab)).toBe(key);
      expect(useTabNameStore.getState().names[key]).toEqual(entry);
      usePaneMetadataStore.setState({ volatileMetadata: { [tab.sessionId]: {
        ...shell, liveAgentKind: "claude", liveAgentSessionId: "another-conversation",
      } } });
      applyTabNames();
      expect(shown()).toEqual([undefined]);
    } finally {
      usePaneMetadataStore.setState({ volatileMetadata: {} });
    }
  });

  it("separates the same conversation number under different accounts and CLIs", () => {
    const a = terminal("a", { agentKind: "claude", agentAccountId: "first", agentSessionId: "same" });
    const b = terminal("b", { agentKind: "claude", agentAccountId: "second", agentSessionId: "same" });
    const c = terminal("c", { agentKind: "codex", agentAccountId: "first", agentSessionId: "same" });
    open([a, b, c]);
    useTabNameStore.setState({ names: {
      [tabNameKey(a)]: kept("国語の動画直し"),
      [tabNameKey(b)]: kept("数学の図版作り"),
      [tabNameKey(c)]: kept("英語の音声点検"),
    } });
    applyTabNames();
    expect(shown()).toEqual(["国語の動画直し", "数学の図版作り", "英語の音声点検"]);
  });

  it("keeps a real conversation number distinct from an equal provisional tab number", () => {
    const dormant = terminal("same", { agentSessionId: "same" });
    const provisional = terminal("same", { agentSessionId: undefined });
    expect(tabNameKey(dormant)).not.toBe(tabNameKey(provisional));
    expect(tabNameKey(dormant)).toBe(tabNameKey(terminal("reopened", { agentSessionId: "same" })));
  });

  it("takes the AI name away when the switch goes off", () => {
    open([terminal("a")]);
    useTabNameStore.setState({ names: { [tabNameKey(terminal("a"))]: kept("国語の動画直し") } });
    applyTabNames();
    useAiSettingsStore.setState({ tabNamingAiEnabled: false });
    applyTabNames();
    expect(shown()).toEqual([undefined]);
  });

  it("releases the saved name of a restored agy tab when naming is switched off", async () => {
    const label = "国語の動画直し · ひかりスタ";
    const { panes } = useWorkspaceLayoutStore.getState().restorePanes("w1", [{
      agent_id: "shell-starter", label: null, tabs: [{
        tab_id: "restored", agent_id: "shell-starter", last_process: "agy", cwd: "/work/教材",
        display_name: label, display_name_source: "auto",
      }],
    }], null, "1x1");
    const tab = panes[0].tabs[0];
    const opening = terminal("opening", { agentKind: "claude", displayName: "議事録の下書き", displayNameSource: "auto" });
    open([tab, opening]);
    vi.spyOn(ipc, "loadTabNames").mockResolvedValue({
      [tabNameKey(tab)]: kept("国語の動画直し", "ひかりスタ"),
      [tabNameKey(opening)]: kept("議事録の下書き"),
    });
    vi.useFakeTimers();
    const stop = startTabNames();
    try {
      // The rule-based scan must skip this tab even if it finishes before the first read.
      expect(shownTabName(opening)).toBe("議事録の下書き");
      await loadKeptTabNames();
      await vi.advanceTimersByTimeAsync(200);
      expect(shown()).toEqual([label, "議事録の下書き"]);
      useAiSettingsStore.setState({ tabNamingAiEnabled: false });
      await vi.advanceTimersByTimeAsync(200);
      expect(shown()).toEqual([undefined, undefined]);
      expect(getTabDisplayLabel(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0])).toBe("agy · 教材");
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("keeps a Claude title matching the current or previous name of a different conversation", () => {
    const old = "数学の図版作り";
    const current = "英語の音声点検";
    open([
      terminal("a", { displayName: old, displayNameSource: "auto" }),
      terminal("b", { displayName: current, displayNameSource: "auto" }),
    ]);
    useTabNameStore.setState({ names: { [tabNameKey(terminal("other"))]: { ...kept(current), previous: old } } });
    applyTabNames();
    useAiSettingsStore.setState({ aiEnabled: false });
    applyTabNames();
    expect(shown()).toEqual([old, current]);
  });

  it("does not claim a rule name that already matches the saved name", () => {
    const title = "数学の図版作り";
    const tab = terminal("same", { displayName: title, displayNameSource: "auto" });
    open([tab]);
    useTabNameStore.setState({ names: { [tabNameKey(tab)]: kept(title) } });
    applyTabNames();
    useAiSettingsStore.setState({ tabNamingAiEnabled: false });
    applyTabNames();
    expect(shown()).toEqual([title]);
  });

  it("restores the original Claude title in a window with no naming runner", () => {
    const title = "国語の動画直し";
    const detached = terminal("detached", { displayName: title, displayNameSource: "auto" });
    open([detached]);
    for (const next of ["数学の図版作り", "英語の音声点検"]) {
      useTabNameStore.setState({ names: { [tabNameKey(detached)]: kept(next) } });
      applyTabNames();
      expect(shown()).toEqual([next]);
    }
    useAiSettingsStore.setState({ tabNamingAiEnabled: false });
    applyTabNames();
    expect(shown()).toEqual([title]);
  });

  it("shows an agent's name that passes the rules while AI is off", () => {
    open([terminal("a", { label: "請求書の作り直し", labelSource: "ai" })]);
    useAiSettingsStore.setState({ aiEnabled: false });
    applyTabNames();
    expect(shown()).toEqual(["請求書の作り直し"]);
  });

  it("does nothing while automatic names are off", () => {
    open([terminal("a", { label: "請求書の作り直し", labelSource: "ai" })]);
    useSettingsStore.setState({ autoPaneNamingEnabled: false });
    useTabNameStore.setState({ names: { [tabNameKey(terminal("a"))]: kept("国語の動画直し") } });
    applyTabNames();
    expect(shown()).toEqual([undefined]);
  });

  it("takes only an agent's name that passes the rules", () => {
    expect(commandName({ label: "請求書の作り直し", labelSource: "ai" })).toBe("請求書の作り直し");
    expect(commandName({ label: "movie-fix6", labelSource: "launch" })).toBeUndefined();
    expect(commandName({ label: "請求書の作り直し", labelSource: "user" })).toBeUndefined();
  });

  it.each([
    ["0.91.4 の不具合直し", "ひかりスタ"],
    ["ログイン画面の不具合直し", "北斗学院の教材"],
    ["02 品質の基準作り", "ひかりスタ国語教材"],
  ])("shows a long AI name whole: %s", (name, project) => {
    useTabNameStore.setState({ names: { [tabNameKey(terminal("c"))]: kept(name, project) } });
    const label = `${name} · ${project}`;
    expect([...label].length).toBeGreaterThan(20);
    expect(getTabDisplayLabel({ displayName: label, displayNameSource: "auto" })).toBe(label);
  });

  it("holds a new name back while a tab is being renamed", () => {
    expect(namesHeld()).toBe(false);
    const strip = document.createElement("div");
    strip.setAttribute("data-pane-tab-strip", "p1");
    const input = strip.appendChild(document.createElement("input"));
    document.body.appendChild(strip);
    input.focus();
    expect(namesHeld()).toBe(true);
    strip.remove();
  });
});

describe("saving from two windows", () => {
  it("cancels a waiting review in the same write as an accepted command name", () => {
    const tab = terminal("a", { label: "数学の図版作り", labelSource: "ai" });
    const key = tabNameKey(tab);
    useTabNameStore.setState({ names: { [key]: { ...kept("国語の動画直し"), reviewAt: 601_000 } } });
    const save = vi.spyOn(ipc, "saveTabNames").mockResolvedValue({});
    keepCommandName(tab);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ [key]: expect.objectContaining({ name: tab.label, reviewAt: 0 }) });
  });

  it("sends only the count changes and ignores the earlier rename reply arriving last", async () => {
    const tab = terminal("a");
    const key = tabNameKey(tab);
    open([tab]);
    useTabNameStore.setState({ names: { [key]: { ...kept("国語の動画直し"), revision: 1 } } });
    const renamed = { ...kept("数学の図版作り"), revision: 2 };
    const counts = { count: 2, countedTo: 456, textAt: 123 };
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const save = vi.spyOn(ipc, "saveTabNames")
      .mockImplementationOnce(async () => {
        await delayed;
        return { [key]: renamed };
      })
      .mockResolvedValueOnce({ [key]: { ...renamed, ...counts, revision: 3 } });
    const rename = keepTabNames({ [key]: { name: renamed.name } });
    await keepTabNames({ [key]: counts });
    expect(save).toHaveBeenNthCalledWith(2, { [key]: counts });
    release();
    await rename;
    expect(useTabNameStore.getState().names[key]).toEqual({ ...renamed, ...counts, revision: 3 });
    applyTabNames();
    expect(shown()).toEqual([renamed.name]);
  });

  it("keeps the displayed and stored name when saving fails", async () => {
    const tab = terminal("a");
    const key = tabNameKey(tab);
    open([tab]);
    const original = kept("国語の動画直し");
    useTabNameStore.setState({ names: { [key]: original } });
    applyTabNames();
    vi.spyOn(ipc, "saveTabNames").mockRejectedValueOnce(new Error("save failed"));
    await expect(keepTabNames({ [key]: { name: "数学の図版作り" } })).rejects.toThrow("save failed");
    applyTabNames();
    expect(shown()).toEqual([original.name]);
    expect(useTabNameStore.getState().names[key]).toEqual(original);
  });
});

describe("names saved by an older version", () => {
  const config = (): WorkspaceConfig => ({
    id: "w1", name: "制作・ほか4", grid_template_id: "1x1", created_at: 1,
    panes: [{ agent_id: "claude", label: null, tabs: [
      { agent_id: "claude", label: "movie-0915-check", label_source: "user", delegated_by_tab_id: "parent" },
      { agent_id: "claude", label: "movie-0915-check", label_source: "user" },
      { agent_id: "claude", label: "確認用", label_source: "user", origin: { kind: "agent" } },
    ] }],
  });

  it("releases only old agent tabs whose whole label uses letters, digits and hyphens", () => {
    const workspace = config();
    const tabs = workspace.panes[0].tabs!;
    for (const label of ["review2", "review--2", "review_2"]) {
      tabs.push({ agent_id: "claude", label, label_source: "user", origin: { kind: "agent" } });
    }
    const [released] = releaseOlderNames([workspace], 0);
    expect(released.name_source).toBe("auto");
    expect(released.panes[0].tabs!.map(tab => tab.label_source)).toEqual([
      "launch", "user", "user", "launch", "launch", "user",
    ]);
  });

  it("repeats the conversion if the previous save failed and the version is still old", () => {
    const old = [config()];
    const first = releaseOlderNames(old);
    expect(first[0].panes[0].tabs![0].label_source).toBe("launch");
    expect(old[0].panes[0].tabs![0].label_source).toBe("user");
    expect(releaseOlderNames(old)).toEqual(first);
  });

  it("keeps a manual child name on a current version even after an empty first start", () => {
    expect(releaseOlderNames([], 0)).toEqual([]);
    const added = config();
    added.panes[0].tabs![0].label = "review-2";
    const [next] = releaseOlderNames([added], TAB_NAME_VERSION);
    expect(next.name_source).toBeUndefined();
    expect(next.panes[0].tabs![0]).toMatchObject({ label: "review-2", label_source: "user" });
  });
});
