// @vitest-environment jsdom
// A pair of synthetic tabs sharing one Codex child. IPC and all notices are local to the test.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import type { ConversationRef, WireRequest } from "../../src/lib/agentWireTypes";
import {
  editTrialDraft, editTrialQuestion, loadTrialHistory, openTrialConversation, refreshTrialWindow,
  respondToTrialRequest, retainTrialWindow, submitTrialDraft, useTrialConversationStore,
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

const interrupted = "Codex との接続が切れました。最後に送った文や回答は、届いていないことがあります。会話を確かめてから、続きを送ってください。";
const idle = "Codex との接続が切れたので、止まっています。次に送ると続けられます。";
const failed = "Codex が止まったことを確認できませんでした。「もう一度止めてから続ける」を押しても直らないときは、mycmux を終了して開き直してください。";
const unsaved = "この会話は保存される前に切れました。新しい会話で始めてください";
const stopping = "Codex を止めています…";
const question: WireRequest = { type: "question", itemId: "item", requestId: "request",
  questions: [{ id: "q", header: "選択", question: "このまま続けますか", isOther: false, isSecret: false, options: null }] };

type Mode = "ready" | "turning" | "question" | "missing";
type Phase = "stopping" | "stopped" | "failed";
const row = (id: string) => useTrialConversationStore.getState().entries[id];
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(done => { release = done; });
  return { wait, release };
}

