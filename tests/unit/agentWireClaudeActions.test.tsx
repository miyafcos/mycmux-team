// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { WireRequest, WireText, WireTranscriptEntry } from "../../src/lib/agentWireTypes";
import { reconcileTrialConversation } from "../../src/lib/agentWireConversation";
import { editTrialDraft } from "../../src/stores/trialConversationStore";
import { acpStatus, bootOf, cleanup, mountConversation, notice, projectionOf, ref, type Mounted } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const boot = bootOf({ agents: { gemini: false, grok: false, claude: true }, available: ["codex", "claude"] });
const tab = projectionOf("claude");
const itemId = "claude-add-00000000-0000-4000-8000-000000000001";
const text = "追加の指示です。";
const cancelled = "取り消しました";
const button = (view: Mounted, label: string) => Array.from(view.element.querySelectorAll("button")).find(b => b.textContent === label)!;
const calls = (view: Mounted, name: string) => view.calls().filter(([command]) => command === name).map(([, args]) => args.request);

it("steers and stops only from the buttons, then marks just the cancelled queued message once", async () => {
  const view = await mountConversation(tab, id => acpStatus(id, {
    activity: "turning", activeTurnId: "work", steer: true,
  }), { boot });
  let seq = 11;
  const emit = (body: Record<string, unknown>, turn: string | null = null) => view.send(notice(tab.tabId, seq++, body, turn));
  const input = view.element.querySelector<HTMLTextAreaElement>('textarea[aria-label="Claude への入力"]')!;
  act(() => editTrialDraft(tab.tabId, text));
  expect(calls(view, "agent_wire_steer")).toHaveLength(0);
  expect(button(view, "途中で追加").disabled).toBe(false);
  await act(async () => button(view, "途中で追加").click());
  expect(calls(view, "agent_wire_steer")).toMatchObject([{ conversation: ref(tab.tabId), turn: "work", text }]);
  expect(calls(view, "agent_wire_send")).toHaveLength(0);
  expect(input.value).toBe("");

  // Equal words, a consumed addition, and an unrelated turn must not be matched by text.
  await emit({ kind: "messageCompleted", itemId, role: "user", text }, "work");
  await emit({ kind: "messageCompleted", itemId: "used", role: "user", text });
  await emit({ kind: "messageStarted", itemId, role: "user" });
  await emit({ kind: "messageCompleted", itemId, role: "user", text });
  await emit({ kind: "messageCompleted", itemId: "reply", role: "assistant", text: "返事です。" });
  await emit({ kind: "messageCancelled", itemId }, "work");
  await emit({ kind: "messageCancelled", itemId: "reply" });
  await emit({ kind: "messageCancelled", itemId: "unknown" });
  expect(view.element.textContent).not.toContain(cancelled);
  expect(calls(view, "agent_wire_interrupt")).toHaveLength(0);
  await act(async () => button(view, "応答を止める").click());
  expect(calls(view, "agent_wire_interrupt")).toMatchObject([{ turn: "work" }]);
  expect(view.element.textContent).not.toContain(cancelled);
  await emit({ kind: "messageCancelled", itemId });
  await emit({ kind: "messageCancelled", itemId });
  await emit({ kind: "turnCompleted", status: "interrupted" }, "work");
  const users = Array.from(view.element.querySelectorAll('[data-trial-role="user"]'));
  expect(users).toHaveLength(3);
  expect(users.map(row => row.textContent?.includes(cancelled))).toEqual([false, false, true]);
  expect(users[2]?.textContent).toContain(text);
  expect(view.element.textContent?.split(cancelled)).toHaveLength(2);
  expect(view.element.querySelectorAll("[data-trial-item]")).toHaveLength(4);
  expect(input.value).toBe("");
  expect(calls(view, "agent_wire_steer")).toHaveLength(1);
  expect(calls(view, "agent_wire_send")).toHaveLength(0);
});

const saved = (marked: boolean): WireTranscriptEntry => ({ kind: "user", itemId, text, ...(marked ? { cancelled: true } : {}) });
const snapshot = (marked: boolean): WireText => ({
  sequence: "8", turnId: null, itemId, role: "user", text, completed: true, truncated: false,
  ...(marked ? { cancelled: true } : {}),
});

