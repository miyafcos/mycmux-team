// @vitest-environment jsdom
// C3a step 6: what the conversation view shows for Gemini and Grok (3a: new behaviour, 3b: what must stay).

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TrialRequestCard } from "../../src/components/terminal/TrialConversation";
import { reconcileTrialConversation, savedTranscriptItems } from "../../src/lib/agentWireConversation";
import type { AgentWireTabProjection, TrialAgent } from "../../src/lib/agentWireProduct";
import type { WireRequest } from "../../src/lib/agentWireTypes";
import { confirm as appConfirm } from "../../src/lib/appConfirmation";
import { closeTrialConversation, respondToTrialRequest, submitTrialDraft, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import {
  acpStatus, agentSaid, bootOf, cleanup, mountConversation, native, notice, projectionOf, readable, resetStore, user, type Mounted,
} from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
vi.mock("../../src/lib/appConfirmation", () => ({ confirm: vi.fn(async () => false) }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const ACP: TrialAgent[] = ["gemini", "grok"];
const NAMES = { codex: "Codex", gemini: "Gemini", grok: "Grok" } as const;
const text = (mounted: Mounted) => mounted.element.textContent ?? "";
const buttonOf = (mounted: Mounted, label: string) =>
  Array.from(mounted.element.querySelectorAll("button")).find(button => button.textContent === label);
const live = (tab: string, over = {}) => () => acpStatus(tab, over);

// ---- approvals -------------------------------------------------------------------------------------------------

function approval(canAccept: boolean): WireRequest {
  return { type: "commandApproval", requestId: "r1", itemId: "i1", command: "ls", cwd: "/fixture", reason: null,
    networkContext: null, additionalPermissions: null, canAccept };
}

async function card(request: WireRequest, agent: TrialAgent | undefined, verified: boolean, versionUnverified?: string) {
  const element = document.createElement("div");
  const root = createRoot(element);
  const answer = vi.fn();
  await act(async () => root.render(<TrialRequestCard request={request} agent={agent} verified={verified}
    versionUnverified={versionUnverified} disabled={false} onAnswer={answer} />));
  const open = async () => act(async () => {
    const details = element.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  const button = (label: string) => Array.from(element.querySelectorAll("button")).find(item => item.textContent === label)!;
  return { element, answer, open, button, done: () => act(async () => root.unmount()) };
}

// 3a
it.each(ACP)("C3a step 6 a %s approval that cannot be accepted says where it can be asked again", async agent => {
  const view = await card(approval(false), agent, true);
  await view.open();
  expect(view.element.textContent).toContain(`この依頼は、ここでは許可できません。必要な時は「拒否」を押して、端末の ${{ gemini: "agy", grok: "grok" }[agent]} で頼み直してください。`);
  expect(view.element.querySelector("section")?.getAttribute("aria-label")).toBe(`${NAMES[agent]} からの承認依頼`);
  expect(readable(view.element)).not.toContain("Codex");
  await view.done();
});

// A request too large for its card comes with no command: it is not taken for a network connection.
it.each(ACP)("a %s approval whose command was too large to send says why and can only be declined", async agent => {
  const reason = "長すぎて画面に全部出せないため、許可できません。";
  const view = await card({ ...approval(false), command: null, cwd: null, reason } as WireRequest, agent, false);
  await view.open();
  expect(view.element.querySelector(".trial-request__kind")?.textContent).toBe("操作の承認");
  expect(view.element.querySelector(".trial-request__reason")?.textContent).toBe(reason);
  expect(view.button("今回だけ許可").disabled).toBe(true);
  act(() => view.button("拒否").click());
  expect(view.answer).toHaveBeenCalledExactlyOnceWith({ decision: "decline" });
  await view.done();
});

// 3b. Rust sets canAccept: for a version that was not checked, only on a request it read whole.
it.each([
  [true, true, true], [true, false, true], [false, true, false], [false, false, false],
])("the one-time permission of an ACP conversation follows canAccept (%s), verified version or not (%s): enabled %s", async (canAccept, verified, enabled) => {
  const view = await card(approval(canAccept), "gemini", verified);
  await view.open();
  expect(view.button("今回だけ許可").disabled).toBe(!enabled);
  expect(view.button("拒否").disabled).toBe(false);
  if (enabled) {
    act(() => view.button("今回だけ許可").click());
    expect(view.answer).toHaveBeenCalledExactlyOnceWith({ decision: "accept" });
  }
  // The answers a card gives are an accept or a decline: nothing that stands for "always".
  act(() => view.button("拒否").click());
  expect(view.answer).toHaveBeenLastCalledWith({ decision: "decline" });
  expect(JSON.stringify(view.answer.mock.calls)).not.toMatch(/allow_always|always/i);
  await view.done();
});

it.each(ACP)("does not answer a %s request if its tab disappears during dispatch", async agent => {
  const tab = projectionOf(agent);
  const shown = approval(true);
  const mounted = await mountConversation(tab, live(tab.tabId, { pending: [shown], verifiedVersion: false }));
  // A synchronous store subscriber can remove the tab as soon as the busy state is published.
  const stop = useTrialConversationStore.subscribe(({ entries, tabs }) => {
    if (entries[tab.tabId]?.busy && tabs.some(row => row.tabId === tab.tabId)) {
      useTrialConversationStore.setState({ tabs: [projectionOf("codex", "another-tab")] });
    }
  });
  try {
    await act(async () => { await respondToTrialRequest(tab.tabId, shown, { decision: "accept" }); });
    expect(useTrialConversationStore.getState().tabs.map(row => row.tabId)).toEqual(["another-tab"]);
    expect(mounted.calls().filter(([name]) => name === "agent_wire_answer")).toHaveLength(0);
  } finally {
    stop();
  }
});

it.each([
  { agent: "gemini", verified: false, canAccept: true },
  { agent: "grok", verified: false, canAccept: false },
  { agent: "claude", verified: false, canAccept: true },
  { agent: "gemini", verified: true, canAccept: true },
  { agent: "grok", verified: true, canAccept: false },
  { agent: undefined, verified: false, canAccept: true },
] as const)("sends a one-time answer only for an acceptable card ($agent, verified $verified, $canAccept)", async ({ agent, verified, canAccept }) => {
  const tab = projectionOf(agent);
  const shown = approval(canAccept);
  const mounted = await mountConversation(tab, live(tab.tabId, { pending: [shown], verifiedVersion: verified }));
  await act(async () => { await respondToTrialRequest(tab.tabId, shown, { decision: "accept" }); });
  const answers = mounted.calls().filter(([name]) => name === "agent_wire_answer");
  expect(answers).toHaveLength(canAccept ? 1 : 0);
  if (canAccept) expect(answers[0]![1].request).toMatchObject({ requestId: shown.requestId, answer: { decision: "accept" } });
});

it.each([["gemini", "Gemini"], ["grok", "Grok"], ["claude", "Claude"]] as const)(
  "an unchecked %s version is said by the one-time button, which opens only after the details", async (agent, name) => {
    const view = await card(approval(true), agent, false, "9.9.9");
    const note = () => view.element.querySelector('p[role="note"]')?.textContent ?? "";
    expect(note()).toBe(`この ${name} の版 (9.9.9) は、mycmux で動きを確かめていません。表示や操作が違うことがあります。内容を確かめてから許可してください。`);
    expect(view.button("今回だけ許可").disabled).toBe(true);
    await view.open();
    expect(view.button("今回だけ許可").disabled).toBe(false);
    await view.done();

    const checked = await card(approval(true), agent, true);
    expect(checked.element.querySelector('p[role="note"]')).toBeNull();
    await checked.done();
  });

it.each(ACP)("a %s approval shows a character that would not be seen", async agent => {
  const view = await card({ ...approval(true), command: "ls \u202Egnp.exe" } as WireRequest, agent, true);
  await view.open();
  expect(view.element.querySelector("pre")?.textContent).toContain("ls \\u{202E}gnp.exe");
  await view.done();
});

it("a readable Codex approval names its unverified version without blocking one-time approval", async () => {
  const view = await card(approval(true), undefined, false);
  await view.open();
  expect(view.element.textContent).toContain("この Codex の版は、mycmux で動きを確かめていません。");
  expect(view.element.textContent).not.toContain("許可できません。");
  expect(view.element.textContent).not.toContain("頼み直してください");
  expect(view.element.querySelector("section")?.getAttribute("aria-label")).toBe("Codex からの承認依頼");
  expect(view.button("今回だけ許可").disabled).toBe(false);
  act(() => view.button("今回だけ許可").click());
  expect(view.answer).toHaveBeenCalledExactlyOnceWith({ decision: "accept" });
  await view.done();
});

// ---- questions -------------------------------------------------------------------------------------------------

function question(header: string): WireRequest {
  return { type: "question", requestId: "q1", itemId: "i2",
    questions: [{ id: "a", header, question: "どちらにしますか", isOther: false, isSecret: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] };
}

// 3a
it("shows the Gemini question and its full explanation before sending the selected label", async () => {
  const request = question("Question");
  if (request.type !== "question") throw new Error("expected a question");
  request.questions[0]!.reason = "一つ選んでください。\n後で変更できます。";
  const view = await card(request, "gemini", true);
  expect(view.element.textContent).toContain("どちらにしますか");
  expect(view.element.querySelector(".trial-request__reason")?.textContent).toBe(request.questions[0]!.reason);
  await act(async () => view.element.querySelectorAll<HTMLInputElement>("input")[1]!.click());
  await act(async () => view.button("回答を送る").click());
  expect(view.answer).toHaveBeenCalledTimes(1);
  expect(view.answer).toHaveBeenCalledWith({ decision: "respond", answers: { a: ["B"] } });
  await view.done();
});

it.each(ACP)("C3a step 6 a %s question says 質問 for the fixed English heading and names the agent in its aria", async agent => {
  const view = await card(question("Question"), agent, true);
  expect(view.element.querySelector("legend")?.textContent).toBe("質問");
  expect(view.element.textContent).not.toContain("Question");
  expect(view.element.querySelector("section")?.getAttribute("aria-label")).toBe(`${NAMES[agent]} からの質問`);
  expect(readable(view.element)).not.toContain("Codex");
  await view.done();
});

// 3b
it("C3a step 6 Gemini's and Grok's questions are the same card as Codex's and a Codex heading stays", async () => {
  const gemini = await card(question("Question"), "gemini", true);
  const codex = await card(question("Question"), undefined, true);
  const own = await card(question("確認したいこと"), "grok", true);
  expect(Array.from(gemini.element.querySelectorAll("label")).map(label => label.textContent))
    .toEqual(Array.from(codex.element.querySelectorAll("label")).map(label => label.textContent));
  expect(codex.element.querySelector("legend")?.textContent).toBe("Question");
  expect(own.element.querySelector("legend")?.textContent).toBe("確認したいこと");
  expect(codex.element.querySelector("section")?.getAttribute("aria-label")).toBe("Codex からの質問");
  // One act at a time: overlapping acts leave the next test's render unflushed.
  await gemini.done();
  await codex.done();
  await own.done();
});

// ---- the version, the terminal and the other notes -------------------------------------------------------------------

// 3a
it.each(ACP)("C3a step 6 an unchecked %s version is said once, however many times it is told", async agent => {
  const tab = projectionOf(agent);
  const mounted = await mountConversation(tab, live(tab.tabId, { verifiedVersion: false, versionUnverified: "9.9.9" }));
  const word = `この ${NAMES[agent]} の版 (9.9.9) は、mycmux で動きを確かめていません。表示や操作が違うことがあります。`;
  expect(text(mounted).split(word)).toHaveLength(2);
  await mounted.send(notice(tab.tabId, 11, { kind: "versionUnverified", port: agent, version: "9.9.9" }));
  expect(text(mounted).split(word)).toHaveLength(2);
  await mounted.unmount();
});

// 3a
it("C3a step 6 a version that could not be read says so, and a conversation of a checked version has no note", async () => {
  const tab = projectionOf("grok");
  const unknown = await mountConversation(tab, live(tab.tabId, { verifiedVersion: false, versionUnverified: "unknown" }));
  expect(text(unknown)).toContain("この Grok の版は、mycmux で動きを確かめていません。表示や操作が違うことがあります。");
  await unknown.unmount();
  resetStore();
  const checked = await mountConversation(tab, live(tab.tabId));
  expect(checked.element.querySelector("[data-trial-version-note]")).toBeNull();
  await checked.unmount();
});

it.each(ACP)("a running %s conversation says what runs without asking only where the CLI is started that way", async agent => {
  const tab = projectionOf(agent);
  const mounted = await mountConversation(tab, live(tab.tabId));
  // mycmux starts grok with --permission-mode auto; agy asks as its own settings say.
  expect(text(mounted).includes("Grok は、安全と判定した操作を確認せずに実行します。")).toBe(agent === "grok");
  await mounted.unmount();
});

// 3b
it("C3a step 6 a conversation of an unchecked version still sends", async () => {
  const tab = projectionOf("gemini");
  const mounted = await mountConversation(tab, live(tab.tabId, { verifiedVersion: false, versionUnverified: "9.9.9", draft: "続きを書いて" }),
    { extra: request => request.name === "agent_wire_send" ? { turnId: "t" } : undefined });
  const textarea = mounted.element.querySelector("textarea")!;
  expect(textarea.value).toBe("続きを書いて");
  expect(buttonOf(mounted, "送信")?.disabled).toBe(false);
  await mounted.unmount();
});

// 3a
it.each([["codex", undefined], ["gemini", "gemini"], ["grok", "grok"]] as const)(
  "C3a step 6 the %s conversation's heading does not warn when no terminal has the thread", async (_name, agent) => {
    const note = "この会話を端末で開くと、記録が壊れることがあります。閉じてから開いてください。";
    const tab = projectionOf(agent);
    const liveOne = await mountConversation(tab, live(tab.tabId));
    expect(text(liveOne)).not.toContain(note);
    expect(liveOne.element.querySelector("[data-trial-terminal-note]")).toBeNull();
    await liveOne.unmount();
    resetStore();
    const stopped = await mountConversation(tab, () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true, transcript: [] }));
    expect(text(stopped)).not.toContain(note);
    expect(stopped.element.querySelector("[data-trial-terminal-note]")).toBeNull();
    await stopped.unmount();
    resetStore();
    const dashboard = await mountConversation(tab, live(tab.tabId), { placement: "dashboard" });
    expect(text(dashboard)).not.toContain(note);
    expect(dashboard.element.querySelector("[data-trial-terminal-note]")).toBeNull();
    await dashboard.unmount();
  });

// 3a
it("C3a step 6 a conversation that cannot be added to says so and keeps the send closed", async () => {
  const tab = projectionOf("gemini");
  const mounted = await mountConversation(tab, live(tab.tabId, { activity: "turning", activeTurnId: "acp-turn-1", steer: false, draft: "追加します" }));
  expect(text(mounted)).toContain("応答が終わると送れます。");
  expect(buttonOf(mounted, "途中で追加")).toBeUndefined();
  const add = buttonOf(mounted, "送信");
  expect(add?.disabled).toBe(true);
  // The store does not steer either, whatever the screen did.
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(native.invoke.mock.calls.some(([name]) => name === "agent_wire_steer")).toBe(false);
  await mounted.unmount();
});

// 3a
it.each(ACP)("C3a step 6 a %s turn that heard nothing is marked, the mark goes with the turn or a silent:false, and stopping stays", async agent => {
  const tab = projectionOf(agent);
  const mounted = await mountConversation(tab, live(tab.tabId, { activity: "turning", activeTurnId: "acp-turn-1", sequence: "10" }));
  const word = `${NAMES[agent]} から 2 分以上、応答がありません。中断できます。`;
  expect(text(mounted)).not.toContain(word);
  await mounted.send(notice(tab.tabId, 11, { kind: "noResponse", silent: true }));
  expect(text(mounted)).toContain(word);
  expect(buttonOf(mounted, "応答を止める")?.disabled).toBe(false);
  await mounted.send(notice(tab.tabId, 12, { kind: "noResponse", silent: false }));
  expect(text(mounted)).not.toContain(word);
  await mounted.send(notice(tab.tabId, 13, { kind: "noResponse", silent: true }));
  expect(text(mounted)).toContain(word);
  await mounted.send(notice(tab.tabId, 14, { kind: "turnCompleted", status: "completed" }, "acp-turn-1"));
  expect(text(mounted)).not.toContain(word);
  // The mark goes with the turn: a turn that starts later does not show the old one.
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.live?.status.noResponse).toBe(false);
  await mounted.unmount();
});

// 3a
it("C3a step 6 a mark that was set comes back from the status and goes when the connection is lost", async () => {
  const tab = projectionOf("gemini");
  const mounted = await mountConversation(tab, live(tab.tabId, { activity: "turning", activeTurnId: "acp-turn-1", noResponse: true }));
  expect(text(mounted)).toContain("Gemini から 2 分以上、応答がありません。中断できます。");
  await mounted.send(notice(tab.tabId, 11, { kind: "error", message: "trial_connection_unconfirmed", code: "trial_connection_unconfirmed", willRetry: false }));
  expect(text(mounted)).not.toContain("2 分以上、応答がありません");
  await mounted.unmount();
});

// 3a
it("C3a step 6 a mark that comes with a status of a conversation that runs no turn is not shown", async () => {
  const tab = projectionOf("grok");
  const mounted = await mountConversation(tab, live(tab.tabId, { activity: "ready", noResponse: true }));
  expect(text(mounted)).not.toContain("2 分以上、応答がありません");
  await mounted.unmount();
});

// 3a
it("C3a step 6 the models and commands of the status are kept, and a new status read keeps them", async () => {
  const tab = projectionOf("gemini");
  let status = acpStatus(tab.tabId, { models: [{ id: "g-1", name: "One", efforts: [], defaultEffort: null }],
    slashCommands: [{ name: "help", description: null, source: "port" }] });
  const mounted = await mountConversation(tab, () => status);
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.live).toMatchObject({
    models: [{ id: "g-1" }], commands: [{ name: "help" }] });
  status = acpStatus(tab.tabId, { sequence: "11", models: [{ id: "g-1", name: "One", efforts: [], defaultEffort: null }],
    slashCommands: [{ name: "help", description: null, source: "port" }] });
  const state = reconcileTrialConversation(useTrialConversationStore.getState().entries[tab.tabId]!.live, status);
  expect(state).toMatchObject({ models: [{ id: "g-1" }], commands: [{ name: "help" }] });
  await mounted.unmount();
});

// ---- the saved transcript and the replay -------------------------------------------------------------------------

const SAVED = [user("前の質問"), agentSaid("前の答え", true), { kind: "tool" as const, line: "ls を実行", status: "completed" },
  { kind: "turnEnd" as const, status: "completed" }, { kind: "omitted" as const }];

// 3a
it.each(ACP)("C3a step 6 a stopped %s conversation shows its saved rows before its child is woken, with no history button", async agent => {
  const tab = projectionOf(agent);
  const mounted = await mountConversation(tab, () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true, transcript: SAVED }));
  expect(text(mounted)).toContain("前の質問");
  expect(text(mounted)).toContain("前の答え");
  expect(text(mounted)).toContain("項目の途中まで表示しています。");
  expect(text(mounted)).toContain("ls を実行");
  // A reply that ended as usual has no row of its own, and the note about older rows is not marked as done.
  const notes = Array.from(mounted.element.querySelectorAll("summary"), item => item.textContent!.trim());
  expect(notes).toEqual(["処理 ls を実行 完了", "これより前は省きました"]);
  expect(text(mounted)).not.toMatch(/保存された履歴を読む|前の会話を読む|もう一度読む/);
  expect(readable(mounted.element)).not.toContain("Codex");
  // No row of it shines or fades: nothing runs, and its ids are no live pair.
  expect(mounted.element.querySelectorAll(".trial-live-shine").length).toBe(0);
  expect(native.invoke.mock.calls.every(([name]) => name === "agent_wire_status")).toBe(true);
  await mounted.unmount();
});

