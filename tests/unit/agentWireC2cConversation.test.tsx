// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TrialConversation, TrialRequestCard } from "../../src/components/terminal/TrialConversation";
import { TrialReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import {
  applyTrialNotice, findTrialItems, reconcileTrialConversation, trialRequestDetails,
} from "../../src/lib/agentWireConversation";
import type { WireConversationStatus, WireNotice } from "../../src/lib/agentWireTypes";
import { cancelTrialClose, prepareTrialClose, type AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import { selectClosedTab } from "../../src/lib/trialClosedTab";
import { retainTrialWindow, trialError, useTrialConversationStore } from "../../src/stores/trialConversationStore";

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock(import("@tauri-apps/api/core"), async original => ({
  ...await original(), invoke: native.invoke, isTauri: () => false,
}));
vi.mock(import("@tauri-apps/api/event"), async original => ({
  ...await original(), listen: native.listen,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ref = { tabId: "trial-tab", threadId: "sample-thread", generation: "child", subscriptionId: "current-subscription" };
const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const projection: AgentWireTabProjection = { tabId: ref.tabId, allocation: "synthetic-owner", place, activity: "ready", hasHistory: true };
const prefs = { model: null, effort: null, mode: null };
function snapshot(overrides: Partial<WireConversationStatus> = {}): WireConversationStatus {
  return {
    conversation: ref, cwd: "/fixture", sequence: "9007199254740992", activity: "turning",
    activeTurnId: "sample-turn", lastTurn: null, pending: [], snapshotText: [], snapshotNotices: [],
    snapshotOmitted: false, replay: null, configuration: {
      requested: prefs, effective: prefs, source: null, requestState: null, observedTurnId: null,
    }, tokenUsage: null, ...overrides,
  };
}
function delta(sequence: string, text: string): WireNotice {
  return { kind: "messageDelta", generation: ref.generation, threadId: ref.threadId, subscriptionId: ref.subscriptionId,
    turnId: "sample-turn", itemId: "item-1", sequence, text };
}

afterEach(() => {
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  useTrialConversationStore.setState({ tabs: [], entries: {}, ready: false, closed: null });
  vi.resetAllMocks();
});

it("keeps long known text and its position when a shorter snapshot arrives, and rejects old subscriptions", () => {
  const text = "長い途中本文".repeat(5000);
  const current = applyTrialNotice(reconcileTrialConversation(undefined, snapshot()), delta("9007199254740993", text));
  const recovered = reconcileTrialConversation(current, snapshot({
    sequence: "9007199254741130",
    snapshotOmitted: true,
    snapshotText: [{ sequence: "9007199254740993", itemId: "item-1", turnId: "sample-turn",
      role: "assistant", text: text.slice(0, 1024), completed: false, truncated: true }],
  }));
  expect(recovered.items[0]).toMatchObject({ text, position: "9007199254740993" });
  expect(recovered.omitted).toBe(true);
  expect(applyTrialNotice(recovered, { ...delta("9007199254741131", "遅着した本文"), subscriptionId: "old" })).toBe(recovered);
  expect(applyTrialNotice(recovered, delta("9007199254741131", "続き")).items[0]?.text).toBe(text + "続き");
});

it("keeps plan deltas, then replaces with the completed plan and indexes the rendered file operation and exit code", () => {
  const start = { generation: ref.generation, subscriptionId: ref.subscriptionId, threadId: ref.threadId,
    turnId: "sample-turn", itemId: "plan" };
  let result = reconcileTrialConversation(undefined, snapshot());
  for (const [index, text] of ["現状", "を調べる"].entries()) {
    result = applyTrialNotice(result, { ...start, kind: "planDelta", sequence: (9007199254740993n + BigInt(index)).toString(), text });
  }
  expect(result.items[0]?.text).toBe("現状を調べる");
  result = applyTrialNotice(result, { ...start, kind: "plan", sequence: "9007199254740995", text: "確定した計画", steps: [], completed: true });
  expect(result.items[0]?.text).toBe("確定した計画");
  result = applyTrialNotice(result, { ...start, kind: "toolCompleted", itemId: "tool", sequence: "9007199254740996",
    tool: { name: "fileChange", status: null, cwd: null, command: null, output: null, exitCode: "9007199254740996",
      changes: [{ path: "from.txt", kind: { type: "update", movePath: "to.txt" }, diff: "sample diff" }] } });
  expect(findTrialItems(result.items, "移動先 to.txt")).toEqual([result.items[1]?.id]);
  expect(findTrialItems(result.items, "終了コード 9007199254740996")).toEqual([result.items[1]?.id]);
});

it("shows the complete change and requires opening it before offering one-time approval", async () => {
  const element = document.createElement("div");
  const root = createRoot(element);
  const answer = vi.fn();
  const diff = "diff sample\n".repeat(2500) + "last line";
  const request = { type: "fileApproval", requestId: "request-1", itemId: "item-2", canAccept: true,
    reason: null, grantRoot: null, changes: [{ path: "before.txt", kind: { type: "update", movePath: "after.txt" }, diff }] } as const;
  const approval = { ...request, changes: [...request.changes] };
  try {
    await act(async () => root.render(<TrialRequestCard request={approval} verified disabled={false} onAnswer={answer} />));
    const action = Array.from(element.querySelectorAll("button")).find(button => button.textContent === "今回だけ許可")!;
    expect(action.disabled).toBe(true);
    expect(element.querySelector("pre")?.textContent).toBe(trialRequestDetails(approval).join("\n"));
    expect(element.querySelector("pre")?.textContent).toContain("last line");
    const details = element.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    expect(action.disabled).toBe(false);
    act(() => action.click());
    expect(answer).toHaveBeenCalledExactlyOnceWith({ decision: "accept" });
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps the draft when Enter confirms an IME composition", async () => {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const root = createRoot(element);
  const submit = vi.fn();
  try {
    await act(async () => root.render(<TrialReplyComposer draft="入力中" readOnly={false}
      canSend sending={false} label="送信" onChange={() => {}} onSend={submit} />));
    const input = element.querySelector("textarea")!;
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })));
    expect(submit).not.toHaveBeenCalled();
    act(() => element.querySelector("button")?.click());
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});

it("fans one ownership subscription out to both conversation surfaces without a PTY lookup", async () => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  const callbacks: ((e: { payload: WireNotice }) => void)[] = [];
  native.listen.mockImplementation(async (_name, fn) => { callbacks.push(fn); return () => {}; });
  native.invoke.mockImplementation(async (_name, args) => {
    if (args.request.action === "placement") return { generation: "boot", revision: "1", tabs: [projection] };
    if (args.request.action === "closedTab") return null;
    return { ...snapshot(), draft: "サンプル原稿", hasHistory: true, verifiedVersion: true };
  });
  const element = document.createElement("div");
  const root = createRoot(element);
  let stop = () => {};
  try {
    await act(async () => { stop = retainTrialWindow(); });
    await act(async () => root.render(<>
      <div data-fixture-tab><TrialConversation tab={projection} /></div>
      <div data-fixture-dashboard><TrialConversation tab={projection} /></div>
    </>));
    expect(callbacks).toHaveLength(1);
    act(() => callbacks[0]!({ payload: delta("9007199254740993", "共有する応答") }));
    expect(element.querySelector("[data-fixture-tab]")?.textContent).toContain("共有する応答");
    expect(element.querySelector("[data-fixture-dashboard]")?.textContent).toContain("共有する応答");
    expect(Array.from(element.querySelectorAll("textarea")).map(input => input.value)).toEqual(["サンプル原稿", "サンプル原稿"]);
    expect(native.invoke.mock.calls.every(([name]) => name === "agent_wire_status")).toBe(true);
    expect(native.invoke.mock.calls.filter(([, args]) => args.request.action === "conversation")).toHaveLength(1);
  } finally {
    stop();
    await act(async () => root.unmount());
  }
});

it("passes only the placement identity when preparing a close", async () => {
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  const placement = { generation: "boot", revision: "fixture-revision" };
  const scope = { kind: "trialTab", tabId: ref.tabId, allocation: projection.allocation } as const;
  native.invoke.mockResolvedValueOnce({ ...placement, tabs: [projection] })
    .mockResolvedValueOnce({ operation: "sample-close", phase: "confirm" });

  await prepareTrialClose(scope, [], false);

  expect(native.invoke).toHaveBeenNthCalledWith(2, "agent_wire_close", {
    request: { action: "prepare", placement, scope, tabs: [], automatic: false },
    document: { proof: "fixture-proof" }, publicationId: undefined,
  });
  await cancelTrialClose("sample-close");
});

it("only selects a persisted trial close head during an ON run with confirmed placement", () => {
  useTrialConversationStore.setState({ ready: true, closed: { tabId: ref.tabId, order: "9007199254740993", place } });
  expect(selectClosedTab()).toBeNull();
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  expect(selectClosedTab()).toMatchObject({ kind: "trial", entry: { tabId: ref.tabId } });
  useTrialConversationStore.setState({ ready: false });
  expect(selectClosedTab()).toBeNull();
});

it("C2CR-014 disables sending after a non-retryable connection notice and holds the draft", async () => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-proof";
  const owner = { ...ref, subscriptionId: "disconnect-subscription" };
  const callbacks: ((event: { payload: WireNotice }) => void)[] = [];
  native.listen.mockImplementation(async (_name, callback) => { callbacks.push(callback); return () => {}; });
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [projection] };
    if (request.action === "closedTab") return null;
    return { ...snapshot({ conversation: owner, activity: "ready", activeTurnId: null }),
      draft: "draft-control", hasHistory: false, verifiedVersion: true };
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  let release = () => {};
  try {
    await act(async () => { release = retainTrialWindow(); });
    await act(async () => root.render(<TrialConversation tab={projection} />));
    const send = () => host.querySelector<HTMLButtonElement>("button[type=submit]")!;
    expect(send().disabled).toBe(false);
    await act(async () => callbacks[0]!({ payload: {
      kind: "error", generation: owner.generation, threadId: owner.threadId, subscriptionId: owner.subscriptionId,
      turnId: null, sequence: "9007199254740993", message: "trial_connection_unconfirmed", code: null, willRetry: false,
    } }));
    expect(send().disabled).toBe(true);
    expect(host.querySelector("textarea")?.value).toBe("draft-control");
  } finally {
    release();
    await act(async () => root.unmount());
  }
});