it.each(["saved", "snapshot", "both", "neither"] as const)("merges the same addition at its saved position (%s)", async source => {
  const view = await mountConversation(tab, id => acpStatus(id, {
    transcript: [saved(source === "saved" || source === "both"), { kind: "agent", text: "次の返事" }],
    snapshotText: [snapshot(source === "snapshot" || source === "both")], draft: "別の原稿",
  }), { boot });
  expect(view.element.querySelectorAll('[data-trial-role="user"]')).toHaveLength(1);
  const shown = view.element.textContent!;
  expect(shown.indexOf(text)).toBeGreaterThanOrEqual(0);
  expect(shown.indexOf(text)).toBeLessThan(shown.indexOf("次の返事"));
  expect(shown.split(cancelled)).toHaveLength(source === "neither" ? 1 : 2);
  expect(view.element.querySelector("textarea")?.value).toBe("別の原稿");
});

it("does not replace a cancelled live addition with an older or shorter saved copy", () => {
  const previous = reconcileTrialConversation(undefined, acpStatus(tab.tabId, { snapshotText: [snapshot(true)] }));
  const next = reconcileTrialConversation(previous, acpStatus(tab.tabId, {
    sequence: "12", transcript: [{ kind: "user", itemId, text: "追加", cut: true }],
    snapshotText: [{ ...snapshot(false), sequence: "11", text: "追加", truncated: true }],
  }));
  expect(next.items).toMatchObject([{ role: "user", text, cancelled: true, truncated: false }]);
});

it("keeps a stopped Claude addition cancelled on the saved transcript without restoring it into the draft", async () => {
  const view = await mountConversation(tab, () => ({
    tabId: tab.tabId, activity: "stopped", transcript: [saved(true)], draft: "", hasHistory: true,
  }), { boot });
  expect(view.element.querySelector('[data-trial-role="user"]')?.textContent).toContain(cancelled);
  expect(view.element.querySelector("textarea")?.value).toBe("");
  expect(calls(view, "agent_wire_send")).toHaveLength(0);
});

async function card(request: WireRequest) {
  return mountConversation(tab, id => acpStatus(id, {
    activity: "awaitingAnswer", activeTurnId: "turn", pending: [request], verifiedVersion: true,
    configuration: { ...acpStatus(id).configuration, effective: { model: null, effort: null, mode: "plan" } },
  }), { boot });
}

it.each(["command", "file", "plan"] as const)("shows hidden characters in the Claude %s card without approving it automatically", async kind => {
  const common = { requestId: "permission", itemId: "work", reason: "確認の理由: 試\u200B験", canAccept: true };
  const request: WireRequest = kind === "file"
    ? { ...common, type: "fileApproval", changes: [{ path: "a\u202E.txt", kind: { type: "update" }, diff: "+ \uFEFFtext" }], grantRoot: null }
    : { ...common, type: "commandApproval", command: (kind === "plan" ? "計画の確認\n" : "") + "echo \u202E\uFEFFtext",
      cwd: null, additionalPermissions: null, networkContext: null };
  const view = await card(request);
  expect(view.element.querySelector(".trial-conversation__status")?.textContent).toContain("計画モード");
  const panel = view.element.querySelector<HTMLElement>(".trial-conversation__request")!;
  if (kind === "plan") expect(panel.textContent).toContain("計画の承認");
  else expect(panel.querySelector(".trial-request__target")?.textContent).toContain("\\u{202E}");
  expect(panel.querySelector(".trial-request__reason")?.textContent).toContain("試\\u{200B}験");
  expect(button(view, "今回だけ許可").disabled).toBe(true);
  await act(async () => {
    const details = panel.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(panel.querySelector("pre")?.textContent).toContain("\\u{FEFF}text");
  expect(panel.textContent).not.toMatch(/[\u202E\u200B\uFEFF]/);
  expect(calls(view, "agent_wire_answer")).toEqual([]);
  await act(async () => button(view, "今回だけ許可").click());
  expect(calls(view, "agent_wire_answer")).toMatchObject([{ requestId: "permission", answer: { decision: "accept" } }]);
});

it("exposes hidden characters throughout a Claude question but sends the original answer label", async () => {
  const label = "選\u200B択";
  const view = await card({ type: "question", requestId: "ask", itemId: "q", questions: [{
    id: "q1", header: "見\u200B出し", question: "質\u200B問", reason: "理\u200B由", isOther: false, isSecret: false,
    options: [{ label, description: "説\u200B明" }],
  }] });
  const panel = view.element.querySelector<HTMLElement>(".trial-conversation__request")!;
  expect(panel.textContent).not.toContain("\u200B");
  expect(panel.textContent?.split("\\u{200B}")).toHaveLength(6);
  act(() => panel.querySelector<HTMLInputElement>('input[type="radio"]')!.click());
  expect(calls(view, "agent_wire_answer")).toEqual([]);
  await act(async () => button(view, "回答を送る").click());
  expect(calls(view, "agent_wire_answer")).toMatchObject([{ requestId: "ask", answer: { decision: "respond", answers: { q1: [label] } } }]);
});