it("says how a saved reply ended only when it did not end as usual, never by the code", () => {
  const ends = ["completed", "interrupted", "failed", "unknown", "something_new"].map(status => ({ kind: "turnEnd" as const, status }));
  const rows = savedTranscriptItems(ends);
  expect(rows.map(row => row.title)).toEqual(["途中で止めました", "途中で失敗しました", "最後まで届いたか分かりません", "最後まで届いたか分かりません"]);
  expect(rows.every(row => row.role === "detail" && row.text === "" && row.details.length === 0)).toBe(true);
  // The id is the entry's own place, so a row keeps it whatever is not shown before it.
  expect(rows.map(row => row.id)).toEqual(["saved:1", "saved:2", "saved:3", "saved:4"]);
});

// 3b
it("C3a step 6 a stopped Codex conversation opens with the latest 30 messages and can retry the previous page", async () => {
  const tab = { ...projectionOf("codex"), activity: "stopped" as const };
  const lines = Array.from({ length: 31 }, (_, index) => "保存した文" + String(index).padStart(2, "0"));
  let offset = 0;
  const records = lines.map((content, index) => {
    const start = String(offset);
    const row = { type: "response_item", payload: { type: "message", role: index % 2 ? "user" : "assistant", content } };
    offset += new TextEncoder().encode(JSON.stringify(row) + "\n").length;
    return { start, end: String(offset), row };
  });
  const boundary = { subscriptionId: "stopped-codex", liveAfter: "0", fixedEnd: String(offset) };
  const edge = records[1]!.start;
  const reads: unknown[] = [];
  const mounted = await mountConversation(tab, () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true }), {
    extra: request => {
      if (request.name !== "agent_wire_history") return;
      reads.push(request.position);
      if (reads.length === 2) throw new Error("trial_history_unavailable");
      const page = request.position === undefined
        ? { start: edge, next: boundary.fixedEnd, records: records.slice(1), boundary }
        : { start: "0", next: edge, records: records.slice(0, 1), boundary };
      return { lease: "codex-read", pending: false, boundary, page };
    },
  });
  const visible = () => text(mounted).match(/保存した文\d{2}/g);
  expect(reads).toEqual([undefined]);
  expect(visible()).toEqual(lines.slice(1));
  expect(text(mounted)).not.toMatch(/保存された履歴を読む|履歴の続きを読む|履歴を先頭から読み直す/);
  await act(async () => buttonOf(mounted, "前の会話を読む")!.click());
  expect(visible()).toEqual(lines.slice(1));
  const reason = useTrialConversationStore.getState().entries[tab.tabId]?.historyError;
  expect(reason).toBeTruthy();
  expect(text(mounted)).toContain(reason);
  await act(async () => buttonOf(mounted, "もう一度読む")!.click());
  expect(reads).toEqual([undefined, edge, edge]);
  expect(visible()).toEqual(lines);
  expect(text(mounted)).not.toMatch(/前の会話を読む|もう一度読む/);
  await mounted.unmount();
});

