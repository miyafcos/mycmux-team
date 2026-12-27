// @vitest-environment jsdom
// A synthetic draft-only Codex tab. The two status replies and the send acknowledgement are independent.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import type { ConversationRef } from "../../src/lib/agentWireTypes";
import {
  editTrialDraft, refreshTrialWindow, retainTrialWindow, submitTrialDraft, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import { acpStatus, bootOf, native, projectionOf, ref, resetStore } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let cleanup: (() => Promise<void>) | undefined;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
  resetStore();
});

const missing = "会話の記録がありません。送ると、新しい会話として始めます。";
const unavailable = "会話の記録が見つかりませんでした。";
const original = "まだ送っていない原稿";
const edited = "確認を待つ間に書き足した原稿";
const reason = "trial_codex_rollout_missing";
type Mode = "old" | "pending" | "missing" | "saved" | "new" | "cut" | "refused";
type Fault = "missing proof" | "wrong proof" | "same subscription" | "wrong tab" | "reallocated" | "different live" | "rejected send" | "missing at start" | "recorded" | "read failed"
  | "trial_conversation_not_found" | "trial_placement_unconfirmed";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(done => { release = done; });
  return { wait, release };
}

let sequence = 0;
async function setup(initial: Mode = "pending", fault?: Fault) {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  const id = "draft-only-" + ++sequence;
  const tab = projectionOf("codex", id);
  const old = ref(id);
  const next = { ...old, threadId: fault === "recorded" ? old.threadId : "replacement", ...(fault === "same subscription" ? {} :
    { generation: "new-child", subscriptionId: old.subscriptionId + "-new" }) };
  const checks: (ReturnType<typeof gate> & { missing: boolean })[] = [];
  const reads: unknown[] = [];
  const starts: unknown[] = [];
  const confirmations: (string | undefined)[] = [];
  const startGate = gate();
  const sends: { conversation: ConversationRef; text: string }[] = [];
  const acknowledgement = gate();
  let listen!: (event: { payload: unknown }) => void;
  let mode = initial;
  let revision = 1;
  let draft = original;
  let history = 0;
  const stopped = () => ({ tabId: id, activity: "stopped", hasHistory: true, draft,
    ...(mode === "cut" ? { reason: "trial_connection_stopped", recoveryGeneration: old.generation } : {}),
    ...(mode === "refused" ? { reason: "trial_resume_refused" } : {}),
  });
  native.listen.mockImplementation((async (_name: string, receive: typeof listen) => { listen = receive; return () => {}; }) as never);
  native.invoke.mockImplementation((async (name: string, { request }: { request: {
    action?: string; tab?: string; draft?: string; checkRollout?: boolean; existingTab?: string; replaceMissingThread?: string;
    send?: { conversation: ConversationRef; text: string };
  } }) => {
    if (name === "agent_wire_status") {
      if (request.action === "placement") return { generation: "boot", revision: String(revision), tabs: [tab] };
      if (request.action === "closedTab") return null;
      if (request.action === "draft") { draft = request.draft!; return; }
      if (request.action === "conversation") {
        reads.push([request.tab, request.checkRollout]);
        if (request.checkRollout) {
          const stale = stopped();
          const check = { ...gate(), missing: false };
          checks.push(check);
          await check.wait;
          if (fault === "read failed") throw new Error("trial_connection_unconfirmed");
          if (fault?.startsWith("trial_")) {
            revision++;
            throw new Error(fault);
          }
          return check.missing ? { ...stale, reason } : stale;
        }
        if (mode === "pending" || mode === "cut" || mode === "refused") return { ...stopped(), rolloutPending: true };
        if (mode === "missing") return { ...stopped(), reason };
        if (mode === "saved") return stopped();
        const conversation = mode === "old" ? old : fault === "different live" ? { ...next, subscriptionId: "another" } : next;
        return { ...acpStatus(id, { conversation, draft }), resumed: fault === "recorded" };
      }
    }
    if (name === "agent_wire_history") {
      history++;
      throw new Error("trial_history_unavailable");
    }
    if (name === "agent_wire_start") {
      starts.push(request.existingTab);
      confirmations.push(request.replaceMissingThread);
      if (fault === "missing at start") await startGate.wait;
      if ((mode === "missing" || fault === "missing at start") && request.replaceMissingThread !== old.threadId) {
        return { tabId: id, reason, missingThreadId: old.threadId };
      }
      mode = "new";
      if (fault === "reallocated") tab.allocation = "another-allocation";
      return {
        conversation: fault === "wrong tab" ? { ...next, tabId: "different" } : next,
        ...(fault === "missing proof" || fault === "recorded" ? {} : { replacedThreadId: fault === "wrong proof" ? "other" : old.threadId }),
      };
    }
    if (name === "agent_wire_send") {
      sends.push(request.send!);
      await acknowledgement.wait;
      if (fault === "rejected send") throw new Error("trial_thread_active_writer");
      draft = "";
      return { turnId: "accepted" };
    }
    throw new Error("Unexpected IPC " + name);
  }) as never);
  const element = document.createElement("div");
  document.body.appendChild(element);
  const root = createRoot(element);
  let stop = () => {};
  cleanup = async () => { stop(); await act(async () => root.unmount()); element.remove(); };
  await act(async () => { stop = retainTrialWindow(); });
  await act(async () => root.render(<TrialConversation tab={tab} />));
  return {
    id, reads, starts, sends, next, confirmations, old,
    finishStart: async () => act(async () => { startGate.release(); }),
    history: () => history,
    entry: () => useTrialConversationStore.getState().entries[id],
    field: () => element.querySelector<HTMLTextAreaElement>(".trial-conversation__reply textarea")!,
    send: () => element.querySelector<HTMLButtonElement>('button[type="submit"]')!,
    resume: () => Array.from(element.querySelectorAll("button")).find(node => node.textContent === "会話を続ける")!,
    retry: () => Array.from(element.querySelectorAll("button")).find(node => node.textContent === "もう一度確認する"),
    text: () => element.textContent ?? "",
    check: async (missing: boolean, index = 0) => act(async () => {
      expect(checks[index]).toBeDefined();
      checks[index]!.missing = missing;
      checks[index]!.release();
    }),
    refresh: async (value: Mode) => act(async () => { mode = value; await refreshTrialWindow(); }),
    switchAccount: async () => act(async () => { mode = "missing"; listen({ payload: { accountChanged: { agent: "codex" } } }); }),
    finish: async () => act(async () => { acknowledgement.release(); }),
  };
}

