// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reconcileTrialConversation } from "../../src/lib/agentWireConversation";
import {
  editTrialDraft, refreshTrialWindow, retainTrialWindow, submitTrialDraft, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import { acpStatus, bootOf, native, projectionOf, resetStore } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

const tab = projectionOf("codex", "draft-tab");
const id = tab.tabId;
const entry = () => useTrialConversationStore.getState().entries[id];
const writes: string[] = [];
let save: (draft: string) => Promise<void>;
let read: () => unknown;
let receive: (event: { payload: object }) => void;
let stop: (() => void) | undefined;
let rejectAck: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  writes.length = 0;
  rejectAck = false;
  save = async () => {};
  read = () => acpStatus(id);
  native.listen.mockImplementation((async (_name: string, handler: typeof receive) => {
    receive = handler;
    return () => {};
  }) as never);
  native.invoke.mockImplementation((async (name: string, { request }: { request: { action?: string; draft: string } }) => {
    switch (request.action ?? name) {
      case "placement": return { generation: "boot", revision: "1", tabs: [{ ...tab, activity: "turning" }] };
      case "closedTab": return null;
      case "conversation": return read();
      case "draft": writes.push(request.draft); return save(request.draft);
      case "acknowledgeAccountDrafts":
        if (rejectAck) throw new Error("trial_account_drafts_unconfirmed");
        return;
      case "agent_wire_steer":
      case "agent_wire_send": return { turnId: "accepted" };
      default: throw new Error("unexpected IPC " + name);
    }
  }) as never);
  useTrialConversationStore.setState({ tabs: [tab], ready: true, accountSwitch: undefined,
    entries: { [id]: { draft: "before", ownsLive: true, live: reconcileTrialConversation(undefined, acpStatus(id)) } } });
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
  resetStore();
});

it("saves the latest draft every second while typing and after a shorter pause", async () => {
  for (let i = 1; i <= 20; i++) {
    editTrialDraft(id, String(i));
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(writes).toEqual(["10", "20"]);
  editTrialDraft(id, "最後の一文字");
  await vi.advanceTimersByTimeAsync(399);
  expect(writes).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1_001);
  expect(writes).toEqual(["10", "20", "最後の一文字"]);
});

it.each([true, false])("keeps an edit when a stale status arrives after its save (already dirty=%s)", async dirty => {
  let finish!: () => void;
  const pending = new Promise<void>(done => { finish = done; });
  read = async () => {
    await pending;
    return dirty ? acpStatus(id, { draft: "before", sequence: "11" })
      : { tabId: id, activity: "stopped", draft: "before", hasHistory: true };
  };
  if (dirty) editTrialDraft(id, "after");
  await refreshTrialWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(entry()?.checking).toBe(true);
  if (!dirty) editTrialDraft(id, "after");
  await vi.advanceTimersByTimeAsync(400);
  expect(writes).toEqual(["after"]);
  expect(entry()?.draftDirty).toBe(false);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(entry()).toMatchObject({ draft: "after", checking: false, stopped: !dirty });
  read = () => acpStatus(id, { draft: "from the next window", sequence: "12" });
  await refreshTrialWindow();
  await vi.advanceTimersByTimeAsync(0);
  expect(entry()?.draft).toBe("from the next window");
});

it("flushes the final paste behind a pending write and retries it on return from quit", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(done => { finish = done; });
  save = async draft => {
    if (draft === "earlier") await pending;
    else throw new Error("trial_store_save_failed");
  };
  stop = retainTrialWindow();
  await vi.advanceTimersByTimeAsync(0);
  editTrialDraft(id, "earlier");
  await vi.advanceTimersByTimeAsync(400);
  editTrialDraft(id, "貼り付けた全文。");
  const operation = "quit";
  receive({ payload: { accountDrafts: { quit: true, operation, action: "flush" } } });
  editTrialDraft(id, "locked");
  expect(writes).toEqual(["earlier"]);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(writes).toEqual(["earlier", "貼り付けた全文。"]);
  expect(native.invoke).toHaveBeenCalledWith("agent_wire_status", expect.objectContaining({
    request: expect.objectContaining({ action: "acknowledgeAccountDrafts", operation, saved: false }),
  }));
  expect(entry()).toMatchObject({ draft: "貼り付けた全文。", draftDirty: true, error: "保存できませんでした。もう一度お試しください。" });
  save = async () => {};
  receive({ payload: { accountDrafts: { quit: true, operation, action: "release" } } });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(writes).toEqual(["earlier", "貼り付けた全文。", "貼り付けた全文。"]);
  expect(entry()).toMatchObject({ draft: "貼り付けた全文。", draftDirty: false });
  expect(entry()?.error).toBeUndefined();
});