it("C3a step 6 leaves a running Codex conversation on its live rows", async () => {
  const tab = projectionOf("codex");
  const mounted = await mountConversation(tab, live(tab.tabId, {
    activity: "turning", activeTurnId: "now", hasHistory: true,
    snapshotText: [{ itemId: "answer", turnId: "now", sequence: "10", role: "assistant", text: "今の返事", completed: false, truncated: false }],
  }));
  expect(text(mounted)).toContain("今の返事");
  expect(text(mounted)).not.toMatch(/保存された履歴を読む|前の会話を読む|もう一度読む/);
  expect(mounted.calls().some(([name]) => name === "agent_wire_history")).toBe(false);
  await mounted.unmount();
});

// 3a
it("C3a step 6 a live conversation shows the saved rows until the replay's own rows replace them", async () => {
  const tab = projectionOf("gemini");
  const mounted = await mountConversation(tab, live(tab.tabId, { replaying: true, transcript: SAVED.slice(0, 2) }));
  expect(text(mounted)).toContain("前の答え");
  // A model, a command, a version or a setting is not a row, whatever it carries.
  await mounted.send(notice(tab.tabId, 11, { kind: "modelsAvailable", models: [] }));
  await mounted.send({ ...notice(tab.tabId, 12, { kind: "versionUnverified", port: "gemini", version: "1" }), replay: true });
  expect(text(mounted)).toContain("前の答え");
  // The first replayed row: the saved ones go, and the same words do not show twice.
  await mounted.send({ ...notice(tab.tabId, 13, { kind: "messageCompleted", itemId: "m1", role: "user", text: "前の質問" }, "acp-replay-1"), replay: true });
  await mounted.send({ ...notice(tab.tabId, 14, { kind: "messageCompleted", itemId: "m2", role: "assistant", text: "前の答え" }, "acp-replay-1"), replay: true });
  expect(text(mounted).split("前の質問")).toHaveLength(2);
  expect(text(mounted).split("前の答え")).toHaveLength(2);
  expect(text(mounted)).not.toContain("項目の途中まで表示しています。");
  // The rows of a replay are no live turn: nothing shines and nothing is the active turn.
  expect(mounted.element.querySelectorAll(".trial-live-shine").length).toBe(0);
  await mounted.unmount();
});

