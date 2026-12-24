// @vitest-environment jsdom
// The account switch stops the writer and leaves the conversation in its current pane.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { TrialAgent } from "../../src/lib/agentWireProduct";
import type { ConversationRef } from "../../src/lib/agentWireTypes";
import {
  editTrialDraft, loadTrialHistory, refreshTrialWindow, selectTrialDashboardTab, selectTrialTab, selectedTrialPaneTab, submitTrialDraft, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, projectionOf, ref, type Mounted } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const store = useTrialConversationStore;
const switched = "アカウントを切り替えました。";
const uncertain = "アカウントの切り替えを確認できませんでした。「アカウントと使用量」で今のアカウントを確かめてから送ってください。";
const send = (view: Mounted) => view.element.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const rate = (owner: ConversationRef, usedPercent: number, sequence = "11") => ({
  ...owner, kind: "rateLimit" as const, sequence, turnId: null,
  limits: { name: null, windows: [{ name: null, usedPercent, windowMinutes: null, resetsAt: null }] },
});

async function setup(agent: TrialAgent, options: {
  refuse?: boolean; replay?: boolean; unavailable?: boolean; history?: Promise<void>; acceptSend?: () => Promise<void>;
} = {}) {
  const tab = projectionOf(agent, "account-" + agent);
  const id = tab.tabId;
  let owner = ref(id);
  let stopped = false;
  let reason: string | undefined;
  let draft = "before";
  let loads = 0;
  let delay: Promise<void> | undefined;
  const sent: { conversation: ConversationRef; text: string }[] = [];
  const view = await mountConversation(tab, async () => {
    const result = stopped
      ? { tabId: id, activity: "stopped", draft, hasHistory: true, transcript: [agentSaid("history")], reason }
      : acpStatus(id, {
        conversation: owner, draft, replaying: options.replay && loads > 0,
        snapshotText: loads && (options.replay || options.history) ? [] :
          [{ itemId: "answer", turnId: "turn", sequence: "3", role: "assistant", text: "history", completed: true, truncated: false }],
      });
    if (delay) { const pending = delay; delay = undefined; await pending; }
    return result;
  }, {
    boot: options.unavailable ? bootOf() : bootOf({ agents: { gemini: true, grok: true, claude: true }, available: ["codex", "gemini", "grok", "claude"] }),
    extra: async req => {
      if (req.name === "agent_wire_history") {
        if (loads && req.lease !== "replacement-lease") return { lease: "replacement-lease", pending: true };
        if (loads) await options.history;
        const boundary = { subscriptionId: owner.subscriptionId, fixedEnd: "16384", liveAfter: "10" };
        let offset = 8192;
        const message = (content: string, item: string) => {
          const row = { type: "response_item", payload: {
            type: "message", role: "assistant", turn_id: "turn", item_id: item, content,
          } };
          const start = String(offset);
          offset += new TextEncoder().encode(JSON.stringify(row) + "\n").length;
          return { start, end: String(offset), row };
        };
        const records = Array.from({ length: 28 }, (_, index) => message("prior " + index, "old-" + index));
        records.push(message(loads ? "updated archive" : "older archive", "earlier"), message("history", "answer"));
        return { lease: loads ? "replacement-lease" : "fixture-lease", pending: false, boundary,
          page: { start: "8192", next: boundary.fixedEnd, records, boundary } };
      }
      if (req.name === "agent_wire_start") {
        if (options.refuse) return { tabId: id, reason: "trial_resume_refused" };
        loads++;
        stopped = false;
        owner = { ...ref(id), generation: "child-" + loads, subscriptionId: ref(id).subscriptionId + "-resumed-" + id + "-" + loads };
        return { conversation: owner };
      }
      if (req.name === "agent_wire_send") {
        if (options.acceptSend) await options.acceptSend();
        sent.push(req.send as typeof sent[number]);
        draft = "";
        return { turnId: "reply" };
      }
    },
  });
  act(() => { selectTrialTab(tab.place, id); selectTrialDashboardTab(id); });
  const change = async (uncertain = false) => {
    stopped = true;
    draft = store.getState().entries[id]?.draft ?? "";
    await view.send({ accountChanged: { agent, uncertain } } as never);
  };
  const rejectLoad = (refused = true) => { stopped = true; reason = refused ? "trial_resume_refused" : undefined; };
  return { view, tab, change, sent, rejectLoad, owner: () => owner, pause: (pending: Promise<void>) => { delay = pending; } };
}

