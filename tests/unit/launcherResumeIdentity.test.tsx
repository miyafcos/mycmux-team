// @vitest-environment jsdom
//
// 0919 K5 / K8: the launcher's "続きから" rows.
//  - K5: a row is identified by service + id. Two services can hand out the same
//    id, and the re-check right before opening must look up the row that was
//    pressed, not the first row that happens to share the id.
//  - K8: when the saved settings cannot be read at click time, resume must not
//    die silently. It carries on with the settings already on screen and says so.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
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

function session(kind: "claude" | "codex", id: string, preview: string, hasUserMessages: boolean) {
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
  mocks.invoke.mockImplementation(async (command: string) => {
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
        launchEnv: { MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: SHARED_ID },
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

describe("Codex の連携が働いていないときの再開", () => {
  it.each([["disabled", 1], ["needs-repair", 1], ["installed", 0]] as const)("状態が %s のときの知らせは %i 件", async (state, notices) => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string) => command === "agent_hooks_status"
      ? { version: 2, providers: [{ provider: "codex", enabled: state !== "disabled", state }] }
      : base(command));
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
