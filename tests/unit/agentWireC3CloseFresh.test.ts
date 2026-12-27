// @vitest-environment jsdom
// C3 R0: a confirm refused because the placement revision moved (a terminal tab was renamed, a
// `cd` changed its cwd, an agent was detected) is prepared again, but only when the fresh plan
// would stop exactly what the person agreed to.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cancelPreparedTrialClose, cancelTrialClose, confirmFreshTrialClose, prepareTrialClose, type AgentWireTab, type TrialCloseResult,
} from "../../src/lib/agentWireProduct";

import { closePaneOperation } from "../../src/lib/paneCloseOperation";
import * as confirmation from "../../src/lib/paneCloseConfirmation";
import * as dialogs from "../../src/lib/appConfirmation";
import * as ipc from "../../src/lib/ipc";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { getClosedPaneCount } from "../../src/stores/closedPaneStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { fixture } from "./fixtures/paneClose";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
const drafts = vi.hoisted(() => ({ events: [] as string[] }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<object>(), invoke: native.invoke, isTauri: () => false }));
vi.mock("../../src/stores/trialConversationStore", () => ({
  holdTrialDraftsForClose: async (tabs: string[]) => {
    drafts.events.push("hold " + tabs.join(","));
    return () => drafts.events.push("release " + tabs.join(","));
  },
}));

const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const scope = { kind: "window" } as const;
type Trial = { tabId: string; allocation: string; place: typeof place };
// Operation names are unique across tests: the product keeps draft holds per operation, so a plan
// one test leaves behind must not answer for another test's plan.
let run = 0;

/** A stand-in for Rust's close coordinator, in the order ipc.rs and close.rs check things:
 * one plan at a time; `is_for` (operation and revision) first; then the rows, the conversations'
 * allocations and the terminal generations. */
function rust() {
  run += 1;
  const state = {
    revision: 1,
    generation: "boot",
    rows: ["a", "b"].map(id => ({ id, sessionId: "session-" + id, place, kind: "terminal", declared: false })) as AgentWireTab[],
    epochs: new Map([["session-a", "7"], ["session-b", "7"]]),
    trials: [] as Trial[],
    close: null as null | { operation: string; revision: number; plan: TrialCloseResult; phase: TrialCloseResult["phase"] },
    count: 0,
    stopped: [] as string[],
    events: [] as string[],
    cancelRefusal: null as string | null,
    /** How Rust answers an accepted confirm: done at once, or still stopping. */
    acceptAs: "complete" as "complete" | "running",
    /** Drop an accepted plan, as `invalidate` does when the window reloads (mod.rs). */
    dropAfterAccept: false,
    beforePrepare: () => {},
    afterPrepare: () => {},
  };
  const receipt = (close: NonNullable<typeof state.close>): TrialCloseResult => ({ ...close.plan, phase: close.phase });
  native.invoke.mockImplementation(async (command: string, args: { request: Record<string, unknown> }) => {
    const request = args.request as { action: string; operation?: string; tabs?: AgentWireTab[]; placement?: { revision: string } };
    if (command === "agent_wire_status") {
      return { generation: state.generation, revision: String(state.revision), tabs: state.trials.map(trial => ({ ...trial, activity: "ready", hasHistory: true })) };
    }
    state.events.push(request.action);
    if (request.action === "prepare") {
      state.beforePrepare();
      if (state.close) throw new Error("trial_close_busy");
      if (request.placement!.revision !== String(state.revision)) throw new Error("trial_close_targets_changed");
      const operation = `run-${run}-plan-${++state.count}`;
      const plan: TrialCloseResult = {
        operation, phase: "confirm", trialTabs: state.trials.map(trial => trial.tabId),
        targets: (request.tabs ?? []).map(tab => ({ tab, epoch: state.epochs.get(tab.sessionId) ?? null, result: "untouched", error: null })),
        trialTargets: state.trials.map(trial => ({ ...trial, result: "untouched", error: null })),
      };
      state.close = { operation, revision: state.revision, plan, phase: "confirm" };
      state.afterPrepare();
      return receipt(state.close);
    }
    const close = state.close;
    if (!close || close.operation !== request.operation) throw new Error("trial_close_changed");
    if (request.action === "observe") return receipt(close);
    if (request.action === "confirm") {
      if (close.revision !== state.revision) throw new Error("trial_close_changed");
      const rows = (tabs: AgentWireTab[]) => JSON.stringify(tabs.map(tab => [tab.id, tab.sessionId, tab.place, tab.kind, tab.declared]).sort());
      if (rows(request.tabs ?? []) !== rows(close.plan.targets.map(target => target.tab))) throw new Error("trial_close_targets_changed");
      if (close.plan.trialTargets.some(target => !state.trials.some(trial => trial.tabId === target.tabId && trial.allocation === target.allocation))) {
        throw new Error("trial_close_targets_changed");
      }
      if (close.plan.targets.some(target => (state.epochs.get(target.tab.sessionId) ?? null) !== target.epoch)) throw new Error("terminal_generation_changed");
      if (state.acceptAs === "running") {
        close.phase = "running";
        if (state.dropAfterAccept) state.close = null;
        return receipt(close);
      }
      close.phase = "complete";
      state.stopped.push(...close.plan.targets.map(target => target.tab.sessionId + "@" + target.epoch));
      return { ...receipt(close), targets: close.plan.targets.map(target => ({ ...target, result: "stopped" })) };
    }
    if (request.action === "cancel") {
      if (state.cancelRefusal) throw new Error(state.cancelRefusal);
      // close.rs: a plan may be cancelled before its confirm, after a partial stop, or once complete.
      if (close.phase === "running" || close.phase === "waiting") throw new Error("trial_close_busy");
      state.close = null;
      return receipt(close);
    }
    return receipt(close);
  });
  return state;
}