it.each(["codex", "claude", "gemini", "grok"] as const)("keeps %s through A to B to A and sends only through its replacement child", async agent => {
  const { view, tab, change, sent, owner } = await setup(agent);
  for (const [index, draft] of ["next B", "back A"].entries()) {
    const old = owner();
    await view.send(rate(old, 72, String(index + 11)));
    expect(view.element.textContent).toContain("72% 使用");
    act(() => editTrialDraft(tab.tabId, draft));
    await change();
    expect(selectedTrialPaneTab(tab.place)).toEqual(tab);
    expect(store.getState().dashboardTabId).toBe(tab.tabId);
    expect(store.getState().entries[tab.tabId]).toMatchObject({ draft, stopped: true, ownsLive: false });
    expect(view.element.textContent).toContain("history");
    expect(view.element.textContent?.split(switched)).toHaveLength(2);
    expect(view.element.textContent).not.toContain("72% 使用");
    expect(view.calls().filter(([name]) => name === "agent_wire_start")).toHaveLength(index);
    expect(send(view).disabled).toBe(false);
    await act(async () => send(view).click());
    expect(view.calls().filter(([name]) => name === "agent_wire_start")[index]?.[1].request).toMatchObject({
      existingTab: tab.tabId, ...(agent !== "codex" ? { agent } : {}),
    });
    expect(sent).toHaveLength(index + 1);
    expect(owner().subscriptionId).not.toBe(old.subscriptionId);
    expect(sent[index]).toMatchObject({ conversation: owner(), text: draft });
    await view.send(rate(old, 80, String(index + 12)));
    expect(view.element.textContent).not.toContain("80% 使用");
    await view.send(rate(owner(), 18));
    expect(view.element.textContent).toContain("18% 使用");
    expect(view.element.textContent).toContain("history");
  }
});

it("keeps the notice through resume and until the child accepts the send, without losing the switch identity", async () => {
  let accept!: () => void;
  const { view, tab, change, sent } = await setup("codex", { acceptSend: () => new Promise(done => { accept = done; }) });
  await change();
  const changeId = store.getState().entries[tab.tabId]?.accountChange;
  expect(changeId).toBeDefined();
  let sending!: Promise<void>;
  await act(async () => { sending = submitTrialDraft(tab.tabId); });
  expect(view.calls().filter(([name]) => name === "agent_wire_send")).toHaveLength(1);
  expect(view.element.textContent).toContain(switched);
  await act(async () => { accept(); await sending; });
  expect(sent).toHaveLength(1);
  expect(view.element.textContent).not.toContain(switched);
  expect(store.getState().entries[tab.tabId]?.accountChange).toBe(changeId);
});

it("shows a fresh notice on the next switch after an accepted send", async () => {
  const { view, tab, change } = await setup("gemini");
  await change();
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(view.element.textContent).not.toContain(switched);
  await change();
  expect(view.element.textContent?.split(switched)).toHaveLength(2);
});

it("does not let late acceptance from the former child dismiss a later switch notice", async () => {
  let accept!: () => void;
  const { view, tab, change } = await setup("codex", { acceptSend: () => new Promise(done => { accept = done; }) });
  await change();
  let sending!: Promise<void>;
  await act(async () => { sending = submitTrialDraft(tab.tabId); });
  await change(true);
  await act(async () => { accept(); await sending; });
  expect(view.element.textContent).toContain(uncertain);
  expect(view.element.textContent).not.toContain(switched);
});

it("keeps the account check instructions on a refused send and clears them on an accepted retry", async () => {
  const acceptSend = vi.fn(async () => {}).mockRejectedValueOnce(new Error("trial_thread_active_writer"));
  const { view, tab, change, sent } = await setup("codex", { acceptSend });
  await change(true);
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(sent).toHaveLength(0);
  expect(view.element.textContent).toContain(uncertain);
  expect(view.element.textContent).toContain("端末でも開いています。端末側を閉じるまで、ここからは送れません。");
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(sent).toHaveLength(1);
  expect(view.element.textContent).not.toContain("切り替えを確認できませんでした");
});

it("replaces an unconfirmed switch with the success notice as soon as the next switch succeeds", async () => {
  const { view, change, sent } = await setup("codex");
  await change(true);
  expect(view.element.textContent).toContain(uncertain);
  await change();
  expect(view.element.textContent).not.toContain("切り替えを確認できませんでした");
  expect(view.element.textContent?.split(switched)).toHaveLength(2);
  expect(sent).toHaveLength(0);
});

it("keeps the switch notice, the refusal reason, the draft and its history when a resume fails", async () => {
  const { view, tab, change, sent } = await setup("codex", { refuse: true });
  await change();
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(sent).toEqual([]);
  expect(view.element.textContent).toContain(switched);
  expect(view.element.textContent).toContain("会話の再開を断りました");
  expect(view.element.textContent).toContain("history");
  expect(store.getState().entries[tab.tabId]?.draft).toBe("before");
});

it("does not claim an uncertain switch succeeded and discards the previous child's in-flight status", async () => {
  const { view, tab, change, pause, owner } = await setup("codex");
  let release!: () => void;
  pause(new Promise<void>(done => { release = done; }));
  await act(async () => { await refreshTrialWindow(); });
  await change(true);
  await act(async () => release());
  await view.send(rate(owner(), 80));
  expect(selectedTrialPaneTab(tab.place)).toEqual(tab);
  expect(view.element.textContent).toContain("history");
  expect(view.element.textContent).not.toContain(switched);
  expect(view.element.textContent).toContain("切り替えを確認できませんでした");
  expect(view.element.textContent).not.toContain("80% 使用");
  expect(store.getState().entries[tab.tabId]).toMatchObject({ ownsLive: false, draft: "before" });
});

