// @vitest-environment jsdom
// C3a step 6: the entries of Gemini and Grok, how a conversation of theirs is started and continued, what a failed start shows, and the
// names of the tabs (3a: new behaviour, 3b: what must stay). Names in it are made up; nothing real is started.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import {
  trialAgentUnavailableReason, trialStartEntries, trialTabName, type AgentWireBoot, type AgentWireTabProjection, type TrialAgent,
} from "../../src/lib/agentWireProduct";
import {
  openTrialConversation, refreshTrialWindow, selectTrialTab, submitTrialDraft, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import {
  acpStatus, agentSaid, bootOf, cleanup, mountConversation, native, projectionOf, user, type Mounted,
} from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
vi.mock("../../src/lib/appConfirmation", () => ({ confirm: vi.fn(async () => false) }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const NAMES = { codex: "Codex", gemini: "Gemini", grok: "Grok", claude: "Claude", "claude-codex": "claude-codex" } as const;
const text = (mounted: Mounted) => mounted.element.textContent ?? "";
const buttonOf = (mounted: Mounted, label: string) =>
  Array.from(mounted.element.querySelectorAll("button")).find(button => button.textContent === label);
const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

// ---- the entries ------------------------------------------------------------------------------------------------

const ALL_ON = bootOf();
const reasonOf = (boot: AgentWireBoot, agent: TrialAgent) => trialAgentUnavailableReason(boot, agent);
const OFF_GEMINI = "設定の「会話の表示で使うエージェント」で Gemini をオンにして、mycmux を起動し直すと使えます。";
const NO_PORT_GEMINI = "この版では Gemini の会話はまだ使えません。";
const TEST_MACHINE = "テスト機では本物の Gemini を使いません。";
const NO_AGY = "Gemini を使うためのプログラム (agy) が見つかりません。PC に入れてから、mycmux を起動し直してください。";
const NO_GROK = "Grok を使うためのプログラム (grok) が見つかりません。PC に入れてから、mycmux を起動し直してください。";

// 3a
it("C3a step 6 an entry that cannot start says why, one reason, in the order: switch off, not in this version, test machine, no CLI", () => {
  const all = { ...ALL_ON, agentCli: { gemini: false, grok: false }, blocksRealGemini: true };
  const gemini = (boot: AgentWireBoot) => reasonOf(boot, "gemini");
  expect(gemini({ ...all, agents: { gemini: false, grok: true, claude: false }, available: ["codex"] })).toBe(OFF_GEMINI);
  expect(gemini({ ...all, available: ["codex"] })).toBe(NO_PORT_GEMINI);
  expect(gemini(all)).toBe(TEST_MACHINE);
  expect(gemini({ ...all, blocksRealGemini: false })).toBe(NO_AGY);
  expect(gemini({ ...all, blocksRealGemini: false, agentCli: { gemini: true, grok: false } })).toBeUndefined();
  expect(reasonOf({ ...all, available: ["codex"] }, "grok")).toBe("この版では Grok の会話はまだ使えません。");
  // The test machine blocks Gemini only: Grok goes on to the CLI.
  expect(reasonOf(all, "grok")).toBe(NO_GROK);
  expect(reasonOf({ ...all, agentCli: { gemini: false, grok: true } }, "grok")).toBeUndefined();
  expect(reasonOf({ ...all, agents: { gemini: true, grok: false, claude: false } }, "grok"))
    .toBe("設定の「会話の表示で使うエージェント」で Grok をオンにして、mycmux を起動し直すと使えます。");
});

// 3a
it("C3a step 6 the entry list marks Gemini and Grok with their reason, and a Mac boot value (no CLI facts) leaves them open", () => {
  const entries = trialStartEntries({ ...ALL_ON, agentCli: { gemini: false, grok: true }, blocksRealGemini: false }, true);
  expect(entries[1]).toMatchObject({ agent: "gemini", disabled: true, reason: NO_AGY });
  expect(entries[2]).toMatchObject({ agent: "grok", disabled: false });
  expect(entries[2]!.reason).toBeUndefined();
  const mac = trialStartEntries(ALL_ON, true);
  expect(mac.map(entry => entry.disabled)).toEqual([false, false, false, true, true]);
  // A window that is not ready keeps every entry shut, with no reason of its own.
  const waiting = trialStartEntries(ALL_ON, false);
  expect(waiting.map(entry => entry.disabled)).toEqual([true, true, true, true, true]);
  expect(waiting[1]!.reason).toBeUndefined();
});

it("a tab with its own account offers no conversation view and says why, keeping an earlier reason", () => {
  const boot = bootOf({ agents: { gemini: true, grok: true, claude: false }, available: ["codex", "gemini", "grok"] });
  const entries = trialStartEntries(boot, true, true);
  expect(entries.map(entry => entry.disabled)).toEqual([true, true, true, true, true]);
  const only = "会話の表示は既定のアカウントだけで動きます。";
  expect(entries.slice(0, 3).map(entry => entry.reason)).toEqual([only, only, only]);
  expect(entries[3]!.reason).toBe("設定の「会話の表示で使うエージェント」で Claude をオンにして、mycmux を起動し直すと使えます。");
  expect(trialStartEntries(boot, true).map(entry => entry.disabled)).toEqual([false, false, false, true, true]);
});

// 3b
it("C3a step 6 the entries keep their order, an older boot value stays usable, and Claude is still not in this version", () => {
  const entries = trialStartEntries(ALL_ON, true);
  expect(entries.map(entry => entry.agent)).toEqual(["codex", "gemini", "grok", "claude", "claude-codex"]);
  expect(entries.map(entry => entry.label)).toEqual(NAMES_LABELS);
  // With its own switch on, Claude is still waiting for its port.
  const claude = trialStartEntries({ ...ALL_ON, agents: { gemini: true, grok: true, claude: true } }, true)[3];
  expect(claude).toMatchObject({ disabled: true, reason: "この版では Claude の会話はまだ使えません。" });
  // No new item in the boot value: every CLI is taken as there and the machine as usable.
  const older = { runningEnabled: true as const, generation: "boot", agents: { gemini: true, grok: true, claude: true }, available: ["codex", "gemini", "grok"] };
  expect(trialStartEntries(older, true).map(entry => entry.disabled)).toEqual([false, false, false, true, true]);
  expect(trialStartEntries({ runningEnabled: true, generation: "boot" }, true).map(entry => entry.disabled))
    .toEqual([false, true, true, true, true]);
  // Codex has no reason of its own, whatever the facts.
  expect(reasonOf({ ...ALL_ON, agentCli: { gemini: false, grok: false }, blocksRealGemini: true }, "codex")).toBeUndefined();
});
const NAMES_LABELS = ["Codex", "Gemini", "Grok", "Claude", "claude-codex"].map(name => `会話の表示で ${name} を始める`);

// ---- a wire that answers the way Rust does -----------------------------------------------------------------------

interface Wire {
  tabs: AgentWireTabProjection[];
  starts: Record<string, unknown>[];
  sends: Record<string, unknown>[];
}

/** A placement of `tabs`; `start` answers `agent_wire_start` (it may add a tab to the placement before it answers or throws). */
function wire(options: {
  tabs?: AgentWireTabProjection[]; boot?: AgentWireBoot;
  start?: (request: Record<string, unknown>, wire: Wire) => unknown;
  status?: (tab: string) => unknown; send?: (request: Record<string, unknown>) => unknown;
} = {}): Wire {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = options.boot ?? bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  const state: Wire = { tabs: [...(options.tabs ?? [])], starts: [], sends: [] };
  native.listen.mockImplementation((async () => () => {}) as never);
  native.invoke.mockImplementation((async (name: string, args: { request: Record<string, unknown> }) => {
    const request = args?.request ?? {};
    if (name === "agent_wire_status") {
      if (request.action === "placement") return { generation: "boot", revision: "1", tabs: state.tabs };
      if (request.action === "closedTab") return null;
      if (request.action === "draft") return undefined;
      if (request.action === "conversation") {
        return options.status?.(String(request.tab)) ?? { tabId: request.tab, activity: "stopped", draft: "", hasHistory: true, transcript: [] };
      }
    }
    if (name === "agent_wire_start") {
      state.starts.push(request);
      return options.start?.(request, state);
    }
    if (name === "agent_wire_send") {
      state.sends.push(request);
      return options.send ? options.send(request) : { turnId: "t" };
    }
    return undefined;
  }) as never);
  return state;
}

let panes = 0;
const freshPane = () => `pane-${++panes}`;
const place = (pane: string) => ({ workspaceId: "sample-workspace", paneId: pane });
const selectionOf = (pane: string) => useTrialConversationStore.getState().selection[JSON.stringify(["sample-workspace", pane])];
const ready = () => act(async () => { await refreshTrialWindow(); });
const startedBy = (state: Wire, index: number) => state.starts[index] as { operation: string; agent?: string; existingTab?: string };

// 3a
it.each(["gemini", "grok"] as const)("C3a step 6 starting a %s conversation hands its agent to the start", async agent => {
  const pane = freshPane();
  const state = wire({ start: (request, wire) => {
    const tab = { ...projectionOf(agent, "made-tab", String(request.operation)), place: place(pane) };
    wire.tabs.push(tab);
    return { tabId: tab.tabId };
  } });
  await ready();
  await act(async () => { await openTrialConversation(place(pane), undefined, agent); });
  expect(state.starts).toHaveLength(1);
  expect(startedBy(state, 0).agent).toBe(agent);
  expect(startedBy(state, 0).existingTab).toBeUndefined();
  expect(selectionOf(pane)).toBe("made-tab");
});

it("says in its place that a conversation is being started, until it is there or could not be", async () => {
  const pane = freshPane();
  const other = freshPane();
  const answers: { done: () => void; fail: (reason: string) => void }[] = [];
  wire({ start: (request, wire) => new Promise((resolve, reject) => answers.push({
    done: () => {
      wire.tabs.push({ ...projectionOf("grok", "made-tab", String(request.operation)), place: place(pane) });
      resolve({ tabId: "made-tab" });
    },
    fail: reject,
  })) });
  await ready();
  const starting = (id: string) => useTrialConversationStore.getState().starting[JSON.stringify([place(id).workspaceId, id])];
  let run!: Promise<void>;
  await act(async () => { run = openTrialConversation(place(pane), undefined, "grok"); });
  expect(starting(pane)).toBe("grok");
  expect(starting(other)).toBeUndefined();
  await act(async () => { answers[0]!.done(); await run; });
  expect(starting(pane)).toBeUndefined();
  await act(async () => { run = openTrialConversation(place(other)); });
  expect(starting(other)).toBe("codex");
  await act(async () => { answers[1]!.fail("trial_internal"); await run; });
  expect(starting(other)).toBeUndefined();
});

it("a stopped conversation says it is being started while it is continued", async () => {
  const tab = projectionOf("gemini");
  let answer!: (value: unknown) => void;
  const mounted = await mountConversation({ ...tab, activity: "stopped" }, () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true, transcript: [] }),
    { extra: request => request.name === "agent_wire_start" ? new Promise(resolve => { answer = resolve; }) : undefined });
  expect(mounted.element.textContent).toContain("停止中");
  await act(async () => { buttonOf(mounted, "会話を続ける")!.click(); });
  expect(mounted.element.textContent).toContain("Gemini の会話を始めています…");
  expect(mounted.element.textContent).not.toContain("停止中");
  await act(async () => { answer({ tabId: tab.tabId }); });
  expect(mounted.element.textContent).not.toContain("会話を始めています…");
  await mounted.unmount();
});

// 3b
it("C3a step 6 starting a Codex conversation is the request it always was, with no agent in it", async () => {
  const pane = freshPane();
  const state = wire({ start: (request, wire) => {
    wire.tabs.push({ ...projectionOf(undefined, "made-tab", String(request.operation)), place: place(pane) });
    return { tabId: "made-tab" };
  } });
  await ready();
  await act(async () => { await openTrialConversation(place(pane)); });
  await act(async () => { await openTrialConversation(place(pane), undefined, "codex"); });
  expect(state.starts).toHaveLength(2);
  for (const request of state.starts) expect(Object.keys(request)).not.toContain("agent");
});

// 3a
it.each(["gemini", "grok"] as const)("C3a step 6 'continue' of a stopped %s conversation names its agent", async agent => {
  const tab = projectionOf(agent);
  const mounted = await mountConversation({ ...tab, activity: "stopped" }, () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true, transcript: [] }),
    { extra: request => request.name === "agent_wire_start" ? { tabId: tab.tabId } : undefined });
  const go = buttonOf(mounted, "会話を続ける")!;
  expect(go.disabled).toBe(false);
  await act(async () => { go.click(); });
  const started = mounted.calls().filter(([name]) => name === "agent_wire_start");
  expect(started).toHaveLength(1);
  expect(started[0]![1].request).toMatchObject({ existingTab: tab.tabId, agent });
  await mounted.unmount();
});

