// @vitest-environment jsdom

import { act } from "react";
import { trialError } from "../../src/stores/trialConversationStore";
import { afterEach, expect, it, vi } from "vitest";
import type { TrialAgent } from "../../src/lib/agentWireProduct";
import type { WireQuestion, WireRequest } from "../../src/lib/agentWireTypes";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, notice, projectionOf } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => { vi.useRealTimers(); await cleanup(); });

const preview = '<img src="sample.png"> <b>見本</b>';
const many: WireQuestion = {
  id: "q1", header: "色", question: "使う色を選んでください。", multiSelect: true, isOther: true, isSecret: false,
  options: [{ label: "緑", description: "草の色\n" + preview }, { label: "青", description: "空の色" }],
};
const one: WireQuestion = { ...many, id: "q2", question: "最初の色はどれですか。", multiSelect: false };

async function show(questions = [many], agent: TrialAgent = "claude", needsConfirmation = false) {
  const request: WireRequest = { type: "question", itemId: "item", requestId: "ask", questions, needsConfirmation };
  const view = await mountConversation(projectionOf(agent), id => acpStatus(id, {
    activity: "awaitingAnswer", pending: [request], verifiedVersion: false, versionUnverified: "9.9.9",
  }));
  const card = view.element.querySelector<HTMLElement>(".trial-conversation__request")!;
  const button = (label: string) => Array.from(card.querySelectorAll("button")).find(b => b.textContent === label)!;
  const checks = () => Array.from(card.querySelectorAll<HTMLInputElement>("input[type=checkbox]"));
  const radios = () => Array.from(card.querySelectorAll<HTMLInputElement>("input[type=radio]"));
  const sent = () => view.calls().filter(([name]) => name === "agent_wire_answer").map(([, args]) => args.request.answer);
  return { view, card, button, checks, radios, sent };
}

const digit = (target: Element, key: string, ctrlKey = false) => act(() => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
});
const write = (target: HTMLTextAreaElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(target, value);
  target.dispatchEvent(new Event("input", { bubbles: true }));
});

const reason = "サブエージェントからの依頼\nフォルダの外: D:\\sample\\a.txt\n確認の理由 (hook): " +
  preview + "\n" + "内容を確認してください。".repeat(100) + "\n末尾";

function expectPlainReason(card: HTMLElement) {
  expect(card.querySelector(".trial-request__reason")?.textContent).toBe(reason);
  expect(card.textContent?.split(reason)).toHaveLength(2);
  expect(card.querySelector("img,b")).toBeNull();
}

it("shows the first Claude question's full reason once on every page as plain text", async () => {
  const { card, button, checks } = await show([{ ...many, reason }, one]);
  expectPlainReason(card);
  act(() => checks()[0]!.click());
  act(() => button("次へ").click());
  expect(card.textContent).toContain(one.question);
  expectPlainReason(card);
  act(() => button("前へ").click());
  expect(card.textContent).toContain(many.question);
  expectPlainReason(card);
});

it.each(["commandApproval", "fileApproval"] as const)("shows the full Claude reason below the %s content", async type => {
  const body = type === "commandApproval" ? "echo first\necho second" : "- old\n+ new";
  const common = { itemId: "item", requestId: "approve", reason, canAccept: true };
  const request: WireRequest = type === "commandApproval"
    ? { ...common, type, command: body, cwd: null, networkContext: null, additionalPermissions: null }
    : { ...common, type, changes: [{ path: "a.txt", kind: { type: "update" }, diff: body }], grantRoot: null };
  const view = await mountConversation(projectionOf("claude"), id => acpStatus(id, {
    activity: "awaitingAnswer", pending: [request], verifiedVersion: true,
  }));
  const card = view.element.querySelector<HTMLElement>(".trial-conversation__request")!;
  expect(card.querySelector(".trial-request__target")?.nextElementSibling?.textContent).toBe(reason);
  const details = card.querySelector("details")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(details.querySelector("pre")?.textContent).toContain(body + "\n" + reason);
  expect(card.querySelector("img,b")).toBeNull();
});

