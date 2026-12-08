// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restorableText, sessionDraft, forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import { installReloadDraftPersistence } from "../../src/lib/reloadDrafts";
import { isRecoverablePaneSend, useComposerStore } from "../../src/stores/composerStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";

const TAB = "tab-id";
const SESSION = "pane-session";
const KEY = 'mycmux:reload-draft:v1:["main","tab-id"]';
let stop: (() => void) | undefined;

function layout(sessionId = SESSION): Workspace[] {
  return [{
    id: "workspace", name: "Workspace", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "pane", sessionId, activeTabId: TAB, agentId: "terminal",
      tabs: [{ id: TAB, sessionId, agentId: "terminal" }] }],
  }];
}

function newDocument(): void {
  stop?.();
  stop = undefined;
  forgetSessionDraft(SESSION);
  useComposerStore.setState({ draftBySession: {}, paneSendsBySession: {} });
  useWorkspaceListStore.setState({ workspaces: [] });
}

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  useWorkspaceListStore.setState({ workspaces: layout() });
});

afterEach(() => {
  newDocument();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("drafts across a renderer reload", () => {
  it("batches edits and restores the composer text and queued sends without storing the terminal line", () => {
    stop = installReloadDraftPersistence("main");
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "a");
    composer.setDraft(SESSION, "an unfinished reply");
    observeSessionInput(SESSION, "terminal typing");
    expect(writes).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(writes).toHaveBeenCalledTimes(1);
    const reserved = composer.beginPaneSend(SESSION, "queued send");
    const saved = JSON.parse(window.sessionStorage.getItem(KEY)!);
    expect(saved).toMatchObject({
      sessionId: SESSION, text: "an unfinished reply",
      pending: [{ id: reserved.id, text: "queued send" }],
    });
    expect(saved).not.toHaveProperty("inputLine");

    newDocument();
    stop = installReloadDraftPersistence("main");
    useWorkspaceListStore.setState({ workspaces: layout() });
    const restored = useComposerStore.getState();
    expect(restored.draftBySession[SESSION]).toBe("an unfinished reply");
    expect(restored.paneSendsBySession[SESSION].filter(isRecoverablePaneSend).map(draft => draft.text))
      .toEqual(["queued send"]);
    expect(restorableText(sessionDraft(SESSION))).toBeNull();
    // An actual send acknowledgement for the old in-flight draft cannot resume it.
    restored.finishPaneSend(reserved, "sent");
    expect(restored.paneSendsBySession[SESSION]).toHaveLength(1);
    restored.restoreMovedPaneSends(SESSION);
    expect(useComposerStore.getState().draftBySession[SESSION])
      .toBe("queued send\nan unfinished reply");
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
  });

  it("never lets a typed terminal line reach sessionStorage at any point", () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    stop = installReloadDraftPersistence("main");
    const secret = "hunter2-not-echoed";
    for (const character of secret) observeSessionInput(SESSION, character);
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    // Every write path of the saver runs while the line is still typed.
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "visible text");
    vi.advanceTimersByTime(150);
    const reserved = composer.beginPaneSend(SESSION, "queued send");
    composer.finishPaneSend(reserved, "unconfirmed");
    composer.clearDraft(SESSION);
    window.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(1000);
    expect(writes.mock.calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(writes.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(writes.mock.calls)).not.toContain("hunter2");
    for (let index = 0; index < window.sessionStorage.length; index += 1) {
      const name = window.sessionStorage.key(index)!;
      expect(window.sessionStorage.getItem(name)).not.toContain("hunter2");
    }
    // Typing alone, with nothing in the composer, leaves nothing behind.
    window.sessionStorage.clear();
    writes.mockClear();
    observeSessionInput(SESSION, "another secret");
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    expect(writes).not.toHaveBeenCalled();
    expect(window.sessionStorage.length).toBe(0);
  });

  it("ignores a terminal line saved by the previous format and drops it from storage", () => {
    window.sessionStorage.setItem(KEY, JSON.stringify({
      sessionId: SESSION, text: "kept composer text",
      pending: [
        { id: "queued-1", text: "queued send", reloadOrigin: "send" },
        { id: `reload-input:${SESSION}`, text: "old terminal line", reloadOrigin: "input" },
      ],
      inputLine: "old terminal line",
    }));
    stop = installReloadDraftPersistence("main");
    const restored = useComposerStore.getState();
    expect(restored.draftBySession[SESSION]).toBe("kept composer text");
    expect(restored.paneSendsBySession[SESSION].map(draft => draft.text)).toEqual(["queued send"]);
    expect(restorableText(sessionDraft(SESSION))).toBeNull();
    expect(window.sessionStorage.getItem(KEY)).not.toContain("old terminal line");
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!)).not.toHaveProperty("inputLine");

    // A value that holds only the old terminal line restores nothing and is removed.
    newDocument();
    window.sessionStorage.setItem(KEY, JSON.stringify({
      sessionId: SESSION, text: "", pending: [], inputLine: "only the old line",
    }));
    useWorkspaceListStore.setState({ workspaces: layout() });
    stop = installReloadDraftPersistence("main");
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it("flushes a pending edit on navigation and only restores the matching window, tab and PTY", () => {
    stop = installReloadDraftPersistence("main");
    useComposerStore.getState().setDraft(SESSION, "window-local");
    window.dispatchEvent(new Event("pagehide"));
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!).text).toBe("window-local");
    newDocument();
    useWorkspaceListStore.setState({ workspaces: layout() });
    stop = installReloadDraftPersistence("another-window");
    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
    newDocument();
    useWorkspaceListStore.setState({ workspaces: layout("replacement-pty") });
    stop = installReloadDraftPersistence("main");
    expect(useComposerStore.getState().draftBySession["replacement-pty"]).toBeUndefined();
  });

  it("removes sent text immediately and cannot put it back from a queued storage write", () => {
    stop = installReloadDraftPersistence("main");
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "send this");
    observeSessionInput(SESSION, "line");
    const pending = composer.beginPaneSend(SESSION, "send this");
    composer.clearDraft(SESSION);
    composer.finishPaneSend(pending, "sent");
    observeSessionInput(SESSION, "\r");
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    vi.advanceTimersByTime(300);
    expect(window.sessionStorage.getItem(KEY)).toBeNull();

    // A line that is still being typed is not stored, so a reload brings nothing back.
    observeSessionInput(SESSION, "line survived");
    vi.advanceTimersByTime(300);
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    newDocument();
    useWorkspaceListStore.setState({ workspaces: layout() });
    stop = installReloadDraftPersistence("main");
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });
});
