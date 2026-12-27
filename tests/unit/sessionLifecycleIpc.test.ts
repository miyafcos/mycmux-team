import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSession, killSession, SessionClosedError, getCurrentSessionEpoch } from "../../src/lib/ipc";

const backend = vi.hoisted(() => ({ invoke: vi.fn(), nextContext: 0, syncTabs: vi.fn() }));
vi.mock("../../src/lib/seatTabs", () => ({ syncSeatTabsForGrok: backend.syncTabs }));
const invoke = backend.invoke;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, ...parameters: any[]) => {
    const args = parameters[0] ?? {};
    if (command === "get_session_attachment_contexts") return args.sessionIds.map((session_id: string) => ({
      backend_epoch: "fixture-backend", transfer_id: args.transferToken ?? null, transfer_token: args.transferToken ?? null,
      session_id, window_label: "main", window_incarnation: "fixture-window",
      attachment_epoch: ++backend.nextContext, nonce: String(backend.nextContext), existing_only: args.existingOnly,
    }));
    const result = await backend.invoke(command, ...parameters);
    return command === "create_session" || command === "tearout_attach" ? result ?? args.attachmentContext : result;
  },
  Channel: class { onmessage?: (frame: ArrayBuffer) => void; },
}));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const start = (id: string) => createSession(id, "shell", [], 80, 24, () => {});
const calls = () => vi.mocked(invoke).mock.calls.map(([command]) => command);

beforeEach(() => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
});

