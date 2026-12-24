// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  prepare: vi.fn(async () => ({ operation: "sample-operation" }) as unknown),
  closePrepared: vi.fn(async (_plan: unknown) => true),
  cancel: vi.fn(async (_plan: unknown) => {}),
  targetLabels: ["サンプル会話"] as string[],
  seen: [] as Array<string | null>,
}));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke: vi.fn(async () => undefined) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "mycmux-w1", destroy: vi.fn(), setTitle: async () => {} }) }));
vi.mock("../../src/lib/paneCloseConfirmation", () => ({ confirmPaneClose: mocks.confirm }));
vi.mock("../../src/components/layout/SocketListener", () => ({
  prepareTrialWindowClose: mocks.prepare, closePreparedTrialWindow: mocks.closePrepared, closeWindowWorkspacesAndDestroy: vi.fn(),
}));
vi.mock("../../src/lib/agentWireProduct", async original => ({
  ...await original<object>(),
  agentWireTrialBoot: () => true,
  cancelPreparedTrialClose: mocks.cancel,
  trialClosePresentation: () => ({ panes: [], targetLabels: mocks.targetLabels }),
}));
vi.mock("../../src/lib/focusController", async original => ({ ...await original<object>(), focusController: { request: vi.fn(), clearSession: vi.fn() } }));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({ default: () => <div data-terminal-content="true" />,
  hasTerminalBuffer: () => false, getTerminalWriteCounter: () => 0, getTerminalBufferLines: () => [] }));
vi.mock("../../src/components/workspace/WebPaneController", () => ({ default: () => null, isChildWebviewPreview: () => false }));
import DetachedPaneShell from "../../src/components/layout/DetachedPaneShell";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { tearoutStrings } from "../../src/components/layout/tearoutStrings";
import {
  CLOSING_NOTICE_TAB, CLOSING_NOTICE_WINDOW, CLOSING_STILL_RUNNING, __resetTrialCloseForTests, beginTrialClose, clearClosingNotice,
  endTrialClose, isTrialCloseRunning, showClosingNotice, useClosingNoticeStore,
} from "../../src/stores/closingNoticeStore";
import { useToastStore } from "../../src/stores/toastStore";
import { useComposerStore } from "../../src/stores/composerStore";
import type { DetachedWorkspace } from "../../src/lib/detachedPane";

let root: Root;
let host: HTMLDivElement;
const workspace: DetachedWorkspace = { id: "detached", name: "Detached", gridTemplateId: "1x1", status: "running", createdAt: 0, detached: true,
  panes: [{ id: "pane", sessionId: "pty-tab", activeTabId: "tab", agentId: "shell",
    tabs: [{ id: "tab", sessionId: "pty-tab", agentId: "shell", type: "terminal" }] }] };
const closeButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="このタブを閉じる"]')!;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  clearClosingNotice();
  __resetTrialCloseForTests();
  useToastStore.setState({ toasts: [] });
  mocks.confirm.mockResolvedValue(true);
  mocks.targetLabels = ["サンプル会話"];
  mocks.seen = [];
  // What the window says while Rust puts the conversations away.
  mocks.closePrepared.mockImplementation(async () => { mocks.seen.push(useClosingNoticeStore.getState().text); return true; });
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<DetachedPaneShell workspace={workspace} />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearClosingNotice(); vi.unstubAllGlobals(); });

describe("C3 R0 a torn-out tab's window says it is closing (review Q-2)", () => {
  it("says so from the agreement until the window is gone", async () => {
    mocks.confirm.mockImplementation(async () => { mocks.seen.push(useClosingNoticeStore.getState().text); return true; });
    await act(async () => closeButton().click());
    expect(mocks.confirm).toHaveBeenCalledWith([], "pane", {
      targetLabels: ["サンプル会話"], closingWindow: true, approvedDrafts: new Set(),
    });
    expect(mocks.closePrepared).toHaveBeenCalledWith({ operation: "sample-operation" }, new Set());
    // Nothing while the person is asked; the confirmation's words while the tabs stop and after.
    expect(mocks.seen).toEqual([null, CLOSING_NOTICE_TAB]);
    expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_TAB);
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  it("clears the notice when a newer draft keeps the window open", async () => {
    mocks.closePrepared.mockResolvedValueOnce(false);
    await act(async () => closeButton().click());
    expect(mocks.closePrepared).toHaveBeenCalledOnce();
    expect(useClosingNoticeStore.getState().text).toBeNull();
    expect(isTrialCloseRunning()).toBe(false);
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  it("takes the words down when the window stays open", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.closePrepared.mockImplementation(async () => {
      mocks.seen.push(useClosingNoticeStore.getState().text);
      throw new Error("trial_close_conversation_busy");
    });
    await act(async () => closeButton().click());
    expect(mocks.seen).toEqual([CLOSING_NOTICE_TAB]);
    expect(useClosingNoticeStore.getState().text).toBeNull();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(tearoutStrings.failed));
    warn.mockRestore();
  });

  it("shows nothing when the person declines or there is nothing to stop", async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => closeButton().click());
    expect(mocks.closePrepared).not.toHaveBeenCalled();
    expect(useClosingNoticeStore.getState().text).toBeNull();
    mocks.targetLabels = [];
    await act(async () => closeButton().click());
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.seen).toEqual([null]);
  });

  it("asks about reply-box input even when there is nothing to stop", async () => {
    mocks.targetLabels = [];
    mocks.confirm.mockResolvedValueOnce(false);
    useComposerStore.getState().setDraft("pty-tab", "unsent");
    await act(async () => closeButton().click());
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.closePrepared).not.toHaveBeenCalled();
    useComposerStore.getState().setDraft("pty-tab", "");
  });
});

describe("C3 R0 a torn-out tab's band × and the window's X hold one close mark (review R3-1)", () => {
  const said = () => useToastStore.getState().toasts.map(toast => toast.message);

  it("holds the mark while the band × close runs, and lets it go when the close returns", async () => {
    let during: boolean | undefined;
    mocks.closePrepared.mockImplementation(async () => { during = isTrialCloseRunning(); return true; });
    await act(async () => closeButton().click());
    expect(during).toBe(true);
    expect(isTrialCloseRunning()).toBe(false);
  });

  it("lets the mark go when the window stays open", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.closePrepared.mockRejectedValueOnce(new Error("trial_close_conversation_busy"));
    await act(async () => closeButton().click());
    expect(isTrialCloseRunning()).toBe(false);
    warn.mockRestore();
  });

  it("turns the band × away while a close begun another way runs, and says why once its words are down", async () => {
    // Alt+F4 or the taskbar began a close (the window's X); the band × must not prepare beside it.
    const other = beginTrialClose();
    await act(async () => closeButton().click());
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(said()).toEqual([]);
    showClosingNotice(0);
    // What the limit does (`closingNoticeStore`).
    useClosingNoticeStore.setState({ text: null });
    await act(async () => closeButton().click());
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(said()).toEqual([CLOSING_STILL_RUNNING]);
    expect(isTrialCloseRunning()).toBe(true);
    endTrialClose(other);
    await act(async () => closeButton().click());
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("takes down only its own words when another close's words came after them (review R3-6 no. 1)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.closePrepared.mockImplementation(async () => {
      // Words another close put up while this one stopped the tabs.
      showClosingNotice(1);
      throw new Error("trial_close_conversation_busy");
    });
    await act(async () => closeButton().click());
    expect(useClosingNoticeStore.getState().text).toBe(CLOSING_NOTICE_WINDOW);
    warn.mockRestore();
  });
});
