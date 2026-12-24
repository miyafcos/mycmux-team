// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { WireRequest } from "../../src/lib/agentWireTypes";
import { editTrialDraft, respondToTrialRequest, submitTrialDraft, trialError, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, projectionOf, ref, type Mounted } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const tab = projectionOf("claude", "one");
const draft = "書きかけの原稿";
const history = "前の返事です。";
const question: WireRequest = { type: "question", requestId: "ask", itemId: "item",
  questions: [{ id: "q", header: "質問", question: "どれですか", isSecret: false, isOther: true, options: null }] };
type Phase = "stopping" | "stopped" | "failed";
type Start = "resume" | "refuse" | "change-thread" | "early-error" | "not-found" | "refused";
const store = useTrialConversationStore;
const entry = () => store.getState().entries[tab.tabId]!;

async function setup(options: { start?: Start; asking?: boolean; delay?: Promise<void>; stopped?: boolean } = {}) {
  const first = ref(tab.tabId);
  let owner = first;
  let phase: Phase | undefined = options.stopped ? "stopped" : undefined;
  let reason: string | undefined;
  let savedDraft = draft;
  let view!: Mounted;
  const boot = bootOf({ agents: { gemini: true, grok: true, claude: true }, available: ["codex", "claude", "gemini", "grok"] });
  view = await mountConversation(tab, id => phase ? {
    tabId: id, activity: phase === "stopping" ? "unknown" : "stopped", hasHistory: true, draft: savedDraft,
    reason, recoveryGeneration: first.generation, transcript: [agentSaid(history)],
  } : acpStatus(id, {
    conversation: owner, draft: savedDraft, transcript: [agentSaid(history)],
    activity: options.asking && owner === first ? "awaitingAnswer" : "ready",
    pending: options.asking && owner === first ? [question] : [],
  }), {
    boot,
    extra: async request => {
      if (request.name === "agent_wire_start") {
        if (options.start === "refuse") return { tabId: tab.tabId, reason: "trial_claude_resume_login" };
        if (options.start === "not-found") return { tabId: tab.tabId, reason: "trial_claude_resume_not_found" };
        if (options.start === "refused") return { tabId: tab.tabId, reason: "trial_claude_resume_refused" };
        const next = { ...first, generation: "new", subscriptionId: first.subscriptionId + "-new" };
        if (options.start === "change-thread") return { conversation: { ...next, threadId: "different" } };
        owner = next;
        phase = undefined;
        if (options.start === "early-error") {
          // A rejected child's first status carries no copy of the old draft.
          savedDraft = "";
          view.callbacks[0]!({ payload: { ...owner, sequence: "10", turnId: null, kind: "error",
            code: "trial_claude_resume_refused", message: "trial_claude_resume_refused", willRetry: false } });
        }
        return { conversation: next };
      }
      if (request.name === "agent_wire_answer" || request.name === "agent_wire_send") {
        await options.delay;
        if (request.name === "agent_wire_send") savedDraft = "";
        return { turnId: "response" };
      }
    },
  });
  const recover = async (next: Phase, why?: string) => {
    phase = next;
    reason = why ?? (next === "failed" ? "trial_conversation_stop_unconfirmed_claude"
      : next === "stopping" ? "trial_connection_stopping" : "trial_claude_disconnected");
    await view.send({ claudeRecovery: { generation: first.generation, phase: next, tabs: [tab.tabId] } } as never);
  };
  const switchAccount = async (uncertain = false) => {
    phase = "stopped";
    reason = undefined;
    await view.send({ accountChanged: { agent: "claude", uncertain } } as never);
  };
  const calls = (name: string) => view.calls().filter(([command]) => command === name).map(([, args]) => args.request);
  const send = () => view.element.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const input = () => view.element.querySelector<HTMLTextAreaElement>('textarea[aria-label="Claude への入力"]')!;
  const button = (label: string) => Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === label);
  return { view, calls, send, input, button, recover, switchAccount, first, owner: () => owner };
}

