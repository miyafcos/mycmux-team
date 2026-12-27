// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isEditableTarget, preventBrowserShortcut } from "../../src/lib/keybindings";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { makeAppShellKeydown } from "./fixtures/appShellKeydown";

const state = { current: { dashboardOpen: false, isKeybindingsOpen: false } };
const actions = {
  setIsCrsmPaletteOpen: vi.fn(), setIsKeybindingsOpen: vi.fn(), toggleSidebar: vi.fn(),
  openTabSweepInDashboard: vi.fn(), handleNewWorkspace: vi.fn(), handleOpenSetup: vi.fn(), restoreClosedPane: vi.fn(),
};
const focus = { request: vi.fn() };
const toggle = vi.fn();
const open = vi.fn();
const close = vi.fn();
const setTab = vi.fn();
let handler: (event: KeyboardEvent) => void;

function editor(reply = false) {
  const root = document.createElement("div");
  const field = document.createElement("textarea");
  field.className = "cmux-composer-field";
  if (reply) {
    field.classList.add("cmux-dashboard-composer-input");
    field.dataset.dashboardComposerSession = "one";
  } else root.dataset.composerSession = "one";
  state.current.dashboardOpen = reply;
  root.append(field);
  document.body.append(root);
  field.value = "unsent text";
  field.focus();
  return field;
}

function press(target: EventTarget, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.current = { dashboardOpen: false, isKeybindingsOpen: false };
  useKeybindingStore.getState().resetAll();
  const tabs = ["one", "two", "three"].map(sessionId => ({ id: sessionId, sessionId, agentId: "shell-starter" }));
  const panes = [
    { id: "left", sessionId: "one", agentId: "shell-starter", activeTabId: "one", tabs: tabs.slice(0, 2) },
    { id: "right", sessionId: "three", agentId: "shell-starter", activeTabId: "three", tabs: tabs.slice(2) },
  ];
  useWorkspaceListStore.setState({ activeWorkspaceId: "a", lastActivePaneByWorkspace: {}, workspaces: ["a", "b"].map(id => ({
    id, name: id, gridTemplateId: "1x1" as const, status: "running" as const, createdAt: 1, panes: id === "a" ? panes : [],
  })) });
  useUiStore.setState({ activePaneId: null, lastActivePaneId: "three", zoomedPaneId: null });
  handler = makeAppShellKeydown(state, useWorkspaceListStore, useUiStore,
    useKeybindingStore.getState().getActionsForEvent, isEditableTarget, close,
    focus, setTab, () => "three", toggle, open, undefined, undefined, actions);
  window.addEventListener("keydown", preventBrowserShortcut, true);
  window.addEventListener("keydown", preventBrowserShortcut);
  window.addEventListener("keydown", handler);
});

afterEach(() => {
  window.removeEventListener("keydown", handler);
  window.removeEventListener("keydown", preventBrowserShortcut, true);
  window.removeEventListener("keydown", preventBrowserShortcut);
  document.body.replaceChildren();
  useKeybindingStore.getState().resetAll();
});