async function setup(modes: Mode[] = ["ready"], held?: "trial_recovery_held" | "trial_recovery_held_start" | "trial_connection_stop_failed") {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  const generation = ref("sample").subscriptionId;
  const tabs = modes.map((_, i) => projectionOf("codex", "recovery-" + i));
  const ids = tabs.map(tab => tab.tabId);
  const target = ids[0]!;
  const owners = ids.map(id => ({ ...ref(id), generation, threadId: "thread-" + id, subscriptionId: generation + "-" + id }));
  const drafts = ids.map(id => "draft-" + id);
  const phases: (Phase | undefined)[] = [];
  const starts: string[] = [];
  const calls: { name: string; text?: string; conversation?: ConversationRef }[] = [];
  let listener!: (event: { payload: unknown }) => void;
  let delayedStart: Promise<void> | undefined;
  let delayedPlacement: Promise<void> | undefined;
  let delayedHistory: Promise<void> | undefined;
  let delayedRead: { tab: string; wait: Promise<void> } | undefined;
  let delayedOperation: { wait: Promise<void>; reject: boolean } | undefined;
  let failRead = false;
  let reads = 0;
  const snapshot = (i: number) => {
    const id = ids[i]!, mode = modes[i]!, phase = phases[i];
    const hasHistory = mode !== "missing";
    if (held) return { tabId: id, recoveryGeneration: generation, hasHistory, draft: drafts[i], activity: "unknown", reason: held };
    if (phase) return { tabId: id, recoveryGeneration: generation, hasHistory, draft: drafts[i], activity: phase === "stopped" ? "stopped" : "unknown",
      reason: phase === "stopping" ? "trial_connection_stopping" : phase === "failed" ? "trial_connection_stop_failed"
        : !hasHistory ? "trial_connection_unsaved" : mode === "ready" ? "trial_connection_stopped" : "trial_connection_lost" };
    return acpStatus(id, { conversation: owners[i]!, draft: drafts[i]!, hasHistory, steer: true,
      activity: mode === "question" ? "awaitingAnswer" : mode === "turning" ? "turning" : "ready",
      activeTurnId: mode === "question" || mode === "turning" ? "old-turn" : null,
      pending: mode === "question" ? [question] : [] });
  };
  native.listen.mockImplementation((async (_name: string, receive: typeof listener) => { listener = receive; return () => {}; }) as never);
  native.invoke.mockImplementation((async (name: string, { request }: { request: {
    action?: string; tab?: string; existingTab?: string; draft?: string; text?: string;
    conversation?: ConversationRef; send?: { conversation: ConversationRef; text: string };
  } }) => {
    const i = ids.indexOf(request.tab ?? request.existingTab ?? "");
    if (name === "agent_wire_status") {
      if (request.action === "placement") {
        if (delayedPlacement) {
          const wait = delayedPlacement;
          delayedPlacement = undefined;
          await wait;
        }
        return { generation: "boot", revision: "1", tabs };
      }
      if (request.action === "closedTab") return null;
      if (request.action === "draft") { drafts[i] = request.draft!; return; }
      if (request.action === "conversation") {
        reads++;
        if (failRead) throw new Error("trial_connection_unconfirmed");
        const value = snapshot(i);
        if (delayedRead && delayedRead.tab === ids[i]) {
          const { wait } = delayedRead;
          delayedRead = undefined;
          await wait;
        }
        return value;
      }
    }
    if (name === "agent_wire_history") {
      const content = phases[i] === "stopped" || owners[i]!.generation !== generation ? "切断後に記録された返答" : "切断前の記録";
      const text = JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content } }) + "\n";
      const end = String(new TextEncoder().encode(text).length);
      const boundary = { subscriptionId: owners[i]!.subscriptionId, fixedEnd: end, liveAfter: "0" };
      const wait = delayedHistory;
      delayedHistory = undefined;
      if (wait) await wait;
      return { lease: "test-lease", pending: false, boundary, page: { start: "0", next: end, text, boundary } };
    }
    if (name === "agent_wire_start") {
      starts.push(request.existingTab ?? "unexpected-new-conversation");
      if (delayedStart) await delayedStart;
      if (i < 0) throw new Error("trial_start_invalid");
      if (modes[i] === "missing") {
        phases[i] = "stopped";
        return { tabId: ids[i], reason: "trial_connection_unsaved" };
      }
      held = undefined;
      phases[i] = undefined;
      modes[i] = "ready";
      owners[i] = { ...owners[i]!, generation: "new-child", subscriptionId: "new-subscription-" + i };
      return { conversation: owners[i] };
    }
    if (["agent_wire_send", "agent_wire_steer", "agent_wire_answer", "agent_wire_interrupt"].includes(name)) {
      calls.push({ name, text: request.send?.text ?? request.text, conversation: request.send?.conversation ?? request.conversation });
      if (delayedOperation) {
        const { wait, reject } = delayedOperation;
        delayedOperation = undefined;
        await wait;
        if (reject) throw new Error("trial_connection_unconfirmed");
      }
      if (request.send?.conversation.generation === "new-child") drafts[ids.indexOf(request.send.conversation.tabId)] = "";
      return { turnId: "accepted" };
    }
    throw new Error("unexpected IPC " + name);
  }) as never);
  const element = document.createElement("div");
  document.body.appendChild(element);
  const root = createRoot(element);
  let stop = () => {};
  cleanup = async () => { stop(); await act(async () => root.unmount()); element.remove(); };
  await act(async () => { stop = retainTrialWindow(); });
  await act(async () => root.render(<>{tabs.map(tab => <TrialConversation key={tab.tabId} tab={tab} />)}</>));
  const pane = (index = 0) => element.querySelector<HTMLElement>('[data-trial-conversation="' + ids[index] + '"]')!;
  const emit = async (payload: unknown) => act(async () => { listener({ payload }); });
  const phase = async (phase: Phase, affect = ids) => {
    held = undefined;
    for (const id of affect) phases[ids.indexOf(id)] = phase;
    await emit({ codexRecovery: { generation, phase, tabs: affect } });
  };
  return { ids, target, tabs, owners, calls, starts, phase, pane, emit, generation,
    draft: (i = 0) => pane(i).querySelector(".trial-conversation__reply textarea") as HTMLTextAreaElement,
    send: () => pane().querySelector<HTMLButtonElement>('button[type="submit"]')!,
    button: (text: string) => Array.from(pane().querySelectorAll("button")).find(button => button.textContent === text),
    delayStart: (wait: Promise<void>) => { delayedStart = wait; },
    delayPlacement: (wait: Promise<void>) => { delayedPlacement = wait; },
    delayHistory: (wait: Promise<void>) => { delayedHistory = wait; },
    delayRead: (wait: Promise<void>) => { delayedRead = { tab: target, wait }; },
    delayOperation: (wait: Promise<void>, reject: boolean) => { delayedOperation = { wait, reject }; },
    failRead: (fail = true) => { failRead = fail; },
    reads: () => reads,
  };
}

