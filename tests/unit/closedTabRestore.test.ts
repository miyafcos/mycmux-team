import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getClosedPaneEntries, noteCloseByKey, closeContext, pendingBatchCloses, popClosedPane, pushClosedTab, trackBatchClose,
  withCloseSource,
} from "../../src/stores/closedPaneStore";
import { reopenClosedEntry, reopenLatestClosedTab, restoreClosedBatch } from "../../src/lib/closedTabRestore";
import { selectTrialTab, selectedTrialPaneTab, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { beforePaneClose, beforeWindowClose } from "../../src/lib/paneCloseLifecycle";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useToastStore } from "../../src/stores/toastStore";
import { useUiStore } from "../../src/stores/uiStore";
import { applySweep, type SweepTab } from "../../src/components/layout/tabSweep";
import { resetLayoutQuitForTests, stopNewLayoutOperations } from "../../src/lib/layoutQuit";
import { useCliAccountStore } from "../../src/stores/cliAccountStore";
import type { CliAccountProfile } from "../../src/lib/ipc";
import type { Pane, PaneTab, Workspace } from "../../src/types";

const toasts = vi.hoisted(() => ({ messages: [] as string[] }));
vi.mock("../../src/stores/toastStore", () => ({
  TOAST_UNDO_DISMISS_MS: 20_000,
  useToastStore: { getState: () => ({ pushToast: (message: string) => { toasts.messages.push(message); return "toast"; }, dismissToast: () => {} }) },
}));

function tab(id: string, overrides: Partial<PaneTab> = {}): PaneTab {
  return { id, sessionId: `pty-${id}`, agentId: "shell-starter", type: "terminal", label: id, ...overrides };
}

function pane(id: string, tabs: PaneTab[]): Pane {
  return { id, agentId: tabs[0].agentId, sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs };
}

function workspace(id: string, panes: Pane[]): Workspace {
  return { id, name: `name of ${id}`, gridTemplateId: "1x1", status: "running", createdAt: 1, panes, splitColumns: panes.map((p) => [p.id]) };
}

const list = () => useWorkspaceListStore.getState();
const tabIds = (workspaceId: string, paneId: string) =>
  list().getWorkspace(workspaceId)!.panes.find((p) => p.id === paneId)!.tabs.map((t) => t.id);
const findTab = (id: string) => list().workspaces.flatMap((w) => w.panes.flatMap((p) => p.tabs)).find((t) => t.id === id);

/** Records and removes, the way a committed close does. */
function close(workspaceId: string, paneId: string, tabId: string, batch?: string): void {
  const owner = list().getWorkspace(workspaceId)!;
  const source = owner.panes.find((p) => p.id === paneId)!;
  pushClosedTab(source, source.tabs.find((t) => t.id === tabId)!, { workspaceId, workspaceName: owner.name },
    batch ? { from: "sweep", batch } : { from: "button" });
  useWorkspaceLayoutStore.getState().removeTabFromPane(workspaceId, paneId, tabId);
}

function install(...workspaces: Workspace[]): void {
  useWorkspaceListStore.setState({ workspaces, activeWorkspaceId: workspaces[0]?.id ?? null, lastActivePaneByWorkspace: {} });
}

beforeEach(() => {
  while (popClosedPane()) { /* empty the history */ }
  resetLayoutQuitForTests();
  toasts.messages.length = 0;
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  useCliAccountStore.setState({ profiles: [] });
  install();
});