describe("shortcuts while editing", () => {
  it.each([false, true])("navigates from the actual composer and releases focus only on a move (dashboard=%s)", reply => {
    const field = editor(reply);
    expect(press(field, "ArrowLeft", { shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(field);
    expect(press(field, "PageDown", { altKey: true })).toBe(true);
    expect(setTab).toHaveBeenCalledWith("a", "left", "two");
    expect(focus.request).toHaveBeenCalledWith("keyboard", { sessionId: "two", focus: true });
    expect(document.activeElement).not.toBe(field);
    expect(toggle).toHaveBeenCalledTimes(reply ? 1 : 0);
    expect(field.value).toBe("unsent text");
  });

  it.each([false, true])("honors the workspace, pane and screen bindings (dashboard=%s)", reply => {
    const field = editor(reply);
    expect(press(field, "b")).toBe(true);
    expect(actions.toggleSidebar).toHaveBeenCalledOnce();
    expect(press(field, ",")).toBe(true);
    expect(actions.setIsKeybindingsOpen).toHaveBeenCalledWith(true);
    expect(press(field, "G", { shiftKey: true })).toBe(true);
    expect(reply ? toggle : open).toHaveBeenCalledOnce();
    expect(press(field, "p")).toBe(true);
    expect(actions.setIsCrsmPaletteOpen).toHaveBeenCalledWith(true);
    expect(press(field, "ArrowRight", { altKey: true })).toBe(true);
    expect(focus.request).toHaveBeenCalledWith("keyboard", { sessionId: "three", focus: true });
    expect(press(field, "2")).toBe(true);
    expect(useWorkspaceListStore.getState().activeWorkspaceId).toBe("b");
    expect(press(field, "Tab")).toBe(true);
    expect(useWorkspaceListStore.getState().activeWorkspaceId).toBe("a");
    expect(field.value).toBe("unsent text");
  });

  it.each([false, true])("leaves the draft in place under the history palette (dashboard=%s)", reply => {
    const field = editor(reply);
    expect(press(field, "p")).toBe(true);
    expect(actions.setIsCrsmPaletteOpen).toHaveBeenCalledWith(true);
    expect(document.activeElement).toBe(field);
    expect(toggle).not.toHaveBeenCalled();
  });

  it.each(["cmux-overlay-panel", "cmux-popover-panel"])("keeps screen shortcuts out of the background of a %s", className => {
    const backdrop = document.body.appendChild(document.createElement("div"));
    const panel = backdrop.appendChild(document.createElement("div"));
    panel.className = className;
    panel.setAttribute("role", "dialog");
    panel.tabIndex = -1;
    panel.focus();
    press(panel, "p");
    press(panel, ",");
    press(panel, "K", { shiftKey: true });
    press(panel, "G", { shiftKey: true });
    press(panel, "N", { shiftKey: true });
    press(panel, "N", { shiftKey: true, altKey: true });
    press(panel, "T", { shiftKey: true });
    for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(panel);

    backdrop.setAttribute("inert", "");
    press(document.body, "p");
    expect(actions.setIsCrsmPaletteOpen).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("opens workspace setup from the dashboard itself, but not from its search field", () => {
    state.current.dashboardOpen = true;
    expect(press(document.body, "N", { shiftKey: true, altKey: true })).toBe(true);
    expect(actions.handleOpenSetup).toHaveBeenCalledOnce();
    // Everything else still belongs to the dashboard.
    press(document.body, "N", { shiftKey: true });
    press(document.body, "T", { shiftKey: true });
    press(document.body, "b");
    for (const name of ["handleNewWorkspace", "restoreClosedPane", "toggleSidebar"] as const) expect(actions[name]).not.toHaveBeenCalled();

    const list = document.body.appendChild(document.createElement("div"));
    list.className = "cmux-dash-list-search";
    const search = list.appendChild(document.createElement("input"));
    search.focus();
    press(search, "N", { shiftKey: true, altKey: true });
    expect(actions.handleOpenSetup).toHaveBeenCalledOnce();
  });

  it("does not open the dashboard under workspace setup", () => {
    useUiStore.setState({ workspaceSetupVisible: true });
    try {
      press(document.body, "G", { shiftKey: true });
      expect(open).not.toHaveBeenCalled();
      // The other way round the dashboard covers the setup screen, and must still close.
      state.current.dashboardOpen = true;
      press(document.body, "G", { shiftKey: true });
      expect(toggle).toHaveBeenCalledOnce();
      expect(press(editor(true), "p")).toBe(true);
      expect(actions.setIsCrsmPaletteOpen).toHaveBeenCalledWith(true);
    } finally {
      useUiStore.setState({ workspaceSetupVisible: false });
    }
  });

  it("leaves workspace setup as well when a reply moves to its tab", () => {
    useUiStore.setState({ workspaceSetupVisible: true });
    try {
      expect(press(editor(true), "i", { altKey: true })).toBe(true);
      expect(toggle).toHaveBeenCalledOnce();
      expect(setTab).toHaveBeenCalledWith("a", "left", "one");
      expect(useUiStore.getState().workspaceSetupVisible).toBe(false);
    } finally {
      useUiStore.setState({ workspaceSetupVisible: false });
    }
  });

  it("cycles from the tab being answered even in another workspace", () => {
    const field = editor(true);
    field.dataset.dashboardComposerSession = "two";
    useWorkspaceListStore.setState({ activeWorkspaceId: "b" });
    expect(press(field, "PageUp", { altKey: true })).toBe(true);
    expect(useWorkspaceListStore.getState().activeWorkspaceId).toBe("a");
    expect(setTab).toHaveBeenCalledWith("a", "left", "one");
    expect(field.value).toBe("unsent text");
  });

  it("allows the dashboard toggle alone in its search field", () => {
    state.current.dashboardOpen = true;
    const host = document.createElement("div");
    host.className = "cmux-dash-list-search";
    const search = document.createElement("input");
    host.append(search);
    document.body.append(host);
    press(search, "p");
    expect(actions.setIsCrsmPaletteOpen).not.toHaveBeenCalled();
    press(search, "G", { shiftKey: true });
    expect(toggle).toHaveBeenCalledOnce();
  });

  it("keeps typing, composition and editing intact even after rebinding a screen", () => {
    const field = editor();
    for (const key of ["a", "z", "y", "c", "v", "x", "ArrowRight", "ArrowLeft", "Home", "End", "Backspace", "Delete"]) {
      for (const shiftKey of [false, true]) {
        useKeybindingStore.getState().setOverride("crsm.palette", (shiftKey ? "ctrl+shift+" : "ctrl+") + key);
        expect(press(field, key, { shiftKey })).toBe(false);
      }
    }
    useKeybindingStore.getState().setOverride("crsm.palette", "q");
    expect(press(field, "q", { ctrlKey: false })).toBe(false);
    useKeybindingStore.getState().setOverride("crsm.palette", "ctrl+q");
    expect(press(field, "q", { isComposing: true })).toBe(false);
    expect(actions.setIsCrsmPaletteOpen).not.toHaveBeenCalled();
    expect(press(field, "q")).toBe(true);
    expect(actions.setIsCrsmPaletteOpen).toHaveBeenCalledOnce();
  });

  it("leaves transcript Find to the app first and protects its isolated search box", () => {
    const panel = document.createElement("div");
    panel.dataset.terminalTranscriptPanel = "true";
    const button = document.createElement("button");
    panel.append(button);
    document.body.append(panel);
    const found = vi.fn();
    panel.addEventListener("keydown", event => {
      if (event.defaultPrevented) return;
      found();
      event.preventDefault();
    });
    expect(press(button, "f")).toBe(true);
    expect(found).toHaveBeenCalledOnce();
    const box = document.createElement("input");
    box.dataset.transcriptSearch = "true";
    box.addEventListener("keydown", event => event.stopPropagation());
    panel.append(box);
    expect(press(box, "r")).toBe(true);
    expect(press(box, "c")).toBe(false);
  });

  it("keeps pane, workspace and column close out of both editors", () => {
    for (const field of [editor(), editor(true)]) {
      state.current.dashboardOpen = !!field.dataset.dashboardComposerSession;
      press(field, "w", { altKey: true });
      press(field, "W", { shiftKey: true });
      expect(press(field, "Backspace", { shiftKey: true })).toBe(false);
    }
    expect(close).not.toHaveBeenCalled();
    expect(toggle).not.toHaveBeenCalled();
  });

  it("blocks host browser commands in dialogs, editors, terminals and the main window without touching embedded pages", () => {
    const name = document.createElement("input");
    const term = document.createElement("div");
    term.className = "xterm";
    const helper = document.createElement("textarea");
    term.append(helper);
    const frame = document.createElement("iframe");
    document.body.append(name, term, frame);
    name.addEventListener("keydown", event => event.stopPropagation());
    expect(press(name, "p")).toBe(true);
    press(name, "G", { shiftKey: true });
    expect(open).not.toHaveBeenCalled();
    expect(actions.setIsCrsmPaletteOpen).not.toHaveBeenCalled();
    state.current.isKeybindingsOpen = true;
    for (const target of [name, helper, editor(), document.body]) {
      for (const key of ["p", "f", "j", "g", "r", "+", "-", "0"]) expect(press(target, key)).toBe(true);
      expect(press(target, "G", { shiftKey: true })).toBe(true);
      expect(press(target, "R", { shiftKey: true })).toBe(true);
      expect(press(target, "F5", { ctrlKey: false })).toBe(true);
      expect(press(target, "c")).toBe(false);
    }
    expect(press(frame.contentDocument!.body, "p")).toBe(false);
    expect(press(frame.contentDocument!.body, "F5", { ctrlKey: false })).toBe(false);
    expect(actions.setIsCrsmPaletteOpen).not.toHaveBeenCalled();
  });
});
