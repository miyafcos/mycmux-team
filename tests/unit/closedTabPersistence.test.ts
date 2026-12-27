import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pane, PaneTab, Workspace } from "../../src/types";

/** Stands in for `closed_tabs.rs`: it outlives the reloaded page. */
const backend = vi.hoisted(() => ({
  check: vi.fn(),
  publish: undefined as undefined | ((event: { payload: { revision: number; entries: object[] } }) => void),
  entries: [] as Array<Record<string, unknown>>, revision: 0, failAdd: false, failTake: false, takes: 0, takenFirst: new Set<string>() }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<object>(),
  isTauri: () => true,
  invoke: async (command: string, args?: { entries?: object[]; ids?: string[] }) => {
    if (command === "check_layout_conversation") return backend.check(args);
    if (command === "closed_tabs_list") return { revision: backend.revision, entries: structuredClone(backend.entries) };
    if (command === "closed_tabs_add") {
      if (backend.failAdd) throw new Error("not saved");
      backend.entries.push(...structuredClone(args!.entries!) as Array<Record<string, unknown>>);
      backend.revision += 1;
      return [];
    }
    if (command === "closed_tabs_take") {
      backend.takes++;
      if (backend.failTake) throw new Error("not taken");
      // Another window was quicker for these.
      backend.entries = backend.entries.filter((entry) => !backend.takenFirst.has(entry.id as string));
      const taken = backend.entries.filter((entry) => args!.ids!.includes(entry.id as string));
      backend.entries = backend.entries.filter((entry) => !args!.ids!.includes(entry.id as string));
      backend.revision += 1;
      return taken;
    }
    if (command === "get_window_fragments") return [];
    return null;
  },
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<object>(),
  listen: async (name: string, callback: typeof backend.publish) => {
    if (name === "closed-tabs-changed") backend.publish = callback;
    return () => {};
  },
}));

/** A new page: every module starts empty, the backend keeps its list. */
async function start() {
  vi.resetModules();
  const [store, restore, lists] = await Promise.all([
    import("../../src/stores/closedPaneStore"),
    import("../../src/lib/closedTabRestore"),
    import("../../src/stores/workspaceListStore"),
  ]);
  return { ...store, ...restore, list: lists.useWorkspaceListStore };
}

function tab(id: string, overrides: Partial<PaneTab> = {}): PaneTab {
  return { id, sessionId: `pty-${id}`, agentId: "shell-starter", type: "terminal", ...overrides };
}
const tabs = [
  tab("first", { agentKind: "codex", agentSessionId: "talk-1", agentAccountId: "account-1" }),
  tab("second", { agentKind: "claude", agentSessionId: "talk-2" }),
  tab("third", { agentKind: "grok", agentSessionId: "talk-3" }),
];
const pane: Pane = { id: "closed-pane", agentId: "shell-starter", sessionId: "pty-first", activeTabId: "first", tabs };
const workspace: Workspace = {
  id: "w", name: "Home", gridTemplateId: "1x1", status: "running", createdAt: 1, splitColumns: [["kept"]],
  panes: [{ id: "kept", agentId: "shell-starter", sessionId: "pty-keep", activeTabId: "keep", tabs: [tab("keep")] }],
};

async function closeThree(): Promise<void> {
  const page = await start();
  for (const closing of tabs) page.pushClosedTab(pane, closing, { workspaceId: "w", workspaceName: "Home" });
  await vi.waitFor(() => expect(backend.entries).toHaveLength(3));
}

async function restarted() {
  const page = await start();
  page.list.setState({ workspaces: [structuredClone(workspace)], activeWorkspaceId: "w" });
  const restored = () => page.list.getState().workspaces[0].panes.flatMap((item) => item.tabs).filter((item) => item.id !== "keep");
  return { ...page, restored };
}

beforeEach(() => {
  backend.check.mockReset().mockReturnValue("ok");
  backend.entries = [];
  backend.publish = undefined;
  backend.revision = 0;
  backend.takenFirst.clear();
  backend.failAdd = false;
  backend.failTake = false;
  backend.takes = 0;
});