describe("undo of one tab sweep", () => {
  const fifteen = Array.from({ length: 16 }, (_, index) => `t${index}`);

  it("puts 15 tabs back in their old order without bringing any to the front", async () => {
    install(workspace("w", [pane("p", fifteen.map((id) => tab(id, { agentKind: "codex", agentSessionId: `talk-${id}` })))]));
    for (const id of fifteen.slice(1)) close("w", "p", id, "sweep-1");

    await restoreClosedBatch("sweep-1");

    expect(tabIds("w", "p")).toEqual(fifteen);
    expect(list().getWorkspace("w")!.panes[0].activeTabId).toBe("t0");
    expect(findTab("t7")!.launchEnv).toMatchObject({ MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: "talk-t7" });
    expect(findTab("t7")!.sessionId).not.toBe("pty-t7");
    expect(toasts.messages).toEqual(["15件のタブを戻しました。開くと続きから始まります"]);
  });

  it("leaves alone a tab closed by hand after the sweep", async () => {
    install(workspace("w", [pane("p", [tab("a"), tab("b"), tab("c")])]));
    close("w", "p", "b", "sweep-1");
    close("w", "p", "c");

    await restoreClosedBatch("sweep-1");

    expect(tabIds("w", "p")).toEqual(["a", "b"]);
    expect(getClosedPaneEntries().map((entry) => entry.tabId)).toEqual(["c"]);
    expect(toasts.messages).toEqual(["1件のタブを戻しました"]);
  });

  it("makes the pane again in its workspace when the pane is gone", async () => {
    install(workspace("w", [pane("stays", [tab("a")]), pane("gone", [tab("b"), tab("c")])]));
    close("w", "gone", "b", "sweep-1");
    close("w", "gone", "c", "sweep-1");

    await restoreClosedBatch("sweep-1");

    expect(tabIds("w", "gone")).toEqual(["b", "c"]);
    expect(list().getWorkspace("w")!.panes.find((p) => p.id === "gone")!.activeTabId).toBe("b");
    expect(list().getWorkspace("w")!.splitColumns!.flat()).toEqual(["stays", "gone"]);
  });

  it("makes a new workspace when the workspace is gone, without switching to it", async () => {
    const other = workspace("other", [pane("o", [tab("z")])]);
    install(other, workspace("w", [pane("p", [tab("a"), tab("b")])]));
    close("w", "p", "a", "sweep-1");
    close("w", "p", "b", "sweep-1");
    useWorkspaceListStore.setState({ workspaces: [other], activeWorkspaceId: "other" });

    await restoreClosedBatch("sweep-1");

    expect(list().workspaces.map((w) => w.name)).toEqual(["name of other", "name of w"]);
    expect(list().workspaces[1].panes[0].tabs.map((t) => t.id)).toEqual(["a", "b"]);
    expect(list().activeWorkspaceId).toBe("other");
  });

  it("also brings back a close that finished after the time limit", async () => {
    install(workspace("w", [pane("p", [tab("a"), tab("b"), tab("c")])]));
    close("w", "p", "b", "sweep-1");
    let finish!: () => void;
    trackBatchClose("sweep-1", new Promise<void>((resolve) => { finish = resolve; }));

    const undo = restoreClosedBatch("sweep-1");
    await vi.waitFor(() => expect(toasts.messages).toHaveLength(1));
    expect(pendingBatchCloses("sweep-1")).not.toBeNull();
    close("w", "p", "c", "sweep-1");
    finish();
    await undo;

    expect(tabIds("w", "p")).toEqual(["a", "b", "c"]);
    expect(toasts.messages).toEqual(["1件のタブを戻しました", "1件のタブを戻しました"]);
  });

  it("counts a conversation that is already open as not restored", async () => {
    const talk = { agentKind: "claude" as const, agentSessionId: "talk" };
    install(workspace("w", [pane("p", [tab("a"), tab("b", talk), tab("c")])]));
    close("w", "p", "b", "sweep-1");
    close("w", "p", "c", "sweep-1");
    useWorkspaceLayoutStore.getState().addTabToPaneWithOptions("w", "p", { agentId: "shell-starter", ...talk });

    await restoreClosedBatch("sweep-1");

    expect(findTab("b")).toBeUndefined();
    expect(findTab("c")).toBeDefined();
    expect(toasts.messages).toEqual(["2件中1件を戻しました"]);
  });
});

