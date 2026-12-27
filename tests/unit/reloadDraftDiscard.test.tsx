// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PaneComposer } from "../../src/components/composer/PaneComposer";
import { forgetSessionDraft } from "../../src/lib/inputLineDraft";
import { installReloadDraftPersistence } from "../../src/lib/reloadDrafts";
import { useComposerStore } from "../../src/stores/composerStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";
import { reloadDraftMemory as memory } from "./fixtures/reloadDraftMemory";

vi.mock("../../src/lib/ipc", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/ipc")>(),
  ...(await import("./fixtures/reloadDraftMemory")).reloadDraftIpc,
}));
vi.mock("../../src/components/layout/socketCommands", () => ({
  handleSocketCommand: vi.fn(),
}));
vi.mock("../../src/components/terminal/terminalCache", () => ({
  enqueueSessionWrite: vi.fn(),
  chunkedWrite: vi.fn(),
  registerTerminalCacheEvictionCleanup: () => () => {},
}));
vi.mock("../../src/lib/focusController", () => ({
  focusController: { focusSessionSoon: vi.fn(), request: vi.fn() },
}));

const TAB = "tab-id";
const SESSION = "pane-session";
const TARGET = { command: "claude", agentKind: "claude" };

let container: HTMLDivElement;
let root: Root;
let stop: (() => void) | undefined;

function layout(): Workspace[] {
  return [{
    id: "workspace", name: "Workspace", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "pane", sessionId: SESSION, activeTabId: TAB, agentId: "terminal",
      tabs: [{ id: TAB, sessionId: SESSION, agentId: "terminal" }] }],
  }];
}

async function reloadDocument(): Promise<void> {
  stop?.();
  forgetSessionDraft(SESSION);
  useComposerStore.setState({ draftBySession: {}, paneSendsBySession: {} });
  useWorkspaceListStore.setState({ workspaces: [] });
  stop = installReloadDraftPersistence();
  act(() => { useWorkspaceListStore.setState({ workspaces: layout() }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

function button(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(item => item.textContent === label);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.sessionStorage.clear();
  memory.reset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => { root.unmount(); });
  stop?.();
  stop = undefined;
  forgetSessionDraft(SESSION);
  useComposerStore.setState({ draftBySession: {}, paneSendsBySession: {} });
  useWorkspaceListStore.setState({ workspaces: [] });
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("discarding a draft restored after a renderer reload", () => {
  it("removes it from the screen and from the app process, and a second reload does not bring it back", async () => {
    memory.setEntry(TAB, {
      sessionId: SESSION, text: "composer text",
      pending: [{ id: "sent-1", text: "queued before the reload", reloadOrigin: "send" }],
    });
    await reloadDocument();
    act(() => { root.render(<PaneComposer sessionId={SESSION} target={TARGET} />); });
    expect(container.textContent).toContain("画面を読み込み直す前の入力が残っています");
    expect(button("下書きに戻す")).toBeDefined();
    const discard = button("捨てる");
    expect(discard).toBeDefined();
    expect(JSON.stringify(memory.kept(TAB))).toContain("queued before the reload");

    act(() => { discard!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    expect(container.textContent).not.toContain("画面を読み込み直す前の入力が残っています");
    expect(button("捨てる")).toBeUndefined();
    // The composer text the operator may be editing is left alone.
    expect(container.querySelector("textarea")?.value).toBe("composer text");
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("composer text");
    const stored = JSON.stringify(memory.kept(TAB));
    expect(stored).not.toContain("queued before the reload");
    expect(memory.kept(TAB)).toMatchObject({ sessionId: SESSION, text: "composer text", pending: [] });

    await reloadDocument();
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("composer text");
  });

  it("removes the kept entry altogether when nothing else is left", async () => {
    memory.setEntry(TAB, {
      sessionId: SESSION, text: "",
      pending: [{ id: "sent-1", text: "only this", reloadOrigin: "send" }],
    });
    await reloadDocument();
    act(() => { root.render(<PaneComposer sessionId={SESSION} target={TARGET} />); });
    act(() => { button("捨てる")!.click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(memory.kept(TAB)).toBeNull();
    expect(container.querySelector("textarea")?.value).toBe("");
  });

  it("leaves drafts that did not come from a reload with their single action", () => {
    stop = installReloadDraftPersistence();
    act(() => {
      useComposerStore.getState().adoptPaneSends([{ sessionId: SESSION, id: "moved-1", text: "tab move" }]);
      root.render(<PaneComposer sessionId={SESSION} target={TARGET} />);
    });
    expect(container.textContent).toContain("タブを移動したときに送信を確認できなかった本文があります");
    expect(button("下書きに戻す")).toBeDefined();
    expect(button("捨てる")).toBeUndefined();
  });
});
