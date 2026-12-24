// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, notice, projectionOf, ref, resetStore } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

it.each(["same-thread", "different-thread", "different-tab", "different-generation", "missing-owner"] as const)(
  "restores only the managed Claude interrupt in a new window after moving the tab (%s)", async path => {
  const tab = projectionOf("claude", "moved-cancel");
  const owner = ref(tab.tabId);
  const boot = bootOf({ agents: { gemini: false, grok: false, claude: true }, available: ["codex", "claude"] });
  const draft = "移動前に書いた下書き";
  const history = "移動前の会話です。";
  const transcript = [agentSaid(history)];
  const interrupted = {
    tabId: tab.tabId, activity: "unknown", reason: "trial_cancel_unconfirmed", hasHistory: true, draft, transcript,
    recoveryGeneration: owner.generation,
  };
  let unknown = false;
  const source = await mountConversation(tab, id => unknown ? interrupted : acpStatus(id, {
    conversation: owner, draft, transcript, activity: "turning", activeTurnId: "work",
  }), { boot });
  const button = (element: HTMLElement, label: string) => Array.from(element.querySelectorAll("button")).find(node => node.textContent === label);
  await act(async () => button(source.element, "応答を止める")!.click());
  unknown = true;
  await source.send(notice(tab.tabId, 11, { kind: "error", code: null, message: "trial_connection_unconfirmed", willRetry: false }, "work"));
  expect(button(source.element, "もう一度止めてから続ける")).toBeDefined();
  await source.unmount();
  // The receiving webview has no access to the previous window's store.
  resetStore();
  expect(useTrialConversationStore.getState().entries[tab.tabId]).toBeUndefined();
  const target = { ...tab, place: { ...tab.place, paneId: "receiving-pane" }, activity: "unknown" as const };
  const cancelOwner = path === "different-tab" ? { ...owner, tabId: "other-tab" }
    : path === "different-generation" ? { ...owner, generation: "old-child" }
    : path === "missing-owner" ? undefined : owner;
  const next = { ...owner, generation: "next-child", subscriptionId: "next-subscription",
    threadId: path === "different-thread" ? "other-conversation" : owner.threadId };
  let resumed = false;
  const view = await mountConversation(target, id => resumed
    ? acpStatus(id, { conversation: next, draft, transcript })
    : { ...interrupted, cancelOwner }, {
    boot,
    extra: async request => {
      if (request.name === "agent_wire_start") {
        resumed = true;
        return { tabId: tab.tabId, conversation: next };
      }
    },
  });
  const calls = (command: string) => view.calls().filter(([name]) => name === command).map(([, args]) => args.request);
  const send = () => view.element.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const noReplay = () => {
    expect(view.element.querySelector("textarea")?.value).toBe(draft);
    expect(view.element.textContent).toContain(history);
    for (const command of ["agent_wire_send", "agent_wire_steer", "agent_wire_answer", "agent_wire_interrupt"]) {
      expect(calls(command)).toHaveLength(0);
    }
  };
  expect(calls("agent_wire_start")).toHaveLength(0);
  expect(send().disabled).toBe(true);
  noReplay();
  const retry = button(view.element, "もう一度止めてから続ける");
  if (path === "different-tab" || path === "different-generation" || path === "missing-owner") {
    expect(retry).toBeUndefined();
    return;
  }
  expect(retry, "the destination can explicitly stop and resume the interrupted child").toBeDefined();
  expect(retry!.disabled).toBe(false);
  await act(async () => retry!.click());
  expect(calls("agent_wire_start")).toMatchObject([{ agent: "claude", existingTab: tab.tabId, place: target.place }]);
  noReplay();
  const row = useTrialConversationStore.getState().entries[tab.tabId]!;
  if (path === "different-thread") {
    expect(row.ownsLive).toBe(false);
    expect(send().disabled).toBe(true);
    expect(view.element.textContent).toContain("会話の番号が一致しない");
    return;
  }
  expect(row.live?.status.conversation).toEqual(next);
  expect(button(view.element, "もう一度止めてから続ける")).toBeUndefined();
  expect(send().disabled).toBe(false);
});
