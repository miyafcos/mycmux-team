// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { editTrialDraft, retainTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";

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
  useTrialConversationStore.setState({ tabs: [owner], ready: true, closed: null, selection: {},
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
    receive({ payload: { accountChanged: true } });
    expect(useTrialConversationStore.getState().entries).toEqual({});
  } else {
    receive({ payload: { accountDrafts: { operation, action: "release" } } });
    expect(useTrialConversationStore.getState().entries[owner.tabId]).toMatchObject({ draft: "saved+new", draftDirty: true });
    editTrialDraft(owner.tabId, "saved+retry");
    expect(useTrialConversationStore.getState().entries[owner.tabId]?.draft).toBe("saved+retry");
  }
  receive({ payload: { accountDrafts: { operation, action: "release" } } });
  await vi.advanceTimersByTimeAsync(0);
});
