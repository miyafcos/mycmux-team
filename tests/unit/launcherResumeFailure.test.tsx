// @vitest-environment jsdom
//
// "続きから" used to swallow the reason it came back empty, so a history that
// could not be read looked exactly like a history with nothing in it — which is
// how the macOS builds hid a missing session index for weeks.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const settings = {
    launcherHiddenIds: [] as string[],
    crsmShowClaude: true,
    crsmShowCodex: true,
    crsmShowClaudeCodex: true,
    hideSessionsWithoutUserMessages: true,
  };
  const dirs = { view: null, load: async () => {} };
  const layout = {
    addTabToPaneWithOptions: () => {},
    addWebTabToPane: () => {},
    removeTabFromPane: () => {},
  };
  const ui = { setActivePaneId: () => {}, requestSettingsTab: () => {} };
  return {
    crsmListSessions: vi.fn(),
    launcherRecordDirMru: vi.fn(async () => {}),
    settings,
    dirs,
    layout,
    ui,
  };
});

vi.mock("../../src/lib/ipc", () => ({
  crsmListSessions: mocks.crsmListSessions,
  getAgentConversationOwner: async () => null,
  getWindowTabIndex: async () => [],
  sessionOpenCheck: async (row: { kind: string; id: string; cwd: string }) => ({ ...row, status: "ready", account_id: null }),
  launcherRecordDirMru: mocks.launcherRecordDirMru,
}));
vi.mock("../../src/stores/settingsStore", () => ({
  useSettingsStore: (select: (state: typeof mocks.settings) => unknown) => select(mocks.settings),
}));
vi.mock("../../src/stores/launcherDirsStore", () => ({
  useLauncherDirsStore: (select: (state: typeof mocks.dirs) => unknown) => select(mocks.dirs),
}));
vi.mock("../../src/stores/workspaceLayoutStore", () => ({
  useWorkspaceLayoutStore: (select: (state: typeof mocks.layout) => unknown) => select(mocks.layout),
}));
vi.mock("../../src/stores/uiStore", () => ({
  useUiStore: Object.assign(
    (select: (state: typeof mocks.ui) => unknown) => select(mocks.ui),
    { getState: () => mocks.ui, subscribe: () => () => {} },
  ),
}));

import LauncherPane from "../../src/components/workspace/LauncherPane";
import { launcherStrings as S } from "../../src/components/workspace/launcherStrings";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no layout, so the pane's keyboard cursor cannot scroll to itself.
Element.prototype.scrollIntoView = () => {};

let host: HTMLDivElement | null = null;

async function mountLauncher(): Promise<string> {
  host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <LauncherPane
        workspaceId="ws"
        paneId="pane"
        tabId="tab"
        sessionId="session"
        isActive={false}
      />,
    );
  });
  // Let the session fetch settle before reading the pane.
  await act(async () => { await Promise.resolve(); });
  return host.textContent ?? "";
}

beforeEach(() => {
  mocks.crsmListSessions.mockReset();
});

afterEach(() => {
  host?.remove();
  host = null;
});

