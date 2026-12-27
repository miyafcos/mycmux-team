// @vitest-environment jsdom
import { act, useState } from "react";
import Fuse from "fuse.js";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrsmSessionEntry } from "../../src/lib/ipc";
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), openLocal: vi.fn(), openPeer: vi.fn() }));
vi.mock("../../src/lib/agentResumeOwner", () => ({
  openAgentResumeOwner: mocks.openLocal,
  openSessionInWindow: mocks.openPeer,
}));
function verified(command: string, args?: Record<string, unknown>) {
  if (command === "get_window_tab_index") return [];
  if (command === "session_open_check") return { ...args, status: "ready", account_id: null };
  return null;
}
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
import CrsmPalette, { __resetCrsmSessionCacheForTests, autoRefreshCrsmSessions } from "../../src/components/CommandPalette/CrsmPalette";
import { launcherStrings } from "../../src/components/workspace/launcherStrings";
import { focusController } from "../../src/lib/focusController";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useCliAccountStore } from "../../src/stores/cliAccountStore";
import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import { useUiStore, useWorkspaceLayoutStore, useWorkspaceListStore } from "../../src/stores/workspaceStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};
const sessions: CrsmSessionEntry[] = (["claude", "codex", "claude-codex"] as const).map(kind => ({
  kind,
  id: kind + "-record",
  cwd: "/synthetic",
  label: kind + "-record",
  preview: "recorded-" + kind,
  last_activity: "2026-10-16T00:00:00Z",
  source: kind === "claude" ? "claude-live" : kind === "claude-codex" ? "claude-codex-jsonl" : "codex-jsonl",
  source_path: "",
  files_modified: kind === "claude-codex" ? ["sample.md"] : [],
  incomplete_tasks: kind === "claude-codex" ? ["確認タスク"] : [],
  has_user_messages: true,
}));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  __resetCrsmSessionCacheForTests();
  useSettingsStore.setState({ agentServiceVisibility: {}, crsmShowClaude: true, crsmShowCodex: true, crsmShowClaudeCodex: true });
  useAgentServiceDetectionStore.setState({ detection: { status: "idle" } });
  mocks.invoke.mockImplementation(async (command: string) => command === "crsm_list_sessions" ? { sessions, cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false } : command.startsWith("plugin:path|") ? "/synthetic" : null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
describe("Ctrl+P history snapshots", () => {
  it("labels the work folder and both preview speakers in Japanese", async () => {
    const row = { ...sessions[0], preview: "user: 依頼\nassistant: 回答" };
    mocks.invoke.mockImplementation(async (command: string) => command === "crsm_list_sessions"
      ? { sessions: [row], cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60_000, refreshing: false }
      : null);
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    expect(host.textContent).toContain("作業フォルダ");
    expect(host.textContent).toContain("あなた依頼");
    expect(host.textContent).toContain("AI回答");
  });

  it("shows loading for a pending empty snapshot and only confirms zero after updating", async () => {
    let first!: (sessions: CrsmSessionEntry[]) => void;
    const cached = new Promise<CrsmSessionEntry[]>(resolve => { first = resolve; });
    let finish!: (sessions: CrsmSessionEntry[]) => void;
    const updated = new Promise<CrsmSessionEntry[]>(resolve => { finish = resolve; });
    mocks.invoke.mockImplementation(async (command: string, args?: { autoRefresh?: boolean }) =>
      command === "crsm_list_sessions" ? {
        sessions: await (args?.autoRefresh ? updated : cached),
        cacheGeneratedAtMs: Date.now(), cacheAgeMs: 0, cacheTtlMs: 60_000, refreshing: !args?.autoRefresh,
      } : null);
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    expect(host.textContent).toContain("履歴を読み込み中…");
    expect(host.textContent).not.toContain(launcherStrings.resumeEmpty);
    await act(async () => first([]));
    expect(mocks.invoke).toHaveBeenCalledWith("crsm_list_sessions", expect.objectContaining({ autoRefresh: true }));
    expect(host.textContent).toContain("履歴を読み込み中…");
    expect(host.textContent).not.toContain(launcherStrings.resumeEmpty);
    await act(async () => finish([]));
    expect(host.textContent).toContain(launcherStrings.resumeEmpty);
    expect(host.textContent).not.toContain(launcherStrings.resumeLoading);
  });

  it("searches beyond 300 characters while showing cached rows and after the update", async () => {
    const term = "窓辺の青い万年筆";
    const row = { ...sessions[1], preview: "a".repeat(350) + term + "b".repeat(350) };
    let finish!: (sessions: CrsmSessionEntry[]) => void;
    const updated = new Promise<CrsmSessionEntry[]>(resolve => { finish = resolve; });
    mocks.invoke.mockImplementation(async (command: string, args?: { autoRefresh?: boolean }) =>
      command === "crsm_list_sessions" ? {
        sessions: args?.autoRefresh ? await updated : [sessions[0], { ...row, label: "cached match" }],
        cacheGeneratedAtMs: Date.now(), cacheAgeMs: args?.autoRefresh ? 0 : 60_000,
        cacheTtlMs: 60_000, refreshing: false,
      } : null);
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    expect(host.querySelectorAll(".cmux-crsm-item")).toHaveLength(2);
    const input = host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, term);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelectorAll(".cmux-crsm-item")).toHaveLength(1);
    expect(host.querySelector(".cmux-crsm-item")?.textContent).toContain("cached match");
    await act(async () => finish([sessions[0], { ...row, label: "updated match" }]));
    expect(host.querySelectorAll(".cmux-crsm-item")).toHaveLength(1);
    expect(host.querySelector(".cmux-crsm-item")?.textContent).toContain("updated match");
  });
});

it.each(["terminal", "composer", "new input"])("returns from the history search to the %s on Escape", async mode => {
  const previous = useUiStore.getState();
  const terminal = document.body.appendChild(document.createElement("textarea"));
  terminal.className = "xterm-helper-textarea";
  const composer = document.body.appendChild(document.createElement("textarea"));
  composer.dataset.composerSession = "original";
  const unregister = focusController.registerTerminal("original", {
    focus: () => terminal.focus(),
    containsActiveElement: () => document.activeElement === terminal,
    isEligible: () => true,
  });
  function Host() {
    const [open, setOpen] = useState(true);
    return <CrsmPalette open={open} onClose={() => setOpen(false)} />;
  }
  try {
    useUiStore.getState().setActivePaneId("original");
    (mode === "composer" ? composer : terminal).focus();
    await act(async () => root.render(<Host />));
    const search = host.querySelector("input")!;
    expect(document.activeElement).toBe(search);
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      if (mode === "new input") composer.focus();
    });
    expect(document.activeElement).toBe(mode === "terminal" ? terminal : composer);
  } finally {
    unregister();
    await act(async () => useUiStore.setState(previous));
    terminal.remove();
    composer.remove();
  }
});

