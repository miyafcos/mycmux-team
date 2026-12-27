// @vitest-environment jsdom
//
// 0919 K5 / K8: the launcher's "続きから" rows.
//  - K5: a row is identified by service + id. Two services can hand out the same
//    id, and the re-check right before opening must look up the row that was
//    pressed, not the first row that happens to share the id.
//  - K8: when the saved settings cannot be read at click time, resume must not
//    die silently. It carries on with the settings already on screen and says so.
import { act, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openPeer: vi.fn(),
  openOwner: vi.fn(),
  dirs: {
    view: null as import("../../src/lib/ipc").LauncherDirsView | null,
    load: vi.fn(async () => {}),
    loading: false,
    scanning: false,
    error: null,
  },
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: mocks.invoke,
}));
vi.mock("../../src/lib/agentResumeOwner", () => ({ openSessionInWindow: mocks.openPeer, openAgentResumeOwner: mocks.openOwner }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn(async () => "/projects") }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../../src/stores/launcherDirsStore", () => ({
  useLauncherDirsStore: (select?: (state: typeof mocks.dirs) => unknown) =>
    select ? select(mocks.dirs) : mocks.dirs,
}));

import { LAUNCHABLE_AGENTS } from "../../src/lib/agentCatalog";
import { launcherStrings as S } from "../../src/components/workspace/launcherStrings";

let LauncherPane: typeof import("../../src/components/workspace/LauncherPane").default;
let useAgentServiceDetectionStore: typeof import("../../src/stores/agentServiceDetectionStore").useAgentServiceDetectionStore;
let useSettingsStore: typeof import("../../src/stores/settingsStore").useSettingsStore;
let useWorkspaceLayoutStore: typeof import("../../src/stores/workspaceLayoutStore").useWorkspaceLayoutStore;
let toast: typeof import("../../src/stores/toastStore");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

// Synthetic fixtures only: nothing here is read from a real history directory.
const SHARED_ID = "synthetic-shared-id-1";

function session(kind: "claude" | "codex" | "claude-codex" | "grok", id: string, preview: string, hasUserMessages: boolean) {
  return {
    kind,
    id,
    label: `${kind}-label`,
    cwd: `/projects/${kind}-dir`,
    preview,
    last_activity: "2026-11-20T09:00:00Z",
    source: `${kind}-live`,
    source_path: "",
    files_modified: [],
    incomplete_tasks: [],
    has_user_messages: hasUserMessages,
  };
}

const installed = Object.fromEntries(LAUNCHABLE_AGENTS.map(({ target }) => [target, true]));

let host: HTMLDivElement;
let root: Root;
let sessionsForList: ReturnType<typeof session>[] = [];

beforeEach(async () => {
  localStorage.clear();
  // Each scenario opens a new window, including its one-time warning.
  vi.resetModules();
  Reflect.deleteProperty(globalThis, Symbol.for("mycmux.syncedPersistCoordinator"));
  ({ default: LauncherPane } = await import("../../src/components/workspace/LauncherPane"));
  ({ useAgentServiceDetectionStore } = await import("../../src/stores/agentServiceDetectionStore"));
  ({ useSettingsStore } = await import("../../src/stores/settingsStore"));
  ({ useWorkspaceLayoutStore } = await import("../../src/stores/workspaceLayoutStore"));
  toast = await import("../../src/stores/toastStore");
  mocks.dirs.view = null;
  useSettingsStore.setState({
    agentServiceVisibility: {},
    launcherHiddenIds: [],
    crsmShowClaude: true,
    crsmShowCodex: true,
    crsmShowClaudeCodex: true,
    hideSessionsWithoutUserMessages: true,
  });
  useAgentServiceDetectionStore.setState({ detection: { status: "success", installed } });
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "get_window_tab_index") return [];
    if (command === "session_open_check") return { ...args, status: "ready", account_id: null };
    if (command === "detect_agent_services") return { status: "success", installed };
    if (command === "crsm_list_sessions") {
      return {
        sessions: sessionsForList,
        cacheAgeMs: 0,
        cacheGeneratedAtMs: Date.now(),
        cacheTtlMs: 60000,
        refreshing: false,
      };
    }
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  toast.__resetToastStoreForTests();
});

async function render(node: ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

function rowWith(text: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
    btn.textContent?.includes(text),
  );
  expect(found, `row containing ${text}`).toBeDefined();
  return found!;
}