describe("session create/kill ordering", () => {
  it("waits for tab owners before Grok latest, but not for the conversation picker", async () => {
    const pending = deferred();
    backend.syncTabs.mockImplementationOnce(async () => { await pending.promise; return true; });
    const env = { MYCMUX_LAUNCH_TARGET: "grok-resume" };
    const opening = createSession("latest", "shell", [], 80, 24, () => {}, undefined, env);
    await vi.waitFor(() => expect(backend.syncTabs).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(calls()).toEqual([]);
    pending.resolve();
    await opening;
    expect(invoke).toHaveBeenCalledWith("create_session", expect.objectContaining({ grokTabsReady: true }));

    backend.syncTabs.mockResolvedValueOnce(false);
    await createSession("unreachable", "shell", [], 80, 24, () => {}, undefined, env, false,
      { backgroundOnly: true, reason: "background" });
    expect(invoke).toHaveBeenCalledWith("create_session", expect.objectContaining({ grokTabsReady: false, backgroundOnly: true }));

    await createSession("picker", "shell", [], 80, 24, () => {}, undefined, { ...env, MYCMUX_RESUME: "grok" });
    expect(backend.syncTabs).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls.at(-1)?.[1]).not.toHaveProperty("grokTabsReady");
  });

  it.each([
    { command: "grok", flag: "--continue", ready: true },
    { command: "C:\\tools\\Grok.cmd", flag: "-c", ready: false },
  ])("passes tab availability for a direct Grok $flag launch", async ({ command, flag, ready }) => {
    backend.syncTabs.mockResolvedValueOnce(ready);
    await createSession("direct", command, [flag], 80, 24, () => {});
    expect(invoke).toHaveBeenCalledWith("create_session", expect.objectContaining({ grokTabsReady: ready }));

    await createSession("prompt", command, ["--", flag], 80, 24, () => {});
    expect(invoke.mock.calls.at(-1)?.[1]).not.toHaveProperty("grokTabsReady");
  });

  it("dates an empty Grok restore only for the matching saved conversation and account", async () => {
    const { useWorkspaceListStore } = await import("../../src/stores/workspaceListStore");
    const { RESTORE_BOUNDARY_LABEL } = await import("../../src/components/terminal/terminalTurnMarkers");
    const previous = useWorkspaceListStore.getState().workspaces;
    const tab = {
      id: "grok-tab", sessionId: "pty-grok", type: "terminal" as const, agentId: "shell-starter",
      agentKind: "grok" as const, agentSessionId: "saved", agentAccountId: "grok-A",
    };
    const restore = async (id: string, account: string) => {
      await createSession(tab.sessionId, "shell", [], 80, 24, () => {}, undefined, {
        MYCMUX_RESUME: "grok", MYCMUX_SESSION_ID: id, MYCMUX_TAB_ID: tab.id, MYCMUX_LAUNCH_ACCOUNT: account,
      });
      return invoke.mock.calls.at(-1)?.[1];
    };
    const workspace = {
      id: "w", name: "Home", gridTemplateId: "1x1" as const, status: "running" as const, createdAt: 123,
      splitColumns: [["p"]], panes: [{ id: "p", sessionId: tab.sessionId, agentId: tab.agentId, activeTabId: tab.id, tabs: [tab] }],
    };
    try {
      useWorkspaceListStore.setState({ workspaces: [workspace] });
      expect(await restore("saved", "grok-A")).toMatchObject({ grokNoTurnsSince: 123 });
      expect(await restore("other", "grok-A")).not.toHaveProperty("grokNoTurnsSince");
      expect(await restore("saved", "grok-B")).not.toHaveProperty("grokNoTurnsSince");
      const replayed = { ...tab, turnMarks: [{ label: RESTORE_BOUNDARY_LABEL, at: 135, lines_from_bottom: 2 }] };
      useWorkspaceListStore.setState({ workspaces: [{ ...workspace, panes: [{ ...workspace.panes[0], tabs: [replayed] }] }] });
      expect(await restore("saved", "grok-A")).toMatchObject({ grokNoTurnsSince: 123 });
      const used = { ...tab, turnMarks: [...replayed.turnMarks, { label: "one", at: 150, lines_from_bottom: 1 }] };
      useWorkspaceListStore.setState({ workspaces: [{ ...workspace, panes: [{ ...workspace.panes[0], tabs: [used] }] }] });
      expect(await restore("saved", "grok-A")).not.toHaveProperty("grokNoTurnsSince");
    } finally {
      useWorkspaceListStore.setState({ workspaces: previous });
    }
  });

  it("does not commit a background attach epoch over the visible renderer", async () => {
    await start("background-race");
    const epoch = getCurrentSessionEpoch("background-race");
    await createSession("background-race", "shell", [], 80, 24, () => {}, undefined, undefined, false,
      { backgroundOnly: true, reason: "background" });
    expect(getCurrentSessionEpoch("background-race")).toBe(epoch);
    expect(vi.mocked(invoke).mock.calls.at(-1)?.[1]).toMatchObject({ backgroundOnly: true });
  });

  it("releases the create tail after a lost IPC and ignores its late completion", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred();
      vi.mocked(invoke).mockImplementationOnce(() => pending.promise);
      const creating = start("lost-create");
      const rejected = expect(creating).rejects.toThrow("Terminal IPC timed out");
      await vi.advanceTimersByTimeAsync(8_000); await rejected;
      expect(getCurrentSessionEpoch("lost-create")).toBe(0);
      await start("lost-create"); const fresh = getCurrentSessionEpoch("lost-create");
      pending.resolve(); await Promise.resolve();
      expect(getCurrentSessionEpoch("lost-create")).toBe(fresh);
      expect(calls()).toEqual(["create_session", "create_session"]);
    } finally { vi.useRealTimers(); }
  });
  it("waits for an in-flight create before invoking kill", async () => {
    const pending = deferred();
    vi.mocked(invoke).mockImplementationOnce(() => pending.promise);
    const creating = start("in-flight");
    await vi.waitFor(() => expect(calls()).toEqual(["create_session"]), { timeout: 10_000 });
    const killing = killSession("in-flight");
    await Promise.resolve();
    expect(calls()).toEqual(["create_session"]);
    pending.resolve();
    await Promise.all([creating, killing]);
    expect(calls()).toEqual(["create_session", "kill_session"]);
  });

  it("cancels a queued create from before the kill without invoking it", async () => {
    const pending = deferred();
    vi.mocked(invoke).mockImplementationOnce(() => pending.promise);
    const creating = start("queued");
    await vi.waitFor(() => expect(calls()).toEqual(["create_session"]), { timeout: 10_000 });
    const queued = start("queued");
    const cancelled = expect(queued).rejects.toBeInstanceOf(SessionClosedError);
    const killing = killSession("queued");
    pending.resolve();
    await Promise.all([creating, cancelled, killing]);
    expect(calls()).toEqual(["create_session", "kill_session"]);
  });

  it("recreates the same id after a completed kill for dormancy", async () => {
    await start("dormant");
    await killSession("dormant");
    await start("dormant");
    expect(calls()).toEqual(["create_session", "kill_session", "create_session"]);
  });

  it("queues a later-generation create behind an in-flight kill", async () => {
    const pending = deferred();
    vi.mocked(invoke).mockImplementationOnce(() => pending.promise);
    const killing = killSession("later");
    const creating = start("later");
    await vi.waitFor(() => expect(calls()).toEqual(["kill_session"]), { timeout: 10_000 });
    pending.resolve();
    await Promise.all([killing, creating]);
    expect(calls()).toEqual(["kill_session", "create_session"]);
  });

  it("still kills after a create rejection and does not block other ids", async () => {
    const pending = deferred();
    vi.mocked(invoke).mockImplementationOnce(() => pending.promise);
    const creating = start("failed");
    const failed = expect(creating).rejects.toThrow("spawn failed");
    await vi.waitFor(() => expect(calls()).toEqual(["create_session"]), { timeout: 10_000 });
    const killing = killSession("failed");
    await start("independent");
    expect(calls()).toEqual(["create_session", "create_session"]);
    pending.reject(new Error("spawn failed"));
    await Promise.all([failed, killing]);
    expect(calls()).toEqual(["create_session", "create_session", "kill_session"]);
  });
});