beforeEach(() => {
  native.invoke.mockReset();
  drafts.events = [];
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
});
afterEach(() => { vi.useRealTimers(); });

// Opening a sibling publishes a new placement between the placement read and
// the launcher's prepare. Exercise the real close path up to the native calls.
function launcherClose(panes = 1, tabsPerPane = 2) {
  const state = rust();
  const workspace = fixture(panes, tabsPerPane);
  const pane = workspace.panes[0];
  const [launcher, terminal] = pane.tabs;
  launcher.type = "launcher";
  pane.activeTabId = terminal.id;
  pane.sessionId = terminal.sessionId;
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  const target = { kind: "tab", workspaceId: workspace.id, paneId: pane.id, tabId: launcher.id } as const;
  const close = () => closePaneOperation(target, "ui", { launcherSessionId: "pty-0-0" });
  const tabs = () => useWorkspaceListStore.getState().workspaces[0].panes[0].tabs;
  const publish = () => { state.revision++; state.beforePrepare = () => {}; };
  state.beforePrepare = publish;
  return { state, pane, launcher, terminal, close, tabs, target, publish };
}

it.each([true, false])("removes both launched pickers immediately without a placement request (trial=%s)", async enabled => {
  const { state, launcher, terminal, close, tabs, target } = launcherClose(1, 3);
  if (!enabled) delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  const second = tabs()[2];
  second.type = "launcher";
  state.beforePrepare = () => { state.revision++; };
  const history = getClosedPaneCount();
  useUiStore.setState({ activePaneId: launcher.sessionId });
  const firstClose = close();
  const secondClose = closePaneOperation({ ...target, tabId: second.id }, "ui", { launcherSessionId: second.sessionId });
  const immediate = tabs().map(tab => tab.id);
  const results = await Promise.all([firstClose, secondClose]);
  expect(immediate).toEqual([terminal.id]);
  expect(results.map(result => result.closedTabIds)).toEqual([[launcher.id], [second.id]]);
  expect(useUiStore.getState().activePaneId).toBe(terminal.sessionId);
  expect(getClosedPaneCount()).toBe(history);
  expect(native.invoke.mock.calls.map(([cmd]) => cmd)).not.toContain("agent_wire_status");
  expect(native.invoke.mock.calls.map(([cmd]) => cmd)).not.toContain("agent_wire_close");
  expect(state.stopped).toEqual([]);
});