it("keeps a stopped draft editable through the second status read, even after the edits have been saved", async () => {
  const h = await setup();
  expect(h.reads).toEqual([[h.id, undefined], [h.id, true]]);
  expect(h.entry()?.checking).toBe(false);
  expect(h.field().readOnly).toBe(false);
  expect(h.resume().disabled).toBe(false);
  expect(h.text()).toContain("停止中");
  expect(h.entry()?.rollout).toBe("pending");
  expect(h.text()).not.toContain("前の会話を読む");
  expect(h.text()).not.toMatch(/会話を確認しています|もう一度読む|会話の記録/);
  expect(h.history()).toBe(0);
  await act(async () => { editTrialDraft(h.id, edited); await vi.advanceTimersByTimeAsync(500); });
  expect(h.entry()?.draftDirty).toBe(false);
  await h.check(true);
  expect(h.field().value).toBe(edited);
  expect(h.text().split(missing)).toHaveLength(2);
  expect(h.entry()?.rollout).toBe("missing");
  expect(h.text()).not.toContain("前の会話を読む");
  expect(h.text()).not.toMatch(/もう一度読む|会話の記録が見つかりませんでした/);
  expect(h.history()).toBe(0);
  expect(h.send().disabled).toBe(false);
});

it("checks the recording after a disconnect without losing the old generation", async () => {
  const h = await setup("cut");
  expect(h.history()).toBe(0);
  const before = h.entry()?.recoveryGeneration;
  expect(before).toBeTruthy();
  await h.check(true);
  expect(h.entry()?.recoveryGeneration).toBe(before);
  expect(h.text()).toContain(missing);
  expect(h.text()).not.toMatch(/次に送ると続けられます|もう一度読む/);
  expect(h.history()).toBe(0);
  expect(h.send().disabled).toBe(false);
});