describe("Ctrl+P service choices (T9)", () => {
  it("says so when a Codex conversation is reopened while its hook is off", async () => {
    mocks.invoke.mockImplementation(async (command: string, args) => command === "crsm_list_sessions"
      ? { sessions: [sessions[1]], cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false }
      : command === "agent_hooks_status" ? { version: 2, providers: [{ provider: "codex", enabled: false, state: "disabled" }] } : verified(command, args));
    const previous = useWorkspaceListStore.getState();
    useWorkspaceListStore.setState({
      activeWorkspaceId: "ws",
      workspaces: [{
        id: "ws", name: "fixture", createdAt: 0, status: "running", gridTemplateId: "1x1",
        panes: [{
          id: "anchor", agentId: "shell-starter", sessionId: "anchor-pty", activeTabId: "anchor-tab",
          tabs: [{ id: "anchor-tab", agentId: "shell-starter", sessionId: "anchor-pty", type: "terminal" }],
        }],
      }],
    });
    const addPane = vi.spyOn(useWorkspaceLayoutStore.getState(), "addPaneToWorkspaceWithOptions")
      .mockImplementation(() => {});
    try {
      await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
      await vi.waitFor(() => expect(host.querySelector(".cmux-crsm-item")).toBeTruthy());
      await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-target-button")]
        .find(button => button.textContent?.startsWith("Codex"))!.click());
      await act(async () => host.querySelector<HTMLButtonElement>(".cmux-crsm-item")!.click());
      expect(addPane).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(useToastStore.getState().toasts.some(({ message }) => message.includes("見分けられません"))).toBe(true));
    } finally {
      addPane.mockRestore();
      __resetToastStoreForTests();
      useWorkspaceListStore.setState({ activeWorkspaceId: previous.activeWorkspaceId, workspaces: previous.workspaces });
    }
  });

  it("passes the collaboration flag from the selected Claude history row", async () => {
    const marked = { ...sessions[0], transcript_path: "/synthetic/log.jsonl", launch_profile: {collab: {codex: {}}} };
    mocks.invoke.mockImplementation(async (command: string, args) =>
      command === "crsm_list_sessions" ? {
        sessions: [marked], cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false,
      } : verified(command, args));
    const previous = useWorkspaceListStore.getState();
    useWorkspaceListStore.setState({
      activeWorkspaceId: "ws",
      workspaces: [{
        id: "ws", name: "fixture", createdAt: 0, status: "running", gridTemplateId: "1x1",
        panes: [{
          id: "anchor", agentId: "shell-starter", sessionId: "anchor-pty", activeTabId: "anchor-tab",
          tabs: [{ id: "anchor-tab", agentId: "shell-starter", sessionId: "anchor-pty", type: "terminal" }],
        }],
      }],
    });
    const addPane = vi.spyOn(useWorkspaceLayoutStore.getState(), "addPaneToWorkspaceWithOptions")
      .mockImplementation(() => {});
    try {
      await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
      await vi.waitFor(() => expect(host.querySelector(".cmux-crsm-item")).toBeTruthy());
      await act(async () => host.querySelector<HTMLButtonElement>(".cmux-crsm-item")!.click());
      expect(addPane).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({
        launchEnv: {
          MYCMUX_AGENT_KIND: "claude", MYCMUX_RESUME: "claude",
          MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_SESSION_ID: marked.id,
        },
      }));
    } finally {
      addPane.mockRestore();
      useWorkspaceListStore.setState({ activeWorkspaceId: previous.activeWorkspaceId, workspaces: previous.workspaces });
    }
  });

  it("says which conversations the list cannot show, for the services in use", async () => {
    useCliAccountStore.setState({ profiles: [{ id: "codex-fixture", provider: "codex" } as never] });
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    await vi.waitFor(() => expect(host.textContent).toContain(launcherStrings.listScopeAccount), { timeout: 5000 });
    expect(host.textContent).toContain(launcherStrings.listScopeContinueElsewhere(["agy"]));
    expect(host.textContent).not.toContain("Grok・agy");
    await act(async () => { useSettingsStore.getState().setAgentServiceVisible("grok", false); useSettingsStore.getState().setAgentServiceVisible("codex", false); });
    expect(host.textContent).toContain(launcherStrings.listScopeContinueElsewhere(["agy"]));
    expect(host.textContent).not.toContain(launcherStrings.listScopeAccount);
  });

  it("points at no hidden rows and mentions account tabs only when an account exists", async () => {
    useCliAccountStore.setState({ profiles: [] });
    useSettingsStore.setState({ launcherHiddenIds: ["resume"] });
    try {
      await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
      await vi.waitFor(() => expect(host.textContent).toContain(launcherStrings.listScopeNotListed(["agy"])), { timeout: 5000 });
      expect(host.textContent).not.toContain(launcherStrings.listScopeContinueElsewhere(["agy"]));
      expect(host.textContent).not.toContain(launcherStrings.listScopeAccount);
    } finally {
      useSettingsStore.setState({ launcherHiddenIds: [] });
    }
  });

  it.each([
    ["Grok", "grok", { MYCMUX_AGENT_KIND: "grok", MYCMUX_HANDOFF: "grok" }],
    ["agy", "agy", { MYCMUX_LAUNCH_TARGET: "agy", MYCMUX_HANDOFF: "agy" }],
  ])("hands a history row to %s, which can only receive", async (title, target, env) => {
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "crsm_list_sessions" ? {
        sessions: [sessions[1]], cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false,
      } : command === "crsm_create_handoff" ? { path: "/synthetic/note.md" } : null);
    const previous = useWorkspaceListStore.getState();
    useWorkspaceListStore.setState({
      activeWorkspaceId: "ws",
      workspaces: [{
        id: "ws", name: "fixture", createdAt: 0, status: "running", gridTemplateId: "1x1",
        panes: [{
          id: "anchor", agentId: "shell-starter", sessionId: "anchor-pty", activeTabId: "anchor-tab",
          tabs: [{ id: "anchor-tab", agentId: "shell-starter", sessionId: "anchor-pty", type: "terminal" }],
        }],
      }],
    });
    const addPane = vi.spyOn(useWorkspaceLayoutStore.getState(), "addPaneToWorkspaceWithOptions")
      .mockImplementation(() => {});
    try {
      await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
      await vi.waitFor(() => expect(host.querySelector(".cmux-crsm-item")).toBeTruthy());
      const button = [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-target-button")]
        .find(item => item.textContent?.startsWith(title))!;
      await act(async () => button.click());
      await act(async () => host.querySelector<HTMLButtonElement>(".cmux-crsm-item")!.click());
      await vi.waitFor(() => expect(addPane).toHaveBeenCalled());
      expect(mocks.invoke).toHaveBeenCalledWith("crsm_create_handoff", expect.objectContaining({ fromKind: "codex", targetKind: target }));
      expect(addPane).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({
        agentKind: undefined,
        launchEnv: {
          ...env, MYCMUX_HANDOFF_FROM: "codex", MYCMUX_HANDOFF_PROMPT_FILE: "/synthetic/note.md",
          MYCMUX_HANDOFF_FROM_SESSION: "codex-record", MYCMUX_HANDOFF_LAUNCH_KIND: "handoff",
        },
      }));
    } finally {
      addPane.mockRestore();
      useWorkspaceListStore.setState({ activeWorkspaceId: previous.activeWorkspaceId, workspaces: previous.workspaces });
    }
  });

  it("removes target/filter choices, moves a hidden target, and keeps all recorded sessions", async () => {
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    await vi.waitFor(() => expect(host.querySelectorAll(".cmux-crsm-item")).toHaveLength(3), { timeout: 5000 });
    const radios = () => [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-target-button")];
    expect(radios().some(button => button.textContent?.startsWith("claude-codex"))).toBe(true);
    expect(host.textContent?.toLowerCase()).not.toContain("hybrid");
    const claudeCodexItem = [...host.querySelectorAll(".cmux-crsm-item")].find(el => el.textContent?.includes("claude-codex-record"))!;
    expect(claudeCodexItem).toBeDefined();
    const ariaLabels = [...claudeCodexItem.querySelectorAll("[aria-label]")].map(el => el.getAttribute("aria-label"));
    expect(ariaLabels).toContain("変更ファイル: 1件");
    expect(ariaLabels).toContain("未完了タスク: 1件");
    expect(ariaLabels.some(a => a?.includes("Modified files") || a?.includes("Incomplete tasks"))).toBe(false);
    expect([...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-filter-button")].map(b => b.textContent)).toEqual([
      "すべて", "Claude Code", "Codex", "claude-codex", "Grok",
    ]);
    await act(async () => radios().find(button => button.textContent?.startsWith("Codex"))!.click());
    expect(radios().find(button => button.getAttribute("aria-checked") === "true")!.textContent).toContain("Codex");
    await act(async () => useSettingsStore.getState().setAgentServiceVisible("codex", false));
    expect(radios()).toHaveLength(4);
    expect(radios().find(button => button.getAttribute("aria-checked") === "true")!.textContent).toContain("Claude Code");
    const filters = [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-filter-button")];
    expect(filters).toHaveLength(4);
    expect(filters.some(button => button.textContent === "Codex")).toBe(false);
    expect(host.querySelectorAll(".cmux-crsm-item")).toHaveLength(3);
    expect(host.textContent).toContain("codex-record");
    expect(useSettingsStore.getState().crsmShowCodex).toBe(true);
    await act(async () => { useSettingsStore.getState().setAgentServiceVisible("claude", false); useSettingsStore.getState().setAgentServiceVisible("claude-codex", false); });
    expect(radios().map(button => button.textContent)).toEqual([expect.stringMatching(/^Grok/), expect.stringMatching(/^agy/)]);
    await act(async () => { useSettingsStore.getState().setAgentServiceVisible("grok", false); useSettingsStore.getState().setAgentServiceVisible("agy", false); });
    expect(radios()).toHaveLength(0);
    expect(host.querySelectorAll(".cmux-crsm-filter-button")).toHaveLength(1);
    expect(host.querySelectorAll(".cmux-crsm-item")).toHaveLength(3);
    const count = mocks.invoke.mock.calls.length;
    await act(async () => host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(mocks.invoke.mock.calls.slice(count).some(([command]) => command === "crsm_create_handoff")).toBe(false);
  });

  it("S1F2R-012: renders Japanese labels for real Claude live and index history sources without leaving English live or archive tags", async () => {
    const baseClaude = sessions.find(s => s.kind === "claude")!;
    const variants: CrsmSessionEntry[] = (["claude-live", "claude-index"] as const).map((source, index) => ({
      ...baseClaude,
      source,
      id: `mock-history-${index}`,
      label: `北斗学院 ${index}`,
      preview: `サンプル企画 ${index}`,
    }));
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "crsm_list_sessions"
        ? { sessions: variants, cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false }
        : command.startsWith("plugin:path|") ? "/synthetic" : null,
    );
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    await vi.waitFor(() => expect(host.querySelectorAll(".cmux-crsm-item")).toHaveLength(2), { timeout: 5000 });
    const lines = [...host.querySelectorAll(".cmux-crsm-item")].map(el => el.textContent ?? "");
    expect(lines.some(line => line.includes("記録ファイル"))).toBe(true);
    expect(lines.some(line => line.includes("履歴一覧"))).toBe(true);
    expect(lines.some(line => /\b(live|archive)\b/i.test(line))).toBe(false);
  });
});

