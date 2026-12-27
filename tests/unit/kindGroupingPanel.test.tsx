// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  judged: [] as Array<(raw: string) => void>,
  fragments: [] as unknown[],
  sessions: [] as string[],
  commands: [] as string[],
  readSessions: null as (() => Promise<string[]>) | null,
  preparations: 0,
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn((command: string) => {
    harness.commands.push(command);
    if (command === "run_tab_sweep_judge") return new Promise((resolve) => { harness.judged.push(resolve); });
    if (command === "list_running_session_ids") return harness.readSessions?.() ?? Promise.resolve(harness.sessions);
    if (command === "get_window_fragments") return Promise.resolve(harness.fragments);
    if (command === "human_sent_snapshot") return Promise.resolve({ since: 0, sent: {} });
    if (command === "launcher_dirs_get") return Promise.resolve({ doc: { entries: [] } });
    if (command === "tab_names_load" || command === "get_pty_metadata_snapshot"
      || command === "read_grouping_spawn_parents") return Promise.resolve({});
    return Promise.resolve(true);
  }),
}));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));

vi.mock("../../src/components/layout/groupingBoundary", async (importOriginal) => {
  const { groupingBoundary } = await importOriginal<typeof import("../../src/components/layout/groupingBoundary")>();
  return { groupingBoundary: {
    ...groupingBoundary,
    prepare: (...args: Parameters<typeof groupingBoundary.prepare>) => {
      harness.preparations++;
      return groupingBoundary.prepare(...args);
    },
  } };
});

import * as appConfirmation from "../../src/lib/appConfirmation";
import { GROUPING_SCAN_TIMEOUT_MS } from "../../src/lib/groupingPrecompute";
import { clearLauncherDraft, setLauncherDraft } from "../../src/lib/launcherDrafts";
import { tabGroupingStrings } from "../../src/components/dashboard/dashboardStrings";
import { TabGroupingPanel } from "../../src/components/layout/TabGroupingPanel";
import * as kindScreen from "../../src/components/layout/kindGroupingScreen";
import { displayKey, forgetKindAnswers } from "../../src/components/layout/kindGroupingScreen";
import { __resetPersistenceCoordinatorForTests, markPersistentSchemaSupported } from "../../src/lib/workspacePersistenceCoordinator";
import * as tabDisplay from "../../src/lib/tabDisplayLabel";
import { useTabNameStore } from "../../src/lib/tabNameStore";
import { tabNameKey } from "../../src/lib/tabNames";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useLauncherDirsStore } from "../../src/stores/launcherDirsStore";
import { __resetGroupingRuntimeForTests, recordPersistentSchemaState, useGroupingRuntimeStore } from "../../src/stores/groupingRuntimeStore";
import { applyExternalStoreUpdate } from "../../src/stores/syncedPersist";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Pane, PaneTab, Workspace } from "../../src/types";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

function tab(id: string, more: Partial<PaneTab> = {}): PaneTab {
  return { id, sessionId: `session-${id}`, agentId: "shell-starter", type: "terminal", label: id, labelSource: "user",
    agentKind: "claude", agentSessionId: `conversation-${id}`, origin: { kind: "human" }, ...more };
}
const pane = (id: string, tabs: PaneTab[]): Pane =>
  ({ id: `pane-${id}`, agentId: "shell-starter", sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs });
const workspace = (id: string, panes: Pane[]): Workspace => ({
  id, name: `机${id}`, nameSource: "auto", gridTemplateId: "1x1", status: "running", createdAt: 1,
  panes, splitColumns: panes.map((item) => [item.id]),
});
const launcher: PaneTab = { id: "menu", sessionId: "session-menu", agentId: "shell-starter", type: "launcher" };

/** Three conversations of one project and one of another, a launch menu in its own workspace. */
function layout(): Workspace[] {
  return [
    workspace("a", [pane("a1", [tab("t1")]), pane("a2", [tab("t2")])]),
    workspace("b", [pane("b1", [tab("t3")]), pane("b2", [tab("t4")])]),
    workspace("c", [pane("c1", [launcher])]),
  ];
}
const stored = (project: string) => ({
  name: "仕事", number: 0, project, attribute: project === "北斗学院" ? "整理・事務" : "編集・制作",
  previous: "", namedAt: 1, askedAt: 1, textAt: 1, count: 1, countedTo: 0,
});
const allNames = () => Object.fromEntries(["t1", "t2", "t3", "t4"]
  .map((id) => [tabNameKey(tab(id)), stored(id === "t4" ? "北斗学院" : "ひかりスタ")]));

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
async function mount(onClose = () => {}): Promise<void> {
  const container = document.createElement("div");
  document.body.replaceChildren(container);
  root = createRoot(container);
  await act(async () => root!.render(<TabGroupingPanel open visible onClose={onClose} />));
  await settle();
}
async function unmount(): Promise<void> {
  if (root) await act(async () => root!.unmount());
  root = null;
}
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button")];
function button(label: string): HTMLButtonElement {
  const found = buttons().find((item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
  if (!found) throw new Error(`Button missing: ${label}`);
  return found;
}
async function click(target: HTMLElement): Promise<void> {
  await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
}
const cards = () => [...document.querySelectorAll<HTMLElement>('[role="radio"][data-strategy]')];
const count = () => Number(document.querySelector(".cmux-tab-grouping-stepper output")!.textContent);
const names = () => [...document.querySelectorAll('[role="radio"][aria-checked="true"] .cmux-tab-grouping-names li')]
  .map((item) => item.textContent);
const text = () => document.body.textContent ?? "";
const spaces = () => useWorkspaceListStore.getState().workspaces;
async function setCount(target: number): Promise<void> {
  for (let step = 0; step < 10 && count() !== target; step++) {
    await click(button(count() < target ? tabGroupingStrings.kindMore : tabGroupingStrings.kindFewer));
  }
  expect(count()).toBe(target);
}

const columns = (item: Workspace) => item.splitColumns!.map((column) =>
  column.map((id) => item.panes.find((candidate) => candidate.id === id)!.tabs.map((t) => t.id)));
const arrangement = () => spaces().map((item) => ({ name: item.name, columns: columns(item) }));
const replaceLayout = (workspaces: Workspace[]) => useWorkspaceListStore.setState((state) => ({
  workspaces, layoutRevision: state.layoutRevision + 1,
}));

async function rename(from: string, to: string) {
  await click(button(`${tabGroupingStrings.renameLabel}: ${from}`));
  const input = document.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, to);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const press = (keyCode: number) => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode, bubbles: true })); });
  // On a Mac the Enter that accepts a conversion comes after its end, marked only by the key code.
  await press(229);
  expect(input.isConnected).toBe(true);
  await press(13);
  await settle();
}