describe("launcher 続きから failure state", () => {
  it("does not announce an empty history until the first request finishes", async () => {
    let finish!: (rows: unknown[]) => void;
    mocks.crsmListSessions.mockReturnValueOnce(new Promise<unknown[]>(resolve => { finish = resolve; }));
    const text = await mountLauncher();
    expect(text).toContain("履歴を読み込み中…");
    expect(text).not.toContain(S.resumeEmpty);
    await act(async () => finish([]));
    expect(host!.textContent).toContain(S.resumeEmpty);
    expect(host!.textContent).not.toContain(S.resumeLoading);
  });

  it.each([
    { cacheAgeMs: 60_000, refreshing: false },
    { cacheAgeMs: 0, refreshing: true },
  ])("waits for the update after an empty snapshot ($cacheAgeMs, $refreshing)", async (state) => {
    let finish!: (rows: unknown[]) => void;
    mocks.crsmListSessions.mockResolvedValueOnce(Object.assign([], {
      cache: { ...state, cacheGeneratedAtMs: 1, cacheTtlMs: 60_000 },
    })).mockReturnValueOnce(new Promise<unknown[]>(resolve => { finish = resolve; }));
    const text = await mountLauncher();
    const kinds = ["claude", "codex", "claude-codex", "grok"];
    expect(mocks.crsmListSessions.mock.calls).toEqual([
      [undefined, 40, false, "launcher", kinds], [undefined, 40, "auto", "launcher", kinds],
    ]);
    expect(text).toContain(S.resumeLoading);
    expect(text).not.toContain(S.resumeEmpty);
    await act(async () => finish([{
      kind: "claude", id: "new", cwd: "/work/alpha", label: "alpha",
      preview: "fresh history", last_activity: new Date().toISOString(), has_user_messages: true,
    }]));
    expect(host!.textContent).toContain("fresh history");
    expect(host!.textContent).not.toContain(S.resumeLoading);
    expect(host!.textContent).not.toContain(S.resumeEmpty);
  });

  it("keeps the previous rows visible even when the update fails", async () => {
    let fail!: (error: Error) => void;
    mocks.crsmListSessions.mockResolvedValueOnce(Object.assign([{
      kind: "claude", id: "cached", cwd: "/work/alpha", label: "alpha",
      preview: "previous history", last_activity: new Date().toISOString(), has_user_messages: true,
    }], {
      cache: { cacheAgeMs: 60_000, cacheGeneratedAtMs: 1, cacheTtlMs: 60_000, refreshing: true },
    })).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    expect(await mountLauncher()).toContain("previous history");
    await act(async () => fail(new Error("update failed")));
    expect(host!.textContent).toContain(S.resumeFailed);
    expect(host!.textContent).toContain("previous history");
    expect(host!.textContent).not.toContain(S.resumeEmpty);
  });

  it("names the failure and its reason when the session list cannot be read", async () => {
    mocks.crsmListSessions.mockRejectedValue(new Error("failed to resolve home directory"));
    const text = await mountLauncher();
    expect(text).toContain(S.resumeFailed);
    expect(text).toContain("failed to resolve home directory");
    expect(text).not.toContain(S.resumeEmpty);
  });

  it("keeps the empty-history wording when the list comes back with nothing in it", async () => {
    mocks.crsmListSessions.mockResolvedValue([]);
    const text = await mountLauncher();
    expect(text).toContain(S.resumeEmpty);
    expect(text).not.toContain(S.resumeFailed);
  });

  it("says neither when the list arrives", async () => {
    mocks.crsmListSessions.mockResolvedValue([
      {
        kind: "claude",
        id: "session-a",
        cwd: "C:/work/alpha",
        label: "alpha",
        preview: "opening prompt",
        last_activity: new Date().toISOString(),
        source: "index",
        source_path: "C:/work/alpha/index.jsonl",
        transcript_path: null,
        summary_file: null,
        files_modified: [],
        incomplete_tasks: [],
        has_user_messages: true,
      },
    ]);
    const text = await mountLauncher();
    expect(text).toContain("alpha");
    expect(text).not.toContain(S.resumeEmpty);
    expect(text).not.toContain(S.resumeFailed);
  });

  it("opens a marked Claude conversation with the collaboration picker flag", async () => {
    const addTab = vi.spyOn(mocks.layout, "addTabToPaneWithOptions");
    try {
      mocks.crsmListSessions.mockResolvedValue([{
        kind: "claude", id: "marked-history", cwd: "C:/work/alpha", label: "marked-history",
        preview: "marked resume", last_activity: new Date().toISOString(), source: "claude-live",
        source_path: "C:/work/alpha/history.jsonl", transcript_path: "C:/work/alpha/history.jsonl",
        has_user_messages: true, launch_profile: {collab: {codex: {}}},
      }]);
      await mountLauncher();
      const button = [...host!.querySelectorAll("button")].find(item => item.textContent?.includes("marked resume"))!;
      await act(async () => button.click());
      expect(addTab).toHaveBeenCalledWith("ws", "pane", expect.objectContaining({
        launchEnv: {
          MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_RESUME: "claude", MYCMUX_SESSION_ID: "marked-history",
        },
      }));
    } finally {
      addTab.mockRestore();
    }
  });
});
