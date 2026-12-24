// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  editTrialDraft, retainTrialWindow, TRIAL_DRAFT_SWITCH_RETRY_MS, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke: native.invoke, isTauri: () => false }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));

const owner = { tabId: "sample-stopped-tab", allocation: "sample-owner", activity: "stopped" as const,
  hasHistory: true, place: { workspaceId: "sample-workspace", paneId: "sample-place" } };
let receive: (event: { payload: object }) => void;
let disconnect: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "sample-boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-document";
  useTrialConversationStore.setState({ tabs: [owner], ready: true, closed: null, selection: {}, accountSwitch: undefined,
    entries: { [owner.tabId]: { draft: "saved" } } });
  native.listen.mockImplementation(async (event: string, handler: typeof receive) => {
    if (event === "mycmux://agent-wire-notice") receive = handler;
    return () => {};
  });
  disconnect = retainTrialWindow();
});

afterEach(() => {
  disconnect();
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  vi.clearAllTimers();
  vi.useRealTimers();
  native.invoke.mockReset();
  native.listen.mockReset();
});

it.each([true, false])("C2FR-002 acknowledges a peer switch only after checking the latest draft (saved=%s)", async saved => {
  const operation = "sample-peer-switch";
  const requests: string[] = [];
  let persisted = "saved";
  native.invoke.mockImplementation(async (_command, { request }) => {
    switch (request.action) {
    case "placement": return { generation: "sample-boot", revision: "sample-revision", tabs: [owner] };
    case "closedTab": return null;
    case "draft":
      requests.push("save");
      expect(request).toMatchObject({ tab: owner.tabId, draft: "saved+new" });
      if (!saved) throw new Error("trial_store_unavailable");
      persisted = request.draft;
      return;
    case "acknowledgeAccountDrafts":
      requests.push("acknowledge");
      expect(request).toMatchObject({ operation, saved, document: { proof: "sample-document" } });
      return;
    default: throw new Error("unexpected request");
    }
  });
  editTrialDraft(owner.tabId, "saved+new");
  await vi.advanceTimersByTimeAsync(12);
  expect(persisted).toBe("saved");
  receive({ payload: { accountDrafts: { operation, action: "flush" } } });
  editTrialDraft(owner.tabId, "must wait for the switch result");
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toEqual(["save", "acknowledge"]);
  expect(persisted).toBe(saved ? "saved+new" : "saved");
  if (saved) {
    receive({ payload: { accountChanged: { agent: "codex" } } });
    expect(useTrialConversationStore.getState().entries[owner.tabId]).toMatchObject({ draft: "saved+new", draftDirty: false });
  } else {
    receive({ payload: { accountDrafts: { operation, action: "release" } } });
    expect(useTrialConversationStore.getState().entries[owner.tabId]).toMatchObject({ draft: "saved+new", draftDirty: true });
    editTrialDraft(owner.tabId, "saved+retry");
    expect(useTrialConversationStore.getState().entries[owner.tabId]?.draft).toBe("saved+retry");
  }
  receive({ payload: { accountDrafts: { operation, action: "release" } } });
  await vi.advanceTimersByTimeAsync(0);
});

const claudeSwitching = "trial_account_switching_claude";

function twoAgents(codexTab: string) {
  const codex = { ...owner, tabId: codexTab, allocation: "sample-codex", agent: "codex" as const };
  const claude = { ...owner, tabId: "sample-claude-tab", allocation: "sample-claude", agent: "claude" as const,
    place: { workspaceId: "sample-workspace", paneId: "sample-other-place" } };
  const key = JSON.stringify([codex.place.workspaceId, codex.place.paneId]);
  const otherKey = JSON.stringify([claude.place.workspaceId, claude.place.paneId]);
  useTrialConversationStore.setState({ tabs: [codex, claude], selection: { [key]: codex.tabId, [otherKey]: claude.tabId },
    entries: { [codex.tabId]: { draft: "saved" }, [claude.tabId]: { draft: "claude draft", questionDrafts: {} } } });
  return { codex, claude, key, otherKey };
}