it("keeps Claude's checked labels until explicit navigation and sends one array per question", async () => {
  const { card, button, checks, radios, sent } = await show([many, one]);
  expect(checks()).toHaveLength(2);
  expect(button("次へ").disabled).toBe(true);
  vi.useFakeTimers();
  act(() => checks()[0]!.click());
  digit(card, "2", true);
  expect(checks().map(input => input.checked)).toEqual([true, false]);
  digit(checks()[0]!, "2");
  act(() => { vi.advanceTimersByTime(250); });
  vi.useRealTimers();
  expect(checks().map(input => input.checked)).toEqual([true, true]);
  act(() => button("次へ").click());
  expect(radios()).toHaveLength(2);
  expect(button("回答を送る").disabled).toBe(true);
  act(() => button("前へ").click());
  expect(checks().map(input => input.checked)).toEqual([true, true]);
  act(() => button("次へ").click());
  act(() => radios()[1]!.click());
  await act(async () => button("回答を送る").click());
  expect(sent()).toEqual([{ decision: "respond", answers: { q1: ["緑", "青"], q2: ["青"] } }]);
});

it("keeps a free answer exclusive and refuses an empty selection or blank text", async () => {
  const { card, button, checks, sent } = await show();
  digit(card, "1");
  digit(card, "1");
  expect(button("回答を送る").disabled).toBe(true);
  digit(card, "2");
  act(() => button("その他").click());
  expect(checks().some(input => input.checked)).toBe(false);
  const free = card.querySelector("textarea")!;
  write(free, "  ");
  expect(button("回答を送る").disabled).toBe(true);
  write(free, "赤");
  digit(free, "1");
  expect(free.value).toBe("赤");
  act(() => checks()[0]!.click());
  expect(card.querySelector("textarea")).toBeNull();
  expect(checks().map(input => input.checked)).toEqual([true, false]);
  act(() => button("その他").click());
  write(card.querySelector("textarea")!, "赤、白");
  await act(async () => button("回答を送る").click());
  expect(sent()).toEqual([{ decision: "respond", answers: { q1: ["赤、白"] } }]);
});

it("shows the unverified Claude version and renders previews as text while confirmation is pending", async () => {
  const { view, card, checks, button, sent } = await show([many], "claude", true);
  const note = view.element.querySelector("[data-trial-version-note]")?.textContent;
  expect(note).toContain("Claude");
  expect(note).toContain("9.9.9");
  expect(card.querySelector("small")?.textContent).toContain(preview);
  expect(card.querySelector("img,b")).toBeNull();
  digit(card, "1");
  expect(checks().some(input => input.checked)).toBe(false);
  expect(button("回答を送る").disabled).toBe(true);
  expect(button("回答しない").disabled).toBe(true);
  expect(sent()).toEqual([]);
});

it.each(["codex", "gemini", "grok"] as const)("keeps %s on single choice even with a multiSelect field", async agent => {
  const { card, checks, radios, button, sent } = await show([{ ...many, reason }], agent);
  if (agent === "gemini") expectPlainReason(card);
  else expect(card.textContent).not.toContain(reason);
  expect(checks()).toHaveLength(0);
  act(() => radios()[0]!.click());
  act(() => radios()[1]!.click());
  await act(async () => button("回答を送る").click());
  expect(sent()).toEqual([{ decision: "respond", answers: { q1: ["青"] } }]);
});

it.each([
  ["trial_claude_write_timeout", "Claude に送れませんでした"],
  ["trial_claude_delivery_unconfirmed", "届いたか確認できません"],
  ["trial_claude_starting", "起動中"],
  ["trial_claude_session_command", "別の会話に切り替えるコマンド"],
  ["trial_claude_resume_not_found", "見つけられませんでした"],
  ["trial_claude_resume_login", "ログイン"],
  ["trial_claude_resume_refused", "会話と書きかけの文は残っています"],
  ["trial_claude_update_required", "更新してください"],
  ["trial_claude_permission_mode", "許可の設定"],
  ["trial_claude_session_mismatch", "会話の番号"],
  ["trial_claude_cwd_mismatch", "作業フォルダ"],
  ["trial_claude_initialization_failed", "文は送っていません"],
  ["trial_claude_unconfirmed_permission", "何が実行されたか"],
  ["trial_conversation_stop_unconfirmed_claude", "まだ続けられません"],
  ["trial_cancel_unconfirmed", "この会話には送れません"],
])("gives a specific Claude message for %s", (code, text) => {
  const reason = trialError(new Error(code), "claude");
  expect(reason).toContain(text);
  expect(reason).not.toMatch(/Codex|trial_/);
  if (code !== "trial_claude_update_required") expect(reason).not.toContain("Claude Code");
});

