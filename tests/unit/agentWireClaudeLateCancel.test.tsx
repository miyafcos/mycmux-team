// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { refreshTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, notice, projectionOf, ref } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

it.each(["status", "notice", "exit"] as const)(
  "recovers a timed-out Claude interrupt on the same subscription or after child exit (%s)", async path => {
  const tab = projectionOf("claude", "late-cancel");
  const first = ref(tab.tabId);
  const next = { ...first, generation: "new-child", subscriptionId: first.subscriptionId + "-new" };
  const draft = "次の指示の下書き";
  const history = "ここまでの返事です。";
  const transcript = [agentSaid(history)];
  let phase: "working" | "unknown" | "ready" | "stopped" | "resumed" = "working";
  const view = await mountConversation(tab, id => {
    if (phase === "unknown" || phase === "stopped") return {
      tabId: id, activity: phase, draft, transcript, hasHistory: true, recoveryGeneration: first.generation,
      reason: phase === "unknown" ? "trial_cancel_unconfirmed" : "trial_claude_disconnected",
    };
    return acpStatus(id, {
      conversation: phase === "resumed" ? next : first, draft, transcript,
      sequence: phase === "ready" ? "12" : "10", activity: phase === "working" ? "turning" : "ready",
      activeTurnId: phase === "working" ? "work" : null,
      lastTurn: phase === "ready" ? { turnId: "work", status: "interrupted" } : null,
    });
  }, {
    boot: bootOf({ agents: { gemini: false, grok: false, claude: true }, available: ["codex", "claude"] }),
    extra: async request => {
      if (request.name === "agent_wire_start") {
        phase = "resumed";
        return { tabId: tab.tabId, conversation: next };
      }
      if (request.name === "agent_wire_send") return { turnId: "new-turn" };
    },
  });
  const entry = () => useTrialConversationStore.getState().entries[tab.tabId]!;
  const calls = (command: string) => view.calls().filter(([name]) => name === command).map(([, args]) => args.request);
  const button = (label: string) => Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === label);
  const send = () => view.element.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await act(async () => button("応答を止める")!.click());
  expect(calls("agent_wire_interrupt")).toMatchObject([{ conversation: first, turn: "work" }]);
  phase = "unknown";
  await view.send(notice(tab.tabId, 11, { kind: "error", code: null, message: "trial_connection_unconfirmed", willRetry: false }, "work"));
  expect(button("もう一度止めてから続ける")).toBeDefined();
  expect(send().disabled).toBe(true);
  expect(view.element.textContent).toContain("Claude の応答が止まったか確認できません");

  if (path === "exit") {
    phase = "stopped";
    await view.send({ claudeRecovery: { generation: first.generation, phase: "stopped", tabs: [tab.tabId] } } as never);
    expect(view.element.textContent).toContain("Claude との接続が切れました");
    expect(button("会話を続ける")).toBeDefined();
    expect(entry().ownsLive).toBe(false);
  } else {
    phase = "ready";
    const done = notice(tab.tabId, 12, { kind: "turnCompleted", status: "interrupted" }, "work");
    // Another child's notification is not a reason to recover this tab.
    await view.send({ ...done, generation: "unrelated" });
    expect(send().disabled).toBe(true);
    if (path === "notice") await view.send(done);
    else await act(async () => { await refreshTrialWindow(); });
    expect(view.element.textContent).not.toContain("会話の番号が一致しない");
    expect(entry().ownsLive).toBe(true);
    expect(entry().live?.status.conversation).toEqual(first);
    expect(entry().live?.status.activity).toBe("ready");
  }

  expect(button("もう一度止めてから続ける")).toBeUndefined();
  expect(view.element.textContent).not.toContain("Claude の応答が止まったか確認できません");
  expect(view.element.textContent).toContain(history);
  expect(view.element.querySelector("textarea")?.value).toBe(draft);
  expect(send().disabled).toBe(false);
  for (const command of ["agent_wire_start", "agent_wire_send", "agent_wire_steer", "agent_wire_answer"]) {
    expect(calls(command)).toHaveLength(0);
  }
  await act(async () => send().click());
  expect(calls("agent_wire_start")).toHaveLength(path === "exit" ? 1 : 0);
  expect(calls("agent_wire_send")).toMatchObject([{ send: { conversation: path === "exit" ? next : first, text: draft } }]);
});

it.each(["moved", "finished"] as const)(
  "keeps the running reply on screen and lets an interrupted Claude go on (%s)", async path => {
  const tab = projectionOf("claude", "read-again");
  const first = ref(tab.tabId);
  const moved = { ...first, subscriptionId: first.subscriptionId + "-moved" };
  const next = { ...first, generation: "new-child", subscriptionId: first.subscriptionId + "-new" };
  const transcript = [agentSaid("前の返事です。")];
  let phase: "working" | "unknown" | "goes-on" = "working";
  let owner = first;
  const answer = path === "moved" ? next : first;
  const view = await mountConversation(tab, id => phase === "unknown"
    ? { tabId: id, activity: "unknown", draft: "", transcript, hasHistory: true, recoveryGeneration: first.generation,
      reason: "trial_cancel_unconfirmed", cancelOwner: owner }
    : acpStatus(id, { conversation: phase === "goes-on" ? answer : first, draft: "", transcript,
      sequence: phase === "goes-on" ? "13" : "10", activity: phase === "working" ? "turning" : "ready",
      activeTurnId: phase === "working" ? "work" : null }), {
    boot: bootOf({ agents: { gemini: false, grok: false, claude: true }, available: ["codex", "claude"] }),
    extra: async request => {
      if (request.name !== "agent_wire_start") return;
      phase = "goes-on";
      return { tabId: tab.tabId, conversation: answer };
    },
  });
  const button = (label: string) => Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === label);
  await view.send(notice(tab.tabId, 11, { kind: "messageCompleted", itemId: "claude-user-work", role: "user", text: "いま頼んだ仕事", cleared: false } as never, "work"));
  await act(async () => button("応答を止める")!.click());
  phase = "unknown";
  await view.send(notice(tab.tabId, 12, { kind: "error", code: null, message: "trial_connection_unconfirmed", willRetry: false }, "work"));
  expect(view.element.textContent).toContain("いま頼んだ仕事");

  if (path === "moved") owner = moved;
  for (let read = 0; read < 2; read += 1) await act(async () => { await refreshTrialWindow(); });
  expect.soft(view.element.textContent).toContain("前の返事です。");
  expect.soft(view.element.textContent!.split("いま頼んだ仕事")).toHaveLength(2);
  const retry = button("もう一度止めてから続ける");
  expect(retry).toBeDefined();
  await act(async () => retry!.click());
  expect(view.element.textContent).not.toContain("会話の番号が一致しない");
  expect(useTrialConversationStore.getState().entries[tab.tabId]!.live?.status.conversation).toEqual(answer);
  expect(button("もう一度止めてから続ける")).toBeUndefined();
});
