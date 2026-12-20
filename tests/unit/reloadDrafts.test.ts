// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restorableText, sessionDraft, forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import { DASHBOARD_INBOX_COLUMN_ID } from "../../src/stores/dashboardViewStore";
import { flushReloadDrafts, reloadDraftGeneration, installReloadDraftPersistence } from "../../src/lib/reloadDrafts";
import { isRecoverablePaneSend, useComposerStore } from "../../src/stores/composerStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";
import { reloadDraftMemory as memory } from "./fixtures/reloadDraftMemory";

vi.mock("../../src/lib/ipc", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/ipc")>(),
  ...(await import("./fixtures/reloadDraftMemory")).reloadDraftIpc,
}));

const TAB = "tab-id";
const SESSION = "pane-session";
const LEGACY_KEY = 'mycmux:reload-draft:v1:["main","tab-id"]';
let stop: (() => void) | undefined;

function layout(sessionId = SESSION): Workspace[] {
  return [{
    id: "workspace", name: "Workspace", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "pane", sessionId, activeTabId: TAB, agentId: "terminal",
      tabs: [{ id: TAB, sessionId, agentId: "terminal" }] }],
  }];
}

/** Everything queued so far reaches the app process (microtasks only). */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function newDocument(): void {
  stop?.();
  stop = undefined;
  forgetSessionDraft(SESSION);
  useComposerStore.setState({ draftBySession: {}, mentionTokensBySession: {}, dashboardImagesBySession: {}, paneSendsBySession: {}, unpersistedBySession: {} });
  useWorkspaceListStore.setState({ workspaces: [] });
}

/** What a renderer reload does to the page: a new document that reads the drafts back. */
async function reloadDocument(sessionId = SESSION): Promise<void> {
  newDocument();
  stop = installReloadDraftPersistence();
  useWorkspaceListStore.setState({ workspaces: layout(sessionId) });
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  window.localStorage.clear();
  memory.reset();
  useWorkspaceListStore.setState({ workspaces: layout() });
});

