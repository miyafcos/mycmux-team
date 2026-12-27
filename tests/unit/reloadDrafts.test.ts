// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearLauncherDraft, setLauncherDraft } from "../../src/lib/launcherDrafts";
import { restorableText, sessionDraft, forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import { discardArtifactDraft, putArtifactDraft } from "../../src/stores/artifactDraftStore";
import { useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { DASHBOARD_INBOX_COLUMN_ID } from "../../src/stores/dashboardViewStore";
import { usePeerWindowTabsStore } from "../../src/components/dashboard/peerWindowTabsStore";
import { restoreStoppedDraft } from "../../src/components/dashboard/replyImages";
import type { WindowTabIndex } from "../../src/lib/ipc";
import { logicalSessionId } from "../../src/lib/logicalSessionId";
import type { MentionToken } from "../../src/lib/mentionModel";
import { flushReloadDrafts, reloadDraftGeneration, installReloadDraftPersistence } from "../../src/lib/reloadDrafts";
import { isRecoverablePaneSend, useComposerStore } from "../../src/stores/composerStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Workspace } from "../../src/types";
import { reloadDraftMemory as memory } from "./fixtures/reloadDraftMemory";

const resume = vi.hoisted(() => vi.fn<(until: number) => Promise<boolean>>());
const report = vi.hoisted(() => vi.fn<(document: number, seq: number, kinds: string[]) => Promise<void>>());
vi.mock("../../src/lib/ipc", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/ipc")>(),
  ...(await import("./fixtures/reloadDraftMemory")).reloadDraftIpc,
  putReloadLosses: report,
  resumeTerminalReconnects: resume,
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

describe("data a frozen page would lose", () => {
  async function startPage() {
    const result = { ...await memory.load(), document: 8 };
    vi.spyOn(memory, "load").mockResolvedValueOnce(result);
    stop = installReloadDraftPersistence();
    await settle();
  }

  beforeEach(() => {
    report.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    discardArtifactDraft("preview");
    useTrialConversationStore.setState({ tabs: [], entries: {} });
    useComposerStore.setState({ dashboardOptimisticMessagesBySession: {} });
    __resetToastStoreForTests();
    useWorkspaceListStore.setState({ activeWorkspaceId: null });
  });

  it("leaves the one-time recovery message for the mount that survives startup", async () => {
    const result = { ...await memory.load(), document: 5, recoveryMessage: "画面が応答しなくなったため、読み直しました" };
    const load = vi.spyOn(memory, "load").mockResolvedValueOnce(result);
    const dispose = installReloadDraftPersistence();
    dispose();
    stop = installReloadDraftPersistence();
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts.map(item => item.message)).toEqual(["画面が応答しなくなったため、読み直しました"]);
  });

  it("keeps the reconnect action after the ordinary recovery notice expires", async () => {
    const recoveryMessage = "画面が応答しなくなったため、読み直しました";
    const result = { ...await memory.load(), document: 6, recoveryMessage, reconnectPause: 700_000 };
    vi.spyOn(memory, "load").mockResolvedValueOnce(result);
    stop = installReloadDraftPersistence();
    await settle();
    expect(useToastStore.getState().toasts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(useToastStore.getState().toasts).toMatchObject([{ persistent: true, action: { label: "つなぎ直す" } }]);
  });

  it.each([
    "画面が終了したため、読み直しました。貼った画像は戻せませんでした",
    "画面が応答しなくなったため、読み直しました。貼った画像は戻せませんでした",
    "送った文が届いたか確認できませんでした。端末の入力欄を見てください。",
  ])("keeps a loss or delivery warning until dismissed (%s)", async recoveryMessage => {
    const result = { ...await memory.load(), document: 6, recoveryMessage };
    vi.spyOn(memory, "load").mockResolvedValueOnce(result);
    stop = installReloadDraftPersistence();
    await settle();
    await vi.advanceTimersByTimeAsync(9_000);
    const { toasts, dismissToast } = useToastStore.getState();
    expect(toasts).toMatchObject([{ message: recoveryMessage, persistent: true }]);
    dismissToast(toasts[0].id);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("offers to reconnect only the paused window on the new page", async () => {
    const result = { ...await memory.load(), document: 6, reconnectPause: 700_000 };
    vi.spyOn(memory, "load").mockResolvedValueOnce(result);
    resume.mockResolvedValueOnce(true);
    stop = installReloadDraftPersistence();
    await settle();
    const toasts = useToastStore.getState().toasts;
    expect(toasts.map(toast => toast.message)).toEqual(["端末とのつなぎ直しを止めました。「つなぎ直す」を押してください"]);
    expect(toasts[0].action?.label).toBe("つなぎ直す");
    expect(resume).not.toHaveBeenCalled();
    toasts[0].action!.run();
    await settle();
    expect(resume).toHaveBeenCalledExactlyOnceWith(700_000);
    await reloadDocument();
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it("checks every local tab for unsaved input even when the affected tab is not selected", async () => {
    const workspaces = layout();
    const pane = workspaces[0].panes[0];
    for (let index = 1; index < 45; index++) {
      pane.tabs.push({ id: "tab-" + index, sessionId: "session-" + index, agentId: "terminal" });
    }
    useWorkspaceListStore.setState({ workspaces });
    await startPage();
    const composer = useComposerStore.getState();
    composer.setDashboardImages("session-44", [new File(["sample"], "sample.png")]);
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), ["image"]);
    expect(await flushReloadDrafts()).toBe(false);
    composer.setDashboardImages("session-44", []);
    expect(await flushReloadDrafts()).toBe(true);
  });

  it("requires consent for a background launch menu and invalidates it on further edits", async () => {
    const workspaces = layout();
    workspaces[0].panes[0].tabs.push({ id: "menu", sessionId: "menu-session", agentId: "shell-starter", type: "launcher" });
    useWorkspaceListStore.setState({ workspaces });
    await startPage();
    try {
      setLauncherDraft("elsewhere", "query", "other window");
      expect(await flushReloadDrafts()).toBe(true);
      setLauncherDraft("menu", "query", "command");
      expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), ["launcher"]);
      expect(await flushReloadDrafts()).toBe(false);
      const revision = reloadDraftGeneration();
      setLauncherDraft("menu", "query", "command --option");
      expect(reloadDraftGeneration()).toBeGreaterThan(revision);
      expect(JSON.stringify(report.mock.calls)).not.toContain("command");
      setLauncherDraft("menu", "query", "");
      expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), []);
      expect(await flushReloadDrafts()).toBe(true);
    } finally {
      clearLauncherDraft("menu");
      clearLauncherDraft("elsewhere");
    }
  });

  it("reports a dirty document immediately, with no file name or content, until discarded", async () => {
    await startPage();
    const draft = { owner: TAB, sourcePath: "notes.md", sourceMtimeMs: null, content: "local", dirty: true, revision: 1 };
    putArtifactDraft("preview", draft);
    putArtifactDraft("preview", { ...draft, content: "new text", revision: 2 });
    expect(report.mock.calls).toEqual([[8, expect.any(Number), []], [8, expect.any(Number), ["artifact"]]]);
    expect(await flushReloadDrafts()).toBe(false);
    discardArtifactDraft("preview");
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), []);
    expect(await flushReloadDrafts()).toBe(true);
  });

  it("tracks only this window's images and inbox, sending one snapshot per change", async () => {
    const composer = useComposerStore.getState();
    composer.setDraft(DASHBOARD_INBOX_COLUMN_ID, "unsent");
    await startPage();
    const image = new File(["image data"], "private.png");
    composer.setDraft(DASHBOARD_INBOX_COLUMN_ID, "edited");
    composer.setDashboardImages("elsewhere", [image]);
    composer.setDashboardImages(SESSION, [image]);
    composer.clearDraft(DASHBOARD_INBOX_COLUMN_ID);
    useWorkspaceListStore.setState({ workspaces: [] });
    expect(report.mock.calls.map(([, , kinds]) => kinds)).toEqual([["inbox"], ["image", "inbox"], ["image"], []]);
    expect(memory.calls).toEqual([]);
  });

  it("distinguishes a moved terminal line from both saved and unsavable sends in flight", async () => {
    await startPage();
    const composer = useComposerStore.getState();
    const saved = composer.beginPaneSend(SESSION, "backed up");
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), ["sending"]);
    expect(await flushReloadDrafts()).toBe(false);
    expect(memory.kept(TAB)?.pending).toEqual([{ id: saved.id, text: saved.text }]);
    composer.finishPaneSend(saved, "sent");
    expect(await flushReloadDrafts()).toBe(true);
    composer.markSessionUnpersisted(SESSION);
    composer.setDraft(SESSION, "local only");
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), ["terminal"]);
    expect(await flushReloadDrafts()).toBe(false);
    composer.clearDraft(SESSION);
    const sending = composer.beginPaneSend(SESSION, "local only");
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), ["sending"]);
    expect(await flushReloadDrafts()).toBe(false);
    composer.finishPaneSend(sending, "sent");
    expect(report.mock.calls.map(([, , kinds]) => kinds)).toEqual([[], ["sending"], [], ["terminal"], [], ["sending"], []]);
    expect(memory.sentText()).not.toContain("local only");
    expect(await flushReloadDrafts()).toBe(true);
  });

  it("stops reporting a saved send awaiting manual restoration only once the last send settles", async () => {
    await startPage();
    const composer = useComposerStore.getState();
    const first = composer.beginPaneSend(SESSION, "stopped");
    const next = composer.beginPaneSend(SESSION, "next");
    composer.finishPaneSend(first, "restore-later");
    expect(await flushReloadDrafts()).toBe(false);
    composer.finishPaneSend(next, "sent");
    expect(await flushReloadDrafts()).toBe(true);
    expect(report.mock.calls.map(([, , kinds]) => kinds)).toEqual([[], ["sending"], []]);
    expect(memory.kept(TAB)?.pending).toEqual([{ id: first.id, text: first.text }]);
  });

  it("does not lose a dashboard send while the destination is still answering", async () => {
    await startPage();
    const composer = useComposerStore.getState();
    const id = composer.addDashboardOptimisticMessage(SESSION, "sending");
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), ["sending"]);
    expect(await flushReloadDrafts()).toBe(false);
    composer.setDashboardOptimisticMessageState(SESSION, id, "sent");
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), []);
    expect(await flushReloadDrafts()).toBe(true);
  });

  it.each([
    { draft: "draft", draftDirty: true },
    { sendAfterStop: { allocation: "a", draft: "after stop" } },
    { sendAfterResume: { allocation: "a", draft: "after resume",
      conversation: { generation: "1", subscriptionId: "sub", tabId: TAB, threadId: "thread" } } },
    { questionDrafts: { request: { question: { text: "unfinished", other: true } } } },
    { questionDrafts: { request: { question: { text: "", other: false, selected: ["first"] } } } },
  ])("protects local trial conversation input until saved or released (%#)", async entry => {
    await startPage();
    useTrialConversationStore.setState({ entries: { [TAB]: entry } });
    expect(report).toHaveBeenCalledTimes(1);
    useTrialConversationStore.setState({ tabs: [{ tabId: TAB, allocation: "a", activity: "ready",
      hasHistory: false, place: { workspaceId: "workspace", paneId: "pane" } }] });
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), ["trial"]);
    expect(await flushReloadDrafts()).toBe(false);
    useTrialConversationStore.setState({ entries: { [TAB]: { draft: "saved", draftDirty: false } } });
    expect(report).toHaveBeenLastCalledWith(8, expect.any(Number), []);
    expect(await flushReloadDrafts()).toBe(true);
  });

  it("retries only the latest snapshot and stops observing on disposal", async () => {
    await startPage();
    report.mockRejectedValueOnce(new Error("unavailable"));
    useComposerStore.getState().setDraft(DASHBOARD_INBOX_COLUMN_ID, "text");
    await settle();
    report.mockRejectedValueOnce(new Error("still unavailable"));
    useComposerStore.getState().clearDraft(DASHBOARD_INBOX_COLUMN_ID);
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(report.mock.calls[3]).toEqual(report.mock.calls[2]);
    expect(report.mock.calls[2][1]).toBeGreaterThan(report.mock.calls[1][1]);
    expect(report.mock.calls.map(([, , kinds]) => kinds)).toEqual([[], ["inbox"], [], []]);
    stop!();
    stop = undefined;
    useComposerStore.getState().setDraft(DASHBOARD_INBOX_COLUMN_ID, "after disposal");
    expect(report).toHaveBeenCalledTimes(4);
  });

  it.each([true, false])("names a tab whose last edits never reached the saved draft (prior copy=%s)", async saved => {
    const workspaces = layout();
    workspaces[0].panes[0].tabs[0].label = "Example";
    useWorkspaceListStore.setState({ workspaces, activeWorkspaceId: workspaces[0].id });
    if (saved) memory.setEntry(TAB, {
      sessionId: SESSION, text: "older", pending: [{ id: "send", text: "queued" }],
    });
    stop = installReloadDraftPersistence();
    await settle();
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "new");
    composer.setDraft(SESSION, "newer");
    expect(memory.marks).toEqual([{ tabId: TAB, seq: expect.any(Number), payload: null }]);
    await vi.advanceTimersByTimeAsync(149);
    expect(memory.sentText()).not.toContain("new");

    // A terminated renderer cannot run the cleanup flush. Read only what had arrived.
    const atExit = await memory.load();
    vi.spyOn(memory, "load").mockResolvedValueOnce(atExit);
    newDocument();
    stop = installReloadDraftPersistence();
    await settle();
    useWorkspaceListStore.setState({ workspaces, activeWorkspaceId: workspaces[0].id });
    const restored = useComposerStore.getState();
    expect(restored.draftBySession[SESSION]).toBe(saved ? "older" : undefined);
    expect(restored.paneSendsBySession[SESSION]?.map(send => send.text)).toEqual(saved ? ["queued"] : undefined);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(useToastStore.getState().toasts).toMatchObject([
      { message: "「Example」で最後に打った分は戻せませんでした", persistent: true },
    ]);
  });

  it("clears the pending edit on a normal flush and on a clear before the first save", async () => {
    await startPage();
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "first");
    composer.clearDraft(SESSION);
    expect(memory.calls).toEqual([{ tabId: TAB, seq: expect.any(Number), payload: null }]);
    expect(memory.calls[0].seq).toBeGreaterThan(memory.marks[0].seq);
    expect((await memory.load()).entries).toEqual([]);
    composer.setDraft(SESSION, "second");
    expect(memory.marks).toHaveLength(2);
    expect(await flushReloadDrafts()).toBe(true);
    expect(memory.calls[1].seq).toBeGreaterThan(memory.marks[1].seq);
    expect(memory.kept(TAB)?.text).toBe("second");
    expect((await memory.load()).entries[0].stale).toBeFalsy();
    expect(report.mock.calls.map(([, , kinds]) => kinds)).toEqual([[]]);
  });

  it.each([true, false])("announces the recovery once and warns only for a restored stale draft (same session=%s)", async same => {
    const recoveryMessage = "画面が応答しなくなったため、読み直しました";
    const payload = JSON.stringify({ sessionId: same ? SESSION : "other", text: "older", pending: [] });
    const result = { nextSeq: 7, document: 9, recoveryMessage, entries: [{ tabId: TAB, payload, stale: true }] };
    vi.spyOn(memory, "load").mockResolvedValueOnce(result);
    const workspaces = layout();
    workspaces[0].panes[0].tabs[0].label = "Example";
    useWorkspaceListStore.setState({ workspaces: [] });
    stop = installReloadDraftPersistence();
    await settle();
    useWorkspaceListStore.setState({ workspaces, activeWorkspaceId: null });
    expect(useToastStore.getState().toasts.map(toast => toast.message)).toEqual([recoveryMessage]);
    useWorkspaceListStore.setState({ activeWorkspaceId: workspaces[0].id });
    await flushReloadDrafts();
    const messages = useToastStore.getState().toasts.map(toast => toast.message);
    expect(messages.filter(message => message === recoveryMessage)).toHaveLength(1);
    expect(messages.filter(message => message.includes("Example") && message.includes("最後に打った分は戻せませんでした")))
      .toHaveLength(same ? 1 : 0);
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe(same ? "older" : undefined);
    __resetToastStoreForTests();
    useWorkspaceListStore.setState({ activeWorkspaceId: null });
    useWorkspaceListStore.setState({ activeWorkspaceId: workspaces[0].id });
    expect(useToastStore.getState().toasts).toEqual([]);
  });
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

  it("returns the last full second of input to all 45 tabs, including after an interrupted restore", async () => {
    const workspaces = layout();
    const pane = workspaces[0].panes[0];
    pane.tabs[0].agentId = "claude";
    for (let i = 1; i < 45; i++) {
      pane.tabs.push({ id: "tab-" + i, sessionId: "session-" + i, agentId: i < 20 ? "claude" : "terminal" });
    }
    useWorkspaceListStore.setState({ workspaces });
    stop = installReloadDraftPersistence();
    await settle();
    for (const tab of pane.tabs) useComposerStore.getState().setDraft(tab.sessionId, "入力 " + tab.id);
    await vi.advanceTimersByTimeAsync(1000);
    for (const tab of pane.tabs) expect(memory.kept(tab.id)?.text).toBe("入力 " + tab.id);

    newDocument();
    stop = installReloadDraftPersistence();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    newDocument();
    stop = installReloadDraftPersistence();
    await settle();
    useWorkspaceListStore.setState({ workspaces });
    expect(useComposerStore.getState().draftBySession).toEqual(
      Object.fromEntries(pane.tabs.map(tab => [tab.sessionId, "入力 " + tab.id])),
    );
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

describe("recipients of a draft, and drafts that no tab saves", () => {
  const other: MentionToken = { kind: "session", logicalSessionId: logicalSessionId("other-tab"), sessionId: "other-pty",
    labelSnapshot: "ひかりスタ" };
  const everyone: MentionToken = { kind: "working-all", labelSnapshot: "動いてる全員" };
  const peer: WindowTabIndex[] = [{ window_label: "mycmux-w1", pending: false, workspaces: [{ id: "peer", name: "Peer",
    panes: [{ id: "peer-pane", tabs: [{ tab_id: "other-tab", session_id: "other-pty", agent_id: "terminal", pty_alive: true }] }] }] }];
  const mentions = () => useComposerStore.getState().mentionTokensBySession[SESSION];
  const reported = () => report.mock.lastCall?.[2];

  async function startReportingPage() {
    report.mockReset().mockResolvedValue(undefined);
    const result = { ...await memory.load(), document: 8 };
    vi.spyOn(memory, "load").mockResolvedValueOnce(result);
    stop = installReloadDraftPersistence();
    await settle();
  }

  afterEach(() => {
    usePeerWindowTabsStore.getState().acceptIndex([]);
    useComposerStore.setState({ dashboardOptimisticMessagesBySession: {} });
    __resetToastStoreForTests();
  });

  it("gives a draft back with the recipients it was written for", async () => {
    stop = installReloadDraftPersistence();
    await settle();
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "for another tab");
    composer.addMentionToken(SESSION, other);
    composer.addMentionToken(SESSION, everyone);
    expect(await flushReloadDrafts()).toBe(true);
    for (let rebuild = 0; rebuild < 2; rebuild++) {
      await reloadDocument();
      expect(useComposerStore.getState().draftBySession[SESSION]).toBe("for another tab");
      expect(mentions()).toEqual([other, everyone]);
    }
    const before = reloadDraftGeneration();
    useComposerStore.getState().removeMentionToken(SESSION, other);
    expect(reloadDraftGeneration()).toBeGreaterThan(before);
    await reloadDocument();
    expect(mentions()).toEqual([everyone]);
    useComposerStore.getState().clearDraft(SESSION);
    useComposerStore.getState().clearMentionTokens(SESSION);
    await settle();
    expect(memory.kept(TAB)).toBeNull();
  });

  it.each(["no text yet", "a line moved from the terminal"])("keeps the recipients chosen with %s", async kind => {
    stop = installReloadDraftPersistence();
    await settle();
    const composer = useComposerStore.getState();
    if (kind !== "no text yet") {
      composer.markSessionUnpersisted(SESSION);
      composer.setDraft(SESSION, "terminal line");
    }
    composer.addMentionToken(SESSION, other);
    await flushReloadDrafts();
    await reloadDocument();
    expect(mentions()).toEqual([other]);
    expect(useComposerStore.getState().draftBySession[SESSION]).toBeUndefined();
    expect(memory.sentText()).not.toContain("terminal line");
  });

  it("reads back only recipients that name a target", async () => {
    memory.setEntry(TAB, { sessionId: SESSION, text: "kept", pending: [],
      mentions: [null, "x", { kind: "session", labelSnapshot: "no id" }, { kind: "unknown", labelSnapshot: "x" }, everyone] });
    stop = installReloadDraftPersistence();
    await settle();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("kept");
    expect(mentions()).toEqual([everyone]);
  });

  it.each(["text", "recipient", "image"] as const)("asks before losing the %s for a tab of another window", async kind => {
    await startReportingPage();
    usePeerWindowTabsStore.getState().acceptIndex(peer);
    const composer = useComposerStore.getState();
    const before = reloadDraftGeneration();
    if (kind === "text") composer.setDraft("other-pty", "for the other window");
    if (kind === "recipient") composer.addMentionToken("other-pty", everyone);
    if (kind === "image") composer.setDashboardImages("other-pty", [new File(["demo"], "example.png")]);
    expect(reloadDraftGeneration()).toBeGreaterThan(before);
    expect(reported()).toEqual([kind === "image" ? "image" : "unsent"]);
    expect(await flushReloadDrafts()).toBe(false);
    expect(memory.calls).toHaveLength(0);
    // The column of a closed tab is out of reach, and so is what was in it.
    usePeerWindowTabsStore.getState().acceptIndex([]);
    expect(reported()).toEqual([]);
    expect(await flushReloadDrafts()).toBe(true);
    usePeerWindowTabsStore.getState().acceptIndex(peer);
    expect(await flushReloadDrafts()).toBe(false);
    composer.clearDraft("other-pty");
    composer.clearMentionTokens("other-pty");
    composer.setDashboardImages("other-pty", []);
    expect(await flushReloadDrafts()).toBe(true);
  });

  it("asks before losing a message that only its failed bubble holds", async () => {
    await startReportingPage();
    const composer = useComposerStore.getState();
    const id = composer.addDashboardOptimisticMessage(SESSION, "not sent");
    composer.setDashboardOptimisticMessageState(SESSION, id, "failed", "offline");
    expect(reported()).toEqual(["unsent"]);
    expect(await flushReloadDrafts()).toBe(false);
    // Back in the reply box it is saved like any other draft.
    composer.setDraft(SESSION, "not sent", id);
    expect(await flushReloadDrafts()).toBe(true);
    expect(memory.kept(TAB)?.text).toBe("not sent");
    // Sent from there, changed or not, or thrown away: the bubble left behind holds nothing to lose.
    composer.setDraft(SESSION, "not sent, changed");
    composer.clearDraft(SESSION);
    expect(reported()).toEqual([]);
    expect(await flushReloadDrafts()).toBe(true);
    // Sent again from the bubble, it is the only copy once more.
    composer.requestDashboardOptimisticRetry(SESSION, id);
    composer.setDashboardOptimisticMessageState(SESSION, id, "failed", "offline");
    expect(reported()).toEqual(["unsent"]);
  });

  it("asks before losing a draft that only a notice can give back", async () => {
    await startReportingPage();
    const composer = useComposerStore.getState();
    composer.setDraft(SESSION, "typed meanwhile");
    expect(restoreStoppedDraft(SESSION, "stopped", { text: "first" })).toBe(false);
    expect(reported()).toEqual(["unsent"]);
    const give = useToastStore.getState().toasts.at(-1)!.action!.run;
    // Put away, the notice still holds it.
    __resetToastStoreForTests();
    give();
    expect(await flushReloadDrafts()).toBe(false);
    composer.clearDraft(SESSION);
    give();
    expect(useComposerStore.getState().draftBySession[SESSION]).toBe("first");
    expect(reported()).toEqual([]);
    expect(await flushReloadDrafts()).toBe(true);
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