it("retires every affected owner and card even when a pre-stop status returns late", async () => {
  const h = await setup(["question", "ready"]);
  expect(h.pane().textContent).toContain("このまま続けますか");
  act(() => {
    editTrialQuestion(h.target, h.owners[0]!, question.requestId, "q", { text: "yes", other: true });
    h.ids.forEach((id, i) => editTrialDraft(id, "書きかけ" + i));
  });
  const old = gate();
  h.delayRead(old.wait);
  await act(async () => { await refreshTrialWindow(); });
  expect(row(h.target)?.checking).toBe(true);
  await h.phase("stopping");
  await h.phase("stopped");
  await act(async () => { old.release(); });
  for (const [i, id] of h.ids.entries()) {
    expect(row(id)).toMatchObject({ stopped: true, ownsLive: false, checking: false, draft: "書きかけ" + i });
    expect(h.draft(i).value).toBe("書きかけ" + i);
    expect(h.pane(i).textContent).toContain(i ? idle : interrupted);
    expect(h.pane(i).textContent).not.toContain("このまま続けますか");
    expect(row(id)?.questionDrafts).toBeUndefined();
  }
  expect(h.calls).toHaveLength(0);
  expect(h.starts).toHaveLength(0);
});

it.each(["ready", "turning", "question"] as const)("retains an unconfirmed %s operation and never resends it", async mode => {
  const h = await setup([mode]);
  const pending = gate();
  h.delayOperation(pending.wait, true);
  let operation!: Promise<void>;
  await act(async () => {
    operation = mode === "question"
      ? respondToTrialRequest(h.target, question, { decision: "respond", answers: { q: ["yes"] } })
      : submitTrialDraft(h.target);
  });
  const action = mode === "question" ? "agent_wire_answer" : mode === "turning" ? "agent_wire_steer" : "agent_wire_send";
  expect(h.calls.map(call => call.name)).toEqual([action]);
  await h.phase("stopping");
  await h.phase("stopped");
  await act(async () => { pending.release(); await operation; });
  expect(h.calls.map(call => call.name)).toEqual([action]);
  expect(h.starts).toHaveLength(0);
  expect(h.draft().value).toBe("draft-" + h.target);
  expect(h.pane().textContent).toContain(mode === "ready" ? idle : interrupted);
  expect(h.pane().textContent).not.toContain("このまま続けますか");
  expect(h.pane().textContent).not.toContain("前の Codex の停止を確認できません");
});

it.each(["ready", "turning"] as const)("a late success for a disconnected %s writer cannot erase the draft", async mode => {
  const h = await setup([mode]);
  const pending = gate();
  h.delayOperation(pending.wait, false);
  let operation!: Promise<void>;
  await act(async () => { operation = submitTrialDraft(h.target); });
  expect(h.calls).toHaveLength(1);
  await h.phase("stopped");
  await act(async () => { pending.release(); await operation; });
  expect(h.draft().value).toBe("draft-" + h.target);
  expect(h.calls).toHaveLength(1);
  expect(h.starts).toHaveLength(0);
  expect(h.send().disabled).toBe(false);
});