// 3b
it("C3a step 6 'continue' of a stopped Codex conversation is the request it always was", async () => {
  const tab = projectionOf(undefined);
  const mounted = await mountConversation({ ...tab, activity: "stopped" }, () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true }),
    { extra: request => request.name === "agent_wire_start" ? { tabId: tab.tabId } : undefined });
  await act(async () => { buttonOf(mounted, "会話を続ける")!.click(); });
  const started = mounted.calls().filter(([name]) => name === "agent_wire_start");
  expect(started).toHaveLength(1);
  expect(started[0]![1].request).toMatchObject({ existingTab: tab.tabId });
  expect(Object.keys(started[0]![1].request)).not.toContain("agent");
  await mounted.unmount();
});

// ---- a conversation whose agent cannot be used on this boot -------------------------------------------------------

const SAVED = [user("前の質問"), agentSaid("前の答え")];

// 3a
it.each([
  ["the switch is off", bootOf({ agents: { gemini: false, grok: false, claude: false } }), "設定の「会話の表示で使うエージェント」で Gemini をオンにして、mycmux を起動し直すと使えます。"],
  ["the port is not in this version", bootOf({ available: ["codex"] }), NO_PORT_GEMINI],
  ["this is the test machine", bootOf({ blocksRealGemini: true }), TEST_MACHINE],
  ["the CLI is missing", bootOf({ agentCli: { gemini: false, grok: true } }), NO_AGY],
])("C3a step 6 a stopped Gemini conversation shows what was saved and cannot be continued when %s", async (_why, boot, reason) => {
  const tab = projectionOf("gemini");
  const mounted = await mountConversation({ ...tab, activity: "stopped" },
    () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true, transcript: SAVED }), { boot });
  expect(text(mounted)).toContain("前の質問");
  expect(buttonOf(mounted, "会話を続ける")?.disabled).toBe(true);
  expect(mounted.element.querySelector("[data-trial-unavailable]")?.textContent).toBe(reason);
  await act(async () => { buttonOf(mounted, "会話を続ける")!.click(); });
  expect(mounted.calls().some(([name]) => name === "agent_wire_start")).toBe(false);
  await mounted.unmount();
});

