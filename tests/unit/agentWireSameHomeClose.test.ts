// @vitest-environment jsdom
// Window close and application quit use different paths to the native stop confirmation.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cancelTrialClose, prepareTrialClose, quitLastTrialWindow } from "../../src/lib/agentWireProduct";
import { reconcileTrialConversation } from "../../src/lib/agentWireConversation";
import {
  editTrialDraft, openTrialConversation, retainTrialWindow, submitTrialDraft, trialWindowCloseError, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import { acpStatus, bootOf, native, projectionOf, resetStore } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

const first = projectionOf("codex", "close-first", "owned-1");
const second = projectionOf("codex", "close-second", "owned-2");
const state = () => useTrialConversationStore.getState();
let release: (() => void) | undefined;
let receive: (event: { payload: object }) => void;
let save: (tab: string, draft: string) => Promise<void>;
let allowWindow: boolean;
const trace: { action: string; tab?: string; operation?: string; draftSaveFailed?: boolean; saved?: boolean }[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  allowWindow = true;
  trace.length = 0;
  save = async () => {};
  native.listen.mockImplementation((async (_event: string, handler: typeof receive) => {
    receive = handler;
    return () => {};
  }) as never);
  native.invoke.mockImplementation((async (name: string, { request }: { request: typeof trace[number] & { draft?: string } }) => {
    trace.push({ ...request, action: request.action ?? name });
    switch (request.action ?? name) {
      case "placement": return { generation: "boot", revision: "1", tabs: [first, second] };
      case "closedTab": return null;
      case "draft": return save(request.tab!, request.draft!);
      case "prepare":
        if (request.draftSaveFailed && !allowWindow) throw new Error("trial_close_save_failed");
        return { phase: "confirm", operation: "window-plan", targets: [], trialTargets: [first, second] };
      case "cancel":
      case "acknowledgeAccountDrafts": return;
      case "agent_wire_send": return { turnId: "accepted" };
      case "agent_wire_start": return { tabId: second.tabId };
      case "conversation": return acpStatus(first.tabId);
      default: throw new Error("unexpected IPC " + name);
    }
  }) as never);
  useTrialConversationStore.setState({ ready: true, accountSwitch: undefined, tabs: [first, second], entries: {
    [first.tabId]: { ownsLive: true, live: reconcileTrialConversation(undefined, acpStatus(first.tabId)) },
    [second.tabId]: { draft: "earlier" },
  } });
  editTrialDraft(first.tabId, "一つ目の書きかけ");
  editTrialDraft(second.tabId, "二つ目の書きかけ");
});

afterEach(() => {
  release?.();
  release = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
  resetStore();
});

it("can hand the last window to quit without first reading a locked ledger", async () => {
  native.invoke.mockResolvedValueOnce(true);
  expect(await quitLastTrialWindow()).toBe(true);
  expect(native.invoke).toHaveBeenCalledWith("quit_last_trial_window", expect.objectContaining({
    document: { proof: "fixture-proof" },
  }));
  expect(trace).toHaveLength(0);
  native.invoke.mockResolvedValueOnce(false);
  expect(await quitLastTrialWindow()).toBe(false);
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  expect(await quitLastTrialWindow()).toBe(false);
  expect(native.invoke).toHaveBeenCalledTimes(2);
});

function delayedWrites(failSecond: boolean) {
  let start!: () => void, finish!: () => void;
  const started = new Promise<void>(done => { start = done; });
  const wait = new Promise<void>(done => { finish = done; });
  save = async (tab, draft) => {
    if (tab === first.tabId) {
      if (draft !== "一つ目の書きかけ") throw new Error("unexpected draft");
      start();
      await wait;
    } else if (failSecond) throw new Error("trial_store_unavailable");
  };
  return { started, finish };
}

it.each([false, true])("keeps drafts held and tells the native window close about save failure only after both writes settle (failure=%s)", async failed => {
  const gate = delayedWrites(failed);
  const preparing = prepareTrialClose({ kind: "window" }, [], false);
  await gate.started;
  expect(trace.some(event => event.action === "prepare")).toBe(false);
  expect(state().entries[first.tabId]?.closing).toBe(true);
  gate.finish();
  const plan = await preparing;
  const requests = trace.filter(event => event.action === "prepare");
  expect(requests).toHaveLength(1);
  if (failed) expect(requests[0]).toMatchObject({ draftSaveFailed: true });
  else expect(requests[0]).not.toHaveProperty("draftSaveFailed");
  expect(trace.filter(event => event.action === "draft").map(event => event.tab).sort()).toEqual([first.tabId, second.tabId]);
  editTrialDraft(second.tabId, "must wait for the decision");
  expect(state().entries[second.tabId]).toMatchObject({ closing: true, draftDirty: failed, draft: "二つ目の書きかけ" });
  await cancelTrialClose(plan.operation);
  editTrialDraft(second.tabId, "戻った後に変更");
  expect(state().entries[second.tabId]).toMatchObject({ closing: false, draft: "戻った後に変更" });
});

it("preserves the draft and releases the window on refusal when a save failed but Codex stopped", async () => {
  allowWindow = false;
  save = async () => { throw new Error("trial_store_unavailable"); };
  const closing = prepareTrialClose({ kind: "window" }, [], false);
  await expect(closing).rejects.toThrow("trial_close_save_failed");
  await expect(closing.catch(trialWindowCloseError)).resolves.toContain("保存できませんでした。もう一度お試しください。");
  expect(trialWindowCloseError("trial_store_unconfirmed")).toContain("起動し直してください");
  expect(state().entries[first.tabId]).toMatchObject({ closing: false, draftDirty: true, draft: "一つ目の書きかけ" });
  expect(trace.some(event => event.action === "confirm")).toBe(false);
});

it("a failed draft still blocks a single tab close before any native close request", async () => {
  save = async () => { throw new Error("trial_store_unavailable"); };
  await expect(prepareTrialClose({ kind: "trialTab", tabId: first.tabId, allocation: first.allocation }, [], false))
    .rejects.toThrow("trial_store_unavailable");
  expect(trace.some(event => event.action === "prepare")).toBe(false);
  expect(state().entries[first.tabId]).toMatchObject({ closing: false, draftDirty: true });
});

it.each([false, true])("acknowledges a quit draft flush once, then allows sending and starting again after cancellation (failure=%s)", async failed => {
  const gate = delayedWrites(failed);
  const operation = "quit-save";
  release = retainTrialWindow();
  receive({ payload: { accountDrafts: { operation, action: "flush", quit: true } } });
  await gate.started;
  expect(trace.some(event => event.action === "acknowledgeAccountDrafts")).toBe(false);
  editTrialDraft(second.tabId, "cannot change during confirmation");
  gate.finish();
  await vi.advanceTimersByTimeAsync(0);
  const replies = trace.filter(event => event.action === "acknowledgeAccountDrafts");
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ operation, saved: !failed });
  expect(state().entries[second.tabId]).toMatchObject({ draftDirty: failed, draft: "二つ目の書きかけ" });
  expect(state().entries[first.tabId]?.accountNotice).toBeUndefined();
  receive({ payload: { accountDrafts: { operation, action: "release", quit: true } } });
  await vi.advanceTimersByTimeAsync(0);
  expect(state().accountSwitch).toBeUndefined();
  save = async () => {};
  editTrialDraft(first.tabId, "戻った後に送信");
  await submitTrialDraft(first.tabId);
  await openTrialConversation(second.place);
  expect(trace.filter(event => event.action === "agent_wire_send")).toHaveLength(1);
  expect(trace.filter(event => event.action === "agent_wire_start")).toHaveLength(1);
});
