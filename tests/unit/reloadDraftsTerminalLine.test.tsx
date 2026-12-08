// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PaneComposer } from "../../src/components/composer/PaneComposer";
import { forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import { installReloadDraftPersistence } from "../../src/lib/reloadDrafts";
import { isRecoverablePaneSend, useComposerStore, type PaneSendDraft } from "../../src/stores/composerStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";

const mocks = vi.hoisted(() => ({
  handleSocketCommand: vi.fn(),
}));

vi.mock("../../src/components/layout/socketCommands", () => ({
  handleSocketCommand: mocks.handleSocketCommand,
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
const SHELL_TARGET = { command: "bash" };
const SECRET = "hunter2-not-echoed";

let container: HTMLDivElement;
let root: Root;
let stop: (() => void) | undefined;
let pendingReplies: Array<(outcome: unknown) => void> = [];

function layout(): Workspace[] {
  return [{
    id: "workspace", name: "Workspace", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "pane", sessionId: SESSION, activeTabId: TAB, agentId: "terminal",
      tabs: [{ id: TAB, sessionId: SESSION, agentId: "terminal" }] }],
  }];
}

function resetStores(): void {
  forgetSessionDraft(SESSION);
  useComposerStore.setState({ draftBySession: {}, paneSendsBySession: {}, unpersistedBySession: {} });
  useWorkspaceListStore.setState({ workspaces: [] });
}

function reloadDocument(): void {
  stop?.();
  resetStores();
  stop = installReloadDraftPersistence("main");
  act(() => { useWorkspaceListStore.setState({ workspaces: layout() }); });
}

function textarea(): HTMLTextAreaElement {
  const element = container.querySelector("textarea");
  if (!element) throw new Error("composer textarea not rendered");
  return element;
}

async function answerNextWrite(outcome: unknown): Promise<void> {
  const reply = pendingReplies.shift();
  if (!reply) throw new Error("no pane.send_text is waiting for an answer");
  await act(async () => {
    reply(outcome);
    await Promise.resolve();
    await Promise.resolve();
  });
}

function allWrittenValues(writes: { mock: { calls: unknown[][] } }): string {
  return JSON.stringify(writes.mock.calls);
}

function expectNoSecretAnywhere(writes: { mock: { calls: unknown[][] } }, secret = SECRET): void {
  expect(allWrittenValues(writes)).not.toContain(secret);
  for (let index = 0; index < window.sessionStorage.length; index += 1) {
    expect(window.sessionStorage.getItem(window.sessionStorage.key(index)!)).not.toContain(secret);
  }
}

/** Type a secret into the terminal, focus the composer, and let the pane erase it. */
async function moveTerminalLineIntoComposer(secret = SECRET): Promise<void> {
  for (const character of secret) observeSessionInput(SESSION, character);
  act(() => textarea().focus());
  await answerNextWrite({ unverified: true });
  expect(useComposerStore.getState().draftBySession[SESSION]).toContain(secret);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.sessionStorage.clear();
  pendingReplies = [];
  mocks.handleSocketCommand.mockReset();
  mocks.handleSocketCommand.mockImplementation(() => new Promise(resolve => { pendingReplies.push(resolve); }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  stop = undefined;
  reloadDocument();
  act(() => { root.render(<PaneComposer sessionId={SESSION} target={SHELL_TARGET} />); });
});

afterEach(() => {
  act(() => { root.unmount(); });
  stop?.();
  stop = undefined;
  resetStores();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a terminal line moved into the composer is never stored", () => {
  it("stores nothing of the session after the line is moved, even after the clock runs and the page hides", async () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    await moveTerminalLineIntoComposer();
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(1000);
    expectNoSecretAnywhere(writes);
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it("stores no pending send of that session, neither before nor after the send finishes", async () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    await moveTerminalLineIntoComposer();
    act(() => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    // The send is waiting for its answer: it exists as a pending send.
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toHaveLength(1);
    expect(useComposerStore.getState().paneSendsBySession[SESSION][0].text).toContain(SECRET);
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes);

    await answerNextWrite({ ok: true, confirmed: true });
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes);
    expect(window.sessionStorage.getItem(KEY)).toBeNull();

    // A send that is stopped hands its text back to the composer: not stored either.
    act(() => { useComposerStore.getState().setDraft(SESSION, `again ${SECRET}`); });
    act(() => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await answerNextWrite({ sent: false, message: "stopped" });
    expect(useComposerStore.getState().draftBySession[SESSION]).toContain(SECRET);
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes);
  });

  it("removes what was already stored for the session as soon as the line is moved", async () => {
    const removals = vi.spyOn(Storage.prototype, "removeItem");
    act(() => { useComposerStore.getState().setDraft(SESSION, "an ordinary draft"); });
    vi.advanceTimersByTime(150);
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!).text).toBe("an ordinary draft");
    removals.mockClear();

    await moveTerminalLineIntoComposer();
    // Before any timer runs: the stored value is already gone.
    expect(removals).toHaveBeenCalledWith(KEY);
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it("does not store a send that another window or tab carried in, whether or not it is committed", () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    // Even when the sending side copies `savable` over, the receiving window drops it.
    const finish = useComposerStore.getState().stagePaneSends([
      { sessionId: SESSION, id: "carried-1", text: "carried-secret", savable: true },
    ]);
    vi.advanceTimersByTime(1000);
    finish(true);
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    expect(useComposerStore.getState().paneSendsBySession[SESSION]?.filter(isRecoverablePaneSend)).toHaveLength(1);
    expectNoSecretAnywhere(writes, "carried-secret");
    expect(window.sessionStorage.getItem(KEY)).toBeNull();

    // Handing it back to the composer makes it composer text, which would be stored:
    // this window then stops storing the session.
    act(() => { useComposerStore.getState().restoreMovedPaneSends(SESSION); });
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("carried-secret");
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes, "carried-secret");
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it("does not store a carried send that is handed back together with this window's own send", () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    // This window's own send, whose transfer was called off before it was confirmed:
    // it is moved, it can be handed back, and it may be stored.
    let own!: PaneSendDraft;
    act(() => {
      own = useComposerStore.getState().beginPaneSend(SESSION, "an own send");
      const transfer = useComposerStore.getState().startPaneSendTransfer([SESSION]);
      useComposerStore.getState().finishPaneSend(own, "unconfirmed");
      transfer.finish(false);
    });
    // A send carried in from another window, next to it.
    act(() => {
      useComposerStore.getState().stagePaneSends([
        { sessionId: SESSION, id: "carried-2", text: "carried-secret", savable: true },
      ])(true);
    });
    vi.advanceTimersByTime(1000);
    expect(useComposerStore.getState().paneSendsBySession[SESSION].filter(isRecoverablePaneSend)
      .map(draft => draft.text)).toEqual(["an own send", "carried-secret"]);
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!).pending).toEqual([
      expect.objectContaining({ id: own.id, text: "an own send" }),
    ]);

    // Handing both back makes them composer text: one of them came from elsewhere,
    // so this window stops storing the session.
    act(() => { useComposerStore.getState().restoreMovedPaneSends(SESSION); });
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("an own send\ncarried-secret");
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes, "carried-secret");
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(useComposerStore.getState().unpersistedBySession[SESSION]).toBe(true);
  });

  it("keeps storing and restoring an ordinary session as before", () => {
    const composer = useComposerStore.getState();
    act(() => { composer.setDraft(SESSION, "an ordinary draft"); });
    const sent = composer.beginPaneSend(SESSION, "an ordinary send");
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!)).toMatchObject({
      sessionId: SESSION, text: "an ordinary draft", pending: [{ id: sent.id, text: "an ordinary send" }],
    });

    reloadDocument();
    const restored = useComposerStore.getState();
    expect(restored.draftBySession[SESSION]).toBe("an ordinary draft");
    expect(restored.paneSendsBySession[SESSION].filter(isRecoverablePaneSend).map(draft => draft.text))
      .toEqual(["an ordinary send"]);
    // What was read back from this window's own value is stored again.
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!)).toMatchObject({
      text: "an ordinary draft", pending: [{ id: sent.id, text: "an ordinary send" }],
    });

    // Another session of the same window is not affected by a marked one.
    useComposerStore.setState({ unpersistedBySession: { "some-other-session": true } });
    act(() => { useComposerStore.getState().setDraft(SESSION, "still stored"); });
    vi.advanceTimersByTime(150);
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!).text).toBe("still stored");
  });
});