// 3b
it.each(["gemini", "grok", undefined] as const)("C3a step 6 a stopped %s conversation of a usable agent can be continued and says no reason", async agent => {
  const tab = projectionOf(agent);
  const mounted = await mountConversation({ ...tab, activity: "stopped" },
    () => ({ tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true, transcript: [] }));
  expect(buttonOf(mounted, "会話を続ける")?.disabled).toBe(false);
  expect(mounted.element.querySelector("[data-trial-unavailable]")).toBeNull();
  await mounted.unmount();
});

// ---- the operation of a start, and a start that failed ------------------------------------------------------------

/** A start that fails the way Rust does after it put the conversation in its table: the tab is there, the start threw. */
function failing(code: string, agent: TrialAgent, pane: string) {
  return (request: Record<string, unknown>, wire: Wire) => {
    const made = { ...projectionOf(agent, `made-${wire.tabs.length}`, String(request.operation)), place: place(pane) };
    wire.tabs.push(made);
    throw new Error(code);
  };
}

// 3a
it("C3a step 6 the operation of a start is kept per place and agent: a Grok that failed does not hold the Codex start of the same place", async () => {
  const pane = freshPane();
  const state = wire({ start: (request, wire) => {
    if (wire.starts.length === 1) return failing("trial_login_required_grok", "grok", pane)(request, wire);
    wire.tabs.push({ ...projectionOf(undefined, "codex-tab", String(request.operation)), place: place(pane) });
    return { tabId: "codex-tab" };
  } });
  await ready();
  await act(async () => { await openTrialConversation(place(pane), undefined, "grok"); });
  await act(async () => { await openTrialConversation(place(pane)); });
  expect(state.starts).toHaveLength(2);
  expect(startedBy(state, 0).operation).not.toBe(startedBy(state, 1).operation);
  expect(startedBy(state, 0).agent).toBe("grok");
  expect(Object.keys(state.starts[1]!)).not.toContain("agent");
});