it("opens a stopped Claude tab with its saved draft and resumes on the first explicit send", async () => {
  const h = await setup({ stopped: true });
  expect(h.input().value).toBe(draft);
  expect(h.view.element.textContent).toContain(history);
  expect(h.calls("agent_wire_start")).toHaveLength(0);
  expect(h.calls("agent_wire_history")).toHaveLength(0);
  expect(h.send().disabled).toBe(false);
  await act(async () => h.send().click());
  expect(h.calls("agent_wire_start")).toMatchObject([{ existingTab: tab.tabId, agent: "claude" }]);
  expect(h.calls("agent_wire_send")).toMatchObject([{ send: { conversation: h.owner(), text: draft } }]);
});

it("retires just the named Claude owner, its pending card and its old generation", async () => {
  const h = await setup({ asking: true });
  const sibling = projectionOf("claude", "two");
  const codex = projectionOf("codex", "three");
  const state = store.getState();
  const other = { ...entry() };
  act(() => store.setState({ tabs: [tab, sibling, codex], entries: { ...state.entries, two: other, three: other } }));
  await h.view.send({ claudeRecovery: { generation: "unrelated", phase: "stopped", tabs: ["one", "three"] } } as never);
  expect(entry().ownsLive).toBe(true);
  expect(h.view.element.textContent).toContain("どれですか");
  await h.recover("stopping");
  expect(h.view.element.textContent).toContain("Claude を止めています");
  expect(h.view.element.textContent).not.toContain("どれですか");
  expect(store.getState().entries.two).toBe(other);
  expect(store.getState().entries.three).toBe(other);
  await h.recover("stopped");
  expect(h.view.element.textContent).toContain("Claude との接続が切れました");
  expect(h.view.element.textContent).toContain("最後に送った文や回答は、届いていないことがあります");
  expect(h.view.element.textContent).toContain(history);
  expect(h.input().value).toBe(draft);
  expect(h.calls("agent_wire_history")).toHaveLength(0);
  expect(h.calls("agent_wire_answer")).toHaveLength(0);
  expect(h.calls("agent_wire_start")).toHaveLength(0);
  expect(h.calls("agent_wire_send")).toHaveLength(0);
  expect(h.send().disabled).toBe(false);
  await act(async () => h.send().click());
  expect(h.calls("agent_wire_start")).toMatchObject([{ existingTab: tab.tabId, agent: "claude" }]);
  expect(h.calls("agent_wire_send")).toMatchObject([{ send: { conversation: h.owner(), text: draft } }]);
  expect(h.owner().threadId).toBe(h.first.threadId);
  expect(h.owner().generation).not.toBe(h.first.generation);
  await h.view.send({ claudeRecovery: { generation: h.first.generation, phase: "failed", tabs: ["one"] } } as never);
  expect(entry().ownsLive).toBe(true);
  expect(h.view.element.textContent).not.toContain("もう一度止めてから続ける");
});

it.each(["send", "answer"] as const)("ignores a late %s from the lost Claude child without repeating it", async kind => {
  let release!: () => void;
  const delay = new Promise<void>(done => { release = done; });
  const h = await setup({ delay, asking: kind === "answer" });
  let operation!: Promise<void>;
  await act(async () => {
    operation = kind === "answer"
      ? respondToTrialRequest(tab.tabId, question, { decision: "respond", answers: { q: ["選択"] } })
      : submitTrialDraft(tab.tabId);
  });
  await h.recover("stopping");
  await h.recover("stopped");
  await act(async () => { release(); await operation; });
  expect(h.calls("agent_wire_answer")).toHaveLength(kind === "answer" ? 1 : 0);
  expect(h.calls("agent_wire_send")).toHaveLength(kind === "send" ? 1 : 0);
  expect(h.calls("agent_wire_start")).toHaveLength(0);
  expect(h.input().value).toBe(draft);
  expect(h.view.element.textContent).toContain(history);
});

it("sends once only when explicitly asked during a stop, and drops the request on an edit", async () => {
  const h = await setup();
  await h.recover("stopping");
  await act(async () => h.send().click());
  expect(entry().sendAfterStop?.draft).toBe(draft);
  act(() => editTrialDraft(tab.tabId, "別の原稿"));
  await h.recover("stopped");
  expect(h.calls("agent_wire_send")).toHaveLength(0);
  expect(h.calls("agent_wire_start")).toHaveLength(0);
  expect(h.input().value).toBe("別の原稿");
});