afterEach(() => {
  newDocument();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("drafts across a renderer reload", () => {
  it.each(["text", "recipient", "image"] as const)("protects an inbox %s without persisting it", async kind => {
    stop = installReloadDraftPersistence();
    await settle();
    const initial = reloadDraftGeneration();
    const inbox = DASHBOARD_INBOX_COLUMN_ID;
    const composer = useComposerStore.getState();
    if (kind === "text") composer.setDraft(inbox, "未送信の見本");
    if (kind === "recipient") composer.addMentionToken(inbox, { kind: "session", logicalSessionId: TAB, sessionId: SESSION, labelSnapshot: "Sample" });
    if (kind === "image") composer.setDashboardImages(inbox, [new File(["demo"], "example.png")]);
    expect(await flushReloadDrafts()).toBe(false);
    const changed = reloadDraftGeneration();
    expect(changed).toBeGreaterThan(initial);
    composer.clearDraft(inbox);
    composer.clearMentionTokens(inbox);
    composer.setDashboardImages(inbox, []);
    expect(reloadDraftGeneration()).toBeGreaterThan(changed);
    expect(await flushReloadDrafts()).toBe(true);
    expect(memory.calls).toHaveLength(0);
  });

  it("counts only images of tabs in this window and releases a closed tab", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    const composer = useComposerStore.getState();
    const image = new File(["demo"], "example.png");
    const initial = reloadDraftGeneration();
    composer.setDashboardImages("elsewhere", [image]);
    expect(reloadDraftGeneration()).toBe(initial);
    expect(await flushReloadDrafts()).toBe(true);
    composer.setDashboardImages(SESSION, [image]);
    expect(await flushReloadDrafts()).toBe(false);
    expect(reloadDraftGeneration()).toBeGreaterThan(initial);
    const changed = reloadDraftGeneration();
    composer.setDashboardImages(SESSION, []);
    expect(reloadDraftGeneration()).toBeGreaterThan(changed);
    expect(await flushReloadDrafts()).toBe(true);
    composer.setDashboardImages(SESSION, [image]);
    useWorkspaceListStore.setState({ workspaces: [] });
    expect(await flushReloadDrafts()).toBe(true);
    expect(useComposerStore.getState().dashboardImagesBySession[SESSION]).toEqual([image]);
    expect(memory.calls).toHaveLength(0);
  });

  it("batches edits and restores the composer text and queued sends without storing the terminal line", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "a");
    composer.setDraft(SESSION, "an unfinished reply");
    observeSessionInput(SESSION, "terminal typing");
    await settle();
    expect(memory.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.calls).toHaveLength(1);
    const reserved = composer.beginPaneSend(SESSION, "queued send");
    await settle();
    const saved = memory.kept(TAB)!;
    expect(saved).toMatchObject({
      sessionId: SESSION, text: "an unfinished reply",
      pending: [{ id: reserved.id, text: "queued send" }],
    });
    expect(saved).not.toHaveProperty("inputLine");
    expect(memory.sentText()).not.toContain("terminal typing");

    await reloadDocument();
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

  it("never lets a typed terminal line leave the page at any point", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    const secret = "hunter2-not-echoed";
    for (const character of secret) observeSessionInput(SESSION, character);
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    // Every write path of the saver runs while the line is still typed.
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "visible text");
    await vi.advanceTimersByTimeAsync(150);
    const reserved = composer.beginPaneSend(SESSION, "queued send");
    composer.finishPaneSend(reserved, "unconfirmed");
    composer.clearDraft(SESSION);
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(memory.calls.length).toBeGreaterThan(0);
    expect(memory.sentText()).not.toContain("hunter2");
    // Typing alone, with nothing in the composer, sends nothing at all.
    memory.reset();
    observeSessionInput(SESSION, "another secret");
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    expect(memory.calls).toHaveLength(0);
  });

  it("ignores a terminal line kept by the previous format and removes it", async () => {
    memory.setEntry(TAB, {
      sessionId: SESSION, text: "kept composer text",
      pending: [
        { id: "queued-1", text: "queued send", reloadOrigin: "send" },
        { id: `reload-input:${SESSION}`, text: "old terminal line", reloadOrigin: "input" },
      ],
      inputLine: "old terminal line",
    });
    stop = installReloadDraftPersistence();
    await settle();
    const restored = useComposerStore.getState();
    expect(restored.draftBySession[SESSION]).toBe("kept composer text");
    expect(restored.paneSendsBySession[SESSION].map(draft => draft.text)).toEqual(["queued send"]);
    expect(restorableText(sessionDraft(SESSION))).toBeNull();
    expect(memory.sentText()).not.toContain("old terminal line");
    expect(memory.kept(TAB)).not.toHaveProperty("inputLine");

    // A value that holds only the old terminal line restores nothing and is deleted.
    newDocument();
    memory.setEntry(TAB, { sessionId: SESSION, text: "", pending: [], inputLine: "only the old line" });
    useWorkspaceListStore.setState({ workspaces: layout() });
    stop = installReloadDraftPersistence();
    await settle();
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
    expect(memory.kept(TAB)).toBeNull();
  });

  it("flushes a pending edit on navigation and only restores into the matching tab and PTY", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    useComposerStore.getState().setDraft(SESSION, "window-local");
    window.dispatchEvent(new Event("pagehide"));
    // Sent at once: no timer ran and no earlier write was waited for.
    expect(memory.calls.at(-1)).toMatchObject({ tabId: TAB });
    await settle();
    expect(memory.kept(TAB)?.text).toBe("window-local");
    await reloadDocument("replacement-pty");
    expect(useComposerStore.getState().draftBySession["replacement-pty"]).toBeUndefined();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
  });

  it("removes sent text immediately and cannot put it back from a queued write", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "send this");
    observeSessionInput(SESSION, "line");
    const pending = composer.beginPaneSend(SESSION, "send this");
    composer.clearDraft(SESSION);
    composer.finishPaneSend(pending, "sent");
    observeSessionInput(SESSION, "\r");
    await settle();
    expect(memory.kept(TAB)).toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    expect(memory.kept(TAB)).toBeNull();

    // A line that is still being typed is not kept, so a reload brings nothing back.
    observeSessionInput(SESSION, "line survived");
    await vi.advanceTimersByTimeAsync(300);
    expect(memory.kept(TAB)).toBeNull();
    await reloadDocument();
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    expect(memory.kept(TAB)).toBeNull();
  });
});

