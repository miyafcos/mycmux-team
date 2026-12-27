// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PaneComposer } from "../../src/components/composer/PaneComposer";
import { forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import { flushReloadDrafts, installReloadDraftPersistence } from "../../src/lib/reloadDrafts";
import { isRecoverablePaneSend, useComposerStore, type PaneSendDraft } from "../../src/stores/composerStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";
import { reloadDraftMemory as memory } from "./fixtures/reloadDraftMemory";

vi.mock("../../src/lib/ipc", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/ipc")>(),
  ...(await import("./fixtures/reloadDraftMemory")).reloadDraftIpc,
}));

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
  focusController: { focusSessionSoon: vi.fn(), request: vi.fn() },
}));

const TAB = "tab-id";
const SESSION = "pane-session";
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

/** Everything queued so far reaches the app process (microtasks only). */
async function settle(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

async function reloadDocument(): Promise<void> {
  stop?.();
  resetStores();
  stop = installReloadDraftPersistence();
  act(() => { useWorkspaceListStore.setState({ workspaces: layout() }); });
  await settle();
}

function textarea(): HTMLTextAreaElement {
  const element = container.querySelector("textarea");
  if (!element) throw new Error("composer textarea not rendered");
  return element;
}

function edit(value: string, caret = value.length): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), value);
    textarea().setSelectionRange(caret, caret);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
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

