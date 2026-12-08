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

vi.mock("../../src/components/layout/socketCommands", () => ({
  handleSocketCommand: vi.fn(),
}));
vi.mock("../../src/components/terminal/terminalCache", () => ({
  enqueueSessionWrite: vi.fn(),
  chunkedWrite: vi.fn(),
  registerTerminalCacheEvictionCleanup: () => () => {},
}));
vi.mock("../../src/lib/focusController", () => ({
  focusController: { focusSessionSoon: vi.fn() },
}));

const TAB = "tab-id";
const SESSION = "pane-session";
const KEY = 'mycmux:reload-draft:v1:["main","tab-id"]';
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

function reloadDocument(): void {
  stop?.();
  forgetSessionDraft(SESSION);
  useComposerStore.setState({ draftBySession: {}, paneSendsBySession: {} });
  useWorkspaceListStore.setState({ workspaces: [] });
  stop = installReloadDraftPersistence("main");
  act(() => { useWorkspaceListStore.setState({ workspaces: layout() }); });
}

function button(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(item => item.textContent === label);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.sessionStorage.clear();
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
});

describe("discarding a draft restored after a renderer reload", () => {
  it("removes it from the screen and from sessionStorage, and a second reload does not bring it back", () => {
    window.sessionStorage.setItem(KEY, JSON.stringify({
      sessionId: SESSION, text: "composer text",
      pending: [{ id: "sent-1", text: "queued before the reload", reloadOrigin: "send" }],
    }));
    reloadDocument();
    act(() => { root.render(<PaneComposer sessionId={SESSION} target={TARGET} />); });
    expect(container.textContent).toContain("画面を作り直す前の入力が残っています");
    expect(button("下書きに戻す")).toBeDefined();
    const discard = button("捨てる");
    expect(discard).toBeDefined();
    expect(window.sessionStorage.getItem(KEY)).toContain("queued before the reload");

    act(() => { discard!.click(); });
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    expect(container.textContent).not.toContain("画面を作り直す前の入力が残っています");
    expect(button("捨てる")).toBeUndefined();
    // The composer text the operator may be editing is left alone.
    expect(container.querySelector("textarea")?.value).toBe("composer text");
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("composer text");
    const stored = window.sessionStorage.getItem(KEY)!;
    expect(stored).not.toContain("queued before the reload");
    expect(JSON.parse(stored)).toMatchObject({ sessionId: SESSION, text: "composer text", pending: [] });

    reloadDocument();
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("composer text");
  });

  it("removes the stored entry altogether when nothing else is left", () => {
    window.sessionStorage.setItem(KEY, JSON.stringify({
      sessionId: SESSION, text: "",
      pending: [{ id: "sent-1", text: "only this", reloadOrigin: "send" }],
    }));
    reloadDocument();
    act(() => { root.render(<PaneComposer sessionId={SESSION} target={TARGET} />); });
    act(() => { button("捨てる")!.click(); });
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(container.querySelector("textarea")?.value).toBe("");
  });

  it("leaves drafts that did not come from a reload with their single action", () => {
    stop = installReloadDraftPersistence("main");
    act(() => {
      useComposerStore.getState().adoptPaneSends([{ sessionId: SESSION, id: "moved-1", text: "tab move" }]);
      root.render(<PaneComposer sessionId={SESSION} target={TARGET} />);
    });
    expect(container.textContent).toContain("タブ移動時に送信結果が確認できなかった本文があります");
    expect(button("下書きに戻す")).toBeDefined();
    expect(button("捨てる")).toBeUndefined();
  });
});
