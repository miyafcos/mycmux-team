// @vitest-environment jsdom
// Quitting keeps the conversation tabs, stopped. The next message continues any of them. No real agent is started.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  editTrialDraft, refreshTrialWindow, retainTrialWindow, submitTrialDraft, trialTabActivity, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import { acpStatus, bootOf, cleanup, mountConversation, notice, projectionOf, ref, type FakeStatus } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const agents = ["codex", "gemini", "grok", "claude"] as const;
const boot = bootOf({ agents: { gemini: true, grok: true, claude: true }, available: [...agents] });
const message = "このまま続けてください。";

async function stopped(agent: typeof agents[number], more: object, start: () => object | void) {
  const tab = projectionOf(agent, `kept-${agent}`);
  let saved = message;
  let running = false;
  const view = await mountConversation(tab, id => running
    ? acpStatus(id, { draft: saved })
    : { tabId: id, activity: "stopped", draft: saved, hasHistory: true, ...more }, {
    boot, extra: request => {
      if (request.name === "agent_wire_start") {
        const reply = start() ?? { conversation: ref(tab.tabId) };
        running = "conversation" in reply;
        return reply;
      }
      if (request.name === "agent_wire_send") {
        saved = "";
        return { turnId: "reply" };
      }
    },
  });
  const calls = (name: string) => view.calls().filter(([called]) => called === name).map(([, args]) => args.request);
  const send = () => view.element.querySelector<HTMLButtonElement>('.trial-conversation__reply button[type="submit"]')!;
  return { tab, view, calls, send };
}

it.each(agents)("continues a stopped %s conversation with the message, once", async agent => {
  const { tab, view, calls, send } = await stopped(agent, {}, () => {});
  expect(send().disabled).toBe(false);
  await act(async () => send().click());
  expect(calls("agent_wire_start")).toMatchObject([{ existingTab: tab.tabId }]);
  expect(calls("agent_wire_send")).toMatchObject([{ send: { conversation: ref(tab.tabId), text: message } }]);
  expect(view.element.querySelector("textarea")?.value).toBe("");
});

it.each(agents)("keeps the message when the %s conversation cannot be continued", async agent => {
  const { view, calls, send } = await stopped(agent, {}, () => { throw new Error("trial_cwd_unavailable"); });
  await act(async () => send().click());
  expect(calls("agent_wire_start")).toHaveLength(1);
  expect(calls("agent_wire_send")).toHaveLength(0);
  expect(view.element.querySelector("textarea")?.value).toBe(message);
});

it("stops the earlier Codex again and then sends when its stop was not confirmed", async () => {
  const { calls, send } = await stopped("codex", { reason: "trial_connection_stop_failed" }, () => {});
  await act(async () => send().click());
  expect(calls("agent_wire_start")).toHaveLength(1);
  expect(calls("agent_wire_send")).toHaveLength(1);
});

/** A conversation whose answers the test changes as it goes: `live` is what Rust would say now, or null while it is stopped. */
async function scripted(agent: typeof agents[number], begin: () => Promise<void> | void) {
  const tab = projectionOf(agent, `script-${agent}`);
  const now: { live: Partial<FakeStatus> | null; draft: string } = { live: null, draft: "" };
  const view = await mountConversation(tab, id => now.live
    ? acpStatus(id, { draft: now.draft, ...now.live })
    : { tabId: id, activity: "stopped", draft: now.draft, hasHistory: true }, {
    boot, extra: async request => {
      if (request.name === "agent_wire_start") {
        await begin();
        return { conversation: now.live?.conversation ?? ref(tab.tabId) };
      }
      if (request.name === "agent_wire_send") {
        now.draft = "";
        return { turnId: "reply" };
      }
    },
  });
  const calls = (name: string) => view.calls().filter(([called]) => called === name).map(([, args]) => args.request);
  const reads = () => view.calls().filter(([name, args]) => name === "agent_wire_status" && args.request.action === "conversation").length;
  const write = () => { now.draft = message; act(() => editTrialDraft(tab.tabId, message)); };
  const entry = () => useTrialConversationStore.getState().entries[tab.tabId]!;
  return { tab, now, view, calls, reads, write, entry };
}

