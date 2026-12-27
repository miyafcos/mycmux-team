// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as trial from "../../src/lib/trialClosedTab";
import * as wire from "../../src/lib/agentWireProduct";
import * as ipc from "../../src/lib/ipc";
import * as core from "@tauri-apps/api/core";
import { makeAppShellKeydown } from "./fixtures/appShellKeydown";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { isEditableTarget } from "../../src/lib/keybindings";
import { useUiStore } from "../../src/stores/uiStore";
import { focusController } from "../../src/lib/focusController";
import { closePaneOperation } from "../../src/lib/paneCloseOperation";
import { reopenLatestClosedTab } from "../../src/lib/closedTabRestore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { ClosedTabsPanel } from "../../src/components/layout/ClosedTabsPanel";
import { closedTabsStrings as strings } from "../../src/components/workspace/terminalPaneStrings";
import { formatLocalDateTime } from "../../src/lib/ailog";
import { resetLayoutQuitForTests, stopNewLayoutOperations } from "../../src/lib/layoutQuit";
import { getClosedPaneEntries, popClosedPane, pushClosedTab, type ClosedFrom } from "../../src/stores/closedPaneStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Pane, PaneTab, Workspace } from "../../src/types";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), isTauri: () => false,
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/event")>(), listen: vi.fn().mockResolvedValue(() => {}),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function tab(id: string, overrides: Partial<PaneTab> = {}): PaneTab {
  return { id, sessionId: `pty-${id}`, agentId: "shell-starter", type: "terminal", label: id, ...overrides };
}

const pane: Pane = { id: "p", agentId: "shell-starter", sessionId: "pty-keep", activeTabId: "keep", tabs: [tab("keep")] };
const home: Workspace = { id: "w", name: "ひかりスタ", gridTemplateId: "1x1", status: "running", createdAt: 1,
  panes: [pane], splitColumns: [["p"]] };

function record(closed: PaneTab, from: ClosedFrom = "button"): void {
  pushClosedTab({ ...pane, tabs: [...pane.tabs, closed] }, closed, { workspaceId: home.id, workspaceName: home.name }, { from });
}

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const restoreClosedTab = useWorkspaceLayoutStore.getState().restoreClosedTab;
const rows = () => [...document.querySelectorAll<HTMLElement>("li[data-closed-tab]")];
const open = (row: HTMLElement) => act(async () => { row.querySelector("button")!.click(); });
const openTabIds = () => useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.map((t) => t.id);
const render = () => act(async () => root.render(<ClosedTabsPanel onClose={onClose} />));