describe("P1-R0918-003: unsent text is never written to WebView storage", () => {
  it("writes nothing to sessionStorage or localStorage while typing, sending and hiding the page", async () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    const secret = "AKIA-PASTED-SECRET-0123";
    stop = installReloadDraftPersistence();
    await settle();
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, `token ${secret}`);
    await vi.advanceTimersByTimeAsync(150);
    const reserved = composer.beginPaneSend(SESSION, `queued ${secret}`);
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    composer.finishPaneSend(reserved, "unconfirmed");
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes.mock.calls.length).toBe(0);
    expect(memory.kept(TAB)?.text).toBe(`token ${secret}`);
    for (const storage of [window.sessionStorage, window.localStorage]) {
      expect(storage.length).toBe(0);
    }
    await reloadDocument();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe(`token ${secret}`);
    expect(writes).not.toHaveBeenCalled();
  });

  it("removes what an earlier form of the saver left in sessionStorage and never reads it back", async () => {
    window.sessionStorage.setItem(LEGACY_KEY, JSON.stringify({
      sessionId: SESSION, text: "old plain text secret", pending: [],
    }));
    window.sessionStorage.setItem("unrelated", "kept");
    stop = installReloadDraftPersistence();
    await settle();
    expect(window.sessionStorage.getItem(LEGACY_KEY)).toBeNull();
    expect(window.sessionStorage.getItem("unrelated")).toBe("kept");
    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
  });
});