it.each(agents)("sends the message although the person left the %s tab while it started", async agent => {
  let release = () => {};
  const started = new Promise<void>(resolve => { release = resolve; });
  const h = await scripted(agent, async () => { await started; h.now.live = {}; });
  h.write();
  let sending!: Promise<void>;
  await act(async () => { sending = submitTrialDraft(h.tab.tabId); });
  const stop = retainTrialWindow();
  await h.view.unmount();
  await act(async () => { release(); await sending; });
  await act(async () => { await refreshTrialWindow(); });
  expect(h.calls("agent_wire_start")).toHaveLength(1);
  expect(h.calls("agent_wire_send")).toMatchObject([{ send: { conversation: ref(h.tab.tabId), text: message } }]);
  stop();
});

it.each(["gemini", "grok"] as const)("sends once after %s read its saved turns, although a new layout renewed the subscription", async agent => {
  const h = await scripted(agent, () => { h.now.live = { replaying: true }; });
  h.write();
  await act(async () => { await submitTrialDraft(h.tab.tabId); });
  expect(h.calls("agent_wire_send")).toHaveLength(0);
  const renewed = { ...ref(h.tab.tabId), subscriptionId: "renewed" };
  h.now.live = { replaying: true, conversation: renewed };
  await act(async () => { await refreshTrialWindow(); });
  h.now.live = { replaying: false, conversation: renewed };
  await act(async () => { await refreshTrialWindow(); });
  expect(h.calls("agent_wire_send")).toMatchObject([{ send: { conversation: renewed, text: message } }]);
});

it.each(["gemini", "grok"] as const)("sends to a %s conversation that ended with an error before it stopped", async agent => {
  const h = await scripted(agent, () => {
    h.now.live = { conversation: { ...ref(h.tab.tabId), generation: "second", subscriptionId: "second" } };
  });
  h.now.live = {};
  await act(async () => { await refreshTrialWindow(); });
  await h.view.send(notice(h.tab.tabId, 11, { kind: "error", message: "quota", willRetry: false }));
  expect(h.entry().live?.error).toBe("quota");
  h.now.live = null;
  await act(async () => { await refreshTrialWindow(); });
  expect(h.entry().stopped).toBe(true);
  h.write();
  await act(async () => { await submitTrialDraft(h.tab.tabId); });
  expect(h.calls("agent_wire_start")).toHaveLength(1);
  expect(h.calls("agent_wire_send")).toHaveLength(1);
  expect(h.entry().live?.error).toBeUndefined();
});

it("marks a conversation that waits for an answer from its cards, and stops when they are gone", async () => {
  const h = await scripted("claude", () => {});
  h.now.live = { activity: "turning", activeTurnId: "turn" };
  await act(async () => { await refreshTrialWindow(); });
  const mark = () => trialTabActivity(h.entry(), h.tab);
  expect(mark()).toBe("turning");
  const request = { type: "commandApproval", requestId: "card", itemId: "item", command: "ls", cwd: "/fixture", reason: null,
    networkContext: null, additionalPermissions: null, canAccept: true };
  await h.view.send(notice(h.tab.tabId, 11, { kind: "approval", request }, "turn"));
  expect(mark()).toBe("awaitingAnswer");
  await h.view.send(notice(h.tab.tabId, 12, { kind: "requestResolved", requestId: "card" }, "turn"));
  expect(mark()).toBe("turning");
});

it("reads a working conversation again after a layout change, also when it is not on the screen", async () => {
  const h = await scripted("codex", () => {});
  h.now.live = { activity: "turning", activeTurnId: "turn" };
  await act(async () => { await refreshTrialWindow(); });
  const stop = retainTrialWindow();
  await h.view.unmount();
  // The list still says "ready" (the fixture's tab), so the row that says "working" is out of date.
  h.now.live = {};
  const before = h.reads();
  await act(async () => { await refreshTrialWindow(); });
  expect(h.reads()).toBe(before + 1);
  expect(trialTabActivity(h.entry(), h.tab)).toBe("ready");
  await act(async () => { await refreshTrialWindow(); });
  expect(h.reads()).toBe(before + 1);
  stop();
});

it.each(["error", "reply"])("keeps the reboot advice when a per-tab read has no previous child (%s)", async mode => {
  const { view, calls, send } = await stopped("codex", {}, () => {
    if (mode === "error") throw new Error("trial_recovery_held_start");
    return { reason: "trial_recovery_held_start" };
  });
  const resume = Array.from(view.element.querySelectorAll("button")).find(button => button.textContent === "会話を続ける")!;
  await act(async () => resume.click());
  expect(view.element.textContent).toContain("PC を再起動");
  await act(async () => { await refreshTrialWindow(); });
  expect(view.element.textContent?.split("PC を再起動")).toHaveLength(2);
  expect(send().disabled).toBe(true);
  expect(view.element.querySelector("textarea")?.value).toBe(message);
  expect(calls("agent_wire_start")).toHaveLength(1);
  expect(calls("agent_wire_send")).toHaveLength(0);
});