it("retires a pre-disconnect read and a shutdown read without disturbing the automatic stopped read", async () => {
  const h = await setup(["turning"]);
  const stale = gate(), during = gate(), fresh = gate();
  let first!: Promise<void>, second!: Promise<void>;
  h.delayHistory(stale.wait);
  await act(async () => { first = loadTrialHistory(h.target); });
  expect(row(h.target)?.historyLoading).toBe(true);
  expect(row(h.target)?.busy).toBeFalsy();
  expect(h.pane().textContent).toContain("読み込んでいます");
  await h.phase("stopping");
  expect(row(h.target)?.historyLoading).toBe(false);
  expect(h.pane().textContent).not.toContain("読み込んでいます");

  h.delayHistory(during.wait);
  await act(async () => { second = loadTrialHistory(h.target); });
  const pending = row(h.target)?.historyRequest;
  expect(pending).toBeDefined();
  h.delayHistory(fresh.wait);
  await h.phase("stopped");
  expect(row(h.target)?.historyRequest).not.toBe(pending);
  expect(row(h.target)?.historyLoading).toBe(true);
  await act(async () => { stale.release(); await first; });
  expect(row(h.target)?.historyLoading).toBe(true);
  expect(h.pane().textContent).not.toContain("切断前の記録");
  await act(async () => { fresh.release(); });
  expect(row(h.target)?.historyLoading).toBe(false);
  expect(h.pane().textContent).toContain("切断後に記録された返答");
  await act(async () => { during.release(); await second; });
  expect(h.pane().textContent).toContain("切断後に記録された返答");
  expect(h.pane().textContent).not.toContain("切断前の記録");
  expect(row(h.target)?.historyError).toBeUndefined();
  expect(h.starts).toHaveLength(0);
  expect(h.calls).toHaveLength(0);
});

it("reads a completed answer from a fresh archive, then resumes and sends only the next explicit draft", async () => {
  const h = await setup(["turning"]);
  const old = h.owners[0]!;
  await act(async () => { await loadTrialHistory(h.target); });
  expect(h.pane().textContent).toContain("切断前の記録");
  await h.emit({ ...old, kind: "error", message: "trial_connection_unconfirmed", code: null, willRetry: false, turnId: null, sequence: "11" });
  const tail = gate();
  h.delayHistory(tail.wait);
  await h.phase("stopped");
  await h.phase("stopped");
  expect(h.starts).toHaveLength(0);
  expect(h.calls).toHaveLength(0);
  expect(h.pane().textContent).toContain(interrupted);
  expect(h.pane().textContent).toContain("切断前の記録");
  expect(row(h.target)?.historyLoading).toBe(true);
  await act(async () => { tail.release(); });
  expect(row(h.target)?.historyLoading).toBe(false);
  expect(h.pane().textContent).not.toContain("切断前の記録");
  expect(h.pane().textContent).toContain("切断後に記録された返答");
  act(() => editTrialDraft(h.target, "次に送る文"));
  expect(h.send().disabled).toBe(false);
  await act(async () => { h.send().click(); h.send().click(); });
  expect(h.starts).toEqual([h.target]);
  expect(h.calls).toEqual([{ name: "agent_wire_send", conversation: h.owners[0], text: "次に送る文" }]);
  expect(h.owners[0]?.threadId).toBe(old.threadId);
  expect(h.owners[0]?.generation).not.toBe(old.generation);
  expect(h.pane().textContent?.split("切断後に記録された返答")).toHaveLength(2);
  await h.emit({ codexRecovery: { generation: old.generation, phase: "stopped", tabs: h.ids } });
  expect(row(h.target)?.ownsLive).toBe(true);
  expect(h.pane().textContent).not.toContain(interrupted);
  expect(h.calls).toHaveLength(1);
});

it.each(["stopped", "failed"] as const)("waits for a pending stop before the requested send, with result %s", async result => {
  const h = await setup();
  await h.phase("stopping");
  expect(h.pane().textContent).toContain(stopping);
  expect(h.pane().textContent).not.toContain(failed);
  expect(h.send().disabled).toBe(false);
  await act(async () => { h.send().click(); h.send().click(); });
  expect(h.pane().textContent).toContain("止まったら送信します。");
  expect(h.calls).toHaveLength(0);
  expect(h.starts).toHaveLength(0);
  await h.phase(result);
  if (result === "failed") {
    expect(h.calls).toHaveLength(0);
    expect(h.starts).toHaveLength(0);
    expect(h.pane().textContent).toContain(failed);
    expect(h.draft().value).toBe("draft-" + h.target);
  } else {
    expect(h.starts).toEqual([h.target]);
    expect(h.calls.map(call => call.text)).toEqual(["draft-" + h.target]);
  }
});