// 3b
it("C3a step 6 the same agent in the same place tries again with the operation that failed, and a success takes it away", async () => {
  const pane = freshPane();
  let attempt = 0;
  const state = wire({ start: (request, wire) => {
    attempt += 1;
    if (attempt === 1) return failing("trial_connection_unconfirmed", "gemini", pane)(request, wire);
    return { tabId: wire.tabs[0]!.tabId };
  } });
  await ready();
  await act(async () => { await openTrialConversation(place(pane), undefined, "gemini"); });
  await act(async () => { await openTrialConversation(place(pane), undefined, "gemini"); });
  await act(async () => { await openTrialConversation(place(pane), undefined, "gemini"); });
  expect(startedBy(state, 1).operation).toBe(startedBy(state, 0).operation);
  expect(startedBy(state, 2).operation).not.toBe(startedBy(state, 0).operation);
});

// 3a
it.each([
  ["grok", "trial_login_required_grok", "端末で grok にログインしてから、もう一度始めてください。"],
  ["gemini", "trial_login_required_gemini", "端末で agy にログインしてから、もう一度始めてください。"],
  ["gemini", "trial_child_not_spawned", "Gemini を起動できませんでした。会話と書きかけの文は残っています。"],
] as const)("C3a step 6 a %s start that failed with %s says it in the tab it made, not for the whole window", async (agent, code, words) => {
  const pane = freshPane();
  const state = wire({ start: failing(code, agent, pane) });
  await ready();
  await act(async () => { await openTrialConversation(place(pane), undefined, agent); });
  const made = state.tabs[0]!;
  expect(selectionOf(pane)).toBe(made.tabId);
  expect(useTrialConversationStore.getState().entries[made.tabId]?.error).toBe(words);
  expect(useTrialConversationStore.getState().error).toBeUndefined();
  // The words reach the screen: the tab is the one the place shows.
  const element = document.createElement("div");
  document.body.appendChild(element);
  const root = createRoot(element);
  await act(async () => root.render(<TrialConversation tab={made} placement="pane" />));
  expect(element.querySelector("[role=alert]")?.textContent).toContain(words);
  expect(element.textContent).not.toContain("URL");
  await act(async () => root.unmount());
  element.remove();
});