describe("Ctrl+Shift+T", () => {
  it("puts the setup screen away, which would cover the tab once the dashboard closes", async () => {
    install(workspace("w", [pane("p", [tab("a"), tab("b")])]));
    close("w", "p", "b");
    useUiStore.setState({ workspaceSetupVisible: true });
    await reopenLatestClosedTab();
    expect(list().getWorkspace("w")!.panes[0].activeTabId).toBe("b");
    expect(useUiStore.getState().workspaceSetupVisible).toBe(false);
  });

  it("shows the tab that already has the conversation instead of opening a second one", async () => {
    const talk = { agentKind: "codex" as const, agentSessionId: "talk" };
    install(workspace("w", [pane("p", [tab("a"), tab("b", talk)])]), workspace("other", [pane("o", [tab("z")])]));
    close("w", "p", "b");
    useWorkspaceLayoutStore.getState().addTabToPaneWithOptions("other", "o", { agentId: "shell-starter", ...talk });
    useWorkspaceListStore.setState({ activeWorkspaceId: "w" });
    const before = list().workspaces.flatMap((w) => w.panes.flatMap((p) => p.tabs)).length;

    await reopenLatestClosedTab();

    expect(list().workspaces.flatMap((w) => w.panes.flatMap((p) => p.tabs))).toHaveLength(before);
    expect(list().activeWorkspaceId).toBe("other");
    expect(getClosedPaneEntries()).toEqual([]);
  });

  it("does not substitute a different account with the same service and conversation id", async () => {
    const talk = { agentKind: "codex" as const, agentSessionId: "same" };
    install(workspace("w", [pane("p", [tab("b", { ...talk, agentAccountId: "B" }), tab("a", { ...talk, agentAccountId: "A" })])]));
    close("w", "p", "a");
    expect(await reopenClosedEntry(getClosedPaneEntries()[0].id)).toBe("opened");
    expect(findTab("a")!.agentAccountId).toBe("A");
    expect(list().getWorkspace("w")!.panes[0].activeTabId).toBe("a");
  });

  it("keeps the entry if the conversation cannot be identified uniquely", async () => {
    const talk = { agentKind: "codex" as const, agentSessionId: "same" };
    install(workspace("w", [pane("p", [tab("a", talk), tab("b", talk), tab("c", talk)])]));
    close("w", "p", "c");
    const id = getClosedPaneEntries()[0].id;
    expect(await reopenClosedEntry(id)).toBe("identity");
    expect(getClosedPaneEntries().map((entry) => entry.id)).toEqual([id]);
    expect(tabIds("w", "p")).toEqual(["a", "b"]);
  });

  it("reveals the selected terminal even if a trial conversation covered it", async () => {
    const talk = { agentKind: "codex" as const, agentSessionId: "same" };
    install(workspace("w", [pane("p", [tab("a", talk), tab("b", talk)])]));
    close("w", "p", "b");
    const place = { workspaceId: "w", paneId: "p" };
    const before = useTrialConversationStore.getState();
    try {
      useTrialConversationStore.setState({ tabs: [{ tabId: "trial", place } as typeof before.tabs[number]] });
      selectTrialTab(place, "trial");
      expect(selectedTrialPaneTab(place)?.tabId).toBe("trial");
      expect(await reopenClosedEntry(getClosedPaneEntries()[0].id)).toBe("opened");
      expect(selectedTrialPaneTab(place)).toBeUndefined();
      expect(tabIds("w", "p")).toEqual(["a"]);
    } finally {
      useTrialConversationStore.setState(before);
    }
  });

  it("opens one tab per press, newest first, each in front", async () => {
    install(workspace("w", [pane("p", [tab("a"), tab("b"), tab("c")])]));
    close("w", "p", "b");
    close("w", "p", "c");

    await Promise.all([reopenLatestClosedTab(), reopenLatestClosedTab()]);

    expect(tabIds("w", "p")).toEqual(["a", "b", "c"]);
    expect(list().getWorkspace("w")!.panes[0].activeTabId).toBe("b");
  });

  it("keeps the entry and says so while nothing can be restored", async () => {
    install(workspace("w", [pane("p", [tab("a"), tab("b")])]));
    close("w", "p", "b");
    void stopNewLayoutOperations();

    await reopenLatestClosedTab();

    expect(toasts.messages).toEqual(["今は戻せません"]);
    expect(getClosedPaneEntries()).toHaveLength(1);
  });

  it("starts the same account again, but not another CLI's account", async () => {
    const claude = tab("a", { agentId: "claude-code", agentKind: "claude", agentSessionId: "one", agentAccountId: "account-1" });
    const changed = tab("b", {
      agentKind: "codex", agentSessionId: "two", agentAccountId: "account-2", launchEnv: { MYCMUX_LAUNCH_TARGET: "claude" },
    });
    install(workspace("w", [pane("p", [tab("keep"), claude, changed])]));
    close("w", "p", "a");
    close("w", "p", "b");

    await reopenLatestClosedTab();
    await reopenLatestClosedTab();

    expect(findTab("a")!.agentAccountId).toBe("account-1");
    expect(findTab("b")!.agentAccountId).toBeUndefined();
  });
});