it.each(["other", "same", "only sibling"] as const)("respects a pending manual confirmation for %s", async which => {
  const { state, close, tabs, target, launcher, terminal } = launcherClose(2, which === "other" ? 3 : 2);
  const manual = which === "same" ? launcher : tabs().at(-1)!;
  state.beforePrepare = () => {};
  let decide!: (answer: boolean) => void;
  const answer = new Promise<boolean>(resolve => { decide = resolve; });
  const confirm = vi.spyOn(confirmation, "confirmPaneClose").mockReturnValueOnce(answer);
  const pending = closePaneOperation({ ...target, tabId: manual.id }, "ui");
  try {
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    const calls = native.invoke.mock.calls.length;
    const result = await close();
    expect(result.status).toBe(which === "other" ? "closed" : "refused");
    expect(tabs()).toEqual(which === "other" ? [terminal, manual] : [launcher, terminal]);
    expect(native.invoke.mock.calls).toHaveLength(calls);
    expect(confirm).toHaveBeenCalledOnce();
  } finally {
    decide(false);
    await expect(pending).resolves.toMatchObject({ status: "cancelled" });
    confirm.mockRestore();
  }
  expect(state.stopped).toEqual([]);
});

it.each(["different tab kind", "different session", "last in pane", "declared", "dirty", "image", "mention", "pending", "queued"] as const)(
  "preserves the launcher and its pane on automatic cleanup: %s", async reason => {
    const { pane, launcher, close, tabs } = launcherClose(2);
    const original = useComposerStore.getState();
    const session = launcher.sessionId;
    if (reason === "different tab kind") launcher.type = "terminal";
    if (reason === "different session") launcher.sessionId = "replacement";
    if (reason === "last in pane") pane.tabs = [launcher];
    if (reason === "declared") launcher.lifecycle = "declared";
    if (reason === "dirty") launcher.isDirty = true;
    if (reason === "image") original.setDashboardImages(session, [new File(["image"], "keep.png")]);
    if (reason === "mention") original.addMentionToken(session, { kind: "working-all", labelSnapshot: "keep" });
    if (reason === "pending") original.setPendingSend(session, Symbol(), true);
    if (reason === "queued") original.beginPaneSend(session, "keep");
    const before = useComposerStore.getState();
    try {
      expect((await close()).status).toBe("refused");
      expect(tabs()[0]).toBe(launcher);
      expect(useComposerStore.getState()).toBe(before);
      expect(native.invoke).not.toHaveBeenCalled();
    } finally {
      useComposerStore.setState(original, true);
    }
  });

it.each(["pane", "tabs", "cli"] as const)("never uses launcher cleanup for a %s request", async kind => {
  const { target, pane, launcher, tabs } = launcherClose(2);
  if (kind === "pane") pane.tabs = [launcher];
  const request = kind === "tabs" ? { kind, tabIds: [launcher.id] } as const
    : kind === "pane" ? { kind, workspaceId: target.workspaceId, paneId: target.paneId } as const : target;
  const result = await closePaneOperation(request, kind === "cli" ? "cli" : "ui",
    { launcherSessionId: launcher.sessionId, commitBulkLayout: vi.fn() });
  expect(result.status).toBe("refused");
  expect(tabs()[0]).toBe(launcher);
  expect(native.invoke).not.toHaveBeenCalled();
});