describe("K5: 履歴の行は種類と ID の組で引く", () => {
  it.each(["claude", "claude-codex"] as const)("opens the selected %s copy or its original by its own ID", async (kind) => {
    const original = "a0000000-0000-4000-8000-000000000001";
    const copy = "b0000000-0000-4000-8000-000000000002";
    sessionsForList = [session(kind, original, "ORIGINAL", true), session(kind, copy, "COPY", true)];
    const add = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive={false} />);
    await vi.waitFor(() => expect(host.textContent).toContain("COPY"));
    for (const [text, id] of [["COPY", copy], ["ORIGINAL", original]]) {
      await act(async () => rowWith(text).click());
      expect(add).toHaveBeenLastCalledWith("ws-1", "pane-1", expect.objectContaining({
        agentKind: kind, agentSessionId: id,
        launchEnv: { MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_RESUME: kind, MYCMUX_SESSION_ID: id },
      }));
    }
  });

  it("発言のない Claude と発言のある Codex が同じ ID でも、表示された Codex の行から開ける", async () => {
    sessionsForList = [
      session("claude", SHARED_ID, "CLAUDE-NO-MESSAGES", false),
      session("codex", SHARED_ID, "CODEX-WITH-MESSAGES", true),
    ];
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive={false} />);
    await vi.waitFor(() => expect(host.textContent).toContain("CODEX-WITH-MESSAGES"));
    // 発言のない Claude 側は隠れている (これが症状の前提)
    expect(host.textContent).not.toContain("CLAUDE-NO-MESSAGES");

    await act(async () => {
      rowWith("CODEX-WITH-MESSAGES").click();
    });

    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledWith(
      "ws-1",
      "pane-1",
      expect.objectContaining({
        agentKind: "codex",
        agentSessionId: SHARED_ID,
        launchEnv: { MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: SHARED_ID },
      }),
    );
  });

  it("同じ ID の行が両方見えるとき、それぞれ自分の種類で開き、行の key も重ならない", async () => {
    useSettingsStore.setState({ hideSessionsWithoutUserMessages: false });
    sessionsForList = [
      session("claude", SHARED_ID, "CLAUDE-ROW", false),
      session("codex", SHARED_ID, "CODEX-ROW", true),
    ];
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive={false} />);
    await vi.waitFor(() => expect(host.textContent).toContain("CODEX-ROW"));
    expect(host.textContent).toContain("CLAUDE-ROW");
    expect(errors.filter((line) => line.includes("same key"))).toEqual([]);

    await act(async () => { rowWith("CODEX-ROW").click(); });
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(addSpy.mock.calls[0][2]).toMatchObject({ agentKind: "codex", agentSessionId: SHARED_ID });

    addSpy.mockClear();
    await act(async () => { rowWith("CLAUDE-ROW").click(); });
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(addSpy.mock.calls[0][2]).toMatchObject({ agentKind: "claude", agentSessionId: SHARED_ID });
  });
});

