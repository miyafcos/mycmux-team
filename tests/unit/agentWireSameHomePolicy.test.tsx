// @vitest-environment jsdom
// The status comes from the child. No terminal or real Codex process is started.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  editTrialDraft, openTrialConversation, refreshTrialWindow, submitTrialDraft, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import { acpStatus, bootOf, cleanup, mountConversation, projectionOf, ref, type Mounted } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const policy = "Codex は、確認せずに操作を実行する設定です。";
const inUse = "端末でも開いています。端末側を閉じるまで、ここからは送れません。";
const draft = "端末を閉じてから送る予定の原稿";
const occurrences = (view: Mounted, words: string) => (view.element.textContent ?? "").split(words).length - 1;

it.each([
  ["new", "pane"], ["resume", "pane"], ["new", "dashboard"], ["resume", "dashboard"],
] as const)("shows one policy line on %s in the %s and follows a later status", async (mode, placement) => {
  const tab = projectionOf("codex", "policy");
  let running = false;
  let noApproval = true;
  const view = await mountConversation(tab, id => running
    ? { ...acpStatus(id), noApproval }
    : { tabId: id, activity: "stopped", draft: "", hasHistory: mode === "resume" },
  { placement, extra: request => {
    if (request.name === "agent_wire_start") {
      running = true;
      return { conversation: ref(tab.tabId) };
    }
  } });
  expect(occurrences(view, policy)).toBe(0);
  const existingTab = mode === "resume" ? tab.tabId : undefined;
  await act(async () => { await openTrialConversation(tab.place, existingTab); });
  const starts = view.calls().filter(([name]) => name === "agent_wire_start");
  expect(starts).toHaveLength(1);
  expect(starts[0]![1].request.existingTab).toBe(existingTab);
  expect(starts[0]![1].request).not.toHaveProperty("approvalPolicy");
  expect(starts[0]![1].request).not.toHaveProperty("noApproval");
  expect(occurrences(view, policy)).toBe(1);
  await act(async () => { await refreshTrialWindow(); });
  expect(occurrences(view, policy)).toBe(1);
  noApproval = false;
  await act(async () => { await refreshTrialWindow(); });
  expect(occurrences(view, policy)).toBe(0);
});

it.each([
  ["codex", {}], ["codex", { noApproval: false }], ["gemini", { noApproval: true }], ["grok", { noApproval: true }],
] as const)("does not claim approval is off without an explicit Codex setting %#", async (agent, extra) => {
  const view = await mountConversation(projectionOf(agent), id => ({ ...acpStatus(id), ...extra }));
  expect(occurrences(view, policy)).toBe(0);
});

it("drops the old child's policy on a switch and uses the next child's setting", async () => {
  const tab = projectionOf(undefined, "policy-switch");
  let active = true;
  let previous = true;
  const view = await mountConversation(tab, id => active
    ? { ...acpStatus(id), noApproval: previous }
    : { tabId: id, activity: "stopped", draft: "", hasHistory: true },
  { extra: request => {
    if (request.name === "agent_wire_start") {
      active = true;
      previous = false;
      return { conversation: ref(tab.tabId) };
    }
  } });
  expect(occurrences(view, policy)).toBe(1);
  active = false;
  await view.send({ accountChanged: { agent: "codex", uncertain: false } } as never);
  expect(occurrences(view, policy)).toBe(0);
  await act(async () => { await openTrialConversation(tab.place, tab.tabId); });
  expect(occurrences(view, policy)).toBe(0);
});

it.each([
  ["ready", "pane"], ["stopped", "pane"], ["ready", "dashboard"], ["stopped", "dashboard"],
] as const)("shows the terminal notice in the %s heading only while open in the %s", async (activity, placement) => {
  const tab = projectionOf("codex", "open-in-terminal");
  let terminalOpen = false;
  const view = await mountConversation(tab, id => ({
    ...(activity === "ready" ? acpStatus(id) : { tabId: id, activity, draft, hasHistory: true }),
    terminalOpen,
  }), { placement });
  const header = () => view.element.querySelector(".trial-conversation__status [data-trial-terminal-note]");
  expect(header()).toBeNull();
  terminalOpen = true;
  await act(async () => { await refreshTrialWindow(); });
  expect(header()?.textContent).toBe(inUse);
  expect(occurrences(view, inUse)).toBe(1);
  terminalOpen = false;
  await act(async () => { await refreshTrialWindow(); });
  expect(header()).toBeNull();
  expect(occurrences(view, inUse)).toBe(0);
});

