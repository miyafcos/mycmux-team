// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runningSessions, useKindGrouping } from "../../src/components/layout/useKindGrouping";
import { forgetKindAnswers } from "../../src/components/layout/kindGroupingScreen";
import type { GroupingAnalysisResult } from "../../src/components/layout/tabGrouping";
import { updateBrowserTabTitle } from "../../src/lib/browserTabTitles";
import { noteHumanSent } from "../../src/lib/humanSent";
import * as ipc from "../../src/lib/ipc";
import * as tabNames from "../../src/lib/tabNames";
import { useTabNameStore } from "../../src/lib/tabNameStore";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useLauncherDirsStore } from "../../src/stores/launcherDirsStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { PaneTab, Workspace } from "../../src/types";

const reads = vi.hoisted(() => ({
  parents: vi.fn<() => Promise<Record<string, string>>>(),
  judge: vi.fn(),
  events: new Map<string, () => void>(),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async (command: string) => {
    if (command === "read_grouping_spawn_parents") return reads.parents();
    if (command === "run_tab_sweep_judge") return reads.judge();
    if (command === "human_sent_snapshot") return { since: 0, sent: {} };
    return {};
  }),
}));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: vi.fn(async (event: string, callback: () => void) => {
    reads.events.set(event, callback);
    return () => { if (reads.events.get(event) === callback) reads.events.delete(event); };
  }),
  emit: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: () => ({
    label: "main",
    onMoved: async (fn: () => void) => { reads.events.set("moved", fn); return () => reads.events.delete("moved"); },
    onScaleChanged: async (fn: () => void) => { reads.events.set("scaled", fn); return () => reads.events.delete("scaled"); },
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const tab = (id: string, more: Partial<PaneTab> = {}): PaneTab => ({
  id, sessionId: `s-${id}`, type: "terminal", agentId: "shell-starter", label: id, labelSource: "user",
  origin: { kind: "human" }, ...more,
});
const workspace = (tabs: PaneTab[]): Workspace => ({
  id: "a", name: "机", nameSource: "auto", gridTemplateId: "1x1", status: "running", createdAt: 1,
  panes: [{ id: "p", agentId: "shell-starter", sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs }],
  splitColumns: [["p"]],
});
const entry = { id: "r", section: "anken", label: "北斗学院", path: "C:/work/hokuto" };
const stored = { project: "ひかりスタ", attribute: "編集・制作", name: "仕事", number: 0,
  previous: "", namedAt: 1, askedAt: 1, textAt: 1, count: 1, countedTo: 0 };
const setTabs = (...tabs: PaneTab[]) => useWorkspaceListStore.setState({ workspaces: [workspace(tabs)] });
const shown: GroupingAnalysisResult[] = [];
const show = (result: GroupingAnalysisResult) => { shown.push(result); };
function latest() {
  const { parsed } = shown[shown.length - 1];
  if (parsed.status !== "ok") throw new Error(parsed.reason);
  return parsed.plans[0].groups[0];
}
let current: ReturnType<typeof useKindGrouping>;
function Panel({ untouched, confirming = false }: { untouched: boolean; confirming?: boolean }) {
  current = useKindGrouping({ enabled: true, paused: false, confirming, untouched, show });
  return null;
}
let root: Root;
const render = (untouched = true) => act(async () => root.render(<Panel untouched={untouched} />));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  root = createRoot(document.createElement("div"));
  shown.length = 0;
  forgetKindAnswers();
  reads.parents.mockReset().mockResolvedValue({});
  reads.judge.mockReset();
  vi.stubGlobal("screen", { width: 2048 });
  vi.stubGlobal("devicePixelRatio", 1);
  vi.stubGlobal("innerWidth", 1800);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(ipc, "getWindowFragments").mockResolvedValue([]);
  vi.spyOn(ipc, "getPtyMetadataSnapshot").mockResolvedValue({});
  vi.spyOn(tabNames, "loadKeptTabNames").mockResolvedValue();
  useAiSettingsStore.setState({ aiEnabled: false });
  useWorkspaceListStore.setState({ activeWorkspaceId: "a" });
  setTabs(tab("a", { agentKind: "claude" }));
  useUiStore.setState({ activePaneId: "s-a", sidebarCollapsed: true });
  useTabNameStore.setState({ names: {} });
  useLauncherDirsStore.setState({ view: { doc: { entries: [entry] } } as never, loading: false });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  useSettingsStore.setState({ groupingCapacityByDisplay: {
    "2048@1": { count: 4, rows: 1 }, "3440@1": { count: 8, rows: 1 }, "3440@2": { count: 6, rows: 2 },
  } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("keeping the kind plans current", () => {
  it("shows a local plan before the log supplies a parent, then puts the child behind it", async () => {
    const log = deferred<Record<string, string>>();
    reads.parents.mockReturnValueOnce(log.promise);
    setTabs(tab("a", { agentKind: "claude" }), tab("child", { agentKind: "codex", origin: undefined }));
    await render();
    expect(latest().layout?.columns).toHaveLength(2);
    await act(async () => log.resolve({ child: "a" }));
    expect(latest().layout?.columns.map(column => column.panes[0].tabIds)).toEqual([["a", "child"]]);
  });

  it("checks human sends for a hidden child whose only parent record is a closed tab", async () => {
    reads.parents.mockResolvedValue({ orphan: "", answered: "" });
    setTabs(tab("a", { agentKind: "claude" }),
      tab("orphan", { agentKind: "codex", origin: undefined, delegatedAt: 10 }),
      tab("answered", { agentKind: "codex", origin: undefined, delegatedAt: 10, agentSessionId: "sent-child" }));
    await render();
    expect(invoke).toHaveBeenCalledWith("read_grouping_spawn_parents", {
      tabIds: ["a", "orphan", "answered"], includeOrigins: true,
    });
    expect(latest().layout?.columns.map(column => column.panes[0].tabIds)).toEqual([["a", "orphan", "answered"]]);
    await act(async () => noteHumanSent("s-answered", "sent-child"));
    expect(latest().layout?.columns.map(column => column.panes[0].tabIds)).toEqual([["a", "orphan"], ["answered"]]);
  });

  it("keeps the same plan and saved layout as a browser's title changes", async () => {
    setTabs(tab("a", { agentKind: "claude" }),
      tab("web", { type: "web", agentId: "web", presetId: "browser", label: "ブラウザ", labelSource: undefined }));
    await render();
    await act(async () => root.render(<Panel untouched confirming />));
    const { workspaces, layoutRevision } = useWorkspaceListStore.getState();
    const { metadata } = usePaneMetadataStore.getState();
    const plans = shown.length;
    expect(plans).toBeGreaterThan(0);
    for (const title of ["残り 2 秒", "残り 1 秒"]) {
      await act(async () => updateBrowserTabTitle("web", title));
      expect(useWorkspaceListStore.getState().layoutRevision).toBe(layoutRevision);
      expect(useWorkspaceListStore.getState().workspaces).toBe(workspaces);
      expect(usePaneMetadataStore.getState().metadata).toBe(metadata);
      expect(shown).toHaveLength(plans);
    }
  });

  it("updates the same tabs as a running agent, conversation, folder and saved kind become known", async () => {
    const a = tab("a");
    const b = tab("b");
    setTabs(a, b);
    useTabNameStore.setState({ names: { [tabNames.tabNameKey(a, { agentSessionId: "conversation" })]: stored } });
    await render();
    expect(latest().layout?.columns).toHaveLength(1);
    await act(async () => usePaneMetadataStore.getState().setVolatileMetadata("s-b",
      { liveAgentKind: "agy", ptyAlive: true }));
    expect(latest().layout?.columns).toHaveLength(2);
    await act(async () => usePaneMetadataStore.getState().setMetadata("s-a", { agentSessionId: "conversation" }));
    expect(shown[shown.length - 1].scan.tabs[0].agentSessionId).toBe("conversation");
    await act(async () => setTabs(a));
    expect(latest().title).toBe("ひかりスタ");
    await act(async () => usePaneMetadataStore.getState().setMetadata("s-a", { cwd: entry.path }));
    expect(shown[shown.length - 1].scan.tabs[0]).toMatchObject({ agentSessionId: "conversation", cwd: entry.path });
    expect(latest().title).toBe("北斗学院");
    await act(async () => usePaneMetadataStore.getState().clearAgentSessionId("s-a"));
    expect(shown[shown.length - 1].scan.tabs[0].cwd).toBe(entry.path);
    expect(latest().title).toBe("机");
    await act(async () => setTabs(a, tab("b", { lastProcess: "agy" })));
    await act(async () => usePaneMetadataStore.setState({ volatileMetadata: {} }));
    expect(latest().layout?.columns).toHaveLength(2);
    await act(async () => setTabs(a, b));
    expect(latest().layout?.columns).toHaveLength(1);
    await act(async () => setTabs(a, tab("b", { agentKind: "codex" })));
    expect(latest().layout?.columns).toHaveLength(2);
  });

  it("refreshes the project when only the account changes", async () => {
    const first = tab("a", { agentKind: "claude", agentSessionId: "same", agentAccountId: "one" });
    const second = { ...first, agentAccountId: "two" };
    setTabs(first);
    useTabNameStore.setState({ names: {
      [tabNames.tabNameKey(first)]: stored,
      [tabNames.tabNameKey(second)]: { ...stored, project: "北斗学院" },
    } });
    await render();
    expect(latest().title).toBe("ひかりスタ");
    await act(async () => setTabs(second));
    expect(latest().title).toBe("北斗学院");
  });

  it.each(["folders", "names"])("waits for both reads, with %s first, then checks the latest tabs", async (first) => {
    const names = deferred<void>();
    const folders = deferred<boolean>();
    vi.mocked(tabNames.loadKeptTabNames).mockReturnValue(names.promise);
    useAiSettingsStore.setState({ aiEnabled: true });
    useLauncherDirsStore.setState({ view: null });
    vi.spyOn(useLauncherDirsStore.getState(), "load").mockReturnValue(folders.promise);
    await render();
    expect(shown.length).toBeGreaterThan(0);
    expect(reads.judge).not.toHaveBeenCalled();
    const saved = tab("a", { agentKind: "claude", agentSessionId: "saved" });
    await act(async () => setTabs(saved, tab("b", { agentKind: "codex", cwd: entry.path })));
    const readNames = () => {
      useTabNameStore.setState({ names: { [tabNames.tabNameKey(saved)]: stored } });
      names.resolve();
    };
    const readFolders = () => {
      useLauncherDirsStore.setState({ view: { doc: { entries: [entry] } } as never });
      folders.resolve(true);
    };
    await act(async () => first === "names" ? readNames() : readFolders());
    expect(reads.judge).not.toHaveBeenCalled();
    await act(async () => first === "names" ? readFolders() : readNames());
    expect(latest().layout?.columns).toHaveLength(2);
    expect(reads.judge).not.toHaveBeenCalled();
  });

  it("never treats a missing terminal list as a successful empty list", async () => {
    vi.spyOn(ipc, "listRunningSessionIds").mockResolvedValueOnce(null as never).mockResolvedValueOnce([]);
    expect(await runningSessions()).toBeUndefined();
    expect(await runningSessions()).toEqual(new Set());
  });

  it("tracks monitor, scale and usable width and checks the display again at save time", async () => {
    const save = vi.spyOn(useSettingsStore.getState(), "setGroupingCapacity");
    await render();
    const width = current.characters;
    vi.stubGlobal("innerWidth", 1200);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(current.characters).toBeLessThan(width);
    vi.stubGlobal("screen", { width: 3440 });
    await act(async () => reads.events.get("moved")!());
    expect(current.choice).toEqual({ count: 8, rows: 1 });
    vi.stubGlobal("devicePixelRatio", 2);
    await act(async () => reads.events.get("scaled")!());
    expect(current.choice).toEqual({ count: 6, rows: 2 });
    await render(false);
    await act(async () => useSettingsStore.setState({ groupingCapacityByDisplay: { "3440@2": { count: 3, rows: 1 } } }));
    expect(current.choice).toEqual({ count: 6, rows: 2 });
    await render(true);
    expect(current.choice).toEqual({ count: 3, rows: 1 });
    vi.stubGlobal("screen", { width: 2560 });
    await act(async () => current.keep({ count: 5, rows: 1 }));
    expect(save).toHaveBeenCalledWith("2560@2", { count: 5, rows: 1 });
    expect(current.choice).toEqual({ count: 5, rows: 1 });
  });

  it("counts saved peer conversations without waiting for an unrelated terminal snapshot", async () => {
    setTabs(tab("menu", { type: "launcher" }));
    vi.mocked(ipc.getWindowFragments).mockResolvedValue([{
      window_label: "peer", workspaces: [{
        id: "b", name: "机", grid_template_id: "1x1", created_at: 1,
        panes: [{ agent_id: "shell", label: null, tabs: [
          { agent_id: "shell", type: "terminal", agent_kind: "codex" },
          { agent_id: "shell", type: "web", session_id: "web" },
        ] }],
      }],
    }]);
    vi.mocked(ipc.getPtyMetadataSnapshot).mockReturnValue(deferred<ipc.PtyMetadataSnapshot>().promise);
    await render();
    expect(current.otherWindows).toBe(1);
    expect(ipc.getPtyMetadataSnapshot).not.toHaveBeenCalled();
  });

  it("refreshes peer conversations on registry changes, reanalysis and fragment publication", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const peer = (count: number): ipc.WindowFragment[] => [{ window_label: "peer", workspaces: [{
      id: "b", name: "机", grid_template_id: "1x1", created_at: 1,
      panes: [{ agent_id: "shell", label: null,
        tabs: Array.from({ length: count }, (_, index): ipc.PaneTabConfig => ({
          agent_id: "shell", type: "terminal", session_id: `peer-${index}`, agent_kind: index ? "claude" : undefined,
        })),
      }],
    }] }];
    vi.mocked(ipc.getPtyMetadataSnapshot).mockResolvedValue({
      "peer-0": { session_id: "peer-0", live_agent_kind: "agy", agent_active: true, cwd: "" },
    });
    const late = deferred<ipc.WindowFragment[]>();
    vi.mocked(ipc.getWindowFragments).mockResolvedValueOnce(peer(1)).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(peer(2)).mockResolvedValueOnce(peer(3)).mockResolvedValue([]);
    await render();
    expect(current.otherWindows).toBe(1);
    await act(async () => reads.events.get(ipc.WINDOW_REGISTRY_CHANGED_EVENT)!());
    await act(async () => current.reanalyze());
    expect(current.otherWindows).toBe(2);
    await act(async () => late.resolve(peer(4)));
    expect(current.otherWindows).toBe(2);
    await act(async () => { reads.events.get(ipc.WINDOW_REGISTRY_CHANGED_EVENT)!(); });
    expect(current.otherWindows).toBe(3);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(current.otherWindows).toBe(0);
  });
});