describe("closed tabs across a restart", () => {
  it("come back newest first with the same account and conversation, each once", async () => {
    await closeThree();
    const page = await restarted();

    await page.reopenLatestClosedTab();
    expect(page.restored().map((item) => item.id)).toEqual(["third"]);
    await page.reopenLatestClosedTab();
    await page.reopenLatestClosedTab();

    expect(page.restored().map((item) => item.id)).toEqual(["first", "second", "third"]);
    expect(page.restored()[0]).toMatchObject({ agentKind: "codex", agentSessionId: "talk-1", agentAccountId: "account-1" });
    expect(backend.entries).toEqual([]);
    await page.reopenLatestClosedTab();
    expect(page.restored()).toHaveLength(3);
  });

  const grok = { ...tabs[2], agentAccountId: "grok-A", agentSessionId: "11111111-1111-4111-8111-111111111111" };

  it.each([
    ["key", "not_found", "会話の記録が見つかりません"],
    ["sweep", "not_found", "会話の記録が見つかりません"],
    ["key", "account_missing", "登録したアカウントがありません"],
    ["sweep", "ambiguous", "会話の記録が複数あります"],
  ])("keeps the original Grok record after %s when the account check says %s", async (from, status, message) => {
    const first = await restarted();
    first.pushClosedTab(pane, grok, { workspaceId: "w" }, from === "key" ? { from } : { from: "sweep", batch: "batch" });
    await vi.waitFor(() => expect(backend.entries).toHaveLength(1));
    backend.check.mockReturnValue(status);
    const page = await restarted();
    const { useToastStore } = await import("../../src/stores/toastStore");
    if (from === "key") await page.reopenLatestClosedTab();
    else await page.restoreClosedBatch("batch");
    expect(backend.check).toHaveBeenCalledWith(expect.objectContaining({
      kind: "grok", accountId: "grok-A", conversationId: grok.agentSessionId,
      sessionId: "pty-third", tabId: "third", createdAt: 1, hasTurns: false,
    }));
    expect(page.restored()).toEqual([]);
    expect(page.getClosedPaneEntries()).toMatchObject([{ agentSessionId: grok.agentSessionId, agentAccountId: "grok-A" }]);
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain(message);
    await vi.waitFor(() => expect(backend.entries).toMatchObject([{ agentSessionId: grok.agentSessionId }]));
    backend.check.mockReturnValue("ok");
    await page.reopenLatestClosedTab();
    expect(page.restored()[0]).toMatchObject({
      agentAccountId: "grok-A", launchEnv: { MYCMUX_RESUME: "grok", MYCMUX_SESSION_ID: grok.agentSessionId },
    });
  });

  it("skips a missing Grok record on the shortcut and keeps it for a later retry", async () => {
    const first = await restarted();
    for (const closing of [tabs[0], tabs[1], grok]) {
      first.pushClosedTab(pane, closing, { workspaceId: "w" }, { from: "key" });
    }
    await first.closedPanesSaved();
    const saved = first.peekClosedPane()!;
    const page = await restarted();
    backend.check.mockReturnValue("not_found");

    await page.reopenLatestClosedTab();
    expect(page.restored()).toEqual([]);
    expect(backend.check).toHaveBeenCalledTimes(1);
    await page.reopenLatestClosedTab();
    expect(page.restored().map(item => item.id)).toEqual(["second"]);
    await page.reopenLatestClosedTab();
    expect(page.restored().map(item => item.id)).toEqual(["first", "second"]);
    await page.closedPanesSaved();
    expect(backend.entries).toMatchObject([{
      id: saved.id, closedAt: saved.closedAt, agentSessionId: grok.agentSessionId, agentAccountId: "grok-A",
    }]);

    backend.check.mockReturnValue("ok");
    await page.reopenLatestClosedTab();
    expect(page.restored().map(item => item.id)).toEqual(["first", "second", "third"]);
    expect(page.getClosedPaneEntries()).toEqual([]);
  });

  it.each([
    ["the shortcut", false], ["the shortcut", true], ["the list", false], ["the list", true],
  ])("leaves a setup screen opened during the check in front (%s, already open: %s)", async (from, already) => {
    const first = await restarted();
    first.pushClosedTab(pane, grok, { workspaceId: "w" }, { from: "key" });
    await first.closedPanesSaved();
    const { id } = first.peekClosedPane()!;
    const page = await restarted();
    const { useUiStore } = await import("../../src/stores/uiStore");
    const showSetup = (visible: boolean) => useUiStore.getState().setWorkspaceSetupVisible(visible);
    let answer!: (status: string) => void;
    backend.check.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    showSetup(already);
    const reopening: Promise<unknown> = from === "the list" ? page.reopenClosedEntry(id) : page.reopenLatestClosedTab();
    await vi.waitFor(() => expect(backend.check).toHaveBeenCalled());
    showSetup(true);
    answer("ok");
    await reopening;

    expect(page.restored().map((item) => item.id)).toEqual(["third"]);
    // The screen that was up when the tab was asked for gives way to the tab.
    expect(useUiStore.getState().workspaceSetupVisible).toBe(!already);
  });

  it("warns once for each missing Grok tab before opening an older tab", async () => {
    const page = await restarted();
    const other = tab("second", { agentKind: "grok", agentSessionId: "22222222-2222-4222-8222-222222222222" });
    for (const closing of [tabs[0], other, grok]) page.pushClosedTab(pane, closing, { workspaceId: "w" });
    const { useToastStore } = await import("../../src/stores/toastStore");
    backend.check.mockReturnValue("not_found");

    await page.reopenLatestClosedTab();
    expect(page.restored()).toEqual([]);
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain("会話の記録が見つからない");
    expect(page.getClosedPaneEntries().map(entry => entry.tabId)).toEqual(["first", "second", "third"]);
    await page.reopenLatestClosedTab();
    expect(page.restored()).toEqual([]);
    await page.reopenLatestClosedTab();
    expect(page.restored().map(item => item.id)).toEqual(["first"]);
    expect(page.getClosedPaneEntries().map(entry => entry.tabId)).toEqual(["second", "third"]);

    backend.check.mockReturnValue("ok");
    await page.reopenLatestClosedTab();
    expect(page.restored().map(item => item.id)).toEqual(["first", "third"]);
  });

  it("opens no other tab while the CLI of the one just closed is still ending", async () => {
    const page = await restarted();
    for (const closing of [tabs[0], grok]) page.pushClosedTab(pane, closing, { workspaceId: "w" }, { from: "key" });
    const { useToastStore } = await import("../../src/stores/toastStore");
    backend.check.mockReturnValue("running");
    await page.reopenLatestClosedTab();
    expect(page.restored()).toEqual([]);
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain("前のウィンドウの処理が続いています");

    backend.check.mockReturnValue("ok");
    await page.reopenLatestClosedTab();
    expect(page.restored().map(item => item.id)).toEqual(["third"]);
  });

  it.each([
    ["復元前の履歴", false],
    ["国語の動画を直して", true],
  ])("counts %s as a sent message: %s", async (label, sent) => {
    const page = await restarted();
    const turnMarks = [{ label, at: 1, lines_from_bottom: 0 }];
    page.pushClosedTab(pane, { ...grok, turnMarks }, { workspaceId: "w" }, { from: "key" });
    await page.reopenLatestClosedTab();
    expect(backend.check).toHaveBeenCalledWith(expect.objectContaining({ hasTurns: sent }));
  });

  it("starts fresh on the same account only for a verified unsent Grok conversation", async () => {
    const page = await restarted();
    page.pushClosedTab(pane, grok, { workspaceId: "w" }, { from: "sweep", batch: "batch" });
    backend.check.mockReturnValue("new_grok");
    await page.restoreClosedBatch("batch");
    const [fresh] = page.restored();
    expect(fresh.agentAccountId).toBe("grok-A");
    expect(fresh.agentSessionId).toBeUndefined();
    expect(fresh.launchEnv?.MYCMUX_RESUME).toBeUndefined();
    expect(fresh.launchEnv?.MYCMUX_LAUNCH_TARGET).toBe("grok");
    expect(fresh.launchEnv?.MYCMUX_SESSION_ID).toBeTruthy();
    expect(fresh.launchEnv?.MYCMUX_SESSION_ID).not.toBe(grok.agentSessionId);
    const { useToastStore } = await import("../../src/stores/toastStore");
    expect(useToastStore.getState().toasts.some(toast => toast.message.includes("続きから"))).toBe(false);
  });

  it("skip a broken record and keep the rest", async () => {
    await closeThree();
    backend.entries.push({ id: "broken", closedAt: Date.now() + 1000 }, { closedAt: 1 });
    const page = await restarted();

    await page.reopenLatestClosedTab();

    expect(page.restored().map((item) => item.id)).toEqual(["third"]);
  });

  it("skips a corrupt conversation kind before claiming the newest entry", async () => {
    await closeThree();
    backend.entries[2].agentKind = "unknown-cli";
    const page = await restarted();
    await page.reopenLatestClosedTab();
    expect(backend.takes).toBe(1);
    expect(page.restored().map(item => item.id)).toEqual(["second"]);
    expect(page.getClosedPaneEntries().map(entry => entry.tabId)).toEqual(["first"]);
  });

  it("drop an order that is not a number, which the tab band could not compare", async () => {
    await closeThree();
    backend.entries[0].order = "12";
    backend.entries[2].order = "not a number";
    const page = await restarted();

    await page.loadClosedPanes();

    expect(page.getClosedPaneEntries().map((entry) => entry.order)).toEqual(["12", undefined, undefined]);
  });

  it("go to the next record when another window took the newest", async () => {
    await closeThree();
    const page = await restarted();
    await page.loadClosedPanes();
    backend.takenFirst.add(backend.entries[2].id as string);

    await page.reopenLatestClosedTab();

    expect(page.restored().map((item) => item.id)).toEqual(["second"]);
  });
});