describe("P1-R0918-004: a draft that could not be kept is not silently dropped", () => {

  it("P1-R0918-004: refuses reload if the very latest edit cannot be acknowledged", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    useComposerStore.getState().setDraft(SESSION, "previous");
    await vi.advanceTimersByTimeAsync(150);
    memory.maxEntryBytes = new TextEncoder().encode(memory.entries.get(TAB)!.payload!).length;
    useComposerStore.getState().setDraft(SESSION, "latest text exceeds the available space");
    // The 150 ms timer has not run; only the older version is in native memory.
    expect(await flushReloadDrafts()).toBe(false);
    expect(memory.kept(TAB)?.text).toBe("previous");
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("latest text exceeds the available space");
    useComposerStore.getState().setDraft(SESSION, "fits");
    expect(await flushReloadDrafts()).toBe(true);
    await reloadDocument();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("fits");
  });

  it("keeps the newest text even when WebView storage is full", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    stop = installReloadDraftPersistence();
    await settle();
    useComposerStore.getState().setDraft(SESSION, "x".repeat(20_000));
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.kept(TAB)?.text).toHaveLength(20_000);
    await reloadDocument();
    expect(useComposerStore.getState().draftBySession[SESSION]).toHaveLength(20_000);
  });

  it("tries again when the app process rejects a write, and the newest text wins", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    memory.rejectNext = 1;
    useComposerStore.getState().setDraft(SESSION, "first attempt");
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.calls).toHaveLength(1);
    expect(memory.kept(TAB)).toBeNull();
    // Newer text arrives while the old one waits for its retry: only the newer is sent.
    useComposerStore.getState().setDraft(SESSION, "newer text");
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.kept(TAB)?.text).toBe("newer text");
    await vi.advanceTimersByTimeAsync(5000);
    expect(memory.kept(TAB)?.text).toBe("newer text");
  });

  it("retries a rejected write and then stops asking", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    memory.rejectNext = 1;
    useComposerStore.getState().setDraft(SESSION, "retried text");
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.kept(TAB)).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(memory.kept(TAB)?.text).toBe("retried text");

    memory.reset();
    memory.rejectNext = 100;
    useComposerStore.getState().setDraft(SESSION, "never fits");
    await vi.advanceTimersByTimeAsync(150);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(memory.calls.length).toBeLessThanOrEqual(4);
  });

  it("a write sent when the page hides wins over an earlier write that is still on its way", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    memory.hold = [];
    useComposerStore.getState().setDraft(SESSION, "older");
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.calls).toHaveLength(1);
    useComposerStore.getState().setDraft(SESSION, "newest typed before the freeze");
    window.dispatchEvent(new Event("pagehide"));
    expect(memory.calls).toHaveLength(2);
    expect(memory.calls[1].seq).toBeGreaterThan(memory.calls[0].seq);
    // The newest write arrives first, the older one afterwards.
    memory.releaseHeld("newest-first");
    await settle();
    expect(memory.kept(TAB)?.text).toBe("newest typed before the freeze");
  });

  it("requires a fresh receipt even when a write never reaches native memory", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    memory.rejectNext = 100;
    useComposerStore.getState().setDraft(SESSION, "offline");
    expect(await flushReloadDrafts()).toBe(false);
    expect(memory.kept(TAB)).toBeNull();
    memory.rejectNext = 0;
    expect(await flushReloadDrafts()).toBe(true);
    expect(memory.kept(TAB)?.text).toBe("offline");
  });

  it("preserves an explicit clear while the old draft is still loading", async () => {
    memory.setEntry(TAB, { sessionId: SESSION, text: "previous page", pending: [] });
    memory.holdNextLoad();
    stop = installReloadDraftPersistence();
    useComposerStore.getState().setDraft(SESSION, "typed before restore");
    useComposerStore.getState().clearDraft(SESSION);
    memory.releaseLoad();
    await settle();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
    expect(memory.kept(TAB)).toBeNull();
    expect(await flushReloadDrafts()).toBe(true);
  });

  it("holds writes until the earlier drafts are read, and does not overwrite them with nothing", async () => {
    memory.setEntry(TAB, { sessionId: SESSION, text: "from before the reload", pending: [] });
    memory.holdNextLoad();
    stop = installReloadDraftPersistence();
    await vi.advanceTimersByTimeAsync(1000);
    expect(memory.calls).toHaveLength(0);
    useComposerStore.getState().setDraft(SESSION, "typed while loading");
    await vi.advanceTimersByTimeAsync(1000);
    expect(memory.calls).toHaveLength(0);
    memory.releaseLoad();
    await settle();
    // What the operator typed is not replaced, and it is what is kept now.
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("typed while loading");
    expect(memory.kept(TAB)?.text).toBe("typed while loading");
  });

  it("keeps a draft that its tab has not claimed yet through a second reload", async () => {
    memory.setEntry(TAB, { sessionId: SESSION, text: "waiting for its tab", pending: [] });
    useWorkspaceListStore.setState({ workspaces: [] });
    stop = installReloadDraftPersistence();
    await settle();
    // The layout was not restored before the page was rebuilt again.
    stop();
    stop = undefined;
    await reloadDocument();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("waiting for its tab");
  });

  it("carries on with its own drafts when the earlier ones cannot be read", async () => {
    vi.spyOn(memory, "load").mockRejectedValue(new Error("unavailable"));
    stop = installReloadDraftPersistence();
    await settle();
    useComposerStore.getState().setDraft(SESSION, "typed after a failed read");
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.kept(TAB)?.text).toBe("typed after a failed read");
  });
});
