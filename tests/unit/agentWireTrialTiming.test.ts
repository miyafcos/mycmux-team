// @vitest-environment jsdom
// Exercise the window listener with no conversation mounted. A hidden column still hears notices.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reconcileTrialConversation } from "../../src/lib/agentWireConversation";
import type { WireNotice, WireRequest } from "../../src/lib/agentWireTypes";
import { retainTrialWindow, submitTrialDraft, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { acpStatus, bootOf, native, notice, projectionOf, resetStore } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

const tab = projectionOf("codex");
const entry = () => useTrialConversationStore.getState().entries[tab.tabId]!;
const times = () => entry().turnTimes?.T;
const approval: WireRequest = {
  type: "commandApproval", requestId: "a", itemId: "a", command: "pwd", cwd: null,
  reason: null, networkContext: null, additionalPermissions: null, canAccept: true,
};
const question: WireRequest = { type: "question", requestId: "q", itemId: "q", questions: [] };
const answer = { kind: "messageCompleted", role: "assistant", itemId: "m", text: "reply" };
const end = { kind: "turnCompleted", status: "completed" };
const resolve = (requestId: string) => ({ kind: "requestResolved", requestId, source: null });
let hear: (event: { payload: WireNotice }) => void;
let release: () => void;
let status: ReturnType<typeof acpStatus>;
let now: number;
function send(sequence: number, at: number, body: Record<string, unknown>, turn: string | null = "T") {
  now = at;
  hear({ payload: notice(tab.tabId, sequence, body, turn) });
}

beforeEach(async () => {
  status = acpStatus(tab.tabId);
  window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  native.listen.mockImplementation((async (_name: string, callback: typeof hear) => { hear = callback; return () => {}; }) as never);
  native.invoke.mockImplementation((async (_name: string, args: { request: { action: string } }) => {
    if (args.request.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (args.request.action === "conversation") return status;
    return null;
  }) as never);
  useTrialConversationStore.setState({ ready: true, tabs: [tab], entries: {
    [tab.tabId]: { ownsLive: true, live: reconcileTrialConversation(undefined, status) },
  } });
  release = retainTrialWindow();
  await Promise.resolve();
  now = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  release();
  vi.restoreAllMocks();
  resetStore();
});

it("pauses once across overlapping approvals and questions and resumes on the last resolution", () => {
  send(11, 0, { kind: "turnStarted" });
  send(12, 9_000, { kind: "approval", request: approval });
  send(13, 11_000, { kind: "question", request: question });
  send(14, 20_000, resolve("a"));
  expect(times()).toEqual({ start: 0, pausedAt: 9_000 });
  send(15, 62_000, resolve("q"), null);
  send(15, 66_000, resolve("q"), null);
  expect(times()).toEqual({ start: 0, pausedMs: 53_000 });
  send(16, 70_000, { kind: "question", request: question });
  send(17, 77_000, resolve("q"));
  send(18, 3_658_000, answer);
  send(19, 3_660_000, end);
  expect(times()).toEqual({ start: 0, end: 3_660_000, pausedMs: 60_000 });
});

it("keeps the running turn's original clock on a mid-turn addition at 65 seconds", async () => {
  status = acpStatus(tab.tabId, { activity: "turning", activeTurnId: "T", sequence: "11", steer: true });
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { ...entry(), draft: "more",
    live: reconcileTrialConversation(undefined, { ...status, sequence: "10" }) } } });
  send(11, 1_000, { kind: "turnStarted" });
  now = 66_000;
  await submitTrialDraft(tab.tabId);
  expect(native.invoke).toHaveBeenCalledWith("agent_wire_steer", expect.objectContaining({
    request: expect.objectContaining({ turn: "T", text: "more" }),
  }));
  expect(times()?.start).toBe(1_000);
  expect(now - times()!.start).toBe(65_000);
});

it("keeps the first start, closes a wait on completion and ignores duplicate completions", () => {
  send(11, 1_000, { kind: "turnStarted" });
  send(12, 2_000, { kind: "turnStarted" });
  send(13, 3_000, answer);
  send(14, 4_000, { kind: "question", request: question });
  send(15, 9_000, end);
  send(16, 90_000, end);
  expect(times()).toEqual({ start: 1_000, end: 9_000, pausedMs: 5_000 });
});

it("does not infer elapsed time from a running status or replayed history", () => {
  status = acpStatus(tab.tabId, { activity: "turning", activeTurnId: "T" });
  useTrialConversationStore.setState({ entries: { [tab.tabId]: { ownsLive: true, live: reconcileTrialConversation(undefined, status) } } });
  send(11, 1_000, answer);
  send(12, 2_000, end);
  expect(times()).toBeUndefined();
  send(13, 3_000, { kind: "turnStarted" }, "acp-replay-1");
  expect(entry().turnTimes?.["acp-replay-1"]).toBeUndefined();
});

it("discards a clock that ran backwards during a wait", () => {
  send(11, 10_000, { kind: "turnStarted" });
  send(12, 25_000, { kind: "question", request: question });
  send(13, 15_000, resolve("q"));
  send(14, 16_000, answer);
  send(15, 17_000, end);
  expect(times()).toBeUndefined();
});

it("does not finish a disconnected clock or assign it to a different subscription", async () => {
  send(11, 1_000, { kind: "turnStarted" });
  send(12, 2_000, answer);
  status = acpStatus(tab.tabId, { activity: "turning", activeTurnId: "T", sequence: "13",
    conversation: { ...status.conversation, subscriptionId: "replacement" } });
  send(13, 3_000, { kind: "error", code: "trial_connection_unconfirmed", message: "lost", willRetry: false }, null);
  await vi.waitFor(() => expect(entry().checking).toBe(false));
  expect(times()).toBeUndefined();
});

it("keeps the original wait across a status refresh and uses the resolution's arrival time", async () => {
  send(11, 1_000, { kind: "turnStarted" });
  send(12, 4_000, { kind: "approval", request: approval });
  status = acpStatus(tab.tabId, { activity: "awaitingAnswer", activeTurnId: "T", sequence: "13", pending: [approval] });
  send(14, 30_000, resolve("a"));
  now = 80_000;
  await vi.waitFor(() => expect(entry().checking).toBe(false));
  expect(times()).toEqual({ start: 1_000, pausedMs: 26_000 });
});