it("holds input through the quit decision even after a lost acknowledgement", async () => {
  stop = retainTrialWindow();
  await vi.advanceTimersByTimeAsync(0);
  rejectAck = true;
  editTrialDraft(id, "before quit");
  const operation = "late";
  receive({ payload: { accountDrafts: { quit: true, operation, action: "flush" } } });
  await vi.advanceTimersByTimeAsync(0);
  editTrialDraft(id, "too soon");
  expect(entry()?.draft).toBe("before quit");
  expect(writes).toEqual(["before quit"]);
  receive({ payload: { accountDrafts: { quit: true, operation, action: "release" } } });
  editTrialDraft(id, "back");
  await vi.advanceTimersByTimeAsync(400);
  expect(writes).toEqual(["before quit", "back"]);
});

it("retries the last edit when a concurrent close releases the ledger", async () => {
  save = async () => { throw new Error("trial_lifecycle_busy"); };
  editTrialDraft(id, "during close");
  await vi.advanceTimersByTimeAsync(400);
  expect(entry()?.draftDirty).toBe(true);
  save = async () => {};
  await vi.advanceTimersByTimeAsync(2_000);
  expect(writes).toEqual(["during close", "during close"]);
  expect(entry()?.draftDirty).toBe(false);
  expect(entry()?.error).toBeUndefined();
});

it.each(["codex", "gemini", "grok", "claude", "claude-codex"] as const)(
  "does not offer an accepted %s message again when the next snapshot still has it", async agent => {
    window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf({
      agents: { gemini: true, grok: true, claude: true, "claude-codex": true }, available: [agent],
    });
    useTrialConversationStore.setState({ tabs: [{ ...tab, agent }] });
    read = () => acpStatus(id, { draft: "once" });
    editTrialDraft(id, "once");
    await submitTrialDraft(id);
    expect(entry()).toMatchObject({ draft: "", draftDirty: false, busy: false });
    expect(entry()?.error).toBeUndefined();
    read = () => acpStatus(id);
    await submitTrialDraft(id);
    expect(native.invoke.mock.calls.filter(([name]) => name === "agent_wire_send")).toHaveLength(1);
    expect(writes).toEqual(["once"]);
  },
);

it("keeps a receipt when the recording cannot even be read until the file is released", async () => {
  read = () => { throw new Error("trial_store_save_failed"); };
  editTrialDraft(id, "received");
  await submitTrialDraft(id);
  expect(entry()).toMatchObject({ draft: "", draftDirty: false, checking: false });
  expect(entry()?.error).toBeUndefined();
  read = () => acpStatus(id);
  await submitTrialDraft(id);
  expect(native.invoke.mock.calls.filter(([name]) => name === "agent_wire_send")).toHaveLength(1);
});

it("never reports an accepted addition as a failed send by trying a second clear", async () => {
  const live = reconcileTrialConversation(undefined, acpStatus(id, { activity: "turning", activeTurnId: "turn", steer: true }));
  useTrialConversationStore.setState({ entries: { [id]: { ownsLive: true, live } } });
  save = async draft => { if (!draft) throw new Error("trial_store_save_failed"); };
  editTrialDraft(id, "more");
  await submitTrialDraft(id);
  expect(entry()?.error).toBeUndefined();
  expect(entry()).toMatchObject({ draft: "", draftDirty: false });
  expect(writes).toEqual(["more"]);
  expect(native.invoke.mock.calls.filter(([name]) => name === "agent_wire_steer")).toHaveLength(1);
});

it("keeps a draft refused before dispatch and sends it once after the recording is available", async () => {
  save = async () => { throw new Error("trial_store_save_failed"); };
  read = () => { throw new Error("trial_store_save_failed"); };
  editTrialDraft(id, "not sent");
  await submitTrialDraft(id);
  expect(native.invoke.mock.calls.some(([name]) => name === "agent_wire_send")).toBe(false);
  expect(entry()).toMatchObject({ draft: "not sent", draftDirty: true, error: "保存できませんでした。もう一度お試しください。" });
  native.invoke.mockRejectedValueOnce("trial_store_save_failed");
  expect(await refreshTrialWindow()).toBe(false);
  expect(useTrialConversationStore.getState().ready).toBe(true);
  save = async () => {};
  read = () => acpStatus(id);
  await submitTrialDraft(id);
  expect(native.invoke.mock.calls.filter(([name]) => name === "agent_wire_send")).toHaveLength(1);
  expect(entry()?.draft).toBe("");
  expect(entry()?.error).toBeUndefined();
});