it.each(["same command", "trial", "another command", "new draft"])(
  "rechecks only unapproved changes when the monitor catches up during confirmation: %s", async change => {
    const state = rust();
    if (change !== "trial") delete window.__MYCMUX_AGENT_WIRE_BOOT__;
    const workspace = fixture(2, 2);
    const [first, second] = workspace.panes[0].tabs;
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
    const store = usePaneMetadataStore.getState();
    store.setMetadata(first.sessionId, { processIsShell: true });
    store.setMetadata(second.sessionId, { processIsShell: true });
    state.epochs.set(first.sessionId, "8");
    const backend = native.invoke.getMockImplementation()!;
    native.invoke.mockImplementation(async (command, args) => command === "get_pty_metadata_snapshot"
      ? { [first.sessionId]: { session_id: first.sessionId, session_epoch: 8, process_status: "working", observed_at: Date.now() } }
      : backend(command, args));
    const kill = vi.spyOn(ipc, "killSession").mockResolvedValue(undefined);
    const ask = vi.spyOn(dialogs, "confirm").mockResolvedValue(false).mockImplementationOnce(async () => {
      store.setMetadata(first.sessionId, { processIsShell: false });
      if (change === "another command") store.setMetadata(second.sessionId, { processIsShell: false });
      if (change === "new draft") useComposerStore.getState().setDraft(first.sessionId, "下書き");
      return true;
    });
    try {
      const target = { workspaceId: workspace.id, paneId: workspace.panes[0].id };
      const result = await closePaneOperation(change === "another command"
        ? { ...target, kind: "pane" } : { ...target, kind: "tab", tabId: first.id }, "ui");
      expect(ask.mock.calls[0][0]).toContain("稼働中");
      if (change === "another command" || change === "new draft") {
        expect(ask).toHaveBeenCalledTimes(2);
        expect(ask.mock.calls[1][0]).toContain(change === "another command" ? "稼働中のタブが 2 個" : "未送信の下書き");
        expect(result.status).toBe("cancelled");
        expect(kill).not.toHaveBeenCalled();
      } else {
        expect(ask).toHaveBeenCalledOnce();
        expect(result.closedTabIds).toEqual([first.id]);
        if (change === "trial") expect(state.stopped).toEqual([first.sessionId + "@8"]);
        else expect(kill).toHaveBeenCalledExactlyOnceWith(first.sessionId);
      }
    } finally {
      ask.mockRestore();
      kill.mockRestore();
      useComposerStore.getState().clearDraft(first.sessionId);
      usePaneMetadataStore.setState(store, true);
    }
  });

it("refuses a close when reply-box input appears while it asks", async () => {
  const { state, launcher, terminal, tabs, target } = launcherClose();
  state.beforePrepare = () => {};
  const confirm = vi.spyOn(confirmation, "confirmPaneClose").mockImplementationOnce(async () => {
    useComposerStore.getState().setDraft(terminal.sessionId, "typed while asking");
    return true;
  });
  try {
    await expect(closePaneOperation({ ...target, tabId: terminal.id }, "ui"))
      .resolves.toMatchObject({ status: "refused", reason: "busy" });
    expect(tabs()).toEqual([launcher, terminal]);
    expect(state.stopped).toEqual([]);
  } finally {
    confirm.mockRestore();
    useComposerStore.getState().setDraft(terminal.sessionId, "");
  }
});

it("still retries a manual launcher close after a new terminal is published", async () => {
  const { target, tabs, state, terminal } = launcherClose();
  const result = await closePaneOperation(target, "ui");
  if (result.error) throw result.error;
  expect(result).toMatchObject({ status: "closed", closedTabIds: ["t0-0"] });
  expect(tabs()).toEqual([terminal]);
  expect(state.events).toEqual(["prepare", "prepare", "observe", "confirm", "finalize"]);
  const calls = native.invoke.mock.calls.map(([, { request }]) => request);
  expect(calls.map(request => request.action).slice(0, 4)).toEqual(["placement", "prepare", "placement", "prepare"]);
  expect(calls.filter(request => request.action === "prepare").map(request =>
    [request.placement.revision, request.tabs.map((tab: AgentWireTab) => tab.id)]))
    .toEqual([["1", ["t0-0"]], ["2", ["t0-0"]]]);
});