it("C2CR-016 shares the selected answer between the two visible conversation surfaces", async () => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-proof";
  native.listen.mockResolvedValue(() => {});
  const question = { type: "question" as const, itemId: "question-item", requestId: "question-receipt",
    questions: [{ id: "scope", header: "Scope", question: "Pick one", isSecret: false, isOther: false,
      options: [{ label: "Alpha", description: "First" }, { label: "Beta", description: "Second" }] }] };
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [projection] };
    if (request.action === "closedTab") return null;
    return { ...snapshot({ pending: [question] }), draft: "", hasHistory: false, verifiedVersion: true };
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let release = () => {};
  try {
    await act(async () => { release = retainTrialWindow(); });
    await act(async () => root.render(<>
      <div data-pane-question><TrialConversation tab={projection} /></div>
      <div data-dashboard-question><TrialConversation tab={projection} /></div>
    </>));
    const radio = (surface: string) => [...host.querySelectorAll<HTMLInputElement>("[" + surface + "] input[type=radio]")];
    await act(async () => radio("data-pane-question")[0]!.click());
    await act(async () => radio("data-dashboard-question")[1]!.click());
    expect(radio("data-pane-question").map(input => input.checked)).toEqual([false, true]);
    expect(radio("data-dashboard-question").map(input => input.checked)).toEqual([false, true]);
    expect(radio("data-pane-question")[0]!.name).not.toBe(radio("data-dashboard-question")[0]!.name);
    const answer = [...host.querySelectorAll<HTMLButtonElement>("[data-pane-question] button")]
      .find(button => button.textContent === "回答を送る")!;
    await act(async () => answer.click());
    expect(native.invoke).toHaveBeenCalledWith("agent_wire_answer", { request: expect.objectContaining({
      conversation: ref, requestId: question.requestId, answer: { decision: "respond", answers: { scope: ["Beta"] } },
    }) });
  } finally {
    release();
    await act(async () => root.unmount());
    host.remove();
  }
});

it("C2CR-017 translates the native login-required code into dedicated-home guidance", () => {
  expect(trialError("trial_login_required")).toContain("会話の表示用の保存先で Codex 公式のログイン");
});

it("C2I R3-001 names the account comparison results of the dedicated home", () => {
  expect(trialError("trial_home_login_required")).toContain("会話の表示用の保存先で Codex 公式のログイン");
  expect(trialError("trial_account_mismatch")).toContain("ログインしているアカウントが違います");
  expect(trialError("trial_account_unverified")).toContain("既定の Codex のアカウントを確認できない");
});