it.each(["saved", "missing"])("rechecks a blocked Codex start without sending the draft when the recording is %s", async recording => {
  let stoppedElsewhere = false;
  const { tab, view, calls, send } = await stopped("codex", {}, () => {
    if (!stoppedElsewhere) return { reason: "trial_recovery_held_start" };
    if (recording === "missing") return { reason: "trial_codex_rollout_missing", missingThreadId: "previous-thread" };
    return undefined;
  });
  const button = (label: string) => Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === label);
  await act(async () => button("会話を続ける")!.click());
  expect(button("もう一度確認する")?.disabled).toBe(false);
  expect(view.element.textContent).toContain("止めてから会話を続けます");
  await act(async () => button("もう一度確認する")!.click());
  expect(view.element.textContent).toContain("PC を再起動");
  expect(send().disabled).toBe(true);
  stoppedElsewhere = true;
  await act(async () => { await refreshTrialWindow(); });
  expect(calls("agent_wire_start")).toHaveLength(2);
  await act(async () => button("もう一度確認する")!.click());
  expect(calls("agent_wire_start")).toMatchObject(Array(3).fill({ existingTab: tab.tabId }));
  expect(button("もう一度確認する")).toBeUndefined();
  expect(view.element.textContent).not.toContain("PC を再起動");
  expect(view.element.querySelector("textarea")?.value).toBe(message);
  expect(calls("agent_wire_send")).toEqual([]);
  expect(send().disabled).toBe(false);
  if (recording === "missing") {
    expect(view.element.textContent).toContain("会話の記録がありません");
  } else {
    await act(async () => send().click());
    expect(calls("agent_wire_send")).toMatchObject([{ send: { conversation: ref(tab.tabId), text: message } }]);
  }
});

it.each([
  ["codex", "trial_writers_full:8", "8 件まで"],
  ["codex", "trial_store_capacity", "記録が上限"],
  ["claude", "trial_conversation_limit_claude:2", "2 件まで"],
  ["gemini", "trial_conversation_limit_acp:2", "2 件まで"],
] as const)("explains why %s cannot send at %s without clearing the draft", async (agent, code, words) => {
  const { view, calls, send } = await stopped(agent, {}, () => { throw new Error(code); });
  await act(async () => send().click());
  expect(view.element.textContent).toContain(words);
  expect(view.element.textContent).toContain("ほかの会話を閉じて");
  expect(view.element.querySelector("textarea")?.value).toBe(message);
  expect(calls("agent_wire_send")).toHaveLength(0);
});

it.each([
  ["claude", true], ["claude", false], ["claude-codex", true], ["claude-codex", false],
] as const)("offers a separate %s conversation for an unreadable copy (detected on read: %s)", async (agent, onRead) => {
  const tab = projectionOf(agent, "unreadable-" + agent);
  const reason = "trial_claude_transcript_unreadable";
  const view = await mountConversation(tab, id => ({
    tabId: id, activity: "stopped", draft: message, hasHistory: true, reason: onRead ? reason : undefined,
  }), {
    boot: bootOf({ agents: { claude: true, "claude-codex": true, gemini: false, grok: false }, available: [agent] }),
    extra: request => {
      if (request.name === "agent_wire_start") {
        if (request.existingTab) throw new Error(reason);
        return { conversation: ref("separate") };
      }
    },
  });
  const button = (label: string) => Array.from(view.element.querySelectorAll("button")).find(item => item.textContent === label);
  if (!onRead) await act(async () => button("会話を続ける")!.click());
  expect(view.element.textContent).toContain("会話のコピーを読み取れません");
  expect(view.element.textContent).not.toMatch(/起動し直|再起動/);
  expect(button("会話を続ける")).toBeUndefined();
  expect(view.element.querySelector("textarea")?.value).toBe(message);
  const fresh = button("新しい会話を始める");
  expect(fresh?.disabled).toBe(false);
  await act(async () => fresh!.click());
  const starts = view.calls().filter(([name]) => name === "agent_wire_start").map(([, args]) => args.request);
  expect(starts).toHaveLength(onRead ? 1 : 2);
  expect(starts.at(-1)?.agent).toBe(agent);
  expect(starts.at(-1)?.existingTab).toBeUndefined();
  expect(view.calls().some(([name]) => name === "agent_wire_send")).toBe(false);
  expect(view.element.querySelector("textarea")?.value).toBe(message);
});