// 3a
it("C3a step 6 a replay that ended with no item leaves the saved rows", async () => {
  const tab = projectionOf("grok");
  const mounted = await mountConversation(tab, live(tab.tabId, { replaying: true, transcript: SAVED.slice(0, 2) }));
  await mounted.send(notice(tab.tabId, 11, { kind: "replayEnded", items: 0 }));
  expect(text(mounted)).toContain("前の質問");
  expect(text(mounted)).toContain("前の答え");
  await mounted.unmount();
});

// 3a
it("C3a step 6 while the saved turns are read the send is closed with a sentence, and the end of the replay opens it", async () => {
  const tab = projectionOf("gemini");
  let status = acpStatus(tab.tabId, { replaying: true, draft: "もう一度" });
  const mounted = await mountConversation(tab, () => status);
  expect(text(mounted)).toContain("前の会話を読み込んでいます。");
  expect(buttonOf(mounted, "送信")?.disabled).toBe(true);
  await mounted.send(notice(tab.tabId, 11, { kind: "replayEnded", items: 3 }));
  expect(text(mounted)).not.toContain("前の会話を読み込んでいます。");
  expect(buttonOf(mounted, "送信")?.disabled).toBe(false);
  await mounted.unmount();
  resetStore();
  status = acpStatus(tab.tabId, { replaying: true, draft: "もう一度" });
  const again = await mountConversation(tab, () => status);
  expect(text(again)).toContain("前の会話を読み込んでいます。");
  await again.unmount();
});

