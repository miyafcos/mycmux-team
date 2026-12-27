// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pane } from "../../src/types";

vi.mock("../../src/components/dashboard/DashboardView", () => ({
  DashboardView: ({ onClose }: { onClose: () => void }) => <div role="region" aria-label="dashboard-test">
    <button data-close-dashboard onClick={onClose}>close</button>
  </div>,
}));

const mocks = vi.hoisted(() => ({
  panes: [] as Pane[],
  childHost: [] as boolean[],
  openMainDashboard: vi.fn(async () => true),
  invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(async () => {}),
  fragments: vi.fn<() => Promise<Array<{ window_label: string }>>>(),
  confirm: vi.fn(async (_body: string, _options: Record<string, unknown>) => true),
  close: vi.fn(async () => {}),
  minimize: vi.fn(async () => {}), toggle: vi.fn(async () => {}),
  startDragging: vi.fn(async () => {}),
  maximized: false, resize: (() => {}) as () => void,
  regrab: vi.fn(async (_record: unknown, onEnd?: (sample: { moved: boolean }) => void) => { onEnd?.({ moved: false }); }),
  // C3 R0 review Q-2: the trial close, off unless a test turns it on.
  trial: false,
  targetLabels: [] as string[],
  prepare: vi.fn(async () => ({ operation: "sample-operation" }) as unknown),
  closePrepared: vi.fn(async (_plan: unknown) => true),
  cancel: vi.fn(async (_plan: unknown) => {}),
  reopen: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ startDragging: mocks.startDragging,
  minimize: mocks.minimize, toggleMaximize: mocks.toggle, isMaximized: async () => mocks.maximized,
  setTitle: async () => {}, listen: async () => () => {},
  onResized: async (callback: () => void) => { mocks.resize = callback; return () => {}; }, onMoved: async () => () => {},
}) }));
vi.mock("../../src/lib/appConfirmation", () => ({ cancelAppConfirmations: vi.fn(() => false), confirm: mocks.confirm }));
vi.mock("../../src/lib/ipc", () => ({ getWindowFragments: mocks.fragments, openMainDashboard: mocks.openMainDashboard }));
vi.mock("../../src/lib/windowContext", () => ({ windowLabel: () => "mycmux-native" }));
vi.mock("../../src/stores/paneMetadataStore", () => {
  const state = { metadata: {}, volatileMetadata: {} };
  return { usePaneMetadataStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state }) };
});
vi.mock("../../src/stores/workspaceListStore", () => ({
  useWorkspaceListStore: Object.assign((select: (state: unknown) => unknown) => select({ workspaces: [{ panes: mocks.panes }] }), {
    getState: () => ({ workspaces: [{ id: "sample-workspace", panes: mocks.panes }], activeWorkspaceId: "sample-workspace" }),
  }),
}));
// The dashboard wallpaper stays off, as it is by default: its lazy module needs the real store.
vi.mock("../../src/stores/themeStore", () => {
  const state = { themeTweaks: { background: "#000" } };
  return { displayedBackground: () => ({ showOnDashboard: false }),
    useThemeStore: (select?: (value: typeof state) => unknown) => select ? select(state) : state };
});
vi.mock("../../src/components/layout/themeVars", () => ({ buildThemeVars: () => ({}) }));
vi.mock("../../src/components/workspace/WorkspaceView", () => ({ default: () => {
  useEffect(() => { mocks.childHost.push(isDetachedDashboardHost()); }, []);
  return null;
} }));
vi.mock("../../src/components/workspace/PaneDragOverlay", () => ({ default: () => null }));
vi.mock("../../src/components/layout/SocketListener", () => ({ closeWindowWorkspacesAndDestroy: mocks.close,
  prepareTrialWindowClose: mocks.prepare, closePreparedTrialWindow: mocks.closePrepared }));