it("also handles a newly published sibling during a manual single-tab close", async () => {
  const { launcher, target, tabs, terminal, state } = launcherClose();
  launcher.type = "terminal";
  state.epochs.set(launcher.sessionId, "8");
  const result = await closePaneOperation(target, "ui");
  if (result.error) throw result.error;
  expect(result.status).toBe("closed");
  expect(tabs()).toEqual([terminal]);
});

it.each(["changed", "generation", "last", "busy", "same revision", "changing revision"] as const)(
  "keeps the launcher when the manual prepare is unsafe to repeat: %s", async reason => {
    const { state, pane, launcher, tabs, target, publish } = launcherClose();
    state.beforePrepare = () => {
      if (reason === "busy") throw new Error("trial_close_busy");
      if (reason === "same revision") throw new Error("trial_close_targets_changed");
      if (reason === "changing revision") { state.revision++; return; }
      publish();
      if (reason === "changed") pane.tabs[0] = { ...launcher, type: "terminal" };
      if (reason === "generation") state.generation = "next-boot";
      if (reason === "last") pane.tabs = [launcher];
    };
    expect((await closePaneOperation(target, "ui")).status).not.toBe("closed");
    expect(state.events).toEqual(reason === "changing revision" ? ["prepare", "prepare"] : ["prepare"]);
    expect(tabs()[0].id).toBe(launcher.id);
    expect(state.stopped).toEqual([]);
  });

it.each([true, false])("leaves a launcher with unsent text alone (trial=%s)", async enabled => {
  const { close, launcher, tabs, state } = launcherClose();
  if (!enabled) delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  useComposerStore.getState().setDraft(launcher.sessionId, "keep me");
  try {
    expect((await close()).status).not.toBe("closed");
    expect(tabs()).toHaveLength(2);
    expect(state.events).toEqual([]);
  } finally {
    useComposerStore.getState().clearDraft(launcher.sessionId);
  }
});

it("closes the launcher without placement calls when the trial is disabled", async () => {
  const { close, terminal, tabs, state } = launcherClose();
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  expect((await close()).status).toBe("closed");
  expect(tabs()).toEqual([terminal]);
  expect(state.events).toEqual([]);
});

async function closeWith(state: ReturnType<typeof rust>, change: () => void) {
  const plan = await prepareTrialClose(scope, state.rows, false);
  change();
  let active = plan;
  const tabs = () => state.rows;
  const prepareAgain = () => prepareTrialClose(scope, state.rows, false);
  try {
    return { result: await confirmFreshTrialClose(plan, tabs, prepareAgain, fresh => { active = fresh; }), active: () => active };
  } catch (error) {
    await cancelTrialClose(active.operation).catch(() => {});
    throw error;
  }
}

it("C3 R0 prepares again once after a rename and confirms the fresh plan", async () => {
  const state = rust();
  const { result, active } = await closeWith(state, () => { state.revision += 1; });
  expect(result.phase).toBe("complete");
  expect(active().operation).toBe(`run-${run}-plan-2`);
  expect(state.events).toEqual(["prepare", "observe", "confirm", "cancel", "prepare", "observe", "confirm"]);
  expect(state.stopped).toEqual(["session-a@7", "session-b@7"]);
});

it("C3 R0 gives up after two fresh plans while the window keeps changing, and the caller can cancel the last", async () => {
  const state = rust();
  // Every fresh plan is outdated again before its confirm, as with a tab whose name keeps changing.
  state.afterPrepare = () => { if (state.count > 1) state.revision += 1; };
  const failure = closeWith(state, () => { state.revision += 1; });
  await expect(failure).rejects.toThrow("trial_close_changed");
  expect(state.count).toBe(3);
  expect(state.stopped).toEqual([]);
  expect(state.close).toBeNull();
});