// 3b
it("C3a step 6 the rows of a replay do not shine, because a replay has no turnStarted and so no active turn", async () => {
  const tab = projectionOf("gemini");
  const mounted = await mountConversation(tab, live(tab.tabId, { replaying: true, activity: "ready", activeTurnId: null }));
  const tool = { name: "commandExecution", status: "inProgress", command: "ls", cwd: null, output: null, exitCode: null, changes: [] };
  await mounted.send({ ...notice(tab.tabId, 11, { kind: "toolStarted", itemId: "t1", tool }, "acp-replay-1"), replay: true });
  expect(mounted.element.querySelector("[data-trial-item]")).not.toBeNull();
  expect(mounted.element.querySelectorAll(".trial-live-shine").length).toBe(0);
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.live?.status.activeTurnId).toBeNull();
  await mounted.unmount();
});

// ---- no Codex in the words of Gemini and Grok ------------------------------------------------------------------

// 3a
it.each(ACP)("C3a step 6 nothing a %s conversation shows or labels says Codex, in any state it can be in", async agent => {
  const tab = projectionOf(agent);
  const states: Record<string, () => unknown> = {
    stopped: () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true, transcript: SAVED }),
    ready: live(tab.tabId, { replaying: true, transcript: SAVED, verifiedVersion: false, versionUnverified: "unknown" }),
    turning: live(tab.tabId, { activity: "turning", activeTurnId: "t", noResponse: true, steer: false, lastTurn: { turnId: "p", status: "failed" } }),
    approval: live(tab.tabId, { activity: "awaitingAnswer", pending: [approval(false)] }),
    ask: live(tab.tabId, { activity: "awaitingAnswer", pending: [question("Question")] }),
    omitted: live(tab.tabId, { snapshotOmitted: true, lastTurn: { turnId: "p", status: "failed" } }),
  };
  for (const [name, status] of Object.entries(states)) {
    const mounted = await mountConversation(tab, status);
    expect(readable(mounted.element), name).not.toContain("Codex");
    await mounted.unmount();
    resetStore();
  }
  // A failed turn names its own agent, and an omitted part does not point to a history that is not there.
  const failed = await mountConversation(tab, states.turning!);
  expect(text(failed)).toContain(`${NAMES[agent]} の応答が途中で終了しました。`);
  await failed.unmount();
  resetStore();
  const omitted = await mountConversation(tab, states.omitted!);
  expect(text(omitted)).toContain("会話の一部を表示していません。");
  expect(text(omitted)).not.toContain("保存された履歴から確認できます");
  await omitted.unmount();
});