it.each(["reason", "throw"])("keeps a stopped Claude tab's draft and transcript on resume refusal (%s)", async response => {
  const tab = projectionOf("claude");
  const draft = "まだ送っていない原稿";
  const history = "前の会話の本文";
  const reason = "trial_claude_resume_not_found";
  const view = await mountConversation(tab, () => ({
    tabId: tab.tabId, activity: "stopped", draft, hasHistory: true, transcript: [agentSaid(history)],
  }), {
    boot: bootOf({ agents: { gemini: true, grok: true, claude: true }, available: ["codex", "gemini", "grok", "claude"] }),
    extra: request => {
      if (request.name !== "agent_wire_start") return undefined;
      if (response === "throw") throw new Error(reason);
      return { tabId: tab.tabId, reason };
    },
  });
  const resume = Array.from(view.element.querySelectorAll("button")).find(b => b.textContent === "会話を続ける")!;
  expect(resume.disabled).toBe(false);
  await act(async () => resume.click());
  const starts = view.calls().filter(([name]) => name === "agent_wire_start");
  expect(starts).toHaveLength(1);
  expect(starts[0]![1].request).toMatchObject({ existingTab: tab.tabId, agent: "claude" });
  expect(view.calls().some(([name]) => name === "agent_wire_send")).toBe(false);
  expect(view.element.textContent).toContain("見つけられませんでした");
  expect(view.element.textContent).toContain(history);
  expect(view.element.querySelector("textarea")?.value).toBe(draft);
});

it("keeps process diagnostics out of the Claude fallback", () => {
  const message = trialError("unrecognized diagnostic from a child", "claude");
  expect(message).toContain("Claude");
  expect(message).not.toMatch(/diagnostic|Codex/);
  expect(trialError("trial_claude_cwd_mismatch")).toContain("作業フォルダ");
});

it.each(["この表示では答えられない依頼を断りました。", "表示を省きました。"])("shows the Claude notice outside collapsed tool details (%s)", async message => {
  const tab = projectionOf("claude");
  const view = await mountConversation(tab, id => acpStatus(id));
  await view.send(notice(tab.tabId, 11, { kind: "information", itemId: "info", message }, "turn"));
  const row = view.element.querySelector('[data-trial-role="information"]');
  expect(row?.textContent).toBe(message);
  expect(row?.closest("details")).toBeNull();
  expect(row?.querySelector("details")).toBeNull();
});

it.each(["claude", "codex", "gemini", "grok"] as const)("shows plan mode while it is effective (%s)", async agent => {
  const tab = projectionOf(agent);
  const view = await mountConversation(tab, id => acpStatus(id));
  const status = () => view.element.querySelector(".trial-conversation__status")!.textContent;
  const { configuration } = acpStatus(tab.tabId);
  const change = (seq: number, mode: string, requested: string) => view.send(notice(tab.tabId, seq, {
    kind: "configurationChanged",
    configuration: { ...configuration, requested: { ...configuration.requested, mode: requested },
      effective: { ...configuration.effective, mode } },
  }));
  await change(11, "default", "plan");
  expect(status()).not.toContain("計画モード");
  const shown = () => view.element.querySelector("[data-trial-model]")?.textContent;
  await view.send(notice(tab.tabId, 12, { kind: "configurationChanged",
    configuration: { ...configuration, effective: { ...configuration.effective, model: "sample-model", effort: "high" } } }));
  expect(shown()).toBe("sample-model · high");
  let seq = 13;
  for (const previous of ["default", "auto"]) {
    await change(seq++, "plan", previous);
    expect(status()).toContain("計画モード");
    await change(seq++, previous, previous);
    expect(status()).not.toContain("計画モード");
  }
});