it("C3g keeps another agent's conversations when one agent's account changes (review F-01)", async () => {
  const { codex, claude, key, otherKey } = twoAgents("sample-codex-tab-changed");
  const saves: string[] = [];
  let switching = true;
  native.invoke.mockImplementation(async (_command, { request }) => {
    switch (request.action) {
    case "placement": return { generation: "sample-boot", revision: "sample-revision", tabs: [codex, claude] };
    case "closedTab": return null;
    case "draft":
      if (switching) throw new Error(claudeSwitching);
      saves.push(request.draft);
      return;
    default: throw new Error("unexpected request " + request.action);
    }
  });
  // Claude's switch has no Claude draft to save, so the Codex draft is typed and refused with the switch's words.
  editTrialDraft(codex.tabId, "held back");
  await vi.advanceTimersByTimeAsync(400);
  expect(useTrialConversationStore.getState().entries[codex.tabId]).toMatchObject({
    draft: "held back", draftDirty: true, error: "Claude のアカウントを切り替えています。終わるまで待ってください。" });
  switching = false;
  receive({ payload: { accountChanged: { agent: "claude" } } });
  let now = useTrialConversationStore.getState();
  const retained = { [key]: codex.tabId, [otherKey]: claude.tabId };
  expect(now.selection).toEqual(retained);
  expect(now.entries[codex.tabId]).toMatchObject({ draft: "held back", draftDirty: true });
  expect(now.entries[claude.tabId]).toMatchObject({ draft: "claude draft", stopped: true });
  expect(now.tabs.map(tab => tab.tabId)).toEqual([codex.tabId, claude.tabId]);
  await vi.advanceTimersByTimeAsync(400);
  expect(saves).toEqual(["held back"]);
  now = useTrialConversationStore.getState();
  expect(now.entries[codex.tabId]).toMatchObject({ draft: "held back", draftDirty: false });
  expect(now.entries[codex.tabId]?.error).toBeUndefined();
  expect(now.selection).toEqual(retained);
  // Switching Codex also keeps the saved draft and both selections.
  receive({ payload: { accountChanged: { agent: "codex" } } });
  now = useTrialConversationStore.getState();
  expect(now.entries[codex.tabId]).toMatchObject({ draft: "held back", stopped: true });
  expect(now.selection).toEqual(retained);
});

it("C3g tries a draft again when another agent's switch ends without a notice (review F-01)", async () => {
  const { codex } = twoAgents("sample-codex-tab-unchanged");
  const saves: string[] = [];
  let refusals = 2;
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action !== "draft") throw new Error("unexpected request " + request.action);
    if (refusals > 0) { refusals -= 1; throw new Error(claudeSwitching); }
    saves.push(request.draft);
  });
  editTrialDraft(codex.tabId, "typed during the switch");
  await vi.advanceTimersByTimeAsync(400);
  expect(saves).toEqual([]);
  await vi.advanceTimersByTimeAsync(TRIAL_DRAFT_SWITCH_RETRY_MS);
  expect(saves).toEqual([]);
  expect(useTrialConversationStore.getState().entries[codex.tabId]?.error).toBe(
    "Claude のアカウントを切り替えています。終わるまで待ってください。");
  await vi.advanceTimersByTimeAsync(TRIAL_DRAFT_SWITCH_RETRY_MS);
  expect(saves).toEqual(["typed during the switch"]);
  expect(useTrialConversationStore.getState().entries[codex.tabId]).toMatchObject({ draftDirty: false });
  expect(useTrialConversationStore.getState().entries[codex.tabId]?.error).toBeUndefined();
  await vi.advanceTimersByTimeAsync(TRIAL_DRAFT_SWITCH_RETRY_MS * 3);
  expect(saves).toEqual(["typed during the switch"]);
});

it("C3g does not try a draft again for a refusal other than a switch", async () => {
  const { codex } = twoAgents("sample-codex-tab-other-refusal");
  let calls = 0;
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action !== "draft") throw new Error("unexpected request " + request.action);
    calls += 1;
    throw new Error("trial_store_unavailable");
  });
  editTrialDraft(codex.tabId, "refused for good");
  await vi.advanceTimersByTimeAsync(400 + TRIAL_DRAFT_SWITCH_RETRY_MS * 3);
  expect(calls).toBe(1);
  expect(useTrialConversationStore.getState().entries[codex.tabId]).toMatchObject({ draftDirty: true });
});

it("C3g tries a draft again when it was refused while its conversation was being sent (review F-05)", async () => {
  const { codex } = twoAgents("sample-codex-tab-sending");
  const saves: string[] = [];
  let sending = true;
  native.invoke.mockImplementation(async (_command, { request }) => {
    if (request.action !== "draft") throw new Error("unexpected request " + request.action);
    if (sending) throw new Error("trial_conversation_sending");
    saves.push(request.draft);
  });
  editTrialDraft(codex.tabId, "typed while sending");
  await vi.advanceTimersByTimeAsync(400);
  expect(useTrialConversationStore.getState().entries[codex.tabId]?.error).toBe("送信の途中のため、書きかけの文の保存を待っています。");
  sending = false;
  await vi.advanceTimersByTimeAsync(TRIAL_DRAFT_SWITCH_RETRY_MS);
  expect(saves).toEqual(["typed while sending"]);
  expect(useTrialConversationStore.getState().entries[codex.tabId]?.error).toBeUndefined();
});