describe("keyboard selection during a history refresh", () => {
  const chosen = session("claude", SHARED_ID, "quartz771 chosen", true);
  const inserted = session("claude", "new", "quartz771 inserted", true);

  async function start(cached: typeof sessionsForList, query = "") {
    let finish!: (rows: typeof sessionsForList) => void;
    const pending = new Promise<typeof sessionsForList>(resolve => { finish = resolve; });
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: { autoRefresh?: boolean }) =>
      command === "crsm_list_sessions" ? {
        sessions: args?.autoRefresh ? await pending : cached,
        cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: !args?.autoRefresh,
      } : base(command, args));
    const add = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive />);
    expect(mocks.invoke).toHaveBeenCalledWith("crsm_list_sessions", expect.objectContaining({ autoRefresh: true }));
    const input = host.querySelector("input")!;
    if (query) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    return { add, update: (rows: typeof sessionsForList) => act(async () => finish(rows)) };
  }

  async function press(key: string, count = 1) {
    await act(async () => {
      for (let i = 0; i < count; i++) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      }
    });
  }

  it.each(["", "quartz771"])("opens the chosen service and ID after an insertion (query %j)", async query => {
    const prefix = query ? [session("claude", "other", "quartz771 other", true)] : [];
    const { add, update } = await start([...prefix, chosen], query);
    const index = Number(rowWith("quartz771 chosen").dataset.nav);
    expect(index).toBeGreaterThan(0);
    await press("ArrowDown", index);
    const newer = query ? session("codex", SHARED_ID, "quartz771 inserted", true) : inserted;
    await update([...prefix, newer, { ...chosen, cwd: "/updated" }]);
    expect(Number(rowWith("quartz771 chosen").dataset.nav)).toBe(index + 1);
    await press("Enter");
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][2]).toMatchObject({ agentKind: "claude", agentSessionId: SHARED_ID, cwd: "/updated" });
  });

  it("keeps a conversation visible when it moves past the fifth row", async () => {
    const prefix = Array.from({ length: 4 }, (_, i) => session("claude", String(i), "another", true));
    const { add, update } = await start([...prefix, chosen]);
    await press("ArrowDown", Number(rowWith("quartz771 chosen").dataset.nav));
    await update([inserted, ...prefix, chosen]);
    expect(host.textContent).toContain("quartz771 chosen");
    await press("Enter");
    expect(add.mock.calls[0][2].agentSessionId).toBe(SHARED_ID);
  });

  it("keeps the same last-conversation shortcut below a growing list", async () => {
    const { add, update } = await start([chosen]);
    await press("ArrowDown", Number(rowWith(S.continuePreview).dataset.nav));
    await update([inserted, chosen]);
    await press("Enter");
    expect(add.mock.calls[0][2].launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "grok-resume" });
  });

  it("keeps the terminal command below the updated search results", async () => {
    const { add, update } = await start([chosen], "quartz771");
    await press("ArrowDown", Number(rowWith(S.runInTerminal("quartz771")).dataset.nav));
    await update([inserted, chosen]);
    await press("ArrowUp");
    await press("Enter");
    expect(add.mock.calls[0][2].agentSessionId).toBe(SHARED_ID);
  });

  it("returns to the top when the selected conversation disappears", async () => {
    const { add, update } = await start([chosen]);
    await press("ArrowDown", Number(rowWith("quartz771 chosen").dataset.nav));
    await update([inserted]);
    await press("ArrowDown", Number(rowWith("quartz771 inserted").dataset.nav));
    await press("Enter");
    expect(add.mock.calls[0][2].agentSessionId).toBe("new");
  });

  it.each([true, false])("does not activate a replacement when a search hit disappears (other match %s)", async remaining => {
    const { add, update } = await start([chosen], "quartz771");
    expect(rowWith("quartz771 chosen").dataset.nav).toBe("0");
    await update(remaining ? [inserted] : []);
    await press("Enter");
    expect(add).not.toHaveBeenCalled();
    if (remaining) {
      await press("ArrowDown");
      await press("Enter");
      expect(add.mock.calls[0][2].agentSessionId).toBe("new");
    }
  });
});

it("keeps the way out of a tab without its agent on screen, behind the window that has it", async () => {
  sessionsForList = [session("codex", SHARED_ID, "quartz771 cut", true)];
  const tab = { agent_id: "shell-starter", tab_id: "peer-tab", session_id: "peer-pty", agent_kind: "codex",
    agent_session_id: SHARED_ID, pty_alive: true };
  const peer = { window_label: "mycmux-w1", pending: false,
    workspaces: [{ id: "peer", name: "peer", panes: [{ id: "p", tabs: [tab] }] }] };
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) =>
    command === "get_window_tab_index" || command === "get_window_fragments" ? [peer] : base(command, args));
  await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive />);
  const { useSessionAttentionStore } = await import("../../src/stores/sessionAttentionStore");
  useSessionAttentionStore.setState({ seatBySession: { "peer-pty": { kind: "cut" } as never } });
  mocks.openPeer.mockResolvedValueOnce(undefined);
  await act(async () => rowWith("quartz771 cut").click());
  expect(toast.useToastStore.getState().toasts).toEqual([
    expect.objectContaining({ message: S.resumeTabWithoutAgent, persistent: true }),
  ]);
});