describe("what a close records", () => {
  it.each(["claude-work", "unregistered-claude-work"])("checks the provider saved in %s before the account list arrives", async account => {
    const restored = useWorkspaceLayoutStore.getState().restorePanes("w", [{
      pane_id: "p", agent_id: "shell-starter", label: null, cwd: null, active_tab_id: "keep",
      tabs: ["keep", "changed", "removed"].map(id => ({
        tab_id: id, type: "terminal" as const, agent_id: "shell-starter", label: id,
        agent_account_id: id === "keep" ? null : account, launch_env: null,
        agent_kind: id === "keep" ? null : "claude" as const, agent_session_id: id === "keep" ? null : id,
      })),
    }], [[0]], "1x1").panes[0];
    const switched = restored.tabs.find(item => item.id === "changed")!;
    usePaneMetadataStore.setState({ metadata: {
      [switched.sessionId]: { agentKind: "codex", agentSessionId: "new-talk" },
    } });
    install(workspace("w", [restored]));
    close("w", restored.id, "changed");
    close("w", restored.id, "removed");
    expect(getClosedPaneEntries()[0].agentAccountId).toBeUndefined();
    expect(getClosedPaneEntries()[1].agentAccountId).toBe(account);
    await reopenLatestClosedTab();
    await reopenLatestClosedTab();
    expect(findTab("changed")).toMatchObject({ agentKind: "codex", agentSessionId: "new-talk" });
    expect(findTab("changed")!.agentAccountId).toBeUndefined();
    expect(findTab("removed")!.agentAccountId).toBe(account);
  });

  // Older ids without an identifiable provider still use the registrations when available.
  it.each([
    ["claude", undefined],
    ["codex", "account-1"],
    [undefined, "account-1"],
  ] as const)("passes on an account registered for %s to a Codex tab as %s", (provider, expected) => {
    useCliAccountStore.setState({ profiles: provider ? [{ id: "account-1", provider } as CliAccountProfile] : [] });
    const closing = tab("a", { agentKind: "codex", agentSessionId: "one", agentAccountId: "account-1" });
    install(workspace("w", [pane("p", [tab("keep"), closing])]));

    close("w", "p", "a");

    expect(getClosedPaneEntries()[0].agentAccountId).toBe(expected);
  });

  it("keeps the record when a torn-out window cannot ask a regular window for a workspace", async () => {
    install(workspace("w", [pane("p", [tab("a"), tab("b")])]));
    close("w", "p", "b");
    install(workspace("torn", [pane("t", [tab("z")])]));

    await reopenLatestClosedTab(undefined, { sameWorkspaces: true });

    expect(list().workspaces.map((w) => w.id)).toEqual(["torn"]);
    expect(findTab("b")).toBeUndefined();
    expect(getClosedPaneEntries().map((entry) => entry.tabId)).toEqual(["b"]);
  });

  it("records every tab of a closed pane, the shown one on top", () => {
    const closing = pane("p", [tab("shown"), tab("x"), tab("y"), tab("z")]);
    install(workspace("w", [closing, pane("stays", [tab("s")])]));

    beforePaneClose(closing, { from: "button" });

    expect(getClosedPaneEntries().map((entry) => entry.tabId)).toEqual(["x", "y", "z", "shown"]);
  });

  it("records every tab of a closed window, and only once the close is certain", () => {
    install(workspace("w", [pane("p", [tab("shown"), tab("x"), tab("y"), tab("z")])]));

    const record = beforeWindowClose(list().workspaces, "w", null);
    expect(getClosedPaneEntries()).toEqual([]);
    record();

    expect(getClosedPaneEntries().map((entry) => [entry.tabId, entry.from]))
      .toEqual([["z", "window"], ["y", "window"], ["x", "window"], ["shown", "window"]]);
  });

  it("keeps half of the older records when a window of many tabs closes", () => {
    const older = Array.from({ length: 60 }, (_, index) => tab(`old-${index}`));
    for (const closed of older) pushClosedTab(pane("o", older), closed);
    const many = (prefix: string) => Array.from({ length: 25 }, (_, index) => tab(`${prefix}-${index}`));
    install(workspace("a", [pane("pa", many("a"))]), workspace("b", [pane("pb", many("b"))]));

    beforeWindowClose(list().workspaces, "b", null)();

    const ids = getClosedPaneEntries().map((entry) => entry.tabId!);
    expect(ids).toHaveLength(60);
    expect(ids.filter((id) => id.startsWith("old-"))).toHaveLength(30);
    // The shown tabs of every workspace come first, the active workspace's on top.
    expect(ids.slice(-2)).toEqual(["a-0", "b-0"]);
  });

  it("tells a button, a key, a command and the sweep apart", async () => {
    expect(closeContext(["a"], "button")).toEqual({ from: "button" });
    expect(closeContext(["a"], "command")).toEqual({ from: "command" });
    noteCloseByKey();
    expect(closeContext(["a"], "button")).toEqual({ from: "key" });
    expect(closeContext(["a"], "command")).toEqual({ from: "command" });
    await Promise.resolve();
    expect(closeContext(["a"], "button")).toEqual({ from: "button" });
    await withCloseSource(["a"], { from: "key" }, async () => {
      expect(closeContext(["a"], "button")).toEqual({ from: "key" });
    });
    expect(closeContext(["a"], "button")).toEqual({ from: "button" });

    const target: SweepTab = {
      id: "dead", sessionId: "pty-dead", workspaceId: "w", workspaceName: "w", paneId: "p", category: "DEAD",
      lockReasons: [], unnamed: false, tail: [], processStatusReason: null, lastOutputAt: 0,
    };
    let seen: unknown;
    const result = await applySweep({ closeDeadTabIds: ["dead"] }, {
      scan: async () => ({ scannedAt: 0, tabs: [target], dead: [target], locked: [], candidates: [], unnamed: [] }),
      command: async () => { seen = closeContext(["dead"], "command"); return {}; },
    });
    expect(result.batch).toBeTruthy();
    expect(seen).toEqual({ from: "sweep", batch: result.batch });
  });
});