// 3a
it("C3a step 6 a start that failed before it made a tab says it for the whole window", async () => {
  const pane = freshPane();
  wire({ start: () => { throw new Error("trial_login_required_grok"); } });
  await ready();
  await act(async () => { await openTrialConversation(place(pane), undefined, "grok"); });
  expect(useTrialConversationStore.getState().error).toBe("端末で grok にログインしてから、もう一度始めてください。");
  expect(selectionOf(pane)).toBeUndefined();
});

// 3b
it("C3a step 6 a start of the same place that made a tab for another operation does not take that tab's words", async () => {
  const pane = freshPane();
  const state = wire({ tabs: [{ ...projectionOf("grok", "old-tab", "another-operation"), place: place(pane) }],
    start: () => { throw new Error("trial_login_required_grok"); } });
  await ready();
  await act(async () => { await openTrialConversation(place(pane), undefined, "grok"); });
  expect(state.tabs).toHaveLength(1);
  expect(useTrialConversationStore.getState().entries["old-tab"]?.error).toBeUndefined();
  expect(useTrialConversationStore.getState().error).toBe("端末で grok にログインしてから、もう一度始めてください。");
});

it("uses a new allocation only on explicit new start after a cut before the thread was saved", async () => {
  const pane = freshPane();
  const state = wire({
    status: tabId => ({ tabId, activity: "stopped", draft: "keep this", reason: "trial_connection_unsaved", hasHistory: false }),
    start: (request, wire) => {
      if (wire.starts.length === 1) return failing("trial_connection_unconfirmed", "codex", pane)(request, wire);
      wire.tabs.push({ ...projectionOf("codex", "new-tab", String(request.operation)), place: place(pane) });
      return { tabId: "new-tab" };
    },
  });
  await ready();
  await act(async () => { await openTrialConversation(place(pane)); });
  const made = state.tabs[0]!.tabId;
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<TrialConversation tab={state.tabs[0]!} />));
  await act(async () => root.unmount());
  expect(useTrialConversationStore.getState().entries[made]?.recovery).toBe("trial_connection_unsaved");
  expect(state.starts).toHaveLength(1);
  await act(async () => { await openTrialConversation(place(pane)); });
  expect(startedBy(state, 1).operation).not.toBe(startedBy(state, 0).operation);
  expect(selectionOf(pane)).toBe("new-tab");
  expect(useTrialConversationStore.getState().entries[made]?.draft).toBe("keep this");
});