describe("the backend owns the right to reopen", () => {
  it("retries a failed write without another gesture and persists it before a forced restart", async () => {
    const page = await restarted();
    vi.useFakeTimers();
    try {
      backend.failAdd = true;
      page.pushClosedTab(pane, tabs[0], { workspaceId: "w" });
      await expect(page.closedPanesSaved()).rejects.toThrow("closed_tabs_unsent");
      await vi.advanceTimersByTimeAsync(3_100);
      expect(backend.entries).toEqual([]);
      backend.failAdd = false;
      await vi.advanceTimersByTimeAsync(26_900);
      expect(backend.entries).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
    const reload = await restarted();
    await reload.reopenLatestClosedTab();
    expect(reload.restored()[0]).toMatchObject({ agentAccountId: "account-1", agentSessionId: "talk-1" });
    expect(backend.entries).toEqual([]);
  });

  it("does not reintroduce an older record during a failed save, or hide a different account", async () => {
    const page = await restarted();
    page.pushClosedTab(pane, tabs[0]);
    page.pushClosedTab(pane, { ...tabs[0], id: "other-account", agentAccountId: "account-2" });
    await page.closedPanesSaved();
    backend.failAdd = true;
    page.pushClosedTab(pane, { ...tabs[0], id: "latest" });
    await expect(page.closedPanesSaved()).rejects.toThrow("closed_tabs_unsent");
    backend.publish!({ payload: { revision: backend.revision, entries: backend.entries } });
    expect(page.getClosedPaneEntries().map(entry => entry.tabId)).toEqual(["other-account", "latest"]);
    backend.failAdd = false;
    await page.closedPanesSaved();
  });

  it("keeps an unsent entry even when a retry from the list fails, then saves and opens once", async () => {
    const page = await restarted();
    backend.failAdd = true;
    page.pushClosedTab(pane, tabs[0], { workspaceId: "w" });
    const id = page.peekClosedPane()!.id;
    await expect(page.closedPanesSaved()).rejects.toThrow("closed_tabs_unsent");
    expect(await page.reopenClosedEntry(id)).toBe("unsent");
    expect(backend.takes).toBe(0);
    expect(page.peekClosedPane()?.id).toBe(id);
    expect(page.restored()).toEqual([]);
    backend.failAdd = false;
    expect(await page.reopenClosedEntry(id)).toBe("opened");
    expect(page.restored().map((item) => item.id)).toEqual(["first"]);
    expect(backend.entries).toEqual([]);
  });

  it("distinguishes a failed take from a claim won by a different window", async () => {
    await closeThree();
    const page = await restarted();
    await page.loadClosedPanes();
    const id = page.peekClosedPane()!.id;
    backend.failTake = true;
    expect(await page.reopenClosedEntry(id)).toBe("unavailable");
    expect(page.peekClosedPane()?.id).toBe(id);
    expect(backend.entries).toHaveLength(3);
    backend.failTake = false;
    backend.takenFirst.add(id);
    expect(await page.reopenClosedEntry(id)).toBe("taken");
    expect(page.getClosedPaneEntries()).toHaveLength(2);
    expect(page.restored()).toEqual([]);
  });

  it("isolates malformed restart settings before the list is rendered", async () => {
    await closeThree();
    for (const [index, restartEnv] of [
      { MYCMUX_LAUNCH_TARGET: 123 },
      { MYCMUX_LAUNCH_TARGET: "agy", MYCMUX_LAUNCH_MODEL: false },
      { MYCMUX_LAUNCH_TARGET: "codex", EXTRA: "ignored" },
      ["codex"],
    ].entries()) {
      backend.entries.push({ ...backend.entries[0], id: "bad-" + index, restartEnv });
    }
    const page = await restarted();
    await page.loadClosedPanes();
    const rows = page.getClosedPaneEntries();
    expect(rows.map((entry) => entry.tabId)).toEqual(["first", "second", "third"]);
    expect(await page.reopenClosedEntry(rows[1].id)).toBe("opened");
    expect(page.restored().map((item) => item.id)).toEqual(["second"]);
  });

  it("keeps shell mode but no command when the closed list is reloaded", async () => {
    const page = await start();
    const saved = tab("command", { cwd: "/work", commandArgv: ["echo", "one-shot"] });
    page.pushClosedTab({ ...pane, tabs: [saved], activeTabId: saved.id }, saved, { workspaceId: "w" });
    await page.closedPanesSaved();
    expect(backend.entries[0].restartEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "shell" });
    expect(JSON.stringify(backend.entries)).not.toContain("one-shot");

    const reload = await restarted();
    await reload.reopenLatestClosedTab();
    expect(reload.restored()[0]).toMatchObject({ cwd: "/work", launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" } });
    expect(reload.restored()[0].commandArgv).toBeUndefined();
  });

  it("keeps just the agy display mark across another restart", async () => {
    const page = await start();
    const saved = tab("saved-agy", { lastProcess: "agy" });
    page.pushClosedTab({ ...pane, tabs: [saved], activeTabId: saved.id }, saved, { workspaceId: "w" });
    await page.closedPanesSaved();
    const reload = await restarted();
    await reload.loadClosedPanes();
    expect(reload.peekClosedPane()).toMatchObject({ lastProcess: "agy", agentSessionId: null });
    expect(reload.peekClosedPane()?.restartEnv).toBeUndefined();
    await reload.reopenLatestClosedTab();
    expect(reload.restored()[0].lastProcess).toBe("agy");
  });

  it("keeps the agent without borrowing a conversation on reload", async () => {
    const page = await start();
    const known = tab("known", { agentKind: "codex" });
    page.pushClosedTab({ ...pane, tabs: [known], activeTabId: known.id }, known, { workspaceId: "w" });
    await page.closedPanesSaved();
    const reload = await restarted();
    await reload.loadClosedPanes();
    expect(reload.peekClosedPane()).toMatchObject({ agentKind: "codex", agentSessionId: null });
    await reload.reopenLatestClosedTab();
    expect(reload.restored()[0].launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "codex" });
  });
});