it.each([
  ["ready", "pane"], ["stopped", "pane"], ["ready", "dashboard"], ["stopped", "dashboard"],
] as const)("warns about a shared Claude terminal in the %s %s heading and still sends on request", async (activity, placement) => {
  const warning = "この会話は端末でも開いています。両方から送ると、再開時に一部のやり取りが引き継がれないことがあります。";
  const tab = projectionOf("claude", "claude-terminal");
  const message = "このまま続けてください。";
  let saved = message;
  let running = activity === "ready";
  let terminalOpen: boolean | undefined;
  const view = await mountConversation(tab, id => ({
    ...(running ? acpStatus(id, { draft: saved }) : { tabId: id, activity: "stopped", draft: saved, hasHistory: true }),
    terminalOpen,
  }), {
    placement,
    boot: bootOf({ agents: { gemini: false, grok: false, claude: true }, available: ["codex", "claude"] }),
    extra: request => {
      if (request.name === "agent_wire_start") {
        running = true;
        return { conversation: ref(tab.tabId) };
      }
      if (request.name === "agent_wire_send") {
        saved = "";
        return { turnId: "reply" };
      }
    },
  });
  const header = () => view.element.querySelector(".trial-conversation__status [data-trial-terminal-note]");
  expect(header()).toBeNull();
  terminalOpen = true;
  await act(async () => { await refreshTrialWindow(); });
  expect(header()?.textContent).toBe(warning);
  expect(header()?.getAttribute("role")).toBe("status");
  expect(occurrences(view, warning)).toBe(1);
  expect(occurrences(view, inUse)).toBe(0);
  expect(view.calls().some(([name]) => name === "agent_wire_send" || name === "agent_wire_start")).toBe(false);

  if (activity === "stopped") {
    const resume = Array.from(view.element.querySelectorAll("button")).find(button => button.textContent === "会話を続ける")!;
    expect(resume.disabled).toBe(false);
    await act(async () => resume.click());
    expect(header()?.textContent).toBe(warning);
    expect(view.calls().some(([name]) => name === "agent_wire_send")).toBe(false);
  }
  const send = view.element.querySelector<HTMLButtonElement>('.trial-conversation__reply button[type="submit"]')!;
  expect(send.disabled).toBe(false);
  await act(async () => send.click());
  expect(view.calls().filter(([name]) => name === "agent_wire_start")).toHaveLength(activity === "stopped" ? 1 : 0);
  expect(view.calls().filter(([name]) => name === "agent_wire_send").map(([, args]) => args.request))
    .toMatchObject([{ send: { conversation: ref(tab.tabId), text: message } }]);
  expect(header()?.textContent).toBe(warning);
  terminalOpen = false;
  await act(async () => { await refreshTrialWindow(); });
  expect(header()).toBeNull();
  expect(occurrences(view, warning)).toBe(0);
});

it("keeps a single heading when the terminal is known and resume also refused the writer", async () => {
  const tab = projectionOf("codex", "was-refused");
  const view = await mountConversation(tab, id => ({
    tabId: id, activity: "stopped", hasHistory: true, draft, terminalOpen: true, reason: "trial_thread_active_writer",
  }));
  expect(view.element.querySelector(".trial-conversation__status [data-trial-terminal-note]")?.textContent).toBe(inUse);
  expect(occurrences(view, inUse)).toBe(1);
  expect(view.element.querySelector("textarea")?.value).toBe(draft);
});

it("preserves the draft on a writer conflict and sends it once on the next manual attempt", async () => {
  const tab = projectionOf("codex", "writer-conflict");
  const attempts: string[] = [];
  let saved = "";
  let blocked = true;
  const view = await mountConversation(tab, id => acpStatus(id, { draft: saved }), { extra: request => {
    if (request.name === "agent_wire_send") {
      const { text } = request.send as { text: string };
      attempts.push(text);
      if (blocked) {
        saved = text;
        throw new Error("trial_thread_active_writer");
      }
      saved = "";
      return { turnId: "later" };
    }
  } });
  act(() => editTrialDraft(tab.tabId, draft));
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(attempts).toEqual([draft]);
  expect(view.calls().filter(([name, args]) => name === "agent_wire_status" && args.request.action === "draft")
    .map(([, args]) => args.request.draft)).toEqual([draft]);
  expect(occurrences(view, inUse)).toBe(1);
  expect(view.element.querySelector(".trial-conversation__status [data-trial-terminal-note]")?.textContent).toBe(inUse);
  expect(view.element.querySelector("textarea")?.value).toBe(draft);
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.draft).toBe(draft);
  blocked = false;
  await act(async () => { await refreshTrialWindow(); });
  expect(attempts).toEqual([draft]);
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(attempts).toEqual([draft, draft]);
  expect(occurrences(view, inUse)).toBe(0);
  expect(view.element.querySelector("textarea")?.value).toBe("");
});

it("keeps the stopped tab's draft if a terminal already owns the thread on resume", async () => {
  const tab = projectionOf("codex", "resume-conflict");
  const view = await mountConversation(tab, id => ({ tabId: id, activity: "stopped", draft, hasHistory: true }), {
    extra: request => {
      if (request.name === "agent_wire_start") throw "trial_thread_active_writer";
    },
  });
  await act(async () => { await openTrialConversation(tab.place, tab.tabId); });
  expect(occurrences(view, inUse)).toBe(1);
  expect(view.element.querySelector(".trial-conversation__status [data-trial-terminal-note]")?.textContent).toBe(inUse);
  expect(view.element.querySelector("textarea")?.value).toBe(draft);
  expect(view.calls().some(([name]) => name === "agent_wire_send")).toBe(false);
});