it("keeps a refused Codex start on the tab already allocated and clears it on a successful retry", async () => {
  const pane = freshPane();
  const state = wire({ start: (request, wire) => {
    if (wire.starts.length === 1) return failing("trial_login_required", "codex", pane)(request, wire);
    return { tabId: wire.tabs[0]!.tabId };
  } });
  await ready();
  await act(async () => { await openTrialConversation(place(pane)); });
  const made = state.tabs[0]!.tabId;
  expect(selectionOf(pane)).toBe(made);
  expect(useTrialConversationStore.getState().entries[made]?.error).toBe("Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。");
  expect(useTrialConversationStore.getState().error).toBeUndefined();
  await act(async () => { await openTrialConversation(place(pane)); });
  expect(startedBy(state, 1).operation).toBe(startedBy(state, 0).operation);
  expect(useTrialConversationStore.getState().entries[made]?.error).toBeUndefined();
});

// ---- the sign-in words of a send ----------------------------------------------------------------------------------

async function sendRefused(agent: TrialAgent | undefined, code: string) {
  const tab = projectionOf(agent);
  const mounted = await mountConversation(tab, () => acpStatus(tab.tabId, { draft: "続きを書いて" }),
    { extra: request => { if (request.name === "agent_wire_send") throw new Error(code); return undefined; } });
  await act(async () => { await submitTrialDraft(tab.tabId); });
  const error = useTrialConversationStore.getState().entries[tab.tabId]?.error;
  const sends = mounted.calls().filter(([name]) => name === "agent_wire_send").length;
  await mounted.unmount();
  return { error, sends };
}

// 3a
it.each([
  ["gemini", "端末で agy にログインしてから、もう一度始めてください。"],
  ["grok", "端末で grok にログインしてから、もう一度始めてください。"],
] as const)("C3a step 6 a send of a %s conversation that is not signed in says where to sign in, never a URL or a code", async (agent, words) => {
  // The send path returns the code with no agent's name in it.
  const result = await sendRefused(agent, "trial_login_required");
  expect(result.sends).toBe(1);
  expect(result.error).toBe(words);
});

// 3b
it("C3a step 6 a send of a Codex conversation that is not signed in keeps its own guidance", async () => {
  const result = await sendRefused(undefined, "trial_login_required");
  expect(result.error).toBe("Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。");
  expect(result.error).not.toContain("agy");
});

it("keeps a refused draft and its Codex sign-in guidance until the next send is accepted", async () => {
  const tab = projectionOf("codex");
  const signIn = "Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。";
  let attempt = 0;
  let accept!: () => void;
  const mounted = await mountConversation(tab, () => acpStatus(tab.tabId, { draft: "続きを書いて" }), {
    extra: request => {
      if (request.name !== "agent_wire_send") return;
      if (++attempt === 1) throw new Error("trial_login_required");
      return new Promise(resolve => { accept = () => resolve({ turnId: "accepted" }); });
    },
  });
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(text(mounted)).toContain(signIn);
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.draft).toBe("続きを書いて");
  let pending!: Promise<void>;
  await act(async () => { pending = submitTrialDraft(tab.tabId); });
  expect(text(mounted)).toContain(signIn);
  await act(async () => { accept(); await pending; });
  expect(attempt).toBe(2);
  expect(text(mounted)).not.toContain(signIn);
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.error).toBeUndefined();
});