it("keeps the page responsive and cancels the waiting send if the draft changes", async () => {
  const h = await setup();
  await h.phase("stopping");
  expect(h.draft().readOnly).toBe(false);
  await act(async () => h.send().click());
  act(() => editTrialDraft(h.target, "代わりの文"));
  await h.phase("stopped");
  expect(h.calls).toHaveLength(0);
  expect(h.starts).toHaveLength(0);
  expect(h.draft().value).toBe("代わりの文");
  expect(h.send().disabled).toBe(false);
});

it("offers a stop retry only on confirmed stop failure and resumes without resending", async () => {
  const h = await setup();
  await h.phase("failed");
  expect(h.pane().textContent).toContain("会話の状態を確認できません");
  expect(h.pane().textContent).toContain(failed);
  expect(h.send().disabled).toBe(true);
  const retry = h.button("もう一度止めてから続ける");
  expect(retry?.disabled).toBe(false);
  await act(async () => retry!.click());
  expect(h.starts).toEqual([h.target]);
  expect(h.calls).toHaveLength(0);
  expect(h.draft().value).toBe("draft-" + h.target);
  expect(h.pane().textContent).not.toContain(failed);
  expect(h.send().disabled).toBe(false);
});

it("does not offer a stop or automatic resume on a read error alone", async () => {
  const h = await setup();
  h.failRead();
  await act(async () => { await refreshTrialWindow(); });
  expect(h.button("もう一度止めてから続ける")).toBeUndefined();
  expect(h.pane().textContent).not.toContain(stopping);
  expect(h.send().disabled).toBe(true);
  expect(h.starts).toHaveLength(0);
});

it.each([true, false])("never starts a new conversation without a thread ID, including after retry=%s", async retry => {
  const h = await setup(["missing"]);
  if (retry) {
    await h.phase("failed");
    const button = h.button("もう一度止めてから続ける");
    expect(button).toBeDefined();
    await act(async () => button!.click());
  } else await h.phase("stopped");
  expect(h.pane().textContent).toContain(unsaved);
  expect(h.button("会話を続ける")?.disabled ?? true).toBe(true);
  expect(h.send().disabled).toBe(true);
  await act(async () => { await submitTrialDraft(h.target); await openTrialConversation(h.tabs[0]!.place, h.target); });
  expect(h.starts).toEqual(retry ? [h.target] : []);
  expect(h.calls).toHaveLength(0);
  expect(h.draft().value).toBe("draft-" + h.target);
});

it("can recheck a previous boot's known child on send without requiring a reboot", async () => {
  const h = await setup(["ready"], "trial_recovery_held");
  expect(h.pane().textContent).not.toContain("PC を再起動");
  expect(h.button("会話を続ける")?.disabled).toBe(false);
  expect(h.send().disabled).toBe(false);
  await act(async () => h.send().click());
  expect(h.starts).toEqual([h.target]);
  expect(h.calls).toHaveLength(1);
});

it.each(["trial_recovery_held", "trial_connection_stop_failed"] as const)(
  "keeps the explicit operation across same-generation stop notifications from %s", async reason => {
    const h = await setup(["ready"], reason);
    const start = gate();
    h.delayStart(start.wait);
    const send = reason === "trial_recovery_held";
    await act(async () => (send ? h.send() : h.button("もう一度止めてから続ける")!).click());
    expect(h.starts).toEqual([h.target]);
    await h.phase("stopping");
    const progress = h.pane().textContent;
    await h.phase("stopped");
    expect(h.calls).toHaveLength(0);
    await act(async () => { start.release(); });
    expect(h.calls.map(call => call.text)).toEqual(send ? ["draft-" + h.target] : []);
    expect(h.starts).toEqual([h.target]);
    expect(row(h.target)?.live?.status.conversation.generation).toBe("new-child");
    expect(row(h.target)?.ownsLive).toBe(true);
    expect(progress).toContain(stopping);
    expect(h.draft().value).toBe(send ? "" : "draft-" + h.target);
  },
);