it("C3 R0 does not prepare again for other refusals", async () => {
  const state = rust();
  await expect(closeWith(state, () => { state.epochs.set("session-a", "8"); })).rejects.toThrow("terminal_generation_changed");
  expect(state.events.filter(event => event === "prepare")).toHaveLength(1);
  expect(state.stopped).toEqual([]);
});

it.each([
  ["a terminal was recreated", (state: ReturnType<typeof rust>) => { state.epochs.set("session-a", "8"); }],
  ["a proposal tab was started", (state: ReturnType<typeof rust>) => {
    state.rows = state.rows.map(row => row.id === "b" ? { ...row, sessionId: "session-started", declared: false } : row);
    state.epochs.set("session-started", "1");
  }],
  ["a tab moved to another place", (state: ReturnType<typeof rust>) => {
    state.rows = state.rows.map(row => row.id === "b" ? { ...row, place: { ...place, paneId: "other-place" } } : row);
  }],
  ["a tab moved to another workspace", (state: ReturnType<typeof rust>) => {
    state.rows = state.rows.map(row => row.id === "b" ? { ...row, place: { ...place, workspaceId: "other-workspace" } } : row);
  }],
  ["a tab became a proposal with the same session", (state: ReturnType<typeof rust>) => {
    state.rows = state.rows.map(row => row.id === "b" ? { ...row, declared: true } : row);
  }],
  ["a tab's kind changed", (state: ReturnType<typeof rust>) => {
    state.rows = state.rows.map(row => row.id === "b" ? { ...row, kind: "sample-agent" } : row);
  }],
])("C3 R0 refuses without stopping when the placement moved and %s", async (_name, change) => {
  const state = rust();
  await expect(closeWith(state, () => { state.revision += 1; change(state); })).rejects.toThrow("trial_close_targets_changed");
  expect(state.events.filter(event => event === "confirm")).toHaveLength(1);
  expect(state.stopped).toEqual([]);
  expect(state.close).toBeNull();
});

it("C3 R0 refuses without stopping when a conversation's allocation changed with the placement", async () => {
  const state = rust();
  state.trials = [{ tabId: "conversation", allocation: "first", place }];
  await expect(closeWith(state, () => {
    state.revision += 1;
    state.trials = [{ tabId: "conversation", allocation: "second", place }];
  })).rejects.toThrow("trial_close_targets_changed");
  expect(state.stopped).toEqual([]);
  expect(state.close).toBeNull();
});

it("C3 R0 refuses without stopping when a conversation moved with the placement", async () => {
  const state = rust();
  state.trials = [{ tabId: "conversation", allocation: "first", place }];
  await expect(closeWith(state, () => {
    state.revision += 1;
    state.trials = [{ tabId: "conversation", allocation: "first", place: { ...place, paneId: "other-place" } }];
  })).rejects.toThrow("trial_close_targets_changed");
  expect(state.stopped).toEqual([]);
  expect(state.close).toBeNull();
});

it("C3 R0 does not prepare again when an accepted close is lost while it stops", async () => {
  // Only the refusal of the confirm request itself is retried; once Rust accepted the stop, a later
  // refusal while waiting must not start another plan.
  const state = rust();
  state.acceptAs = "running";
  state.dropAfterAccept = true;
  await expect(closeWith(state, () => {})).rejects.toThrow("trial_close_changed");
  // The refusal came from the wait's observe: only the caller's own cancel follows it.
  expect(state.events).toEqual(["prepare", "observe", "confirm", "observe", "cancel"]);
});

it("C3 R0 does not confirm a fresh plan that is already stopping", async () => {
  // Rust answers a prepare with the plan already in its slot when it matches (close.rs matches_retry):
  // a plan that is not waiting for a confirm belongs to someone else.
  const state = rust();
  state.afterPrepare = () => { if (state.count === 2) state.close!.phase = "running"; };
  await expect(closeWith(state, () => { state.revision += 1; })).rejects.toThrow("trial_close_busy");
  expect(state.events.filter(event => event === "confirm")).toHaveLength(1);
  expect(state.stopped).toEqual([]);
});