it("retains a resume refusal if a recording exists", async () => {
  const h = await setup("refused");
  await h.check(false);
  expect(h.history()).toBe(1);
  expect(h.text()).toContain("Codex が会話の再開を断りました");
});

it("lets the ordinary history reader handle a confirmed recording and its usual read errors", async () => {
  const h = await setup();
  expect(h.history()).toBe(0);
  await h.check(false);
  expect(h.history()).toBe(1);
  expect(h.text()).toContain(unavailable);
  expect(h.text()).toContain("もう一度読む");
  expect(h.text()).not.toContain(missing);
  await h.refresh("saved");
  expect(h.reads).toEqual([[h.id, undefined], [h.id, true], [h.id, undefined]]);
});

it("hides an old history error during the check and while the missing reason is shown", async () => {
  const h = await setup("saved");
  expect(h.text()).toContain(unavailable);
  await h.refresh("pending");
  expect(h.text()).not.toMatch(/会話の記録が見つかりませんでした|もう一度読む/);
  await h.check(true);
  expect(h.text()).toContain(missing);
  expect(h.text()).not.toMatch(/会話の記録が見つかりませんでした|もう一度読む/);
  expect(h.history()).toBe(1);
});

it("does not revert a resumed writer to stopped when a slow absence reply arrives", async () => {
  const h = await setup();
  await act(async () => h.resume().click());
  expect(h.entry()?.ownsLive).toBe(true);
  await h.check(true);
  expect(h.entry()?.live?.status.conversation).toEqual(h.next);
  expect(h.entry()?.ownsLive).toBe(true);
  expect(h.text()).not.toContain(missing);
  expect(h.history()).toBe(0);
  expect(h.sends).toEqual([]);
});

it("does not let an older successful check undo a newer missing reply or start history", async () => {
  const h = await setup();
  await h.refresh("pending");
  await h.check(true, 1);
  await h.check(false, 0);
  expect(h.text()).toContain(missing);
  expect(h.history()).toBe(0);
});

it.each(["trial_conversation_not_found", "trial_placement_unconfirmed"] as const)(
  "reads the new layout when the old recording check is rejected just before the placement notice (%s)", async fault => {
    const h = await setup("pending", fault);
    await h.check(false);
    expect(h.retry()).toBeUndefined();
    expect(h.history()).toBe(0);
    await h.refresh("saved");
    expect(h.reads).toEqual([[h.id, undefined], [h.id, true], [h.id, undefined]]);
    expect(h.entry()?.rollout).toBeUndefined();
    expect(h.retry()).toBeUndefined();
    expect(h.field().value).toBe(original);
    expect(h.field().readOnly).toBe(false);
    expect(h.send().disabled).toBe(false);
    expect(h.starts).toEqual([]);
    expect(h.sends).toEqual([]);
  },
);

it("keeps the draft and waits for a click when the recording status cannot be read", async () => {
  const h = await setup("pending", "read failed");
  await h.check(false);
  expect(h.retry()?.disabled).toBe(false);
  expect(h.field().value).toBe(original);
  expect(h.send().disabled).toBe(true);
  await h.refresh("saved");
  expect(h.reads).toHaveLength(2);
  expect(h.history()).toBe(0);
  await act(async () => h.retry()!.click());
  expect(h.retry()).toBeUndefined();
  expect(h.reads).toHaveLength(3);
  expect(h.send().disabled).toBe(false);
  expect(h.starts).toEqual([]);
  expect(h.sends).toEqual([]);
});