it("requests visible services before the launcher cutoff and finds Grok after 40 hidden rows", async () => {
  useSettingsStore.setState({
    agentServiceVisibility: { claude: false }, crsmShowCodex: false, crsmShowClaudeCodex: false,
  });
  const records = [
    ...Array.from({ length: 40 }, (_, i) => session("claude", String(i), "hidden prompt", true)),
    session("grok", "visible", "visible Grok prompt", true),
  ];
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command !== "crsm_list_sessions") return base(command, args);
    const visible = records.filter(row => !args.launcherKinds || args.launcherKinds.includes(row.kind));
    return { sessions: visible.slice(0, args.limit), cacheAgeMs: 0, cacheTtlMs: 60_000, refreshing: false };
  });
  await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive={false} />);
  expect(host.textContent).toContain("visible Grok prompt");
  expect(host.textContent).not.toContain(S.resumeEmpty);
  expect(mocks.invoke).toHaveBeenCalledWith("crsm_list_sessions", expect.objectContaining({
    scope: "launcher", limit: 40, launcherKinds: ["grok"],
  }));
  await act(async () => useAgentServiceDetectionStore.setState({ detection: { status: "detecting", installed } }));
  expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "crsm_list_sessions")).toHaveLength(1);

  await act(async () => useSettingsStore.getState().setLauncherItemHidden("grok-resume", true));
  expect(host.textContent).toContain(S.resumeEmpty);
  await act(async () => useSettingsStore.getState().setLauncherItemHidden("grok-resume", false));
  expect(host.textContent).toContain("visible Grok prompt");
});

describe("verified history launches", () => {
  async function history(kind: "claude" | "claude-codex" | "codex", check: unknown) {
    sessionsForList = [session(kind, SHARED_ID, "CHOSEN", true)];
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "session_open_check" ? check : base(cmd, args));
    const add = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive />);
    expect(mocks.invoke).toHaveBeenCalledWith("crsm_list_sessions", expect.objectContaining({ scope: "launcher", limit: 40 }));
    return add;
  }

  it.each(["claude", "claude-codex", "codex"] as const)("reports a missing folder for %s and keeps the launcher", async kind => {
    const message = kind === "claude" ? "元のフォルダがありません。ほかの AI に引き継げます" : "元のフォルダがありません";
    const add = await history(kind, { status: "missing_folder", message });
    await act(async () => rowWith("CHOSEN").click());
    expect(mocks.invoke).toHaveBeenCalledWith("session_open_check", {
      kind, id: SHARED_ID, accountId: null, cwd: "/projects/" + kind + "-dir",
    });
    expect(add).not.toHaveBeenCalled();
    expect(toast.useToastStore.getState().toasts.some(t => t.message.includes(message))).toBe(true);
    expect(host.textContent).toContain("CHOSEN");
  });

  it.each(["claude", "claude-codex"] as const)("opens %s in the original folder returned by the record", async kind => {
    const add = await history(kind, { status: "ready", kind, id: SHARED_ID, account_id: null, cwd: "/start" });
    await act(async () => rowWith("CHOSEN").click());
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][2]).toMatchObject({ cwd: "/start", agentKind: kind, agentSessionId: SHARED_ID });
  });

  it("continues a recent default-home Codex row without overriding its store", async () => {
    const id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
    const source_path = "/home/user/.codex/sessions/rollout-" + id + ".jsonl";
    sessionsForList = [{ ...session("codex", id, "CHOSEN", true), source_path }];
    const add = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive />);
    await act(async () => rowWith("CHOSEN").click());
    expect(mocks.invoke).toHaveBeenCalledWith("session_open_check", {
      kind: "codex", id, cwd: "/projects/codex-dir", accountId: null, sourcePath: source_path,
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][2].launchEnv).toEqual({
      MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: id,
    });
  });

  it.each([
    { kind: "claude" }, { id: "another" }, { account_id: "other" }, { cwd: "" },
    { cwd: "/another" }, { codex_source: "/another/sessions/rollout-other.jsonl" },
  ])("rejects an inconsistent ready answer (%j)", async mismatch => {
    const add = await history("codex", { status: "ready", kind: "codex", id: SHARED_ID, account_id: null, cwd: "/projects/codex-dir", ...mismatch });
    await act(async () => rowWith("CHOSEN").click());
    expect(add).not.toHaveBeenCalled();
    expect(toast.useToastStore.getState().toasts).toHaveLength(1);
  });

  it("moves to an already running conversation in another window instead of starting a tab", async () => {
    const add = await history("codex", { status: "missing_record", message: "この会話の記録が見つかりません" });
    const peer = { pending: false, window_label: "mycmux-w2", workspaces: [{ id: "ws-2", name: "peer",
      panes: [{ id: "pane-2", tabs: [{ tab_id: "open", session_id: "terminal", agent_id: "shell-starter", pty_alive: true }] }] }] };
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "get_agent_conversation_owner") return "terminal";
      if (cmd === "get_window_tab_index" || cmd === "get_window_fragments") return [peer];
      return base(cmd, args);
    });
    await act(async () => rowWith("CHOSEN").click());
    expect(mocks.invoke).toHaveBeenCalledWith("get_agent_conversation_owner", { kind: "codex", agentSessionId: SHARED_ID });
    expect(mocks.openPeer).toHaveBeenCalledWith("mycmux-w2", "terminal");
    expect(add).not.toHaveBeenCalled();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "session_open_check")).toBe(false);
  });

  it("does not start a previously selected Codex conversation after a different action", async () => {
    let finish!: (value: unknown) => void;
    const add = await history("codex", new Promise(resolve => { finish = resolve; }));
    await act(async () => rowWith("CHOSEN").click());
    await act(async () => rowWith(S.continuePreview).click());
    await act(async () => finish({ status: "ready", kind: "codex", id: SHARED_ID, account_id: null, cwd: "/projects/codex-dir" }));
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.calls[0][2].launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "grok-resume" });
  });
});