// ---- the names of the tabs ----------------------------------------------------------------------------------------

const tabOf = (agent: TrialAgent | undefined, id: string) => projectionOf(agent, id);

// 3a
it("C3a step 6 a tab is named by its agent and counted among the tabs of that agent only", () => {
  const tabs = [tabOf("gemini", "g1"), tabOf(undefined, "c1"), tabOf("gemini", "g2"), tabOf("grok", "r1"), tabOf("codex", "c2")];
  expect(tabs.map(tab => trialTabName(tabs, tab))).toEqual(["Gemini 1", "Codex 1", "Gemini 2", "Grok", "Codex 2"]);
  expect(trialTabName([tabOf("grok", "r1")], tabOf("grok", "r1"))).toBe("Grok");
});

// 3b
it("C3a step 6 a place with only Codex tabs names them as it always did", () => {
  const one = [tabOf(undefined, "c1")];
  expect(trialTabName(one, one[0]!)).toBe("Codex");
  const two = [tabOf(undefined, "c1"), tabOf("codex", "c2")];
  expect(two.map(tab => trialTabName(two, tab))).toEqual(["Codex 1", "Codex 2"]);
});

// 3a
it("C3a step 6 the tab bar and the dashboard name their tabs and the close button by the agent", () => {
  const bar = read("src/components/workspace/PaneTabBar.tsx");
  expect(bar).toContain("trialTabName(trial.tabs, tab)");
  expect(bar).toContain("const kind = tab.agent ?? \"codex\";");
  expect(bar).toContain("`${trialAgentNames[kind]} のタブを閉じる`");
  expect(bar).not.toContain("aria-label=\"Codex のタブを閉じる\"");
  expect(bar).not.toMatch(/trial\.tabs\.length === 1 \? "Codex"/);
  const dashboard = read("src/components/dashboard/DashboardView.tsx");
  expect(dashboard).toContain("trialTabName(trial.tabs, tab)");
  expect(dashboard).not.toMatch(/trial\.tabs\.length === 1 \? "Codex"/);
});

// 3a
it("C3a step 6 the entry of Gemini and Grok starts through openTrialConversation with its agent, and the Codex entry keeps its handler", () => {
  const bar = read("src/components/workspace/PaneTabBar.tsx");
  expect(bar).toContain("openTrialConversation({ workspaceId, paneId: pane.id }, undefined, entry.agent)");
  expect(bar).toContain("run: entry.agent === \"codex\" ? onStartTrialConversation");
  expect(bar.split("trialStartEntries(agentWireTrialBoot(), trial.ready, ").length - 1).toBe(1);
  // The shown terminal tab's own account closes the entries; a conversation tab on top of it does not.
  expect(bar).toContain("!trialTab && activeTab?.agentAccountId !== undefined");
});

// ---- OFF stays as it was -------------------------------------------------------------------------------------------

// 3b
it("C3a step 6 an OFF boot has no Gemini or Grok entry open and no terminal note outside a conversation", () => {
  expect(trialStartEntries(undefined, true).map(entry => entry.disabled)).toEqual([false, true, true, true, true]);
  // The settings line of an OFF boot is the old one: the change is only in the data-trial-agent-settings field of an ON boot.
  const setting = read("src/components/settings/tabs/TrialConversationSetting.tsx");
  expect(setting).toContain("変更は次の起動時に反映します。対象は、会話の表示で始めた Codex の会話です。");
});

// 3b
it("C3a step 6 the terminal note lives only in the conversation view, which an OFF boot never mounts", () => {
  const others = ["src/components/workspace/PaneTabBar.tsx", "src/components/dashboard/DashboardView.tsx", "src/components/settings/tabs/TrialConversationSetting.tsx"];
  for (const path of others) expect(read(path), path).not.toContain("data-trial-terminal-note");
  expect(read("src/components/terminal/TrialConversation.tsx")).toContain("data-trial-terminal-note");
  expect(read("src/components/workspace/PaneTabBar.tsx")).toContain("trialUiEnabled");
});

// 3b
it("C3a step 6 selecting a tab of a place stays what it was", () => {
  selectTrialTab(place("select-pane"), "some-tab");
  expect(selectionOf("select-pane")).toBe("some-tab");
});