async function warnBeforeSending(h: Awaited<ReturnType<typeof setup>>) {
  await act(async () => h.send().click());
  expect(h.starts).toEqual([h.id]);
  expect(h.confirmations).toEqual([undefined]);
  expect(h.sends).toEqual([]);
  expect(h.text().split(missing)).toHaveLength(2);
  expect(h.field().value).toBe(original);
  expect(h.send().disabled).toBe(false);
  expect(h.text()).toContain("新しい会話に送る");
}

it("lets the first send discover absence while the background check is pending and ignores its late result", async () => {
  const h = await setup("pending", "missing at start");
  await act(async () => h.send().click());
  expect(h.starts).toEqual([h.id]);
  expect(h.text()).toContain("会話の記録を確認しています");
  expect(h.sends).toHaveLength(0);
  await h.finishStart();
  await h.check(false);
  expect(h.text().split(missing)).toHaveLength(2);
  expect(h.field().value).toBe(original);
  expect(h.history()).toBe(0);
  await act(async () => { h.send().click(); h.send().click(); });
  expect(h.confirmations).toEqual([undefined, h.old.threadId]);
  expect(h.sends).toMatchObject([{ conversation: h.next, text: original }]);
  await h.finish();
  expect(h.sends).toHaveLength(1);
});

it("starts a recorded conversation without waiting for the background check or asking for replacement", async () => {
  const h = await setup("pending", "recorded");
  await act(async () => h.send().click());
  expect(h.confirmations).toEqual([undefined]);
  expect(h.sends).toMatchObject([{ conversation: h.next, text: original }]);
  await h.check(true);
  expect(h.text()).not.toContain(missing);
  await h.finish();
  expect(h.field().value).toBe("");
});

it("asks again if the draft changes before the second send", async () => {
  const h = await setup("missing");
  await warnBeforeSending(h);
  act(() => editTrialDraft(h.id, edited));
  await act(async () => h.send().click());
  expect(h.sends).toEqual([]);
  expect(h.confirmations).toEqual([undefined, undefined]);
  expect(h.field().value).toBe(edited);
});

it.each(["reopened", "account change"] as const)("sends once on the replacement writer after %s and retains the draft until accepted", async kind => {
  const h = await setup(kind === "reopened" ? "missing" : "old");
  if (kind === "account change") await h.switchAccount();
  expect(h.text()).toContain(missing);
  expect(h.send().disabled).toBe(false);
  await warnBeforeSending(h);
  await act(async () => h.send().click());
  expect(h.starts).toEqual([h.id, h.id]);
  expect(h.confirmations).toEqual([undefined, h.old.threadId]);
  expect(h.sends).toHaveLength(1);
  expect(h.sends[0]).toMatchObject({ conversation: h.next, text: original });
  expect(h.field().value).toBe(original);
  await act(async () => { await submitTrialDraft(h.id); });
  expect(h.sends).toHaveLength(1);
  await h.finish();
  expect(h.field().value).toBe("");
  expect(h.text()).not.toContain(missing);
  expect(h.history()).toBe(0);
  expect(h.entry()?.live?.status.conversation).toEqual(h.next);
  expect(h.entry()?.ownsLive).toBe(true);
});

it("retains the draft when a replacement writer declines the first send", async () => {
  const h = await setup("missing", "rejected send");
  await warnBeforeSending(h);
  await act(async () => h.send().click());
  await h.finish();
  expect(h.sends).toHaveLength(1);
  expect(h.field().value).toBe(original);
  expect(h.text()).toContain("端末でも開いています");
});

it.each(["missing proof", "wrong proof", "same subscription", "wrong tab", "reallocated", "different live"] as const)(
  "never sends a retained draft to an unrelated replacement (%s)", async fault => {
    const h = await setup("old", fault);
    await h.switchAccount();
    await warnBeforeSending(h);
    await act(async () => h.send().click());
    expect(h.starts).toEqual([h.id, h.id]);
    expect(h.sends).toEqual([]);
    expect(h.field().value).toBe(original);
  },
);