describe("Ctrl+P opens the chosen conversation", () => {
  const grok: CrsmSessionEntry = {
    ...sessions[0], kind: "grok", id: "01300000-0000-4000-b000-000000000011", account_id: null,
    label: "北斗学院", preview: "ひかりスタの修正案", source: "grok-summary",
    transcript_path: "/synthetic/updates.jsonl",
  };
  const rows = () => [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-item")];
  const targets = () => [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-target-button")];
  const filters = () => [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-filter-button")];
  const addPane = () => useWorkspaceLayoutStore.getState().addPaneToWorkspaceWithOptions;

  beforeEach(() => {
    mocks.invoke.mockClear();
    mocks.openLocal.mockClear();
    mocks.openPeer.mockClear();
    const previous = useWorkspaceListStore.getState();
    const profiles = useCliAccountStore.getState().profiles;
    useCliAccountStore.setState({ profiles: [] });
    useWorkspaceListStore.setState({
      activeWorkspaceId: "ws",
      workspaces: [{
        id: "ws", name: "fixture", createdAt: 0, status: "running", gridTemplateId: "1x1",
        panes: [{
          id: "anchor", agentId: "shell-starter", sessionId: "anchor-pty", activeTabId: "anchor-tab",
          tabs: [{ id: "anchor-tab", agentId: "shell-starter", sessionId: "anchor-pty", type: "terminal" }],
        }],
      }],
    });
    const spy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addPaneToWorkspaceWithOptions")
      .mockReturnValue("history-pty");
    return () => {
      spy.mockRestore();
      useWorkspaceListStore.setState({ activeWorkspaceId: previous.activeWorkspaceId, workspaces: previous.workspaces });
      useCliAccountStore.setState({ profiles });
    };
  });

  async function show(records: CrsmSessionEntry[], check: unknown = {
    status: "ready", kind: "grok", id: grok.id, account_id: null, cwd: "/original",
  }) {
    mocks.invoke.mockImplementation(async (command: string, args) =>
      command === "crsm_list_sessions" ? {
        sessions: records, cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false,
      } : command === "crsm_check_grok_resume" ? check : verified(command, args));
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
  }

  const oldCodex: CrsmSessionEntry = {
    ...sessions[1], id: "00000000-0000-4000-8000-000000000009", label: "北斗学院",
    last_activity: "2026-08-01T00:00:00Z", preview: "ひかりスタの校正", source: "codex-state",
    transcript_path: "/synthetic/rollout.jsonl.zst", compressed: true,
  };
  const loadMore = () => host.querySelector<HTMLButtonElement>(".cmux-crsm-load-more");
  const search = async (value: string) => {
    const field = host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const enter = () => act(async () => {
    host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });

  function useSearchTimers() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  }
  const finishSearch = () => act(async () => { await vi.advanceTimersByTimeAsync(500); });

  it("yields between batches and cancels a stale search without opening its rows", async ({ onTestFinished }) => {
    const first = "a".repeat(33);
    const next = "ひかりスタ".repeat(24);
    const preview = "文".repeat(2900);
    const records = Array.from({ length: 880 }, (_, i) => ({
      ...sessions[1], id: String(i), label: "row-" + i,
      preview: preview + (i === 0 ? first : i === 878 ? next : ""),
    }));
    const readTail = vi.fn(() => preview);
    Object.defineProperty(records[879], "preview", { get: readTail });
    await show(records);
    readTail.mockClear();
    useSearchTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    await search(first);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(readTail).not.toHaveBeenCalled();
    await search(next);
    expect(host.querySelector("input")!.value).toBe(next);
    expect(host.querySelector('[aria-busy="true"]')).toBeTruthy();
    await act(async () => rows()[0].click());
    expect(addPane()).not.toHaveBeenCalled();
    await finishSearch();
    expect(readTail).toHaveBeenCalledOnce();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain("row-878");
    expect(addPane()).not.toHaveBeenCalled();
    await enter();
    expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({ agentSessionId: "878" }));
  });

  it.each([false, true])("does not open a conversation for the Enter that accepts a conversion on a Mac (searching=%s)", async searching => {
    await show([{ ...sessions[1], id: "0", label: "ひかりスタ", preview: "" }]);
    useSearchTimers();
    try {
      await search("ひかり");
      if (!searching) await finishSearch();
      // WebKit ends the composition first, then reports the key that ended it.
      const press = (keyCode: number) => act(async () => {
        host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode, bubbles: true }));
      });
      await press(229);
      await finishSearch();
      expect(addPane()).not.toHaveBeenCalled();
      await press(13);
      await finishSearch();
      expect(addPane()).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("opens the first result once the search that Enter was pressed in ends (retyped=%s)", async retyped => {
    const next = "ひかりスタ".repeat(24);
    await show(Array.from({ length: 880 }, (_, i) => ({
      ...sessions[1], id: String(i), label: "row-" + i, preview: "文".repeat(2900) + (i === 878 ? next : ""),
    })));
    const { close } = useDashboardViewStore.getState();
    const closed = vi.fn();
    useDashboardViewStore.setState({ open: true, close: closed });
    useSearchTimers();
    try {
      await search(next);
      await enter();
      expect(addPane()).not.toHaveBeenCalled();
      if (retyped) { await search("row"); await search(next); }
      await finishSearch();
      expect(addPane()).toHaveBeenCalledTimes(retyped ? 0 : 1);
      if (!retyped) expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({ agentSessionId: "878" }));
      expect(closed).toHaveBeenCalledTimes(retyped ? 0 : 1);
    } finally {
      vi.useRealTimers();
      useDashboardViewStore.setState({ open: false, close });
    }
  });

  it.each([1, 2])("opens the first of %i matches once even if the pointer moves over a stale row", async count => {
    const query = "ひかりスタ";
    await show(Array.from({ length: 65 + count }, (_, i) => ({
      ...sessions[1], id: String(i), label: "row-" + i, preview: i >= 65 ? query : "",
      last_activity: new Date(Date.UTC(2026, 8, 3) - i * 60_000).toISOString(),
    })));
    useSearchTimers();
    try {
      await search(query);
      expect(host.querySelector('[aria-busy="true"]')).toBeTruthy();
      await enter();
      await act(async () => { rows()[1].dispatchEvent(new MouseEvent("mousemove", { bubbles: true })); });
      expect(addPane()).not.toHaveBeenCalled();
      await finishSearch();
      expect(addPane()).toHaveBeenCalledTimes(1);
      expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({ agentSessionId: "65" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["summary only", "missing folder"])("keeps the first result selected for a second Enter (%s)", async reason => {
    const query = "ひかりスタ";
    const summary = reason === "summary only";
    await show(Array.from({ length: 67 }, (_, i) => ({
      ...sessions[0], id: String(i), label: "row-" + i, preview: i >= 65 ? query : "",
      last_activity: new Date(Date.UTC(2026, 8, 3) - i * 60_000).toISOString(),
      transcript_path: summary && i === 65 ? null : `/synthetic/${i}.jsonl`,
      summary_file: summary && i === 65 ? "/synthetic/summary.md" : null,
    })));
    const base = mocks.invoke.getMockImplementation()!;
    let missing = !summary;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "crsm_create_handoff") return { path: "/synthetic/note.md" };
      if (cmd === "session_open_check" && missing) {
        missing = false;
        return { status: "missing_folder", message: "元のフォルダがありません" };
      }
      return base(cmd, args);
    });
    useSearchTimers();
    try {
      await search(query);
      expect(host.querySelector('[aria-busy="true"]')).toBeTruthy();
      await enter();
      await act(async () => { rows()[1].dispatchEvent(new MouseEvent("mousemove", { bubbles: true })); });
      await finishSearch();
      expect(host.textContent).toContain(summary ? "同じ履歴をもう一度" : "元のフォルダがありません");
      expect(addPane()).not.toHaveBeenCalled();
      expect(rows()[0].classList.contains("is-active")).toBe(true);
      await enter();
      expect(addPane()).toHaveBeenCalledExactlyOnceWith("ws", "anchor", "right", expect.objectContaining(summary
        ? { launchEnv: expect.objectContaining({ MYCMUX_HANDOFF_FROM_SESSION: "65" }) }
        : { agentSessionId: "65" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches the original Fuse rows and order across fields, edits and chunk boundaries", async ({ onTestFinished }) => {
    const long = Array.from({ length: 120 }, (_, i) => String.fromCharCode(0x4e00 + i)).join("");
    const fields: Partial<CrsmSessionEntry>[] = [
      { label: "HikAriSta" }, { preview: "前".repeat(500) + "北斗学院の説明" },
      { id: "Identity-1234" }, { cwd: "/Work/Foo Bar" }, { label: "  ", cwd: "  ", preview: "  " },
      { preview: long.slice(0, 20) }, { preview: long.slice(0, 21) },
      { preview: long.slice(11, 32) }, { preview: long.slice(12, 33) },
      { preview: long.slice(43, 64) }, { preview: long.slice(44, 65) },
      { preview: long.slice(99) }, { preview: long.slice(0, 15) + "X" + long.slice(16) },
      { preview: "012345" }, { preview: "01235" }, { preview: "01X23Y45" },
    ];
    const records = fields.map((field, index) => ({
      ...sessions[1], id: String(index), label: "row-" + index, preview: "",
      last_activity: new Date(2026, 0, index + 1).toISOString(), ...field,
    }));
    await show(records);
    useSearchTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const original = new Fuse([...records].reverse(), {
      keys: ["label", "preview", "cwd", "id", "kind"],
      threshold: 0.35, ignoreLocation: true, includeMatches: true, shouldSort: false,
    });
    for (const query of [
      "hikarista", "北斗の説明", "北十学院", "IDENTITY", "foo bar", " X ", "CODEX", "01", "012345",
      ...[31, 32, 33, 63, 64, 65, 120].map(length => long.slice(0, length)),
    ]) {
      await search(query);
      await finishSearch();
      expect(rows().map(row => row.querySelector<HTMLElement>("[title]")!.title), query)
        .toEqual(original.search(query).map(({ item }) => item.label));
    }
  });

  it("leaves modified page and line keys to the search field and retains plain jumps", async () => {
    await show(sessions);
    await search("record");
    const input = host.querySelector("input")!;
    const press = async (key: string, modifiers: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, ...modifiers, bubbles: true, cancelable: true });
      await act(async () => { input.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await press("End")).toBe(true);
    expect(rows()[2].classList.contains("is-active")).toBe(true);
    for (const key of ["Home", "End", "PageUp", "PageDown"]) {
      expect(await press(key, { shiftKey: true })).toBe(false);
      expect(await press(key, { ctrlKey: true })).toBe(false);
      expect(rows()[2].classList.contains("is-active")).toBe(true);
    }
    expect(await press("Home")).toBe(true);
    expect(rows()[0].classList.contains("is-active")).toBe(true);
  });

  it("replaces an empty first page with loading while the deep search is pending", async () => {
    await show([]);
    expect(host.textContent).toContain(launcherStrings.resumeEmpty);
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    mocks.invoke.mockImplementation(async (cmd, args) =>
      cmd === "crsm_list_sessions" && args.scope === "deep" ? pending : null);
    await act(async () => loadMore()!.click());
    expect(host.textContent).toContain(launcherStrings.resumeLoading);
    expect(host.textContent).not.toContain(launcherStrings.resumeEmpty);
    await act(async () => finish({ sessions: [oldCodex] }));
    expect(rows()[0].textContent).toContain(oldCodex.label);
    expect(host.textContent).not.toContain(launcherStrings.resumeLoading);
    expect(host.textContent).not.toContain(launcherStrings.resumeEmpty);
  });

  it("searches 7,000 rows for one character and releases the deep results and notice on close", async ({ onTestFinished }) => {
    const recent = Array.from({ length: 1_000 }, (_, i) => ({
      ...sessions[1], label: "recent-" + i, id: String(i), cwd: "/synthetic",
    }));
    const all = [...recent, ...Array.from({ length: 5_999 }, (_, i) => ({
      ...oldCodex, label: "older-" + i, preview: "文".repeat(500), id: "older-" + i,
    })), oldCodex];
    const notice = "引き継ぎで始めた古い会話は 37 件出ていません";
    useCliAccountStore.setState({ profiles: [{ id: "fixture", provider: "codex" } as never] });
    const list = vi.fn((args: { scope?: string }) => ({
      sessions: args.scope === "deep" ? all : recent, cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(),
      cacheTtlMs: 60_000, refreshing: false, codexNotice: args.scope === "deep" ? notice : undefined,
    }));
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "crsm_list_sessions" ? list(args) : null);
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    expect(list).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ limit: 1_000 }));
    expect(loadMore()?.textContent).toContain("1000 件");
    useSearchTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    await search("校");
    await finishSearch();
    expect(rows()).toHaveLength(0);
    expect(loadMore()?.textContent).toContain("過去分も読み込んで検索");
    await act(async () => loadMore()!.click());
    await finishSearch();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 10_000, scope: "deep" }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain(oldCodex.label);
    expect(host.textContent).not.toContain("codex-state");
    expect(host.textContent?.split(launcherStrings.listScopeAccount)).toHaveLength(2);
    expect(host.textContent?.split(notice)).toHaveLength(2);
    expect(host.textContent!.indexOf(notice)).toBeGreaterThan(host.textContent!.indexOf(oldCodex.label));
    await search("");
    expect(host.querySelector(".cmux-crsm-cwd-chip")?.textContent).toContain("7000");
    expect(rows().length).toBeLessThan(100);
    await search("北");
    await finishSearch();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].querySelector(".cmux-match")?.textContent).toBe("北");
    await act(async () => root.render(<CrsmPalette open={false} onClose={vi.fn()} />));
    expect(await autoRefreshCrsmSessions()).toHaveLength(1_000);
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    expect(host.textContent).not.toContain(notice);
    expect(host.textContent).not.toContain(oldCodex.label);
    await search("");
    expect(loadMore()?.textContent).toContain("1000 件");
    expect(list).toHaveBeenCalledTimes(3);
  });

  it.each(["automatic", "manual"])("keeps the %s folder filter when loading older Codex rows", async mode => {
    const cwd = "C:\\Projects\\Work";
    const recent = { ...sessions[1], cwd };
    const other = { ...sessions[0], cwd: "D:\\Projects\\Work" };
    const [ws] = useWorkspaceListStore.getState().workspaces;
    const [pane] = ws.panes;
    const { activePaneId } = useUiStore.getState();
    useWorkspaceListStore.setState({ workspaces: [{ ...ws, panes: [{ ...pane, cwd }] }] });
    useUiStore.setState({ activePaneId: mode === "automatic" ? pane.sessionId : null });
    try {
      await show([recent, other]);
      const chips = () => [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-cwd-chip")];
      if (mode === "manual") await act(async () => chips().find(chip => chip.title === cwd)!.click());
      expect(rows()).toHaveLength(1);
      expect(rows()[0].textContent).toContain(recent.label);
      const expanded = [
        { ...recent, cwd: "\\\\?\\" + cwd },
        { ...oldCodex, cwd: "C:/Projects/Work" },
        other,
      ];
      mocks.invoke.mockImplementation(async cmd => cmd === "crsm_list_sessions" ? { sessions: expanded } : null);
      await search("o");
      await act(async () => loadMore()!.click());
      expect(chips()).toHaveLength(2);
      const selected = chips().filter(chip => chip.classList.contains("is-active"));
      expect(selected).toHaveLength(1);
      expect(selected[0].textContent).toContain("2");
      expect(rows()).toHaveLength(2);
      expect(rows()[0].textContent).toContain(recent.label);
      expect(rows()[1].textContent).toContain(oldCodex.label);
    } finally {
      await act(async () => useUiStore.setState({ activePaneId }));
    }
  });

  it("shows the previous results and one warning when old Codex records cannot be read", async () => {
    const notice = "1 週間より前の Codex の会話は出せませんでした";
    await show([sessions[0], sessions[1]]);
    mocks.invoke.mockImplementation(async cmd => cmd === "crsm_list_sessions"
      ? { sessions: [sessions[0], sessions[1]], codexNotice: notice } : null);
    await act(async () => loadMore()!.click());
    expect(rows()).toHaveLength(2);
    expect(host.textContent?.split(notice)).toHaveLength(2);
  });

  it("does not restore deep rows from a late answer after closing and reopening", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    await show([sessions[1]]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) =>
      cmd === "crsm_list_sessions" && args.limit === 10_000 ? pending : base(cmd, args));
    await act(async () => loadMore()!.click());
    await act(async () => root.render(<CrsmPalette open={false} onClose={vi.fn()} />));
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    await act(async () => finish({ sessions: [oldCodex], codexNotice: "stale" }));
    expect(rows()[0].textContent).toContain(sessions[1].label);
    expect(host.textContent).not.toContain("stale");
    expect(loadMore()?.disabled).toBe(false);
    expect((await autoRefreshCrsmSessions())[0].id).toBe(sessions[1].id);
  });

  it("does not replace a deep result when a previous recent refresh finishes", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    mocks.invoke.mockImplementation(async (cmd, args) => cmd !== "crsm_list_sessions" ? null
      : args.scope === "deep" ? { sessions: [oldCodex] }
      : args.autoRefresh ? pending
      : { sessions: [sessions[0]], refreshing: true, cacheGeneratedAtMs: Date.now() });
    await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
    await act(async () => loadMore()!.click());
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "session_open_check"
      ? { status: "missing_record", message: "この会話の記録が見つかりません" } : verified(cmd, args));
    await enter();
    await act(async () => finish({ sessions: [sessions[1]], cacheGeneratedAtMs: Date.now() }));
    expect(host.textContent).toContain("この会話の記録が見つかりません");
    expect(rows()[0].textContent).toContain(oldCodex.label);
    expect(loadMore()).toBeNull();
  });

  it("passes the verified record for a configured Codex store to this pane only", async () => {
    const source_path = "/chosen/sessions/rollout-" + oldCodex.id + ".jsonl.zst";
    await show([{ ...oldCodex, source_path, transcript_path: source_path }]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "session_open_check"
      ? { ...args, status: "ready", account_id: null, codex_source: source_path } : base(cmd, args));
    await enter();
    expect(mocks.invoke).toHaveBeenCalledWith("session_open_check", {
      kind: "codex", id: oldCodex.id, cwd: oldCodex.cwd, accountId: null, sourcePath: source_path,
    });
    expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({
      agentKind: "codex", cwd: oldCodex.cwd, agentSessionId: oldCodex.id,
      launchEnv: { MYCMUX_AGENT_KIND: "codex", MYCMUX_LAUNCH_KIND: "list-resume",
        MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: oldCodex.id, MYCMUX_CODEX_LIST_SOURCE: source_path },
    }));
  });

  it("opens Claude in the original project after a directory change", async () => {
    const row = { ...sessions[0], cwd: "/later", transcript_path: "/synthetic/record.jsonl" };
    await show([row]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "session_open_check"
      ? { ...args, status: "ready", account_id: null, cwd: "/start" } : base(cmd, args));
    await enter();
    expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({
      agentKind: row.kind, agentSessionId: row.id, cwd: "/start",
    }));
  });

  it("only offers Codex for a compressed conversation, even with a pinned target or Enter", async () => {
    await show([sessions[0], oldCodex, { ...oldCodex, account_id: "private", id: "other" }]);
    expect(rows()).toHaveLength(2);
    await act(async () => targets().find(button => button.textContent?.startsWith("Grok"))!.click());
    await act(async () => rows()[1].click());
    expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({
      agentKind: "codex", cwd: oldCodex.cwd, agentSessionId: oldCodex.id,
      launchEnv: { MYCMUX_AGENT_KIND: "codex", MYCMUX_LAUNCH_KIND: "list-resume",
        MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: oldCodex.id },
    }));
    await act(async () => rows()[1].focus());
    expect(host.textContent).toContain("圧縮");
    expect(host.textContent).toContain("ほかの AI に引き継げません");
    expect(targets().filter(button => !button.disabled).map(button => button.textContent)).toEqual([expect.stringMatching(/^Codex/)]);
    await act(async () => targets()[0].click());
    await enter();
    expect(addPane()).toHaveBeenCalledTimes(2);
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "crsm_create_handoff")).toBe(false);
    expect(mocks.invoke).toHaveBeenCalledWith("session_open_check", {
      kind: "codex", id: oldCodex.id, cwd: oldCodex.cwd, accountId: null,
    });
  });

  it.each([
    ["missing_record", "この会話の記録が見つかりません"],
    ["missing_folder", "元のフォルダがありません"],
    ["ambiguous_record", "同じ番号の記録が複数あるため、この会話を開けません"],
  ])("does not open a cached Codex row after a %s response", async (status, message) => {
    await show([oldCodex]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "session_open_check" ? { status, message } : base(cmd, args));
    await enter();
    expect(addPane()).not.toHaveBeenCalled();
    expect(host.textContent).toContain(message);
  });

  it("keeps the palette open on a timeout and ignores a late verification", async () => {
    await show([oldCodex]);
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "session_open_check" ? pending : base(cmd, args));
    vi.useFakeTimers();
    try {
      await enter();
      await act(async () => { await vi.advanceTimersByTimeAsync(6_001); });
      expect(host.textContent).toContain(launcherStrings.resumeCheckFailed);
      await act(async () => finish({ ...oldCodex, status: "ready", account_id: null }));
      expect(addPane()).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores repeated clicks and an answer received after closing during the record check", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    await show([oldCodex]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "session_open_check" ? pending : base(cmd, args));
    await act(async () => { rows()[0].click(); rows()[0].click(); });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "session_open_check")).toHaveLength(1);
    await act(async () => root.render(<CrsmPalette open={false} onClose={vi.fn()} />));
    await act(async () => finish({ ...oldCodex, status: "ready", account_id: null }));
    expect(addPane()).not.toHaveBeenCalled();
  });

  it("focuses the existing local tab by its terminal ID even if the record is gone", async () => {
    const [ws] = useWorkspaceListStore.getState().workspaces;
    const [pane] = ws.panes;
    useWorkspaceListStore.setState({ workspaces: [{ ...ws, panes: [{ ...pane, tabs: [
      ...pane.tabs,
      { ...pane.tabs[0], id: "wrong", sessionId: "wrong-pty", agentKind: "claude", agentSessionId: oldCodex.id },
      { ...pane.tabs[0], id: "right", sessionId: "owned-pty", agentKind: "codex", agentSessionId: oldCodex.id },
    ] }] }] });
    await show([oldCodex]);
    await enter();
    expect(mocks.openLocal).toHaveBeenCalledWith("owned-pty");
    expect(addPane()).not.toHaveBeenCalled();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "session_open_check")).toBe(false);
  });

  it.each(["ready", "missing_folder"])("resumes a conversation its CLI has left behind in a shell (record %s)", async status => {
    const [ws] = useWorkspaceListStore.getState().workspaces;
    const [pane] = ws.panes;
    useWorkspaceListStore.setState({ workspaces: [{ ...ws, panes: [{ ...pane, tabs: [
      ...pane.tabs,
      { ...pane.tabs[0], id: "cut", sessionId: "cut-pty", agentKind: "codex", agentSessionId: oldCodex.id },
    ] }] }] });
    const metadata = usePaneMetadataStore.getState();
    metadata.setMetadata("cut-pty", { agentKind: "codex", agentSessionId: oldCodex.id });
    metadata.setLiveAgent("cut-pty", "codex", true);
    metadata.setLiveAgent("cut-pty", null, true);
    await show([oldCodex]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => cmd === "session_open_check" && status !== "ready"
      ? { status, message: "元のフォルダがありません" } : base(cmd, args));
    await enter();
    expect(mocks.openLocal).not.toHaveBeenCalled();
    const old = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.find(tab => tab.id === "cut")!;
    if (status === "ready") {
      expect(addPane()).toHaveBeenCalledExactlyOnceWith("ws", "anchor", "right", expect.objectContaining({
        agentKind: "codex", agentSessionId: oldCodex.id,
      }));
      // Two tabs with one conversation would both resume it after a restart.
      expect(old.agentSessionId).toBeUndefined();
      expect(usePaneMetadataStore.getState().metadata["cut-pty"].agentSessionId).toBeUndefined();
    } else {
      expect(addPane()).not.toHaveBeenCalled();
      expect(old.agentSessionId).toBe(oldCodex.id);
    }
    usePaneMetadataStore.getState().removeMetadata("cut-pty");
  });

  it.each([
    ["a shell its CLI left in the middle of a reply", "cut", true, null, true],
    ["a reply that ended", "idle", true, null, false],
    ["a tab that has not started since the restart", "cut", false, null, false],
    ["a CLI that has come back", "cut", true, "codex", false],
  ] as const)("says what to do about a conversation in another window only for %s", async (_name, kind, alive, live, told) => {
    const tab = { agent_id: "shell-starter", tab_id: "peer-tab", session_id: "peer-pty",
      agent_kind: "codex", agent_session_id: oldCodex.id, pty_alive: alive, live_agent_kind: live };
    const peer = { window_label: "mycmux-w1", pending: false,
      workspaces: [{ id: "peer", name: "peer", panes: [{ id: "p", tabs: [tab] }] }] };
    await show([oldCodex]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) =>
      cmd === "get_window_tab_index" || cmd === "get_window_fragments" ? [peer] : base(cmd, args));
    useSessionAttentionStore.setState({ seatBySession: { "peer-pty": { kind } as never } });
    mocks.openPeer.mockResolvedValueOnce(undefined);
    try {
      await enter();
      expect(mocks.openPeer).toHaveBeenCalledWith(peer.window_label, tab.session_id);
      expect(addPane()).not.toHaveBeenCalled();
      expect(host.textContent?.includes(launcherStrings.resumeTabWithoutAgent)).toBe(told);
    } finally {
      useSessionAttentionStore.setState({ seatBySession: {} });
    }
  });

  it.each([
    ["cut", { ptyAlive: true, liveAgentKind: null }, true],
    ["idle", { ptyAlive: true, liveAgentKind: null }, false],
    ["cut", { ptyAlive: true, liveAgentKind: "codex" }, false],
    ["cut", undefined, false],
  ] as const)("says what to do about a tab of this window whose CLI was not seen since the page was read again (%s, %o)", async (kind, live, told) => {
    const [ws] = useWorkspaceListStore.getState().workspaces;
    const [pane] = ws.panes;
    useWorkspaceListStore.setState({ workspaces: [{ ...ws, panes: [{ ...pane, tabs: [
      ...pane.tabs,
      { ...pane.tabs[0], id: "cut", sessionId: "cut-pty", agentKind: "codex", agentSessionId: oldCodex.id },
    ] }] }] });
    await show([oldCodex]);
    usePaneMetadataStore.setState({ volatileMetadata: live ? { "cut-pty": live as never } : {} });
    useSessionAttentionStore.setState({ seatBySession: { "cut-pty": { kind } as never } });
    mocks.openLocal.mockResolvedValueOnce(undefined);
    try {
      await enter();
      expect(mocks.openLocal).toHaveBeenCalledWith("cut-pty");
      expect(addPane()).not.toHaveBeenCalled();
      expect(host.textContent?.includes(launcherStrings.resumeTabWithoutAgent)).toBe(told);
    } finally {
      useSessionAttentionStore.setState({ seatBySession: {} });
      usePaneMetadataStore.setState({ volatileMetadata: {} });
    }
  });

  it.each([false, true])("selects a peer tab without duplicating it (opens during check %s)", async late => {
    const tab = { agent_id: "shell-starter", tab_id: "peer-tab", session_id: "peer-pty",
      agent_kind: "codex", agent_session_id: oldCodex.id, pty_alive: false };
    const peer = { window_label: "mycmux-w1", pending: false,
      workspaces: [{ id: "peer", name: "peer", panes: [{ id: "p", tabs: [tab] }] }] };
    await show([oldCodex]);
    let owned = !late;
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "get_window_tab_index" || cmd === "get_window_fragments") return owned ? [peer] : [];
      if (cmd === "session_open_check") owned = true;
      return base(cmd, args);
    });
    await enter();
    expect(mocks.openPeer).toHaveBeenCalledWith(peer.window_label, tab.session_id);
    expect(addPane()).not.toHaveBeenCalled();
  });

  it("lets the existing recovery panel handle a running conversation with no visible tab", async () => {
    await show([oldCodex]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) =>
      cmd === "get_agent_conversation_owner" ? "hidden-pty" : base(cmd, args));
    await enter();
    expect(mocks.openLocal).not.toHaveBeenCalled();
    expect(mocks.openPeer).not.toHaveBeenCalled();
    expect(addPane()).toHaveBeenCalledOnce();
    expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({
      agentSessionId: oldCodex.id,
      launchEnv: expect.objectContaining({ MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_SESSION_ID: oldCodex.id }),
    }));
  });

  it("does not start a second tab while the running owner moves between windows", async () => {
    const tab = { agent_id: "shell-starter", tab_id: "moving-tab", session_id: "moving-pty", pty_alive: true };
    const moving = { window_label: "mycmux-w1", pending: true,
      workspaces: [{ id: "peer", name: "peer", panes: [{ id: "p", tabs: [tab] }] }] };
    await show([oldCodex]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "get_agent_conversation_owner") return tab.session_id;
      if (cmd === "get_window_tab_index") return [moving];
      return base(cmd, args);
    });
    await enter();
    expect(mocks.openPeer).not.toHaveBeenCalled();
    expect(addPane()).not.toHaveBeenCalled();
    expect(host.textContent).toContain(launcherStrings.resumeCheckFailed);
  });

  it("does not start a duplicate if the owner window cannot be checked", async () => {
    await show([oldCodex]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "get_window_tab_index") throw new Error("offline");
      return base(cmd, args);
    });
    await enter();
    expect(addPane()).not.toHaveBeenCalled();
    expect(host.textContent).toContain(launcherStrings.resumeCheckFailed);
  });

  it("does not direct a default Codex row into a named account with the same live ID", async () => {
    const [ws] = useWorkspaceListStore.getState().workspaces;
    const [pane] = ws.panes;
    useWorkspaceListStore.setState({ workspaces: [{ ...ws, panes: [{ ...pane, tabs: [
      { ...pane.tabs[0], agentKind: "codex", agentSessionId: oldCodex.id, agentAccountId: "other" },
    ] }] }] });
    await show([oldCodex]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) =>
      cmd === "get_agent_conversation_owner" ? pane.tabs[0].sessionId : base(cmd, args));
    await enter();
    expect(mocks.openLocal).not.toHaveBeenCalled();
    expect(addPane()).not.toHaveBeenCalled();
    expect(host.textContent).toContain("アカウント");
  });

  it.each(["claude", "claude-codex"] as const)("opens the original and copied %s rows by their distinct IDs", async kind => {
    const records = ["000000000001", "000000000002"].map(suffix => {
      const id = "11111111-2222-4333-8444-" + suffix;
      return { ...sessions[0], kind, id, transcript_path: "/synthetic/" + id + ".jsonl" };
    });
    await show(records);
    expect(rows()).toHaveLength(2);
    for (const i of [1, 0]) {
      await act(async () => rows()[i].click());
      expect(addPane()).toHaveBeenLastCalledWith("ws", "anchor", "right", expect.objectContaining({
        agentKind: kind, agentSessionId: records[i].id,
        launchEnv: expect.objectContaining({ MYCMUX_SESSION_ID: records[i].id, MYCMUX_RESUME: kind }),
      }));
    }
  });

  it("filters Grok history independently of new tabs and the other services", async () => {
    useCliAccountStore.setState({ profiles: [{ id: "g", provider: "grok" } as never] });
    await show([sessions[0], grok]);
    expect(rows()).toHaveLength(2);
    await act(async () => useSettingsStore.getState().setLauncherItemHidden("grok-resume", true));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).not.toContain(grok.label);
    expect(filters().map((button) => button.textContent)).toEqual(["すべて", "Claude Code", "Codex", "claude-codex"]);
    expect(host.textContent).not.toContain(launcherStrings.listScopeAccount);
    await act(async () => useSettingsStore.getState().setLauncherItemHidden("grok-resume", false));
    expect(rows()).toHaveLength(2);
    expect(host.textContent).toContain(grok.label);
  });

  it("filters and searches Grok, omits named accounts and shows one account note", async () => {
    useCliAccountStore.setState({ profiles: [{ id: "g", provider: "grok" } as never] });
    await show([sessions[0], grok, { ...grok, account_id: "g", label: "private" }]);
    expect(rows()).toHaveLength(2);
    expect(host.textContent).not.toContain("private");
    expect(host.textContent).toContain("アカウントを指定したタブの会話は出ません");
    expect(host.textContent).not.toContain("Grok の会話は一覧に出ません");
    await act(async () => useCliAccountStore.setState({
      profiles: [{ id: "g", provider: "grok" } as never, { id: "c", provider: "codex" } as never],
    }));
    expect(host.textContent?.split(launcherStrings.listScopeAccount)).toHaveLength(2);
    await act(async () => filters().find(button => button.textContent === "Grok")!.click());
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain(grok.label);
    await act(async () => filters()[0].click());
    const input = host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, grok.preview);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain(grok.label);
    await act(async () => useSettingsStore.getState().setAgentServiceVisible("grok", false));
    expect(rows()).toHaveLength(0);
    expect(filters().some(button => button.textContent === "Grok")).toBe(false);
    expect(targets().some(button => button.textContent?.startsWith("Grok"))).toBe(false);
  });

  it("checks even a fresh Grok row before resuming it in its original folder", async () => {
    await show([sessions[0], grok]);
    await act(async () => targets().find(button => button.textContent?.startsWith("Codex"))!.click());
    await act(async () => rows()[1].click());
    expect(mocks.invoke).toHaveBeenCalledWith("crsm_check_grok_resume", { id: grok.id });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "crsm_create_handoff")).toBe(false);
    expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({
      agentKind: "grok", cwd: "/original", agentSessionId: grok.id,
      launchEnv: { MYCMUX_AGENT_KIND: "grok", MYCMUX_LAUNCH_KIND: "list-resume", MYCMUX_RESUME: "grok", MYCMUX_SESSION_ID: grok.id },
    }));
  });

  it("explains why Grok cannot be handed off and only resumes it on Enter", async () => {
    await show([grok]);
    expect(host.textContent).toContain("ほかの AI に引き継げません");
    const enabled = targets().filter(button => !button.disabled);
    expect(enabled).toHaveLength(1);
    expect(enabled[0].textContent).toContain("Grok");
    expect(enabled[0].getAttribute("aria-checked")).toBe("true");
    await act(async () => targets()[0].click());
    await act(async () => {
      host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "crsm_create_handoff")).toBe(false);
    expect(addPane()).toHaveBeenCalledWith("ws", "anchor", "right", expect.objectContaining({
      agentKind: "grok", agentSessionId: grok.id,
    }));
  });

  it("ignores repeated Grok clicks while checking and never opens a pane after closing", async () => {
    let resolve!: (answer: unknown) => void;
    const checking = new Promise<unknown>(done => { resolve = done; });
    await show([grok], checking);
    await act(async () => { rows()[0].click(); rows()[0].click(); });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "crsm_check_grok_resume")).toHaveLength(1);
    await act(async () => root.render(<CrsmPalette open={false} onClose={vi.fn()} />));
    await act(async () => resolve({ status: "ready", kind: "grok", id: grok.id, account_id: null, cwd: "/original" }));
    expect(addPane()).not.toHaveBeenCalled();
  });

  it.each([
    ["missing_folder", "元のフォルダがありません"],
    ["missing_record", "この会話の記録が見つかりません"],
  ])("keeps the palette open and creates no tab for a Grok %s", async (status, reason) => {
    await show([grok], { status });
    await act(async () => rows()[0].click());
    expect(addPane()).not.toHaveBeenCalled();
    expect(host.textContent).toContain(reason);
  });
});