beforeEach(() => {
  while (popClosedPane()) { /* empty the history */ }
  resetLayoutQuitForTests();
  onClose.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  useWorkspaceListStore.setState({ workspaces: [home], activeWorkspaceId: "w", lastActivePaneByWorkspace: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useWorkspaceLayoutStore.setState({ restoreClosedTab });
  resetLayoutQuitForTests();
  vi.restoreAllMocks();
});

describe("the list of closed tabs", () => {
  it("lists them newest first with what each was and where it was closed from", async () => {
    record(tab("older", { agentKind: "codex", agentSessionId: "talk" }), "sweep");
    record(tab("newer", { launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } }), "key");

    await render();

    const [first, second] = rows().map((row) => row.textContent!);
    const at = formatLocalDateTime(getClosedPaneEntries()[1].closedAt);
    expect(first).toContain("newer");
    expect(first).toContain(["agy", "ひかりスタ", at, strings.from.key].join(" ・ "));
    expect(first).toContain(strings.noConversation);
    expect(second).toContain("older");
    expect(second).toContain("Codex ・ ひかりスタ");
    expect(second).toContain(strings.from.sweep);
    expect(second).not.toContain(strings.noConversation);
  });

  it("names agy and warns when only its last process survived the restart", async () => {
    record(tab("saved", { lastProcess: "agy" }));
    await render();
    expect(rows()[0].textContent).toContain("agy ・ ひかりスタ");
    expect(rows()[0].textContent).toContain(strings.noConversation);
    await open(rows()[0]);
    const saved = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.find(item => item.id === "saved");
    expect(saved?.lastProcess).toBe("agy");
    expect(saved?.launchEnv).toBeUndefined();
  });

  it("says nothing about a conversation for a plain terminal, and says when the list is empty", async () => {
    await render();
    expect(document.body.textContent).toContain(strings.empty);

    await act(async () => record(tab("plain")));

    expect(rows()[0].textContent).toContain(strings.terminal);
    expect(rows()[0].textContent).not.toContain(strings.noConversation);
  });

  it("opens a terminal from the list without reporting a lost conversation", async () => {
    record(tab("terminal", { cwd: "/work", launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" } }));
    await render();
    expect(rows()[0].textContent).not.toContain(strings.noConversation);
    await open(rows()[0]);
    const restored = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.find(item => item.id === "terminal");
    expect(restored).toMatchObject({ cwd: "/work", launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" } });
  });

  it.each([false, true])("keeps the draft focused until Ctrl+Shift+T can show a tab (dashboard=%s)", async dashboardOpen => {
    const field = document.createElement("textarea");
    field.className = "cmux-composer-field";
    field.value = "unsent text";
    host.append(field);
    field.focus();
    const dashboard = useDashboardViewStore.getState();
    useDashboardViewStore.setState({ open: dashboardOpen });
    const restoreClosedPane = vi.fn(() => reopenLatestClosedTab());
    const handler = makeAppShellKeydown({ current: { dashboardOpen } }, useWorkspaceListStore, useUiStore,
      useKeybindingStore.getState().getActionsForEvent, isEditableTarget, closePaneOperation, focusController,
      useWorkspaceLayoutStore.getState().setActivePaneTab, () => null, dashboard.toggle,
      undefined, undefined, undefined, { restoreClosedPane });
    const reopen = async () => {
      const event = new KeyboardEvent("keydown", { key: "T", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      field.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await restoreClosedPane.mock.results.at(-1)?.value;
    };
    window.addEventListener("keydown", handler);
    try {
      await reopen();
      expect(restoreClosedPane).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(field);
      expect(useDashboardViewStore.getState().open).toBe(dashboardOpen);

      record(tab("back"));
      await reopen();
      expect(restoreClosedPane).toHaveBeenCalledTimes(2);
      expect(openTabIds()).toContain("back");
      expect(document.activeElement).not.toBe(field);
      expect(useDashboardViewStore.getState().open).toBe(false);
      expect(field.value).toBe("unsent text");
    } finally {
      window.removeEventListener("keydown", handler);
      useDashboardViewStore.setState(dashboard);
    }
  });

  it("opens the one row asked for and leaves the others listed", async () => {
    record(tab("older"));
    record(tab("newer"));
    await render();

    await open(rows()[1]);

    expect(openTabIds()).toContain("older");
    expect(openTabIds()).not.toContain("newer");
    expect(getClosedPaneEntries().map((entry) => entry.tabId)).toEqual(["newer"]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ["the app is quitting", () => stopNewLayoutOperations(), "終了処理中"],
    ["the tab cannot be put back", () => useWorkspaceLayoutStore.setState({
      restoreClosedTab: () => { throw new Error("no place"); },
    }), "タブを戻す場所を作れませんでした"],
  ] as const)("keeps the row and says why when %s", async (_name, breakIt, reason) => {
    record(tab("stuck"));
    await render();
    breakIt();

    await open(rows()[0]);

    expect(rows()).toHaveLength(1);
    const failure = rows()[0].querySelector("[role='alert']")!.textContent;
    expect(failure).toContain(reason);
    expect(failure).toContain("「開く」を押してください");
    expect(getClosedPaneEntries().map((entry) => entry.tabId)).toEqual(["stuck"]);
    expect(onClose).not.toHaveBeenCalled();
  });
});

it("names the saved CLI and warns even without a launch configuration or conversation number", async () => {
  record(tab("saved", { agentKind: "codex" }));
  await render();
  expect(rows()[0].textContent).toContain("Codex");
  expect(rows()[0].textContent).toContain("会話は戻せません");
  await open(rows()[0]);
  expect(openTabIds()).toContain("saved");
});

it.each([
  ["Windows", "ctrl+alt+w", { ctrlKey: true, altKey: true }],
  ["Mac", "meta+alt+w", { metaKey: true, altKey: true }],
] as const)("blocks the %s close binding while the list is open", async (_platform, shortcut, keys) => {
  const behind = { ...pane, tabs: [...pane.tabs, tab("other")] };
  const workspaces = [{ ...home, panes: [behind] }];
  useWorkspaceListStore.setState({ workspaces, activeWorkspaceId: "w" });
  useUiStore.setState({ activePaneId: "pty-keep", lastActivePaneId: "pty-keep" });
  useKeybindingStore.getState().setOverride("pane.close", shortcut);
  const close = vi.fn(closePaneOperation);
  const handler = makeAppShellKeydown({ current: { workspaces, activeId: "w", activePaneId: "pty-keep",
    lastActivePaneId: "pty-keep", isKeybindingsOpen: false, isCrsmPaletteOpen: false, dashboardOpen: false } },
    useWorkspaceListStore, useUiStore, useKeybindingStore.getState().getActionsForEvent, isEditableTarget,
    close, focusController, useWorkspaceLayoutStore.getState().setActivePaneTab, () => null);
  try {
    record(tab("closed"));
    await render();
    const event = new KeyboardEvent("keydown", { ...keys, key: "w", code: "KeyW", bubbles: true, cancelable: true });
    expect(useKeybindingStore.getState().getActionsForEvent(event)).toContain("pane.close");
    window.addEventListener("keydown", handler);
    await act(async () => { rows()[0].querySelector("button")!.dispatchEvent(event); });
    expect(close).not.toHaveBeenCalled();
    expect(openTabIds()).toEqual(["keep", "other"]);
  } finally {
    window.removeEventListener("keydown", handler);
    useKeybindingStore.getState().resetAll();
  }
});

it("orders trial, ordinary and recovery entries together and opens the selected generation", async () => {
  record(tab("ordinary"));
  const time = getClosedPaneEntries()[0].closedAt;
  const place = { workspaceId: "w", paneId: "p" };
  const saved: wire.TrialClosedTab = { tabId: "old", order: "7", place,
    display: { closedAt: time - 1000, workspaceName: "older", from: "key" } };
  const recovery: wire.TrialRecoveryTab = {
    kind: "recovery", operation: "op", order: "8", display: { closedAt: time + 1000, workspaceName: "recent", from: "window" },
    snapshot: { place, workspaceName: "recent", paneIndex: 0, tabIndex: 0, insertIndex: 0, reopenId: "reopen",
      tab: { agent_id: "shell-starter", label: "recover" } },
  };
  vi.spyOn(wire, "agentWireTrialBoot").mockReturnValue({} as NonNullable<ReturnType<typeof wire.agentWireTrialBoot>>);
  vi.spyOn(wire, "readTrialClosedTabs").mockResolvedValue([saved, recovery]);
  vi.spyOn(trial, "onTrialClosedEntriesChanged").mockReturnValue(() => {});
  const reopen = vi.spyOn(trial, "reopenTrialEntry").mockResolvedValue("opened");
  await render();
  expect(rows().map((row) => row.dataset.closedTab)).toEqual(["recovery:reopen", getClosedPaneEntries()[0].id, "trial:old:7"]);
  expect(rows()[0].textContent).toContain("recover");
  expect(rows()[0].textContent).toContain(strings.from.window);
  expect(rows()[2].textContent).toContain("older");
  expect(rows()[2].textContent).toContain(strings.from.key);
  await open(rows()[2]);
  expect(reopen).toHaveBeenCalledWith(expect.objectContaining({ saved }));
  expect(getClosedPaneEntries().map((entry) => entry.tabId)).toEqual(["ordinary"]);
  expect(onClose).toHaveBeenCalledOnce();
});

it("opens a good record beside malformed launch settings after loading the kept list", async () => {
  const entry = { id: "good", label: "good", from: "button", closedAt: 1, cwd: null, tabId: "good",
    agentKind: "codex", agentSessionId: null, paneId: "p", workspaceId: "w" };
  vi.spyOn(core, "isTauri").mockReturnValue(true);
  vi.spyOn(ipc, "getClosedTabs").mockResolvedValue({ revision: 1, entries: [
    entry, { ...entry, id: "bad", closedAt: 2, restartEnv: { MYCMUX_LAUNCH_TARGET: 5 } },
  ] });
  vi.spyOn(ipc, "getWindowFragments").mockResolvedValue([]);
  const take = vi.spyOn(ipc, "takeClosedTabs").mockResolvedValue([entry]);
  await render();
  expect(rows()).toHaveLength(1);
  expect(rows()[0].textContent).toContain("Codex");
  expect(rows()[0].textContent).toContain("会話は戻せません");
  await open(rows()[0]);
  expect(take).toHaveBeenCalledWith(["good"]);
  expect(openTabIds()).toContain("good");
});