/** The secret reached neither the app process's hand-over nor any WebView storage. */
function expectNoSecretAnywhere(writes: { mock: { calls: unknown[][] } }, secret = SECRET): void {
  expect(memory.sentText()).not.toContain(secret);
  expect(JSON.stringify(writes.mock.calls)).not.toContain(secret);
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

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.sessionStorage.clear();
  memory.reset();
  pendingReplies = [];
  mocks.handleSocketCommand.mockReset();
  mocks.handleSocketCommand.mockImplementation(() => new Promise(resolve => { pendingReplies.push(resolve); }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  stop = undefined;
  await reloadDocument();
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

it.each([true, false])("protects a send through delayed delivery confirmation without resending (reload=%s)", async reload => {
  act(() => { useComposerStore.getState().setDraft(SESSION, "check delivery"); });
  act(() => { textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  let delivered!: (value: null) => void;
  const receipt = new Promise<null>(resolve => { delivered = resolve; });
  await answerNextWrite({ confirmed: false, checkDelivery: () => receipt });
  expect(await flushReloadDrafts()).toBe(false);
  expect(memory.kept(TAB)).toMatchObject({ text: "", pending: [{ text: "check delivery" }] });

  if (reload) await reloadDocument();
  await act(async () => delivered(null));
  expect(await flushReloadDrafts()).toBe(true);
  if (reload) {
    expect(container.textContent).toContain("すでに送ったか、タブの入力行に残っているかを確認してください");
    expect(memory.kept(TAB)?.pending).toHaveLength(1);
  } else {
    expect(memory.kept(TAB)).toBeNull();
  }
  expect(textarea().value).toBe("");
  expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
});

describe("a terminal line moved into the composer is never stored", () => {
  it("keeps nothing of the session after the line is moved, even after the clock runs and the page hides", async () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    await moveTerminalLineIntoComposer();
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await flushReloadDrafts()).toBe(false);
    expectNoSecretAnywhere(writes);
    expect(memory.kept(TAB)).toBeNull();
  });

  it("marks only the first typed addition while a moved terminal line is waiting", async () => {
    await moveTerminalLineIntoComposer();
    expect(memory.marks).toEqual([]);
    edit(SECRET + "first");
    edit(SECRET + "second");
    expect(memory.marks).toEqual([{ tabId: TAB, seq: expect.any(Number), payload: null }]);
    expect(memory.sentText()).not.toContain(SECRET);
    expect(memory.sentText()).not.toContain("second");
  });

  it("restores only the text typed after a moved line, including edits made during conversion", async () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    await moveTerminalLineIntoComposer();
    const added = " 書きかけの見直し";
    edit(SECRET + " かきかけ");
    edit(SECRET + added);
    await vi.advanceTimersByTimeAsync(1000);
    expect(memory.kept(TAB)).toEqual({ sessionId: SESSION, text: added, pending: [] });
    expect(await flushReloadDrafts()).toBe(false);
    await reloadDocument();
    expect(textarea().value).toBe(added);
    expect(await flushReloadDrafts()).toBe(true);
    expectNoSecretAnywhere(writes);
  });

  it("stops warning when only the typed text remains and keeps a second terminal line private", async () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    await moveTerminalLineIntoComposer();
    const added = "typed here";
    edit(SECRET + added);
    edit(added);
    expect(await flushReloadDrafts()).toBe(true);
    expect(memory.kept(TAB)?.text).toBe(added);
    act(() => { textarea().blur(); });
    await moveTerminalLineIntoComposer("second-hidden-line");
    edit(added + "second-hidden-line" + " and here");
    expect(await flushReloadDrafts()).toBe(false);
    expect(memory.kept(TAB)?.text).toBe("typed here and here");
    expectNoSecretAnywhere(writes);
    expectNoSecretAnywhere(writes, "second-hidden-line");
  });

  it("does not take a repeated prefix before a moved line for a safe suffix", async () => {
    await moveTerminalLineIntoComposer();
    edit(SECRET + "x" + SECRET, SECRET.length + 1);
    expect(await flushReloadDrafts()).toBe(false);
    expect(memory.kept(TAB)).toBeNull();
    expect(memory.sentText()).not.toContain(SECRET);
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
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes);

    await answerNextWrite({ ok: true, confirmed: true });
    expect(useComposerStore.getState().paneSendsBySession[SESSION]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes);
    expect(memory.kept(TAB)).toBeNull();

    // A send that is stopped hands its text back to the composer: not stored either.
    act(() => { useComposerStore.getState().setDraft(SESSION, `again ${SECRET}`); });
    act(() => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await answerNextWrite({ sent: false, message: "stopped" });
    expect(useComposerStore.getState().draftBySession[SESSION]).toContain(SECRET);
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes);
  });

  it("removes what was already kept for the session as soon as the line is moved", async () => {
    act(() => { useComposerStore.getState().setDraft(SESSION, "an ordinary draft"); });
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.kept(TAB)?.text).toBe("an ordinary draft");

    await moveTerminalLineIntoComposer();
    // Before any timer runs: the kept value is already gone.
    await settle();
    expect(memory.calls.at(-1)).toMatchObject({ tabId: TAB, payload: null });
    expect(memory.kept(TAB)).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(memory.kept(TAB)).toBeNull();
  });

  it("does not store a send that another window or tab carried in, whether or not it is committed", async () => {
    const writes = vi.spyOn(Storage.prototype, "setItem");
    // Even when the sending side copies `savable` over, the receiving window drops it.
    const finish = useComposerStore.getState().stagePaneSends([
      { sessionId: SESSION, id: "carried-1", text: "carried-secret", savable: true },
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    finish(true);
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    expect(useComposerStore.getState().paneSendsBySession[SESSION]?.filter(isRecoverablePaneSend)).toHaveLength(1);
    expectNoSecretAnywhere(writes, "carried-secret");
    expect(memory.kept(TAB)).toBeNull();

    // Handing it back to the composer makes it composer text, which would be stored:
    // this window then stops storing the session.
    act(() => { useComposerStore.getState().restoreMovedPaneSends(SESSION); });
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("carried-secret");
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes, "carried-secret");
    expect(memory.kept(TAB)).toBeNull();
  });

  it("does not store a carried send that is handed back together with this window's own send", async () => {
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
    await vi.advanceTimersByTimeAsync(1000);
    expect(useComposerStore.getState().paneSendsBySession[SESSION].filter(isRecoverablePaneSend)
      .map(draft => draft.text)).toEqual(["an own send", "carried-secret"]);
    expect(memory.kept(TAB)!.pending).toEqual([
      expect.objectContaining({ id: own.id, text: "an own send" }),
    ]);

    // Handing both back makes them composer text: one of them came from elsewhere,
    // so this window stops storing the session.
    act(() => { useComposerStore.getState().restoreMovedPaneSends(SESSION); });
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("an own send\ncarried-secret");
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event("pagehide"));
    expectNoSecretAnywhere(writes, "carried-secret");
    expect(memory.kept(TAB)).toBeNull();
    expect(useComposerStore.getState().unpersistedBySession[SESSION]).toBe(true);
  });

  it("keeps storing and restoring an ordinary session as before", async () => {
    const composer = useComposerStore.getState();
    act(() => { composer.setDraft(SESSION, "an ordinary draft"); });
    const sent = composer.beginPaneSend(SESSION, "an ordinary send");
    await settle();
    expect(memory.kept(TAB)).toMatchObject({
      sessionId: SESSION, text: "an ordinary draft", pending: [{ id: sent.id, text: "an ordinary send" }],
    });

    await reloadDocument();
    const restored = useComposerStore.getState();
    expect(restored.draftBySession[SESSION]).toBe("an ordinary draft");
    expect(restored.paneSendsBySession[SESSION].filter(isRecoverablePaneSend).map(draft => draft.text))
      .toEqual(["an ordinary send"]);
    // What was read back is kept again.
    expect(memory.kept(TAB)).toMatchObject({
      text: "an ordinary draft", pending: [{ id: sent.id, text: "an ordinary send" }],
    });

    // Another session of the same window is not affected by a marked one.
    useComposerStore.setState({ unpersistedBySession: { "some-other-session": true } });
    act(() => { useComposerStore.getState().setDraft(SESSION, "still stored"); });
    await vi.advanceTimersByTimeAsync(150);
    expect(memory.kept(TAB)!.text).toBe("still stored");
  });
});