it("waits for the confirmed stop before sending the single new instruction", async () => {
  const h = await setup();
  await h.recover("stopping");
  await act(async () => h.send().click());
  expect(h.calls("agent_wire_start")).toHaveLength(0);
  await h.recover("stopped");
  expect(h.calls("agent_wire_start")).toHaveLength(1);
  expect(h.calls("agent_wire_send")).toMatchObject([{ send: { conversation: h.owner(), text: draft } }]);
});

it("prevents a send after a failed stop and only retries stopping when the person asks", async () => {
  const h = await setup();
  await h.recover("stopping");
  await act(async () => h.send().click());
  await h.recover("failed");
  expect(h.send().disabled).toBe(true);
  expect(h.button("会話を続ける")).toBeUndefined();
  expect(h.view.element.textContent).toContain("Claude が止まったことを確認できませんでした");
  expect(h.calls("agent_wire_start")).toHaveLength(0);
  await act(async () => h.button("もう一度止めてから続ける")!.click());
  expect(h.calls("agent_wire_start")).toMatchObject([{ agent: "claude", existingTab: tab.tabId }]);
  expect(h.calls("agent_wire_send")).toHaveLength(0);
  expect(h.input().value).toBe(draft);
});

it("retains the specific safety failure instead of replacing it with a generic connection warning", async () => {
  const h = await setup();
  await h.recover("stopped", "trial_claude_permission_mode");
  expect(h.view.element.textContent).toContain("許可の設定を確認できない");
  expect(h.view.element.textContent).not.toContain("Codex");
  expect(h.calls("agent_wire_send")).toHaveLength(0);
});

it("leaves an uncertain Claude switch visible and never replays a pending question", async () => {
  const h = await setup({ asking: true });
  await h.switchAccount(true);
  expect(h.view.element.textContent).toContain("アカウントの切り替えを確認できませんでした");
  expect(h.view.element.textContent).not.toContain("どれですか");
  expect(h.input().value).toBe(draft);
  for (const name of ["agent_wire_start", "agent_wire_send", "agent_wire_answer", "agent_wire_history"]) {
    expect(h.calls(name)).toHaveLength(0);
  }
});

it.each(["resume", "refuse", "change-thread", "early-error", "not-found", "refused"] as const)("preserves the switch boundary for Claude (%s)", async start => {
  const h = await setup({ start });
  await h.switchAccount();
  expect(h.view.element.textContent).toContain("アカウントを切り替えました");
  expect(h.view.element.textContent).toContain(history);
  expect(h.calls("agent_wire_start")).toHaveLength(0);
  await act(async () => h.send().click());
  expect(h.calls("agent_wire_start")).toMatchObject([{ existingTab: tab.tabId, agent: "claude" }]);
  if (start === "resume") {
    expect(h.calls("agent_wire_send")).toMatchObject([{ send: { text: draft, conversation: h.owner() } }]);
    expect(h.view.element.textContent).not.toContain("アカウントを切り替えました");
  } else {
    expect(h.calls("agent_wire_send")).toHaveLength(0);
    expect(h.input().value).toBe(draft);
    expect(entry().ownsLive).toBe(false);
    expect(h.view.element.textContent).toContain(history);
    expect(h.view.element.textContent).toContain("アカウントを切り替えました");
    if (start === "refuse") expect(h.view.element.textContent).toContain("ログイン");
    if (start === "not-found") expect(h.view.element.textContent).toContain("Claude がこの会話の記録を見つけられませんでした");
    if (start === "early-error" || start === "refused") expect(h.view.element.textContent).toContain("再開を断りました");
    expect(h.calls("agent_wire_answer")).toHaveLength(0);
    expect(h.calls("agent_wire_history")).toHaveLength(0);
  }
});

it.each(["trial_login_required", "trial_native_cli_not_open", "trial_cli_version_unverified"])("does not label a generic %s as Claude for another agent", code => {
  expect(trialError(code, "claude")).toContain("Claude");
  for (const agent of [undefined, "codex", "gemini", "grok"] as const) expect(trialError(code, agent)).not.toContain("Claude");
});