describe("Grok history", () => {
  const id = "fda452ef-074c-43d3-8b5c-c862b440d873";

  async function showGrok(reply: unknown) {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args) =>
      command === "crsm_check_grok_resume" ? reply : base(command, args));
    sessionsForList = [session("grok", id, "OPENING-PROMPT", true)];
    const add = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive={false} />);
    return add;
  }

  it("opens the selected conversation in the verified folder with its own ID", async () => {
    const add = await showGrok({ status: "ready", kind: "grok", id, account_id: null, cwd: "/original" });
    await vi.waitFor(() => expect(host.textContent).toContain("grok-label"));
    await act(async () => rowWith("OPENING-PROMPT").click());
    expect(mocks.invoke).toHaveBeenCalledWith("crsm_check_grok_resume", { id });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][2]).toMatchObject({
      agentKind: "grok", agentSessionId: id, cwd: "/original",
      launchEnv: { MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_RESUME: "grok", MYCMUX_SESSION_ID: id },
    });
  });

  it.each([
    [{ status: "missing_folder" }, "元のフォルダがありません"],
    [{ status: "missing_record" }, "この会話の記録が見つかりません"],
    [{ status: "ready", kind: "grok", id: "other", cwd: "/wrong" }, "この会話の記録が見つかりません"],
  ] as const)("does not launch when verification fails (%j)", async (reply, reason) => {
    const add = await showGrok(reply);
    await act(async () => rowWith("OPENING-PROMPT").click());
    expect(add).not.toHaveBeenCalled();
    expect(toast.useToastStore.getState().toasts.some((t) => t.message.includes(reason))).toBe(true);
  });

  it("hides Grok history independently and rechecks the setting before a pending resume", async () => {
    let finish!: (reply: unknown) => void;
    const add = await showGrok(new Promise((resolve) => { finish = resolve; }));
    await act(async () => rowWith("OPENING-PROMPT").click());
    await act(async () => useSettingsStore.getState().setLauncherItemHidden("grok-resume", true));
    expect(host.textContent).not.toContain("OPENING-PROMPT");
    expect(host.textContent).toContain("Grok");
    const shortcuts = () => [...host.querySelectorAll("button")].filter((btn) => btn.textContent?.includes(S.continuePreview));
    expect(shortcuts().some((btn) => btn.textContent?.includes("Grok"))).toBe(false);
    expect(shortcuts().some((btn) => btn.textContent?.includes("agy"))).toBe(true);
    await act(async () => finish({ status: "ready", kind: "grok", id, account_id: null, cwd: "/original" }));
    expect(add).not.toHaveBeenCalled();
    await act(async () => useSettingsStore.getState().setLauncherItemHidden("grok-resume", false));
    expect(host.textContent).toContain("OPENING-PROMPT");
    expect(shortcuts().some((btn) => btn.textContent?.includes("Grok"))).toBe(true);
  });

  it("hides the rows of a disabled Grok service", async () => {
    useSettingsStore.setState({ agentServiceVisibility: { grok: false } });
    await showGrok(null);
    expect(host.textContent).not.toContain("OPENING-PROMPT");
  });

  it("ignores a pending resume after another row was chosen", async () => {
    let finish!: (reply: unknown) => void;
    const add = await showGrok(new Promise((resolve) => { finish = resolve; }));
    await act(async () => rowWith("OPENING-PROMPT").click());
    await act(async () => rowWith(S.continuePreview).click());
    await act(async () => finish({ status: "ready", kind: "grok", id, account_id: null, cwd: "/original" }));
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][2].launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "grok-resume" });
  });
});