// 3a
it("C3a step 6 an agent that heard nothing after the interrupt says its own name, in the notice's own words", async () => {
  const tab = projectionOf("grok");
  const mounted = await mountConversation(tab, live(tab.tabId, { activity: "turning", activeTurnId: "acp-turn-1" }));
  await mounted.send(notice(tab.tabId, 11, { kind: "error", message: "trial_cancel_unconfirmed", code: null, willRetry: false }));
  expect(text(mounted)).toContain("Grok の応答が止まったか確認できません。会話と書きかけの文は残っています。");
  expect(text(mounted)).not.toContain("もう一度閉じると");
  await mounted.unmount();
});

// 3a
it("C3a step 6 the reply heading and the input name the agent", async () => {
  const tab = projectionOf("gemini");
  const mounted = await mountConversation(tab, live(tab.tabId, { replaying: false, snapshotText: [
    { sequence: "5", turnId: "acp-turn-1", itemId: "a1", role: "assistant", text: "返事です", completed: true, truncated: false }] }));
  expect(mounted.element.querySelector(".trial-role")?.textContent).toBe("Gemini");
  expect(mounted.element.querySelector("textarea")?.getAttribute("aria-label")).toBe("Gemini への入力");
  await mounted.unmount();
});

// ---- closing ----------------------------------------------------------------------------------------------------