vi.mock("../../src/lib/agentWireProduct", async original => {
  const real = await original<typeof import("../../src/lib/agentWireProduct")>();
  // Only the trial close tests stand in for these; the rest see the real ones (C2CR-024 boots a trial).
  return {
    ...real,
    agentWireTrialBoot: () => mocks.trial || real.agentWireTrialBoot(),
    cancelPreparedTrialClose: (...args: Parameters<typeof real.cancelPreparedTrialClose>) =>
      mocks.trial ? mocks.cancel(args[0]) : real.cancelPreparedTrialClose(...args),
    trialClosePresentation: (...args: Parameters<typeof real.trialClosePresentation>) =>
      mocks.trial ? { panes: mocks.panes, targetLabels: mocks.targetLabels } : real.trialClosePresentation(...args),
  };
});
vi.mock("../../src/lib/tearout/runtime", () => ({ useTearoutStore: vi.fn(), regrabTearoutWindow: mocks.regrab }));
vi.mock("../../src/lib/closedTabRestore", async original => ({ ...await original<object>(), reopenLatestClosedTab: mocks.reopen }));

import { useSettingsStore } from "../../src/stores/settingsStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { titleBarStrings } from "../../src/components/layout/titleBarStrings";
import { tearoutStrings } from "../../src/components/layout/tearoutStrings";
import {
  CLOSING_NOTICE_QUIT, CLOSING_NOTICE_TAB, CLOSING_NOTICE_WINDOW, CLOSING_STILL_RUNNING, __resetTrialCloseForTests, beginTrialClose,
  clearClosingNotice, endTrialClose, isTrialCloseRunning, showTabClosingNotice, useClosingNoticeStore,
} from "../../src/stores/closingNoticeStore";
import { useToastStore } from "../../src/stores/toastStore";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useUiStore } from "../../src/stores/uiStore";
import { isDetachedDashboardHost } from "../../src/lib/dashboardHost";
import { useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { TAB_RESTORE_CLOSED_EVENT } from "../../src/components/layout/tabSweep";
import * as operation from "../../src/lib/tearout/operation";
const { default: NativePaneShell } = await import("../../src/components/layout/NativePaneShell");
let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  __resetTrialCloseForTests();
  mocks.childHost = [];
  operation.endTearoutOperation();
  mocks.regrab.mockImplementation(async (_record, onEnd) => { onEnd?.({ moved: false }); });
  mocks.maximized = false;
  Object.defineProperty(navigator, "platform", { configurable: true, value: "Win32" });
  useSettingsStore.setState({ nativePaneTearoutEnabled: true });
  mocks.confirm.mockResolvedValue(true);
  mocks.fragments.mockResolvedValue([{ window_label: "main" }, { window_label: "mycmux-native" }]);
  mocks.panes = [{ id: "pane", agentId: "shell", activeTabId: "a", tabs: [
    { id: "a", agentId: "shell", sessionId: "session-a" },
    { id: "b", agentId: "shell", sessionId: "session-b" },
  ] }];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<NativePaneShell />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  operation.endTearoutOperation();
});
async function close() {
  await act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(button => button.getAttribute("aria-label") === tearoutStrings.close)!.click());
}