it("retires the old lease and keeps the visible page until the resumed writer's pending read finishes automatically", async () => {
  let finish!: () => void;
  const history = new Promise<void>(resolve => { finish = resolve; });
  const { view, tab, change, sent, owner } = await setup("codex", { history });
  const row = () => store.getState().entries[tab.tabId];
  const reads = () => view.calls().filter(([name]) => name === "agent_wire_history")
    .map(([, { request }]) => [request.lease, request.position]);
  await act(async () => { await loadTrialHistory(tab.tabId, "restart"); });
  expect(row()?.history?.lease).toBe("fixture-lease");
  expect(view.element.textContent?.split("history")).toHaveLength(2);
  await change();
  expect(row()?.history?.lease).toBeUndefined();
  expect(row()?.historyChanged).toBe(true);
  expect(reads()).toEqual([[undefined, undefined]]);
  expect(view.element.textContent).toContain("older archive");
  expect(view.element.textContent?.split("history")).toHaveLength(2);
  await act(async () => send(view).click());
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ conversation: owner(), text: "before" });
  await act(async () => {
    await vi.waitFor(() => expect(reads()).toEqual([
      [undefined, undefined], [undefined, undefined], ["replacement-lease", undefined],
    ]));
  });
  expect(row()?.historyLoading).toBe(true);
  expect(row()?.historyChanged).toBe(true);
  expect(view.element.textContent).toContain("older archive");
  expect(view.element.textContent?.split("history")).toHaveLength(2);
  await act(async () => { finish(); });
  expect(row()?.historyLoading).toBeFalsy();
  expect(row()?.historyChanged).toBe(false);
  expect(row()?.history?.boundary?.subscriptionId).toBe(owner().subscriptionId);
  expect(view.element.textContent).toContain("updated archive");
  expect(view.element.textContent).not.toContain("older archive");
  expect(view.element.textContent?.split("history")).toHaveLength(2);
});

it("cancels the requested send when the person edits the draft while loading", async () => {
  const { view, tab, change, sent, owner } = await setup("gemini", { replay: true });
  await change();
  await act(async () => send(view).click());
  act(() => editTrialDraft(tab.tabId, "new draft"));
  await view.send({ ...owner(), kind: "replayEnded", sequence: "11", turnId: null, items: 0 });
  expect(sent).toEqual([]);
  expect(store.getState().entries[tab.tabId]?.draft).toBe("new draft");
});

it("does not resume a port unavailable on this boot", async () => {
  const { view, tab, change } = await setup("claude", { unavailable: true });
  await change();
  expect(selectedTrialPaneTab(tab.place)).toEqual(tab);
  expect(send(view).disabled).toBe(true);
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(view.calls().some(([name]) => name === "agent_wire_start")).toBe(false);
});

it("does not send when the child refuses session/load after accepting the resume request", async () => {
  const { view, tab, change, sent, rejectLoad, owner } = await setup("grok", { replay: true });
  await change();
  await act(async () => send(view).click());
  rejectLoad();
  await view.send({ ...owner(), kind: "error", sequence: "11", turnId: null, replay: true,
    code: null, message: "trial_resume_refused", willRetry: false });
  expect(store.getState().entries[tab.tabId]?.ownsLive).toBe(false);
  await view.send({ ...owner(), kind: "replayEnded", sequence: "12", turnId: null, items: 0 });
  expect(sent).toEqual([]);
  expect(view.element.textContent).toContain(switched);
  expect(view.element.textContent).toContain("会話の再開を断りました");
  expect(view.element.textContent).toContain("history");
  expect(store.getState().entries[tab.tabId]?.draft).toBe("before");
});

it("refreshes a stopped writer even if a switch did not change the account", async () => {
  const { view, tab, sent, rejectLoad } = await setup("codex");
  await view.send({ accountDrafts: { action: "flush", operation: "old" } } as never);
  rejectLoad(false);
  await view.send({ accountDrafts: { action: "release", operation: "old" } } as never);
  expect(store.getState().entries[tab.tabId]?.ownsLive).toBe(false);
  expect(view.element.textContent).not.toContain(switched);
  expect(view.element.textContent).not.toContain("会話の再開を断りました");
  expect(sent).toEqual([]);
});

it.each([true, false])("waits for session/load, dropping the send if switched again (again=%s)", async again => {
  const { view, tab, change, sent, owner } = await setup("gemini", { replay: true });
  await change();
  await act(async () => send(view).click());
  expect(view.calls().filter(([name]) => name === "agent_wire_start")).toHaveLength(1);
  expect(sent).toEqual([]);
  const replay = { ...owner(), kind: "replayEnded" as const, sequence: "11", turnId: null, items: 0 };
  if (again) await change();
  await view.send(replay);
  await view.send(replay);
  expect(sent).toHaveLength(again ? 0 : 1);
  if (again) expect(store.getState().entries[tab.tabId]?.draft).toBe("before");
  else expect(sent[0]).toMatchObject({ conversation: owner(), text: "before" });
});