it.each([true, false])("describes a Claude plan and keeps the one-time approval guard (%s)", async canAccept => {
  const request: WireRequest = { type: "commandApproval", requestId: "plan", itemId: "p",
    command: "計画の確認\n確認対象の全文\n" + preview, cwd: null, reason: null, networkContext: null,
    additionalPermissions: null, canAccept };
  const view = await mountConversation(projectionOf("claude"), id => acpStatus(id, {
    activity: "awaitingAnswer", pending: [request], verifiedVersion: true,
  }));
  const card = view.element.querySelector<HTMLElement>(".trial-conversation__request")!;
  const allow = Array.from(card.querySelectorAll("button")).find(b => b.textContent === "今回だけ許可")!;
  expect(card.textContent).toContain("計画の承認");
  expect(allow.disabled).toBe(true);
  await act(async () => {
    const details = card.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(card.querySelector("pre")?.textContent).toContain(preview);
  expect(card.querySelector("img,b")).toBeNull();
  expect(allow.disabled).toBe(!canAccept);
});

it("renders a failed Claude response as an error row with its own explanation and no markup", async () => {
  const tab = projectionOf("claude");
  const view = await mountConversation(tab, id => acpStatus(id));
  const message = "利用上限に達しました。17:00 に戻ります。" + preview;
  await view.send(notice(tab.tabId, 11, { kind: "agentError", itemId: "err", message }, "turn"));
  expect(view.element.textContent).toContain("エラー");
  expect(view.element.textContent).toContain(message);
  expect(view.element.querySelector("img")).toBeNull();
});

async function claudeFollowUp() {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
  const tab = projectionOf("claude");
  const view = await mountConversation(tab, id => acpStatus(id));
  const button = (label: string) => Array.from(view.element.querySelectorAll("button")).find(b => b.textContent === label);
  const times = () => Array.from(view.element.querySelectorAll(".trial-reply-time"), line => line.textContent);
  const calls = (command: string) => view.calls().filter(([name]) => name === command).map(([, args]) => args.request);
  let sequence = 11;
  const emit = (turn: string, body: Record<string, unknown>) => view.send(notice(tab.tabId, sequence++, body, turn));
  await emit("first", { kind: "turnStarted" });
  await emit("first", { kind: "messageCompleted", itemId: "user", role: "user", text: "処理を始めてください。" });
  await emit("first", { kind: "messageCompleted", itemId: "claude-text-0", role: "assistant", text: "処理を始めました。" });
  await emit("first", { kind: "turnCompleted", status: "completed" });
  expect(button("応答を止める")).toBeUndefined();

  // After a minute of idle time, a background task wakes Claude without another send.
  vi.setSystemTime(1_060_000);
  const followUp = (body: Record<string, unknown>) => emit("background", body);
  await followUp({ kind: "turnStarted" });
  expect(times()).toEqual(["かかった時間 0秒", "考え中 0秒"]);
  expect(button("応答を止める")?.disabled).toBe(false);
  expect(calls("agent_wire_send")).toEqual([]);
  return { view, button, times, calls, followUp };
}

it("answers a Claude background approval and times only the follow-up turn", async () => {
  const { view, button, times, calls, followUp } = await claudeFollowUp();
  const request: WireRequest = { type: "commandApproval", requestId: "approve", itemId: "check", command: "echo ok",
    cwd: null, reason: "確認の理由: 結果を確認します。", networkContext: null, additionalPermissions: null, canAccept: true };
  const tool = { name: "Bash", command: request.command, cwd: null, status: "in_progress", output: null, exitCode: null, changes: [] };
  vi.setSystemTime(1_062_000);
  await followUp({ kind: "toolStarted", itemId: request.itemId, tool });
  const record = () => view.element.querySelector('[data-trial-fold="turn:background"]')!;
  const hiddenWork = () => record().querySelector('.trial-fold__rows[hidden] [data-trial-role="detail"]');
  expect(record().querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
  expect(hiddenWork()).not.toBeNull();
  await followUp({ kind: "approval", request });
  expect(times()).toEqual(["かかった時間 0秒", "返答待ち"]);
  // The thirty seconds spent reading the permission card do not count as work.
  vi.setSystemTime(1_092_000);
  expect(button("今回だけ許可")?.disabled).toBe(true);
  const details = view.element.querySelector<HTMLDetailsElement>(".trial-conversation__request details")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(button("今回だけ許可")?.disabled).toBe(false);
  await act(async () => button("今回だけ許可")!.click());
  expect(calls("agent_wire_answer")).toMatchObject([{ requestId: "approve", answer: { decision: "accept" } }]);
  await followUp({ kind: "requestResolved", requestId: request.requestId, source: "localUi" });
  expect(view.element.querySelector(".trial-conversation__request")).toBeNull();
  expect(times()).toEqual(["かかった時間 0秒", "考え中 2秒"]);
  await followUp({ kind: "toolCompleted", itemId: request.itemId, tool: { ...tool, status: "completed", output: "ok" } });
  await followUp({ kind: "messageCompleted", itemId: "claude-text-0", role: "assistant", text: "処理が終わりました。" });
  expect(hiddenWork()).not.toBeNull();
  vi.setSystemTime(1_095_000);
  await followUp({ kind: "turnCompleted", status: "completed" });
  expect(times()).toEqual(["かかった時間 0秒", "かかった時間 5秒"]);
  expect(record().querySelector("button")?.textContent).toBe("かかった時間 5秒");
  expect(view.element.textContent).toContain("処理を始めました。");
  expect(view.element.textContent).toContain("処理が終わりました。");
  expect(view.element.querySelectorAll('[data-trial-role="user"]')).toHaveLength(1);
  expect(button("応答を止める")).toBeUndefined();
  expect(calls("agent_wire_send")).toEqual([]);
});

it.each([true, false])("keeps a sent Claude addition separate when a background reply comes first (%s)", async taskFirst => {
  const tab = projectionOf("claude");
  const view = await mountConversation(tab, id => acpStatus(id));
  let sequence = 11;
  const emit = (turn: string | null, body: Record<string, unknown>) => view.send(notice(tab.tabId, sequence++, body, turn));
  const input = "完了後に要点を教えてください。";
  await emit("first", { kind: "turnStarted" });
  await emit(null, { kind: "messageStarted", itemId: "addition", role: "user" });
  await emit(null, { kind: "messageCompleted", itemId: "addition", role: "user", text: input, cleared: false });
  expect(view.element.querySelector('[data-trial-role="user"]')?.textContent).toContain(input);
  expect(view.element.querySelector(".trial-reply-time")?.textContent).toContain("考え中");
  await emit("first", { kind: "turnCompleted", status: "completed" });
  const answers = ["背景の処理が終わりました。", "要点はこちらです。"];
  if (!taskFirst) answers.reverse();
  for (const [index, text] of answers.entries()) {
    const turn = "reply-" + index;
    await emit(turn, { kind: "turnStarted" });
    await emit(turn, { kind: "messageCompleted", itemId: "claude-text-0", role: "assistant", text });
    await emit(turn, { kind: "turnCompleted", status: "completed" });
  }
  const shown = view.element.textContent!;
  expect(shown.split(input)).toHaveLength(2);
  expect(shown).toContain(answers[0]);
  expect(shown.indexOf(input)).toBeLessThan(shown.indexOf(answers[0]!));
  expect(shown.indexOf(answers[0]!)).toBeLessThan(shown.indexOf(answers[1]!));
  expect(view.calls().filter(([name]) => name === "agent_wire_send" || name === "agent_wire_steer")).toEqual([]);
});

it("directs the Claude stop button to the new background turn", async () => {
  const { button, times, calls, followUp } = await claudeFollowUp();
  await act(async () => button("応答を止める")!.click());
  expect(calls("agent_wire_interrupt")).toMatchObject([{ turn: "background" }]);
  await followUp({ kind: "turnCompleted", status: "interrupted" });
  expect(button("応答を止める")).toBeUndefined();
  expect(times()).toEqual(["かかった時間 0秒"]);
  expect(calls("agent_wire_send")).toEqual([]);
});