async function askToClose(tab: AgentWireTabProjection, activity: string, pending = false) {
  const status = acpStatus(tab.tabId, { activity: activity as never, pending: pending ? [approval(true)] : [] });
  useTrialConversationStore.setState({ ready: true, tabs: [tab], entries: { [tab.tabId]: { ownsLive: true, live: reconcileTrialConversation(undefined, status) } } });
  window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  native.invoke.mockImplementation((async (_name: string, args: { request: { action: string } }) =>
    args.request.action === "placement" ? { generation: "boot", revision: "1", tabs: [tab] }
      : args.request.action === "closedTab" ? null : { operation: "sample-close", phase: "confirm" }) as never);
  vi.mocked(appConfirm).mockClear();
  await act(async () => { await closeTrialConversation(tab); });
  return vi.mocked(appConfirm).mock.calls[0]?.[0];
}

// 3a
it.each([
  ["gemini", "ready", "Gemini のタブを閉じますか？"], ["grok", "ready", "Grok のタブを閉じますか？"],
  ["gemini", "sending", "Gemini のタブを閉じますか？\n今の応答を途中で止めてから閉じます。"],
  ["grok", "turning", "Grok のタブを閉じますか？\n今の応答を途中で止めてから閉じます。"],
  ["gemini", "awaitingAnswer", "Gemini のタブを閉じますか？\n今の応答を途中で止めてから閉じます。"],
] as const)("C3a step 6 closing a %s tab that is %s asks: %s", async (agent, activity, words) => {
  expect(await askToClose(projectionOf(agent), activity)).toBe(words);
});

// 3b
it.each(["ready", "sending", "turning", "awaitingAnswer"])("C3a step 6 a Codex tab that is %s asks as it always did, with no word of interrupting", async activity => {
  expect(await askToClose(projectionOf(undefined), activity)).toBe("Codex のタブを閉じますか？");
  expect(await askToClose(projectionOf("codex"), activity)).toBe("Codex のタブを閉じますか？");
});