describe("Codex の連携が働いていないときの再開", () => {
  it.each([["disabled", 1], ["needs-repair", 1], ["installed", 0]] as const)("状態が %s のときの知らせは %i 件", async (state, notices) => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args) => command === "agent_hooks_status"
      ? { version: 2, providers: [{ provider: "codex", enabled: state !== "disabled", state }] }
      : base(command, args));
    sessionsForList = [session("codex", SHARED_ID, "CODEX-WITH-MESSAGES", true)];
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive={false} />);
    await vi.waitFor(() => expect(host.textContent).toContain("CODEX-WITH-MESSAGES"));
    await act(async () => { rowWith("CODEX-WITH-MESSAGES").click(); });

    expect(addSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === "agent_hooks_status")).toBe(true));
    expect(toast.useToastStore.getState().toasts.filter(({ message }) => message.includes("見分けられません"))).toHaveLength(notices);
  });
});

describe("K8: 保存された設定を読めないときの再開", () => {
  const BROKEN_SETTINGS = '{"version":7,"state":{"agentServiceVisibility":{"claude":tr';

  async function expectBackupWarning() {
    await vi.waitFor(() => expect(toast.useToastStore.getState().toasts).toMatchObject([
      { kind: "warning", message: expect.stringContaining("控えを残し") },
    ]));
  }

  it("保存設定が途中で切れていても、表示中の行から再開でき、控えを残したことを知らせる", async () => {
    sessionsForList = [session("codex", "synthetic-codex-only", "CODEX-WITH-MESSAGES", true)];
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive={false} />);
    await vi.waitFor(() => expect(host.textContent).toContain("CODEX-WITH-MESSAGES"));

    // 画面を出したあとで保存設定が壊れた状態を作る
    localStorage.setItem("mycmux-settings", BROKEN_SETTINGS);
    await act(async () => {
      rowWith("CODEX-WITH-MESSAGES").click();
    });

    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(addSpy.mock.calls[0][2]).toMatchObject({ agentKind: "codex", agentSessionId: "synthetic-codex-only" });
    await expectBackupWarning();
    // 履歴を開くだけでは元の保存値を書き換えない
    expect(localStorage.getItem("mycmux-settings")).toBe(BROKEN_SETTINGS);
  });

  it("保存設定を読めないまま、画面の設定で非表示になったサービスの行は開かない", async () => {
    sessionsForList = [session("codex", "synthetic-codex-only", "CODEX-WITH-MESSAGES", true)];
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive={false} />);
    await vi.waitFor(() => expect(host.textContent).toContain("CODEX-WITH-MESSAGES"));
    const row = rowWith("CODEX-WITH-MESSAGES");

    await act(async () => {
      useSettingsStore.getState().setAgentServiceVisible("codex", false);
      localStorage.setItem("mycmux-settings", BROKEN_SETTINGS);
      row.click();
    });

    expect(addSpy).not.toHaveBeenCalled();
    await expectBackupWarning();
  });

  it("保存設定が壊れていてもエージェントのボタンから一度だけ起動する", async () => {
    sessionsForList = [];
    const add = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive />);
    localStorage.setItem("mycmux-settings", BROKEN_SETTINGS);
    const button = host.querySelector<HTMLButtonElement>('button[title="Codex"]')!;
    await act(async () => button.click());

    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][2].launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "codex" });
    await expectBackupWarning();
  });

  it("保存設定が壊れていてもモデルを選べ、Enter でそのモデルを一度だけ起動する", async () => {
    sessionsForList = [];
    const add = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive />);
    localStorage.setItem("mycmux-settings", BROKEN_SETTINGS);
    const more = host.querySelector<HTMLButtonElement>(`button[aria-label="${S.specTooltip("Cursor")}"]`)!;
    await act(async () => more.click());

    const model = host.querySelector<HTMLButtonElement>("[data-launcher-spec] button[title]")!;
    expect(model.title).toBeTruthy();
    expect(add).not.toHaveBeenCalled();
    await expectBackupWarning();
    toast.useToastStore.getState().dismissToast(toast.useToastStore.getState().toasts[0].id);
    await act(async () => model.click());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][2].launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "cursor", MYCMUX_LAUNCH_MODEL: model.title });
    expect(toast.useToastStore.getState().toasts).toEqual([]);
  });

  it("保存先の読み取り自体が失敗したときは、再保存を勧めず、表示中の設定での判断を知らせる", async () => {
    sessionsForList = [];
    await render(<LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive />);
    const getItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
      if (key === "mycmux-settings") throw new DOMException("unavailable", "SecurityError");
      return getItem.call(this, key);
    });
    const more = host.querySelector<HTMLButtonElement>(`button[aria-label="${S.specTooltip("Cursor")}"]`)!;
    await act(async () => more.click());
    expect(host.querySelector("[data-launcher-spec]")).not.toBeNull();
    expect(toast.useToastStore.getState().toasts).toMatchObject([{ kind: "warning", message: S.resumeSettingsUnreadable }]);
    expect(S.resumeSettingsUnreadable).toContain("画面に表示中の設定");
    expect(S.resumeSettingsUnreadable).not.toMatch(/保存し直して|続けました/);
  });
});