it("delivers a send requested while stopping despite repeated notices before the resume reply", async () => {
  const h = await setup();
  const start = gate();
  h.delayStart(start.wait);
  await h.phase("stopping");
  await act(async () => h.send().click());
  await h.phase("stopping");
  expect(h.starts).toHaveLength(0);
  await h.phase("stopped");
  expect(h.starts).toEqual([h.target]);
  await h.phase("stopped");
  expect(h.calls).toHaveLength(0);
  await act(async () => { start.release(); });
  expect(h.starts).toEqual([h.target]);
  expect(h.calls).toEqual([{ name: "agent_wire_send", conversation: h.owners[0], text: "draft-" + h.target }]);
});

it("sends once when an older stopped status arrives after resume but before the new writer is read", async () => {
  const h = await setup();
  const start = gate(), stale = gate(), placement = gate();
  await h.phase("stopped");
  h.delayStart(start.wait);
  await act(async () => h.send().click());
  expect(h.starts).toEqual([h.target]);

  // An independent window refresh has captured the stopped status, but its reply is still in flight.
  h.delayRead(stale.wait);
  await act(async () => { await refreshTrialWindow(); });
  expect(row(h.target)?.checking).toBe(true);
  h.delayPlacement(placement.wait);
  await act(async () => { start.release(); });
  expect(row(h.target)?.sendAfterResume?.conversation).toEqual(h.owners[0]);
  await act(async () => { stale.release(); });
  expect(h.calls).toHaveLength(0);
  expect(h.draft().value).toBe("draft-" + h.target);

  await act(async () => { placement.release(); });
  await act(async () => { await refreshTrialWindow(); });
  expect(h.starts).toEqual([h.target]);
  expect(h.calls).toEqual([{ name: "agent_wire_send", conversation: h.owners[0], text: "draft-" + h.target }]);
  expect(h.draft().value).toBe("");
  expect(row(h.target)?.sendAfterResume).toBeUndefined();
});

it("keeps the reboot guidance only for a previous child whose identity cannot be checked", async () => {
  const h = await setup(["ready"], "trial_recovery_held_start");
  expect(h.pane().textContent).toContain("PC を再起動");
  expect(h.button("もう一度止めてから続ける")).toBeUndefined();
  expect(h.send().disabled).toBe(true);
  expect(h.starts).toHaveLength(0);
});

it.each([1, 4])("waits for a manual check after %i failed reads at disconnect and never replays the waiting draft", async failures => {
  const h = await setup();
  await h.phase("stopping");
  await act(async () => h.send().click());
  h.failRead();
  const reads = h.reads();
  await h.phase("stopped");
  for (let failed = 1; failed <= failures; failed++) {
    const retry = h.button("もう一度確認する");
    expect(retry?.disabled).toBe(false);
    expect(h.pane().textContent).not.toContain(stopping);
    expect(h.pane().textContent).not.toContain("止まったら送信します。");
    expect(h.send().disabled).toBe(true);
    expect(h.draft().value).toBe("draft-" + h.target);
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); await refreshTrialWindow(); });
    expect(h.reads()).toBe(reads + failed);
    expect(h.starts).toHaveLength(0);
    if (failed === failures) h.failRead(false);
    await act(async () => retry!.click());
  }
  expect(h.reads()).toBe(reads + failures + 1);
  expect(h.button("もう一度確認する")).toBeUndefined();
  expect(h.send().disabled).toBe(false);
  expect(h.calls).toHaveLength(0);
  expect(h.starts).toHaveLength(0);
  await act(async () => h.send().click());
  expect(h.starts).toEqual([h.target]);
  expect(h.calls.map(call => call.text)).toEqual(["draft-" + h.target]);
});