describe("C3 R0 a torn-out window says it is closing, in its confirmation's words (review Q-2)", () => {
  async function closeTrial(labels: string[], peers: Array<{ window_label: string }>) {
    mocks.trial = true;
    mocks.targetLabels = labels;
    mocks.fragments.mockResolvedValue(peers);
    const seen: Array<string | null> = [];
    mocks.confirm.mockImplementation(async () => { seen.push(useClosingNoticeStore.getState().text); return true; });
    mocks.closePrepared.mockImplementation(async () => { seen.push(useClosingNoticeStore.getState().text); return true; });
    try {
      await close();
    } finally {
      mocks.trial = false;
    }
    return seen;
  }
  afterEach(() => {
    clearClosingNotice();
    mocks.closePrepared.mockResolvedValue(true);
  });

  it.each([
    // The pane in the fixture holds a tab behind the shown one.
    [["サンプル会話"], [{ window_label: "main" }], "この場所のタブ 2 個を閉じます", CLOSING_NOTICE_TAB],
    [["サンプル会話", "サンプル会話 2"], [{ window_label: "main" }], "このウィンドウを閉じます", CLOSING_NOTICE_WINDOW],
    [["サンプル会話", "サンプル会話 2"], [{ window_label: "mycmux-native" }], "mycmux を終了します", CLOSING_NOTICE_QUIT],
  ] as const)("stops %j with the other windows %j: asks %s", async (labels, peers, title, words) => {
    const seen = await closeTrial([...labels], [...peers]);
    expect(mocks.confirm.mock.calls[0][1].title).toBe(title);
    expect(seen).toEqual([null, words]);
    expect(useClosingNoticeStore.getState().text).toBe(words);
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  it("asks about reply-box input even when there is nothing to stop", async () => {
    mocks.trial = true;
    mocks.targetLabels = [];
    mocks.confirm.mockResolvedValueOnce(false);
    useComposerStore.getState().setDraft("session-a", "unsent");
    try {
      await close();
      expect(mocks.confirm).toHaveBeenCalledOnce();
      expect(mocks.closePrepared).not.toHaveBeenCalled();
    } finally {
      mocks.trial = false;
      useComposerStore.getState().setDraft("session-a", "");
    }
  });

  it("clears the notice when a newer draft keeps the window open", async () => {
    mocks.closePrepared.mockResolvedValueOnce(false);
    expect(await closeTrial(["サンプル会話"], [])).toEqual([null]);
    expect(mocks.closePrepared).toHaveBeenCalledWith({ operation: "sample-operation" }, new Set());
    expect(useClosingNoticeStore.getState().text).toBeNull();
    expect(isTrialCloseRunning()).toBe(false);
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  it("takes the words down when the window stays open, and shows none when declined", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.closePrepared.mockRejectedValueOnce(new Error("trial_close_conversation_busy"));
    mocks.trial = true;
    mocks.targetLabels = ["サンプル会話"];
    try {
      await close();
      expect(mocks.closePrepared).toHaveBeenCalledOnce();
      expect(useClosingNoticeStore.getState().text).toBeNull();
      expect(container.querySelector("[role=alert]")).not.toBeNull();
      mocks.confirm.mockResolvedValueOnce(false);
      await close();
      expect(mocks.closePrepared).toHaveBeenCalledOnce();
      expect(useClosingNoticeStore.getState().text).toBeNull();
    } finally {
      mocks.trial = false;
      warn.mockRestore();
    }
  });

  it("holds the window's close mark while it closes, and turns its × away while a close begun another way runs (review R3-1)", async () => {
    const said = () => useToastStore.getState().toasts.map(toast => toast.message);
    useToastStore.setState({ toasts: [] });
    mocks.trial = true;
    mocks.targetLabels = ["サンプル会話"];
    let during: boolean | undefined;
    mocks.closePrepared.mockImplementation(async () => { during = isTrialCloseRunning(); return true; });
    try {
      await close();
      expect(during).toBe(true);
      expect(isTrialCloseRunning()).toBe(false);
      // Alt+F4 or the taskbar began a close; the limit took its words down.
      clearClosingNotice();
      const other = beginTrialClose();
      showTabClosingNotice();
      useClosingNoticeStore.setState({ text: null });
      mocks.prepare.mockClear();
      await close();
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(said()).toEqual([CLOSING_STILL_RUNNING]);
      endTrialClose(other);
      await close();
      expect(mocks.prepare).toHaveBeenCalledOnce();
    } finally {
      mocks.trial = false;
    }
  });

  it("takes down only its own words when another close's words came after them (review R3-6 no. 1)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.trial = true;
    mocks.targetLabels = ["サンプル会話"];
    mocks.closePrepared.mockImplementationOnce(async () => {
      showTabClosingNotice();
      throw new Error("trial_close_conversation_busy");
    });
    try {
      await close();
      expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_TAB);
      expect(isTrialCloseRunning()).toBe(false);
    } finally {
      mocks.trial = false;
      warn.mockRestore();
    }
  });
});

describe("native pane window close confirmation", () => {
  it("asks to close this window when other windows remain, excluding itself and duplicate fragments", async () => {
    mocks.fragments.mockResolvedValue([
      { window_label: "main" }, { window_label: "main" },
      { window_label: "mycmux-peer" }, { window_label: "mycmux-native" }, { window_label: "" },
    ]);
    await close();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    const [body, options] = mocks.confirm.mock.calls[0];
    expect(options.title).toBe("このウィンドウを閉じます");
    expect(body).toContain("他の 2 個のウィンドウ");
    expect(body).not.toContain("閉じるときにワークスペースとタブの自動保存を試みます。次回は最後に保存された状態で開き直します。");
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it("uses the last-window wording only when no peer window remains", async () => {
    mocks.fragments.mockResolvedValue([{ window_label: "mycmux-native" }]);
    await close();
    expect(mocks.confirm.mock.calls[0][1].title).toBe("mycmux を終了します");
  });
  it("does not close the window when the confirmation is canceled", async () => {
    mocks.confirm.mockResolvedValue(false);
    await close();
    expect(mocks.close).not.toHaveBeenCalled();
    expect(Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(button => button.getAttribute("aria-label") === tearoutStrings.close)!.disabled).toBe(false);
  });
  it("does not mislabel an unknown peer count as quitting the app", async () => {
    mocks.fragments.mockRejectedValue(new Error("registry unavailable"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    await close();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    warning.mockRestore();
  });
  it("keeps the existing one-pane close behavior without querying other windows", async () => {
    mocks.panes[0].tabs = [mocks.panes[0].tabs![0]];
    await act(async () => root.render(<NativePaneShell />));
    await close();
    expect(mocks.fragments).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledOnce();
  });
});

function band() { return container.querySelector<HTMLElement>("[data-native-pane-band]")!; }
function press(x = 30, y = 10) {
  const event = new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: x, clientY: y });
  Object.defineProperty(event, "pointerId", { value: 1 });
  band().dispatchEvent(event);
}
describe("Windows native band controls and immediate OS movement", () => {
  it("marks the detached host before a child mount effect runs", () => {
    expect(mocks.childHost).toEqual([true]);
  });
  it("prevents mouse focus on all four Windows band buttons before invoking their clicks", async () => {
    const input = document.createElement("textarea");
    container.append(input);
    input.focus();
    mocks.confirm.mockResolvedValue(false);
    useUiStore.setState({ activePaneId: "session-b" });
    const buttons = Array.from(band().querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(4);
    for (const button of buttons) {
      const pointer = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 });
      const mouse = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
      await act(async () => { button.dispatchEvent(pointer); button.dispatchEvent(mouse); expect(document.activeElement).toBe(input); button.click(); });
      expect(pointer.defaultPrevented).toBe(false);
      expect(mouse.defaultPrevented).toBe(true);
      expect(button.tabIndex).toBe(0);
    }
    expect(mocks.openMainDashboard).not.toHaveBeenCalled();
    expect(useDashboardViewStore.getState().open).toBe(true);
    expect(container.querySelector("[role=region]")).not.toBeNull();
    expect(mocks.openMainDashboard).not.toHaveBeenCalled();
    expect(useDashboardViewStore.getState()).toMatchObject({ open: true, selectedTabId: "b" });
    expect(mocks.minimize).toHaveBeenCalledOnce();
    expect(mocks.toggle).toHaveBeenCalledOnce();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.regrab).not.toHaveBeenCalled();
  });
  it("prevents mouse focus on the non-Windows dashboard and canceled close buttons before clicking", async () => {
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    await act(async () => root.render(<NativePaneShell />));
    const input = document.createElement("textarea"); container.append(input); input.focus();
    mocks.confirm.mockResolvedValue(false);
    const buttons = Array.from(band().querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
      await act(async () => { button.dispatchEvent(event); expect(document.activeElement).toBe(input); button.click(); });
      expect(event.defaultPrevented).toBe(true);
      expect(button.tabIndex).toBe(0);
    }
    expect(mocks.openMainDashboard).not.toHaveBeenCalled();
    expect(useDashboardViewStore.getState().open).toBe(true);
    expect(container.querySelector("[role=region]")).not.toBeNull();
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.close).not.toHaveBeenCalled();
  });
  it("opens locally from the band and closes with the xterm shortcut without dragging", async () => {
    useUiStore.setState({ activePaneId: "session-b" });
    useDashboardViewStore.setState({ chatColumnTabIds: [], pinnedChatColumnTabIds: ["saved"] });
    localStorage.setItem("mycmux:dashboard-chat-column-pins", '["saved"]');
    const dashboard = container.querySelector<HTMLButtonElement>(`button[aria-label="${dashboardStrings.buttonTitle}"]`)!;
    await act(async () => {
      dashboard.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
      dashboard.click();
    });
    expect(mocks.openMainDashboard).not.toHaveBeenCalled();
    expect(useDashboardViewStore.getState()).toMatchObject({ open: true, selectedTabId: "b" });
    expect(container.querySelector("[role=region]")).not.toBeNull();
    const terminal = document.createElement("div"); terminal.className = "xterm";
    const input = document.createElement("textarea"); terminal.append(input); container.append(terminal);
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "G", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true })));
    expect(mocks.openMainDashboard).not.toHaveBeenCalled();
    expect(container.querySelector("[role=region]")).toBeNull();
    expect(localStorage.getItem("mycmux:dashboard-chat-column-pins")).toBe('["saved"]');
    expect(useDashboardViewStore.getState().pinnedChatColumnTabIds).toEqual([]);
    expect(useDashboardViewStore.getState().open).toBe(false);
    expect(mocks.regrab).not.toHaveBeenCalled();
  });
  it("shares the title bar controls and invokes minimize and maximize", async () => {
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons.map(button => button.getAttribute("aria-label")))
      .toEqual([dashboardStrings.buttonTitle, titleBarStrings.minimize, titleBarStrings.maximize, tearoutStrings.close]);
    expect(buttons.every(button => button.classList.contains("cmux-title-btn"))).toBe(true);
    await act(async () => { buttons[1].click(); buttons[2].click(); });
    expect(mocks.minimize).toHaveBeenCalledOnce(); expect(mocks.toggle).toHaveBeenCalledOnce();
    mocks.maximized = true;
    await act(async () => mocks.resize());
    expect(buttons[2].getAttribute("aria-label")).toBe(titleBarStrings.restore);
    expect(buttons[2].querySelector("path")).not.toBeNull();
  });
  it("starts Windows movement on pointerdown and toggles on an unmoved second press", async () => {
    await act(async () => press());
    expect(mocks.regrab).toHaveBeenCalledOnce();
    await act(async () => press());
    expect(mocks.regrab).toHaveBeenCalledOnce(); expect(mocks.toggle).toHaveBeenCalledOnce();
  });
  it("supports a native double-click event without a preceding move", async () => {
    await act(async () => band().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(mocks.toggle).toHaveBeenCalledOnce();
  });
  it("never toggles after a moved gesture, and buttons never start dragging", async () => {
    mocks.regrab.mockImplementationOnce(async (_record, onEnd) => { onEnd?.({ moved: true }); });
    await act(async () => press());
    await act(async () => band().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(mocks.toggle).not.toHaveBeenCalled();
    const event = new MouseEvent("pointerdown", { bubbles: true, button: 0 });
    await act(async () => container.querySelector("button")!.dispatchEvent(event));
    expect(mocks.regrab).toHaveBeenCalledOnce();
  });
  it.each([["MacIntel", true], ["Win32", false]] as const)("keeps the old band on %s with enabled=%s", async (platform, enabled) => {
    Object.defineProperty(navigator, "platform", { configurable: true, value: platform });
    useSettingsStore.setState({ nativePaneTearoutEnabled: enabled, macNativePaneTearoutEnabled: true });
    await act(async () => root.render(<NativePaneShell />));
    expect(container.querySelectorAll("button")).toHaveLength(2);
    await act(async () => press());
    expect(mocks.regrab).not.toHaveBeenCalled();
    await act(async () => band().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(mocks.toggle).not.toHaveBeenCalled();
  });
});


describe("overlapping band presses (E1/E2/E4)", () => {
  it("sends the dashboard click during movement without another move or refusal record", async () => {
    let end: ((sample: { moved: boolean }) => void) | undefined;
    mocks.regrab.mockImplementationOnce(async (_record, onEnd) => { end = onEnd; });
    try {
      await act(async () => press());
      expect(mocks.regrab).toHaveBeenCalledOnce();
      const refusals = () => mocks.invoke.mock.calls.filter(([command, args]) => command === "tearout_log_record"
        && (args as { record: { result?: string } }).record.result === "rejected_busy");
      const before = refusals().length;
      const button = band().querySelector<HTMLButtonElement>(`button[aria-label="${dashboardStrings.buttonTitle}"]`)!;
      useUiStore.setState({ activePaneId: "session-b" });
      await act(async () => {
        button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
        button.click();
      });
      expect(refusals()).toHaveLength(before);
      expect(mocks.regrab).toHaveBeenCalledOnce();
      expect(mocks.openMainDashboard).not.toHaveBeenCalled();
    expect(useDashboardViewStore.getState()).toMatchObject({ open: true, selectedTabId: "b" });
    } finally { await act(async () => end?.({ moved: true })); }
  });
  it("leaves the blocker ID null while feature-off window movement is pending", async () => {
    useSettingsStore.setState({ nativePaneTearoutEnabled: false });
    await act(async () => root.render(<NativePaneShell />));
    let finish!: () => void;
    mocks.startDragging.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    try {
      await act(async () => {
        press();
        const move = new MouseEvent("pointermove", { clientX: 45, clientY: 10 });
        Object.defineProperty(move, "pointerId", { value: 1 }); window.dispatchEvent(move);
      });
      expect(mocks.startDragging).toHaveBeenCalledOnce();
      await act(async () => press());
      expect(mocks.invoke).toHaveBeenCalledWith("tearout_log_record", expect.objectContaining({ record: expect.objectContaining({
        refusal_source: "band", blocker_id: null, result: "rejected_busy",
      }) }));
      expect(mocks.regrab).not.toHaveBeenCalled();
    } finally { await act(async () => finish?.()); }
  });
  it("leaves the Mac band blocker ID null before reaching the regrab threshold", async () => {
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    useSettingsStore.setState({ macNativePaneTearoutEnabled: true });
    await act(async () => root.render(<NativePaneShell />));
    await act(async () => { press(); press(); });
    expect(mocks.regrab).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("tearout_log_record", expect.objectContaining({ record: expect.objectContaining({
      refusal_source: "band", blocker_id: null, result: "rejected_busy",
    }) }));
  });
  it.each(["Win32", "MacIntel"])("keeps the accepted %s move and ignores repeated presses", async (platform) => {
    Object.defineProperty(navigator, "platform", { configurable: true, value: platform });
    useSettingsStore.setState({ macNativePaneTearoutEnabled: true });
    await act(async () => root.render(<NativePaneShell />));
    let end: ((sample: { moved: boolean }) => void) | undefined;
    mocks.regrab.mockImplementation(async (_record, onEnd) => { end = onEnd; });
    const move = (x = 45) => {
      const event = new MouseEvent("pointermove", { clientX: x, clientY: 10 });
      Object.defineProperty(event, "pointerId", { value: 1 });
      window.dispatchEvent(event);
    };
    await act(async () => { press(); if (platform === "MacIntel") move(); });
    for (let i = 0; i < 3; i++) await act(async () => { press(); if (platform === "MacIntel") move(); });
    expect(mocks.regrab).toHaveBeenCalledOnce();
    expect(mocks.toggle).not.toHaveBeenCalled();
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([cmd, args]) => cmd === "tearout_log_record"
      && (args as { record: { result: string } }).record.result === "rejected_busy")).toHaveLength(3);
    const accepted = mocks.regrab.mock.calls[0][0] as { id: string };
    for (const [, args] of mocks.invoke.mock.calls.filter(([cmd, args]) => cmd === "tearout_log_record"
      && (args as { record: { result?: string } }).record.result === "rejected_busy")) {
      expect(args).toMatchObject({ record: { refusal_source: "band", blocker_id: accepted.id, blocker_phase: "moving" } });
    }
    await act(async () => end?.({ moved: true }));
    await act(async () => { press(60); if (platform === "MacIntel") move(75); });
    expect(mocks.regrab).toHaveBeenCalledTimes(2);
  });
  it("logs the phase owner without changing the band acceptance gate", async () => {
    expect(operation.beginTearoutOperation("phase-owner")).toBe(true);
    await act(async () => press());
    expect(mocks.regrab).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("tearout_log_record", expect.objectContaining({ record: expect.objectContaining({
      refusal_source: "phase", blocker_id: "phase-owner", blocker_phase: "moving", result: "rejected_busy",
    }) }));
  });
  it("does not turn a captured moving refusal into a red failure after the owner ends", async () => {
    const refusal = new operation.LocalTearoutRefusal("moving");
    let reject = (_error: Error) => {};
    mocks.regrab.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    await act(async () => press());
    await act(async () => reject(refusal));
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(mocks.toggle).not.toHaveBeenCalled();
  });
  it("shows a genuine band double-click maximize failure", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.toggle.mockRejectedValueOnce(new Error("maximize failed"));
    await act(async () => band().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    warning.mockRestore();
  });
  it("still shows actual native start failures, including raw backend busy", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.regrab.mockRejectedValueOnce(new Error("tearout_move_busy"));
    await act(async () => press());
    expect(container.querySelector("[role=alert]")).not.toBeNull();
    warning.mockRestore();
  });
});