describe("the way out of a tab without its agent, in the menu's own pane", () => {
  // The menu is on screen only while its tab is in front, as in the pane.
  async function start() {
    sessionsForList = [session("codex", SHARED_ID, "quartz771 cut", true), session("claude", "other", "quartz771 other", true)];
    const { useWorkspaceListStore } = await import("../../src/stores/workspaceListStore");
    const { usePaneMetadataStore } = await import("../../src/stores/paneMetadataStore");
    const { useSessionAttentionStore } = await import("../../src/stores/sessionAttentionStore");
    const { openWatchdogSession } = await import("../../src/stores/dispatchWatchdogStore");
    useWorkspaceListStore.setState({ activeWorkspaceId: "ws-1", workspaces: [{
      id: "ws-1", name: "ws", gridTemplateId: "1x1", status: "running", createdAt: 1,
      panes: [{ id: "pane-1", sessionId: "s-cut", agentId: "shell-starter", activeTabId: "tab-1", tabs: [
        { id: "tab-cut", sessionId: "s-cut", agentId: "shell-starter", agentKind: "codex", agentSessionId: SHARED_ID },
        { id: "tab-1", sessionId: "s-1", agentId: "shell-starter", type: "launcher" },
      ] }],
    }] });
    usePaneMetadataStore.setState({ volatileMetadata: { "s-cut": { ptyAlive: true } } });
    useSessionAttentionStore.setState({ seatBySession: { "s-cut": { kind: "cut" } as never } });
    function Menu() {
      const front = useWorkspaceListStore(state => state.workspaces[0].panes[0].activeTabId);
      return front === "tab-1"
        ? <LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="s-1" isActive /> : null;
    }
    await render(<Menu />);
    // The commit that removes the menu lands before the caller hears back, as it does in the app.
    const bringToFront = (sessionId: string) => flushSync(() => openWatchdogSession(sessionId));
    const messages = () => toast.useToastStore.getState().toasts.map(item => item.message);
    return { bringToFront, messages };
  }

  it("shows it once although the menu left the screen", async () => {
    const { bringToFront, messages } = await start();
    mocks.openOwner.mockImplementationOnce(async (sessionId: string) => bringToFront(sessionId));
    await act(async () => rowWith("quartz771 cut").click());
    expect(host.querySelector("button")).toBeNull();
    expect(messages()).toEqual([S.resumeTabWithoutAgent]);
    expect(toast.useToastStore.getState().toasts[0].persistent).toBe(true);
  });

  it("stays quiet when another conversation was picked meanwhile", async () => {
    const add = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    const { bringToFront, messages } = await start();
    let arrive!: () => void;
    mocks.openOwner.mockImplementationOnce((sessionId: string) => new Promise<void>(resolve => {
      arrive = () => { bringToFront(sessionId); resolve(); };
    }));
    await act(async () => rowWith("quartz771 cut").click());
    await act(async () => rowWith("quartz771 other").click());
    expect(add).toHaveBeenCalledTimes(1);
    await act(async () => arrive());
    expect(host.querySelector("button")).toBeNull();
    expect(messages()).toEqual([]);
  });
});