it("C3 R0 lets go of the drafts when Rust no longer holds the plan being cancelled", async () => {
  const state = rust();
  state.trials = [{ tabId: "conversation", allocation: "first", place }];
  const plan = await prepareTrialClose(scope, state.rows, false);
  expect(drafts.events).toEqual(["hold conversation"]);
  state.close = null;
  await expect(cancelTrialClose(plan.operation)).rejects.toThrow("trial_close_changed");
  expect(drafts.events).toEqual(["hold conversation", "release conversation"]);
});

it("C3 R0 keeps the refusal when it cannot tell when the person agreed", async () => {
  // A copy of the plan carries no preparation time; a fresh plan could then outlive the agreement.
  const state = rust();
  const plan = await prepareTrialClose(scope, state.rows, false);
  state.revision += 1;
  await expect(confirmFreshTrialClose({ ...plan }, () => state.rows, () => prepareTrialClose(scope, state.rows, false), () => {}))
    .rejects.toThrow("trial_close_changed");
  expect(state.events.filter(event => event === "prepare")).toHaveLength(1);
});

it("C3 R0 cancels the fresh plan through the caller's first plan", async () => {
  const state = rust();
  const plan = await prepareTrialClose(scope, state.rows, false);
  state.revision += 1;
  // The fresh plan is prepared, then its confirm fails for another reason.
  state.afterPrepare = () => { if (state.count === 2) state.epochs.set("session-a", "8"); };
  await expect(confirmFreshTrialClose(plan, () => state.rows, () => prepareTrialClose(scope, state.rows, false), () => {}))
    .rejects.toThrow("terminal_generation_changed");
  expect(state.close?.operation).toBe(`run-${run}-plan-2`);
  await cancelPreparedTrialClose(plan);
  expect(state.close).toBeNull();
  expect(state.stopped).toEqual([]);
});

it("C3 R0 holds the conversations' drafts across cancel and prepare", async () => {
  const state = rust();
  state.trials = [{ tabId: "conversation", allocation: "first", place }];
  const events: string[] = [];
  const original = state.beforePrepare;
  state.beforePrepare = () => { events.push(...drafts.events.splice(0), "prepare"); original(); };
  await closeWith(state, () => { state.revision += 1; });
  events.push(...drafts.events.splice(0));
  // Each plan holds the drafts before Rust prepares it. The bridge is taken before the first plan's
  // cancel releases its hold, and let go only after the fresh plan took its own, so the count of
  // holds never reaches zero; the fresh plan's hold stays for the caller's finalize or cancel.
  expect(events).toEqual([
    "hold conversation", "prepare", "hold conversation", "release conversation", "hold conversation", "prepare", "release conversation",
  ]);
  let held = 0;
  const counts = events.filter(event => event !== "prepare").map(event => (held += event.startsWith("hold") ? 1 : -1));
  expect(Math.min(...counts)).toBeGreaterThan(0);
});

it("C3 R0 does not prepare again when the cancel of the refused plan fails", async () => {
  const state = rust();
  state.cancelRefusal = "trial_lifecycle_busy";
  await expect(closeWith(state, () => { state.revision += 1; })).rejects.toThrow("trial_lifecycle_busy");
  expect(state.events.filter(event => event === "prepare")).toHaveLength(1);
  expect(state.stopped).toEqual([]);
});

it("C3 R0 does not prepare again after the confirmation lifetime", async () => {
  vi.useFakeTimers();
  const state = rust();
  await expect(closeWith(state, () => { state.revision += 1; vi.advanceTimersByTime(180_000); }))
    .rejects.toThrow("trial_close_confirmation_expired");
  expect(state.events.filter(event => event === "prepare")).toHaveLength(1);
  expect(state.close).toBeNull();
});