it.each(["menu", "key"])("reopens a closed tab in a torn-out window via its %s with the trial view off", async trigger => {
  await act(async () => {
    if (trigger === "menu") window.dispatchEvent(new Event(TAB_RESTORE_CLOSED_EVENT));
    else document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key: "T", code: "KeyT", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
    }));
  });
  expect(mocks.reopen).toHaveBeenCalledExactlyOnceWith(undefined, { sameWorkspaces: true });
});

it.each(["menu", "key"])("C2CR-024 reopens the closed trial tab in the owning native window via its %s", async trigger => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-proof";
  const place = { workspaceId: "sample-workspace", paneId: "pane" };
  const closed = { tabId: "stopped-trial-tab", place, order: "7" };
  useTrialConversationStore.setState({ ready: true, closed });
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command !== "agent_wire_status") return;
    const { request } = args as { request: { action: string } };
    if (request.action === "placement") return { tabs: [], generation: "boot", revision: "1" };
    if (request.action === "closedTab") return closed;
  });
  try {
    await act(async () => root.render(null));
    await act(async () => root.render(<NativePaneShell />));
    await act(async () => {
      if (trigger === "menu") window.dispatchEvent(new Event(TAB_RESTORE_CLOSED_EVENT));
      else document.body.dispatchEvent(new KeyboardEvent("keydown", {
        key: "T", code: "KeyT", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }));
    });
    expect(mocks.invoke).toHaveBeenCalledWith("agent_wire_status", {
      request: { action: "restoreTab", place, tab: closed.tabId, order: closed.order,
        document: { proof: "sample-proof" }, publicationId: undefined },
    });
  } finally {
    delete window.__MYCMUX_AGENT_WIRE_BOOT__;
    delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
    mocks.invoke.mockImplementation(async () => {});
    useTrialConversationStore.setState({ ready: false, closed: null, selection: {} });
  }
});
