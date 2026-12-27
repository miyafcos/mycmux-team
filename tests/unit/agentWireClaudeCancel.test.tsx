// @vitest-environment jsdom
// A6. Only local IPC fixtures are used. A pending stop never starts another child by itself.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { refreshTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, notice, projectionOf, ref } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

it.each(["interrupt-error", "notice", "status-read-failed", "different-generation", "different-thread"] as const)(
  "offers an explicit retry only for the interrupted Claude conversation without resending (%s)", async path => {
  const tab = projectionOf("claude", "cancel-tab");
  const first = ref(tab.tabId);
  const resumed = { ...first, generation: "next-child", subscriptionId: "next-subscription",
    threadId: path === "different-thread" ? "unrelated" : first.threadId };
  const draft = "まだ送っていない原稿";
  const history = "前の返事です。";
  const transcript = [agentSaid(history)];
  let state: "running" | "unconfirmed" | "resumed" = "running";
  let readUnknown = false;
  let failStatus = false;
  let confirmStop!: () => void;
  const stopped = new Promise<void>(resolve => { confirmStop = resolve; });

  const view = await mountConversation(tab, id => {
    if (failStatus) throw new Error("status unavailable");
    if (state === "unconfirmed") {
      readUnknown = true;
      return { tabId: id, activity: "unknown", reason: "trial_cancel_unconfirmed", draft, transcript, hasHistory: true,
        ...(path === "interrupt-error" ? {} : { recoveryGeneration: path === "different-generation" ? "old" : first.generation }) };
    }
    return acpStatus(id, {
      conversation: state === "running" ? first : resumed, draft, transcript,
      activity: state === "running" ? "turning" : "ready", activeTurnId: state === "running" ? "work" : null,
    });
  }, {
    boot: bootOf({ agents: { gemini: false, grok: false, claude: true }, available: ["codex", "claude"] }),
    extra: async request => {
      if (request.name === "agent_wire_interrupt" && path === "interrupt-error") {
        state = "unconfirmed";
        throw new Error("trial_cancel_unconfirmed");
      }
      if (request.name === "agent_wire_start") {
        // Rust must confirm the previous child stopped before publishing the replacement.
        await stopped;
        state = "resumed";
        return { tabId: tab.tabId, conversation: resumed };
      }
    },
  });
  const calls = (command: string) => view.calls().filter(([name]) => name === command).map(([, args]) => args.request);
  const button = (label: string) => Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === label);
  const send = () => view.element.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const noReplay = () => {
    expect(view.calls().filter(([name]) => ["agent_wire_send", "agent_wire_steer", "agent_wire_answer"].includes(name))).toHaveLength(0);
    expect(view.element.querySelector("textarea")?.value).toBe(draft);
    expect(view.element.textContent).toContain(history);
  };

  expect(button("もう一度止めてから続ける")).toBeUndefined();
  await act(async () => button("応答を止める")!.click());
  expect(calls("agent_wire_interrupt")).toMatchObject([{ conversation: first, turn: "work" }]);
  if (path !== "interrupt-error") {
    expect(readUnknown).toBe(false);
    expect(button("もう一度止めてから続ける")).toBeUndefined();
    state = "unconfirmed";
    // The child accepted the interrupt. Its later failed stop causes a fresh status read.
    await view.send(notice(tab.tabId, 11, {
      kind: "error", message: "trial_connection_unconfirmed", code: null, willRetry: false,
    }, "work"));
  }
  expect(readUnknown).toBe(true);
  expect(calls("agent_wire_start")).toHaveLength(0);
  expect(send().disabled).toBe(true);
  noReplay();

  if (path === "status-read-failed") {
    expect(button("もう一度止めてから続ける")?.disabled).toBe(false);
    failStatus = true;
    await act(async () => { await refreshTrialWindow(); });
    expect(button("もう一度止めてから続ける")).toBeUndefined();
    expect(button("もう一度確認する")?.disabled).toBe(false);
    failStatus = false;
    await act(async () => button("もう一度確認する")!.click());
    expect(button("もう一度確認する")).toBeUndefined();
    expect(calls("agent_wire_start")).toHaveLength(0);
    noReplay();
  }

  const retry = button("もう一度止めてから続ける");
  if (path === "different-generation") {
    expect(retry).toBeUndefined();
    return;
  }
  expect(retry, "Claude must offer a retry after the interrupt and unknown status agree").toBeDefined();
  expect(retry!.disabled).toBe(false);
  await act(async () => retry!.click());
  expect(calls("agent_wire_start")).toMatchObject([{ existingTab: tab.tabId, agent: "claude", place: tab.place }]);
  expect(send().disabled).toBe(true);
  noReplay();

  await act(async () => confirmStop());
  const owner = useTrialConversationStore.getState().entries[tab.tabId];
  if (path === "different-thread") {
    expect(owner?.ownsLive).toBe(false);
    expect(send().disabled).toBe(true);
    noReplay();
    return;
  }
  expect(owner?.live?.status.conversation).toEqual(resumed);
  expect(button("もう一度止めてから続ける")).toBeUndefined();
  expect(calls("agent_wire_start")).toHaveLength(1);
  expect(send().disabled).toBe(false);
  noReplay();
});