async function confirmAndApply() {
  await click(button(tabGroupingStrings.confirmPlan));
  expect(button(tabGroupingStrings.apply).disabled).toBe(false);
  await click(button(tabGroupingStrings.apply));
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  Object.assign(harness, { judged: [], commands: [], fragments: [], readSessions: null, preparations: 0 });
  forgetKindAnswers();
  __resetGroupingRuntimeForTests();
  __resetPersistenceCoordinatorForTests();
  markPersistentSchemaSupported(1);
  recordPersistentSchemaState({ loadedSchemaVersion: 1, migrationComplete: true });
  const previous = useWorkspaceListStore.getState();
  useWorkspaceListStore.setState({ workspaces: layout(), layoutRevision: previous.layoutRevision + 1,
    activeWorkspaceId: "a", lastActivePaneByWorkspace: {} });
  harness.sessions = layout().flatMap((item) => item.panes.flatMap((itemPane) => itemPane.tabs.map((itemTab) => itemTab.sessionId)));
  useUiStore.setState({ activePaneId: "session-t1", lastActivePaneId: "session-t1" });
  useTabNameStore.setState({ names: allNames() });
  useLauncherDirsStore.setState({ view: { doc: { entries: [] } } as never });
  useSettingsStore.setState({ groupingCapacityByDisplay: {}, groupingApplyAnimationEnabled: false });
  useAiSettingsStore.setState({ aiEnabled: true });
});
afterEach(async () => {
  await unmount();
  appConfirmation.cancelAppConfirmations();
  document.body.replaceChildren();
  clearLauncherDraft(launcher.id);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("tab rearrangement by kind", () => {
  it("opens on it, without the attribute way, and shows each plan's workspaces", async () => {
    await mount();
    expect([...document.querySelectorAll("[data-grouping-preset]")].map((item) => item.textContent))
      .toEqual(["種類ごと", "おすすめ", "稼働中だけ", "メインだけ"]);
    expect(button(tabGroupingStrings.presetKind).getAttribute("aria-pressed")).toBe("true");
    expect(cards()[0].dataset.strategy).toBe("kind");
    expect(text()).toContain("1 つの幅 約");
    await setCount(3);
    expect(cards()[0].textContent).toContain(tabGroupingStrings.kindPlanCount(2));
    expect(names()).toEqual(["ひかりスタ (3)", "北斗学院 (1)"]);
    expect(text()).toContain(tabGroupingStrings.kindTotal(3, 2));
  });

  it("shows the project once and uses service names from the other views", async () => {
    const items = layout();
    items[0].panes[0].tabs[0].label = "国語の動画直し · ひかりスタ";
    items[0].panes[1].tabs[0].agentKind = "codex";
    replaceLayout(items);
    await mount();
    const first = document.querySelector("[data-tab-id='t1']")!;
    expect(first.textContent?.match(/ひかりスタ/g)).toHaveLength(1);
    expect(first.querySelector(".cmux-tab-grouping-live-agent")?.textContent).toBe("Claude Code");
    expect(document.querySelector("[data-tab-id='t2'] .cmux-tab-grouping-live-agent")?.textContent).toBe("Codex");
  });

  it("splits again when the number changes, without asking the AI, and remembers it for this monitor", async () => {
    await mount();
    await setCount(1);
    expect(names()).toHaveLength(4);
    expect(button("2 段").disabled).toBe(true);
    await setCount(2);
    expect(button("2 段").disabled).toBe(false);
    await click(button("2 段"));
    expect(Object.values(useSettingsStore.getState().groupingCapacityByDisplay)).toEqual([{ count: 2, rows: 2 }]);
    expect(harness.judged).toHaveLength(0);
    await unmount();
    await mount();
    expect(count()).toBe(2);
    expect(button("2 段").getAttribute("aria-pressed")).toBe("true");
  });

  it("reloads distinct saved capacities by monitor width and scale and applies the saved rows", async () => {
    const changeDisplay = (width: number, scale: number) => {
      vi.stubGlobal("screen", { width });
      vi.stubGlobal("devicePixelRatio", scale);
    };
    changeDisplay(2048, 1);
    await mount();
    await setCount(4);
    await click(button("2 段"));
    await unmount();
    changeDisplay(3440, 1);
    await mount();
    await setCount(8);
    await unmount();
    changeDisplay(3440, 1.5);
    await mount();
    await setCount(6);
    await unmount();
    applyExternalStoreUpdate(useSettingsStore, { groupingCapacityByDisplay: {} });
    await useSettingsStore.persist.rehydrate();
    expect(useSettingsStore.getState().groupingCapacityByDisplay).toEqual({
      "2048@1": { count: 4, rows: 2 }, "3440@1": { count: 8, rows: 1 }, "3440@1.5": { count: 6, rows: 1 },
    });
    changeDisplay(2048, 1);
    await mount();
    expect(count()).toBe(4);
    expect(button("2 段").getAttribute("aria-pressed")).toBe("true");
    await confirmAndApply();
    expect(columns(spaces()[0])).toEqual([[["t1"], ["t3"]], [["t2"], ["t4"]]]);
  });

  it.each(["edit", "confirm"])("retains the displayed number and rows for the current %s", async (mode) => {
    await mount();
    await setCount(4);
    await click(button(mode === "edit" ? tabGroupingStrings.editPlan : tabGroupingStrings.confirmPlan));
    await act(async () => useSettingsStore.getState().setGroupingCapacity(displayKey(), { count: 2, rows: 2 }));
    expect(count()).toBe(4);
    expect(button("1 段").getAttribute("aria-pressed")).toBe("true");
    if (mode === "edit") {
      await click(button(tabGroupingStrings.backToCompare));
      expect(count()).toBe(2);
      expect(button("2 段").getAttribute("aria-pressed")).toBe("true");
    } else {
      await click(button(tabGroupingStrings.apply));
      expect(columns(spaces()[0])).toEqual([[["t1"]], [["t2"]], [["t3"]], [["t4"]]]);
    }
  });

  it("keeps working with the new selection if storing it fails after discarding an edit", async () => {
    await mount();
    await setCount(3);
    await click(button(tabGroupingStrings.editPlan));
    await rename("ひかりスタ", "変更した机");
    vi.spyOn(appConfirmation, "confirm").mockResolvedValue(true);
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "mycmux-settings") throw new DOMException("full", "QuotaExceededError");
      write.call(this, key, value);
    });
    await click(button(tabGroupingStrings.kindMore));
    expect(count()).toBe(4);
    expect(names()).toEqual(["ひかりスタ (4)"]);
    expect(text()).toContain(tabGroupingStrings.kindSaveFailed);
    await click(button("2 段"));
    expect(button("2 段").getAttribute("aria-pressed")).toBe("true");
    expect(text()).toContain(tabGroupingStrings.kindSaveFailed);
  });

  it("splits again while nothing is edited, when a tab is closed", async () => {
    await mount();
    await setCount(10);
    expect(names().join()).toContain("4");
    const next = layout();
    next[1] = workspace("b", [pane("b2", [tab("t4")])]);
    await act(async () => useWorkspaceListStore.setState((state) => ({ workspaces: next, layoutRevision: state.layoutRevision + 1 })));
    await settle();
    expect(names().join()).toContain("3");
  });

  it("keeps moves of pinned panes in the applied review after changing presets", async () => {
    useAiSettingsStore.setState({ aiEnabled: false });
    const pinned = ["t1", "t2", "t3", "t4"].map(id => ({ ...pane(id, [tab(id)]), pinnedTabId: id }));
    replaceLayout([workspace("a", pinned)]);
    await mount();
    await setCount(4);
    await click(button("2 段"));
    await confirmAndApply();
    expect(columns(spaces()[0])).toEqual([[["t1"], ["t3"]], [["t2"], ["t4"]]]);
    await unmount();
    await mount();
    await click(button(tabGroupingStrings.presetRecommended));
    await click(button(tabGroupingStrings.undoReview));
    expect(text()).toContain(tabGroupingStrings.sideBySideDiffCount(0, 2));
    expect(document.querySelector(".cmux-tab-grouping-sidebyside")?.getAttribute("data-line-count")).toBe("2");
    await click(button(tabGroupingStrings.confirmAfter));
    expect(document.querySelectorAll(".cmux-tab-grouping-chip.is-moved")).toHaveLength(2);
  });

  it("counts only changed positions, then shows zero and disables apply on reopening", async () => {
    await mount();
    await setCount(4);
    await click(button(tabGroupingStrings.confirmPlan));
    expect(text()).toContain(tabGroupingStrings.confirmSummary(2, 0, 2));
    expect(document.querySelectorAll(".is-after .cmux-tab-grouping-chip.is-moved")).toHaveLength(2);
    expect(document.querySelector(".is-after [data-tab-id='t1']")?.classList.contains("is-moved")).toBe(false);
    await click(button(tabGroupingStrings.apply));
    const arranged = arrangement();
    await unmount();
    await mount();
    await click(button(tabGroupingStrings.confirmPlan));
    expect(text()).toContain(tabGroupingStrings.confirmSummary(0, 0, 4));
    expect(button(tabGroupingStrings.apply).disabled).toBe(true);
    expect(document.querySelector(".cmux-tab-grouping-chip.is-moved, .cmux-tab-grouping-movebadge")).toBeNull();
    await click(button(tabGroupingStrings.apply));
    expect(arrangement()).toEqual(arranged);
    await click(button(tabGroupingStrings.backToEdit));
    await rename("ひかりスタ", "変更した机");
    await click(button(tabGroupingStrings.goConfirm));
    expect(button(tabGroupingStrings.apply).disabled).toBe(false);
    await click(button(tabGroupingStrings.apply));
    expect(spaces()[0].name).toBe("変更した机");
  });

  it("uses the workspace name instead of a pane ID for a same-column move", async () => {
    const items = layout();
    const id = "00000000-0000-4000-8000-000000000001";
    items[0] = workspace("a", [{ ...pane("a1", [tab("t1"), tab("t2")]), id }]);
    replaceLayout(items);
    await mount();
    await setCount(2);
    await click(button("2 段"));
    await click(button(tabGroupingStrings.confirmPlan));
    expect(text()).not.toContain(id);
    expect(document.querySelector(".is-after [data-tab-id='t2'] .cmux-tab-grouping-movebadge")?.textContent)
      .toBe(tabGroupingStrings.moveBadgePanes("机a", "t2"));
  });

  it("excludes a closing launcher from the kept count and names a draft in the tray", async () => {
    await mount();
    await setCount(4);
    await click(button(tabGroupingStrings.editPlan));
    expect(text()).toContain(tabGroupingStrings.editSummary(2, 2, 0));
    await click(button(tabGroupingStrings.goConfirm));
    expect(text()).toContain(tabGroupingStrings.confirmSummary(2, 0, 2));
    await unmount();
    setLauncherDraft(launcher.id, "query", "草案");
    await mount();
    expect(names()).toEqual(["ひかりスタ (4)", "机c (1)"]);
    expect(document.querySelector("[data-tab-id='menu']")?.classList.contains("is-unassigned")).toBe(false);
    await click(button(tabGroupingStrings.editPlan));
    expect(text()).toContain(tabGroupingStrings.editSummary(2, 3, 0));
    expect(document.querySelector(".cmux-tab-grouping-tray .is-unassigned")).toBeNull();
    expect(document.querySelector(".cmux-tab-grouping-tray button")?.getAttribute("aria-label")).toBe("起動先を選択");
    expect(document.querySelector(".cmux-tab-grouping-tray button")?.textContent).toContain("起動先を選択");
  });

  it.each([
    tabGroupingStrings.kindFewer, tabGroupingStrings.kindMore, "2 段", tabGroupingStrings.presetRecommended, tabGroupingStrings.close,
  ])(
    "waits for one answer and leaves the edit and choices alone on cancel for %s", async (label) => {
      const close = vi.fn();
      useAiSettingsStore.setState({ aiEnabled: false });
      await mount(close);
      await setCount(3);
      await click(button(tabGroupingStrings.editPlan));
      await rename("ひかりスタ", "直した名前");
      const dialog = () => document.querySelector("[data-cmux-app-confirmation]");
      const askTwice = async () => {
        const action = button(label);
        await act(async () => { action.click(); action.click(); });
        expect(dialog()?.textContent).toContain(label === tabGroupingStrings.close
          ? tabGroupingStrings.discardOnClose : tabGroupingStrings.kindDiscardEdits);
      };
      const expectEdit = () => {
        expect(close).not.toHaveBeenCalled();
        expect(count()).toBe(3);
        expect(button("1 段").getAttribute("aria-pressed")).toBe("true");
        expect(button(tabGroupingStrings.presetKind).getAttribute("aria-pressed")).toBe("true");
        expect(text()).toContain("直した名前");
      };
      await askTwice();
      expectEdit();
      await click(button("キャンセル"));
      expect(dialog()).toBeNull();
      expectEdit();
      await askTwice();
      await click(button("捨てる"));
      expect(dialog()).toBeNull();
      if (label === tabGroupingStrings.close) {
        expect(close).toHaveBeenCalledOnce();
      } else {
        expect(close).not.toHaveBeenCalled();
        expect(text()).not.toContain("直した名前");
        if (label === tabGroupingStrings.kindFewer) expect(count()).toBe(2);
        else if (label === tabGroupingStrings.kindMore) expect(count()).toBe(4);
        else expect(button(label).getAttribute("aria-pressed")).toBe("true");
      }
    },
  );

  it("counts conversations in other windows even when this one has only a launcher", async () => {
    replaceLayout([workspace("a", [pane("a1", [launcher])])]);
    useUiStore.setState({ activePaneId: launcher.sessionId, lastActivePaneId: launcher.sessionId });
    harness.fragments = [{ window_label: "w2", workspaces: [{ id: "x", panes: [{ tabs: [
      { type: "terminal", agent_kind: "codex" }, { type: "web" },
    ] }] }] }];
    await mount();
    expect(cards()).toHaveLength(0);
    expect(text()).toContain(tabGroupingStrings.kindOtherWindows(1));
    expect(text()).not.toContain(tabGroupingStrings.kindCloses(1, 1));
  });

  it("says what closes and what stays in other windows, applies, undoes, and can apply again", async () => {
    harness.fragments = [{ window_label: "w2", workspaces: [{ id: "x", panes: [{ tabs: [
      { type: "terminal", agent_kind: "claude" }, { type: "terminal", agent_kind: "codex" },
    ] }] }] }];
    const original = structuredClone(spaces());
    await mount();
    await setCount(10);
    expect(text()).toContain("閉じる: 空の起動メニュー 1 個・ワークスペース 2 つ");
    expect(text()).toContain("ほかのウィンドウに 2 個");
    await confirmAndApply();
    const applied = arrangement();
    expect(harness.commands).toContain("list_running_session_ids");
    expect(spaces()).toHaveLength(1);
    expect(spaces()[0].splitColumns).toHaveLength(4);
    await unmount();
    await mount();
    await click(button(tabGroupingStrings.undo));
    expect(spaces().map((item) => [item.id, item.name])).toEqual(original.map((item) => [item.id, item.name]));
    await confirmAndApply();
    expect(arrangement()).toEqual(applied);
  });

  it("locks the confirmed proposal while reading terminals and drops the reply on close", async () => {
    const close = vi.fn();
    const original = arrangement();
    let reply!: (sessions: string[]) => void;
    harness.readSessions = () => new Promise((resolve) => { reply = resolve; });
    await mount(close);
    await setCount(4);
    await confirmAndApply();
    for (const label of [tabGroupingStrings.kindMore, "2 段", tabGroupingStrings.presetRecommended,
      tabGroupingStrings.backToEdit, tabGroupingStrings.analyzeAgain, tabGroupingStrings.apply]) {
      expect(button(label).disabled).toBe(true);
    }
    await click(button(tabGroupingStrings.close));
    expect(close).toHaveBeenCalledOnce();
    await act(async () => reply(harness.sessions));
    await settle();
    expect(arrangement()).toEqual(original);
    expect(useGroupingRuntimeStore.getState().undo).toBeNull();
  });

  it("does not apply a reply from a panel that was unmounted while waiting", async () => {
    const original = arrangement();
    let reply!: (sessions: string[]) => void;
    harness.readSessions = () => new Promise((resolve) => { reply = resolve; });
    await mount();
    await confirmAndApply();
    await unmount();
    await mount();
    await setCount(4);
    await click(button("2 段"));
    await act(async () => reply(harness.sessions));
    await settle();
    expect(arrangement()).toEqual(original);
    expect(button("2 段").getAttribute("aria-pressed")).toBe("true");
  });

  it("invalidates the pending request when a tab arrives and requires the new proposal to be confirmed", async () => {
    let reply!: (sessions: string[]) => void;
    harness.readSessions = () => new Promise((resolve) => { reply = resolve; });
    useAiSettingsStore.setState({ aiEnabled: false });
    await mount();
    await setCount(10);
    await confirmAndApply();
    const next = layout();
    next[0].panes[0].tabs.push(tab("new"));
    await act(async () => replaceLayout(next));
    await act(async () => reply(harness.sessions));
    await settle();
    expect(spaces()).toEqual(next);
    expect(names().join()).toContain("5");
    harness.readSessions = null;
    await confirmAndApply();
    expect(spaces()[0].panes).toHaveLength(5);
  });

  it("keeps the previous result read-only until the new proposal is back on screen", async () => {
    await mount();
    await setCount(4);
    await confirmAndApply();
    const record = useGroupingRuntimeStore.getState().undo;
    expect(record?.status).toBe("available");
    await act(async () => root!.render(<TabGroupingPanel open={false} visible={false} onClose={() => {}} />));
    await act(async () => root!.render(<TabGroupingPanel open visible onClose={() => {}} />));
    await settle();
    await click(button("2 段"));
    const prepared = harness.preparations;
    await click(button(tabGroupingStrings.undoReview));
    expect(harness.preparations).toBe(prepared);
    expect(button(tabGroupingStrings.apply).disabled).toBe(true);
    expect(button(tabGroupingStrings.stepConfirm).disabled).toBe(true);
    await click(button(tabGroupingStrings.apply));
    expect(spaces()[0].splitColumns).toHaveLength(4);
    expect(useGroupingRuntimeStore.getState().undo).toBe(record);
    await click(button(tabGroupingStrings.backToProposal));
    await confirmAndApply();
    expect(harness.preparations).toBe(prepared + 1);
    expect(columns(spaces()[0])).toEqual([[["t1"], ["t3"]], [["t2"], ["t4"]]]);
  });

  it("rebuilds on both additions and removals while confirming an unedited proposal", async () => {
    useAiSettingsStore.setState({ aiEnabled: false });
    await mount();
    await setCount(10);
    for (const add of [true, false]) {
      await click(button(tabGroupingStrings.confirmPlan));
      expect(button(tabGroupingStrings.apply).disabled).toBe(false);
      const next = layout();
      if (add) next[0].panes[0].tabs.push(tab("new"));
      await act(async () => replaceLayout(next));
      await settle();
      expect(names().join()).toContain(add ? "5" : "4");
      expect(buttons().some((item) => item.textContent === tabGroupingStrings.apply)).toBe(false);
    }
    expect(harness.preparations).toBe(2);
  });

  it("asks before closing with unsaved edits, but not when applying them", async () => {
    const close = vi.fn();
    const confirm = vi.spyOn(appConfirmation, "confirm").mockResolvedValue(false);
    await mount(close);
    await setCount(3);
    await click(button(tabGroupingStrings.editPlan));
    await rename("ひかりスタ", "変更した机");
    await click(button(tabGroupingStrings.close));
    expect(confirm).toHaveBeenCalledWith(tabGroupingStrings.discardOnClose, { okLabel: "捨てる" });
    expect(close).not.toHaveBeenCalled();
    expect(text()).toContain("変更した机");
    await click(button(tabGroupingStrings.goConfirm));
    await click(button(tabGroupingStrings.apply));
    expect(close).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
    expect(spaces()[0].name).toBe("変更した机");
  });

  it.each(["reject", "timeout"])("can retry when the terminal query fails (%s)", async (failure) => {
    await mount();
    await setCount(4);
    await click(button(tabGroupingStrings.confirmPlan));
    const original = arrangement();
    harness.readSessions = () => failure === "reject" ? Promise.reject(new Error("offline")) : new Promise(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { button(tabGroupingStrings.apply).click(); });
      if (failure === "timeout") await act(async () => { await vi.advanceTimersByTimeAsync(GROUPING_SCAN_TIMEOUT_MS); });
    } finally {
      vi.useRealTimers();
    }
    expect(text()).toContain(tabGroupingStrings.kindSessionsFailed);
    expect(button(tabGroupingStrings.apply).disabled).toBe(false);
    expect(arrangement()).toEqual(original);
    harness.readSessions = null;
    await click(button(tabGroupingStrings.apply));
    expect(spaces()).toHaveLength(1);
  });

  it("keeps a late launcher draft, explains the refusal and rebuilds before retrying", async () => {
    await mount();
    await setCount(4);
    await click(button(tabGroupingStrings.confirmPlan));
    setLauncherDraft(launcher.id, "query", "書きかけ");
    await click(button(tabGroupingStrings.apply));
    expect(text().split(tabGroupingStrings.kindDraftChanged)).toHaveLength(2);
    expect(text()).not.toContain(tabGroupingStrings.ticketInvalidated);
    expect(button(tabGroupingStrings.apply).disabled).toBe(true);
    expect(spaces()).toHaveLength(3);
    await click(button(tabGroupingStrings.analyzeAgain));
    expect(names()).toEqual(["ひかりスタ (4)", "机c (1)"]);
    await confirmAndApply();
    expect(spaces().map((item) => item.name)).toEqual(["ひかりスタ", "机c"]);
    expect(spaces()[1].panes[0].tabs[0].id).toBe(launcher.id);
  });

  it("drops the undo button with one line saying why, once the layout changes", async () => {
    await mount();
    await setCount(10);
    await click(button(tabGroupingStrings.confirmPlan));
    await click(button(tabGroupingStrings.apply));
    await unmount();
    await mount();
    expect(buttons().some((item) => item.textContent === tabGroupingStrings.undo)).toBe(true);
    await act(async () => useWorkspaceListStore.setState((state) => ({
      workspaces: state.workspaces.map((item) => ({ ...item, panes: item.panes.slice(1), splitColumns: item.splitColumns!.slice(1) })),
      layoutRevision: state.layoutRevision + 1,
    })));
    await settle();
    expect(buttons().some((item) => item.textContent === tabGroupingStrings.undo)).toBe(false);
    expect(text()).toContain(tabGroupingStrings.kindUndoExpired);
  });

  it("explains an expired undo even after switching to recommended", async () => {
    useAiSettingsStore.setState({ aiEnabled: false });
    await mount();
    await setCount(4);
    await confirmAndApply();
    await unmount();
    await mount();
    await click(button(tabGroupingStrings.presetRecommended));
    expect(button(tabGroupingStrings.undo).disabled).toBe(false);
    const [item] = spaces();
    await act(async () => replaceLayout([{ ...item, panes: item.panes.slice(0, -1), splitColumns: item.splitColumns!.slice(0, -1) }]));
    await settle();
    expect(buttons().some((item) => item.textContent === tabGroupingStrings.undo)).toBe(false);
    expect(text().split(tabGroupingStrings.kindUndoExpired)).toHaveLength(2);
  });

  const askAbout4 = () => {
    const { [tabNameKey(tab("t4"))]: _removed, ...known } = allNames();
    useTabNameStore.setState({ names: known });
    const next = layout();
    next[1].panes[1].tabs[0].label = "北斗学院の請求";
    useWorkspaceListStore.setState((state) => ({ workspaces: next, layoutRevision: state.layoutRevision + 1 }));
  };
  const answer4 = () => act(async () => harness.judged[0](JSON.stringify({
    projects: [{ name: "ひかりスタ", short: "ひかり", attribute: "編集・制作" }, { name: "北斗学院", short: "北斗", attribute: "整理・事務" }],
    panes: ["ひかりスタ", "ひかりスタ", "ひかりスタ", "北斗学院"].map((project, index) => ({ id: `p${index + 1}`, project })),
    bundles: [],
  })));

  it("asks the AI only for tabs without a project, and splits again when the answer comes", async () => {
    askAbout4();
    await mount();
    expect(harness.judged).toHaveLength(1);
    expect(text()).toContain(tabGroupingStrings.kindAsking);
    await setCount(3);
    expect(names()).toEqual(["ひかりスタ (3)", "北斗学院の請求 (1)"]);
    await answer4();
    await settle();
    expect(names()).toEqual(["ひかりスタ (3)", "北斗学院 (1)"]);
    expect(harness.judged).toHaveLength(1);
  });

  it("updates the reopened panel from the same pending question without asking twice", async () => {
    askAbout4();
    await mount();
    await setCount(3);
    await unmount();
    await mount();
    expect(harness.judged).toHaveLength(1);
    expect(text()).toContain(tabGroupingStrings.kindAsking);
    await answer4();
    await settle();
    expect(names()).toEqual(["ひかりスタ (3)", "北斗学院 (1)"]);
    expect(harness.judged).toHaveLength(1);
  });

  it("keeps an untouched confirmation when only a late AI reply arrives", async () => {
    askAbout4();
    await mount();
    await setCount(3);
    await click(button(tabGroupingStrings.confirmPlan));
    await answer4();
    await settle();
    expect(button(tabGroupingStrings.apply).disabled).toBe(false);
    await click(button(tabGroupingStrings.apply));
    expect(spaces()[1].name).toBe("北斗学院の請求");
  });

  it("can be edited while the AI is asked, and the answer leaves the edit alone", async () => {
    askAbout4();
    await mount();
    await setCount(3);
    await click(button(tabGroupingStrings.editPlan));
    expect(button(tabGroupingStrings.goConfirm).disabled).toBe(false);
    const labels = () => buttons().map((item) => item.getAttribute("aria-label")).filter((label) => label?.startsWith(tabGroupingStrings.renameLabel));
    expect(labels()).toContain(`${tabGroupingStrings.renameLabel}: 北斗学院の請求`);
    await rename("北斗学院の請求", "経理の机");
    const before = labels();
    expect(before).toContain(`${tabGroupingStrings.renameLabel}: 経理の机`);
    await answer4();
    await settle();
    expect(labels()).toEqual(before);
    await click(button(tabGroupingStrings.goConfirm));
    await click(button(tabGroupingStrings.apply));
    expect(spaces()[1].name).toBe("経理の机");
  });

  it("applies the edited proposal before the answer and leaves it intact afterwards", async () => {
    askAbout4();
    await mount();
    await setCount(3);
    await click(button(tabGroupingStrings.editPlan));
    await rename("北斗学院の請求", "整えた机");
    await click(button(tabGroupingStrings.goConfirm));
    expect(text()).toContain(tabGroupingStrings.kindAsking);
    await click(button(tabGroupingStrings.apply));
    expect(spaces()[1].name).toBe("整えた机");
    const applied = arrangement();
    await answer4();
    await settle();
    expect(arrangement()).toEqual(applied);
  });

  it("uses the current folder registration over an older saved project with AI off", async () => {
    useAiSettingsStore.setState({ aiEnabled: false });
    const path = "C:/work/hokuto";
    replaceLayout([
      workspace("a", [pane("a1", [tab("t1", { cwd: path })])]),
      workspace("b", [pane("b1", [tab("t3", { cwd: path + "/text" })])]),
    ]);
    await mount();
    await setCount(2);
    expect(names()).toEqual(["ひかりスタ (2)"]);
    await act(async () => useLauncherDirsStore.setState({ view: { doc: { entries: [
      { id: "r", section: "anken", label: "北斗学院", path },
    ] } } as never }));
    expect(names()).toEqual(["北斗学院 (2)"]);
    await confirmAndApply();
    expect(spaces().map(item => item.name)).toEqual(["北斗学院"]);
    expect(harness.judged).toHaveLength(0);
  });

  it("works from what it knows with AI off", async () => {
    useAiSettingsStore.setState({ aiEnabled: false });
    useTabNameStore.setState({ names: {} });
    const path = "C:/work/hokuto";
    useLauncherDirsStore.setState({ view: { doc: { entries: [
      { id: "r", section: "anken", label: "北斗学院", path },
    ] } } as never });
    const mixed = layout();
    mixed[0].panes[0].tabs[0].cwd = path;
    mixed[1].panes[0].tabs[0].cwd = path;
    mixed[0].panes[1].tabs[0].cwd = "C:/misc/x";
    mixed[1].panes[1].tabs[0].cwd = "C:/misc/y";
    replaceLayout(mixed);
    await mount();
    await setCount(2);
    expect(cards()).not.toHaveLength(0);
    expect(names()).toContain("北斗学院 (2)");
    await confirmAndApply();
    const grouped = spaces().find((item) => item.name === "北斗学院")!;
    expect(columns(grouped)).toEqual([[["t1"]], [["t3"]]]);
    expect(harness.judged).toHaveLength(0);
  });

  function manyConversations(desks: number, size: number) {
    const tabs = Array.from({ length: desks * size }, (_, i) => tab(`t${i + 1}`));
    const workspaces = Array.from({ length: desks }, (_, index) =>
      workspace(String.fromCharCode(97 + index), tabs.slice(index * size, (index + 1) * size)
        .map((item) => pane(item.id, [item]))));
    replaceLayout(workspaces);
    harness.sessions = tabs.map((item) => item.sessionId);
    useTabNameStore.setState({ names: Object.fromEntries(tabs.map((item) => [tabNameKey(item), stored("ひかりスタ")])) });
  }

  it("reuses the project lookup for 45 tabs when only the count or rows change", async () => {
    manyConversations(9, 5);
    useSettingsStore.getState().setGroupingCapacity(displayKey(), { count: 8, rows: 1 });
    const lookup = vi.spyOn(kindScreen, "kindLabels");
    const label = vi.spyOn(tabDisplay, "getTabDisplayLabel");
    await mount();
    expect(lookup).toHaveBeenCalled();
    lookup.mockClear();
    label.mockClear();
    await click(button(tabGroupingStrings.kindMore));
    await click(button("2 段"));
    expect(names()).toHaveLength(5);
    expect(lookup).not.toHaveBeenCalled();
    expect(label.mock.calls.length).toBeLessThan(45);
    expect(harness.judged).toHaveLength(0);
    await act(async () => useTabNameStore.setState({ names: { ...useTabNameStore.getState().names } }));
    expect(lookup).toHaveBeenCalled();
  });

  it("renders a proposal for 45 tabs within one second and updates its cards within 200 ms", async () => {
    manyConversations(9, 5);
    useSettingsStore.getState().setGroupingCapacity(displayKey(), { count: 8, rows: 1 });
    // The quickest of five. Another program on the PC can only make a try slower, so one busy moment says nothing about this code.
    const quickest = async (run: () => Promise<void>, back: () => Promise<void>) => {
      const took: number[] = [];
      while (took.length < 5) {
        if (took.length) await back();
        const start = performance.now();
        await run();
        took.push(performance.now() - start);
      }
      return Math.min(...took);
    };
    const press = (label: string) => act(async () => { button(label).click(); });
    expect(await quickest(() => mount(), unmount)).toBeLessThan(1000);
    expect(names()).toHaveLength(6);
    expect(await quickest(() => press(tabGroupingStrings.kindMore), () => press(tabGroupingStrings.kindFewer))).toBeLessThan(200);
    expect(names()).toHaveLength(5);
    expect(harness.judged).toHaveLength(0);
  });

  it("drags to column ten, applies, undoes and repeats the same move", async () => {
    manyConversations(2, 6);
    useSettingsStore.getState().setGroupingCapacity(displayKey(), { count: 10, rows: 1 });
    const original = arrangement();
    const pointer = (type: string, x: number) => Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
      pointerId: 20, button: 0, isPrimary: true, clientX: x, clientY: 10, screenX: x, screenY: 10,
    });
    let target: HTMLElement | null = null;
    const hit = () => target;
    const hits = () => target ? [target] : [];
    const previous = ["elementFromPoint", "elementsFromPoint"].map((key) =>
      [key, Object.getOwnPropertyDescriptor(document, key)] as const);
    Object.defineProperties(document, {
      elementFromPoint: { configurable: true, value: hit },
      elementsFromPoint: { configurable: true, value: hits },
    });
    const move = async () => {
      await click(button(tabGroupingStrings.editPlan));
      const source = document.querySelector<HTMLElement>('.cmux-tab-grouping-editmap button[data-tab-id="t11"]')!;
      target = document.querySelector<HTMLElement>('.cmux-tab-grouping-editmap [data-drop-id="kind-0:9:0"]');
      expect(target?.querySelector('[data-tab-id="t10"]')).toBeTruthy();
      await act(async () => { source.dispatchEvent(pointer("pointerdown", 10)); });
      await act(async () => { window.dispatchEvent(pointer("pointermove", 80)); });
      await act(async () => { window.dispatchEvent(pointer("pointerup", 80)); });
      await settle();
      expect(document.querySelector('[data-drop-id="kind-0:9:0"] [data-tab-id="t11"]')).toBeTruthy();
      await click(button(tabGroupingStrings.kindFewer));
      expect(document.querySelector("[data-cmux-app-confirmation]")?.textContent).toContain(tabGroupingStrings.kindDiscardEdits);
      await click(button("キャンセル"));
      expect(count()).toBe(10);
      expect(document.querySelector('[data-drop-id="kind-0:9:0"] [data-tab-id="t11"]')).toBeTruthy();
      await click(button(tabGroupingStrings.goConfirm));
      expect(button(tabGroupingStrings.apply).disabled).toBe(false);
      await click(button(tabGroupingStrings.apply));
      expect(columns(spaces()[0])).toHaveLength(10);
      expect(columns(spaces()[0])[9]).toEqual([["t10", "t11"]]);
      expect(columns(spaces()[1])).toEqual([[["t12"]]]);
    };
    try {
      await mount();
      await move();
      const applied = arrangement();
      await unmount();
      await mount();
      await click(button(tabGroupingStrings.undo));
      expect(arrangement()).toEqual(original);
      await move();
      expect(arrangement()).toEqual(applied);
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(document, key, descriptor);
        else Reflect.deleteProperty(document, key);
      }
    }
  });

  it("goes back to the other ways and keeps that choice", async () => {
    useAiSettingsStore.setState({ aiEnabled: false });
    await mount();
    await click(button(tabGroupingStrings.presetRecommended));
    expect(document.querySelector(".cmux-tab-grouping-stepper")).toBeNull();
    expect(cards().every((card) => card.dataset.strategy !== "kind")).toBe(true);
    await unmount();
    await mount();
    expect(button(tabGroupingStrings.presetRecommended).getAttribute("aria-pressed")).toBe("true");
  });
});
