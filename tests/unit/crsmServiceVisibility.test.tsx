// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrsmSessionEntry } from "../../src/lib/ipc";
const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
import CrsmPalette from "../../src/components/CommandPalette/CrsmPalette";
import { launcherStrings } from "../../src/components/workspace/launcherStrings";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useCliAccountStore } from "../../src/stores/cliAccountStore";
import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import { useWorkspaceLayoutStore, useWorkspaceListStore } from "../../src/stores/workspaceStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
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
  useSettingsStore.setState({ agentServiceVisibility: {}, crsmShowClaude: true, crsmShowCodex: true, crsmShowClaudeCodex: true });
  useAgentServiceDetectionStore.setState({ detection: { status: "idle" } });
  mocks.invoke.mockImplementation(async (command: string) => command === "crsm_list_sessions" ? { sessions, cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false } : command.startsWith("plugin:path|") ? "/synthetic" : null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
describe("Ctrl+P service choices (T9)", () => {
  it("says so when a Codex conversation is reopened while its hook is off", async () => {
    mocks.invoke.mockImplementation(async (command: string) => command === "crsm_list_sessions"
      ? { sessions: [sessions[1]], cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false }
      : command === "agent_hooks_status" ? { version: 2, providers: [{ provider: "codex", enabled: false, state: "disabled" }] } : null);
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
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "crsm_list_sessions" ? {
        sessions: [marked], cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false,
      } : null);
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
          MYCMUX_SESSION_ID: marked.id,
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
    await vi.waitFor(() => expect(host.textContent).toContain(launcherStrings.listScopeCodexAccount), { timeout: 5000 });
    expect(host.textContent).toContain(launcherStrings.listScopeContinueElsewhere(["grok", "agy"]));
    await act(async () => { useSettingsStore.getState().setAgentServiceVisible("grok", false); useSettingsStore.getState().setAgentServiceVisible("codex", false); });
    expect(host.textContent).toContain(launcherStrings.listScopeContinueElsewhere(["agy"]));
    expect(host.textContent).not.toContain(launcherStrings.listScopeCodexAccount);
  });

  it("points at no hidden rows and mentions account tabs only when an account exists", async () => {
    useCliAccountStore.setState({ profiles: [] });
    useSettingsStore.setState({ launcherHiddenIds: ["resume"] });
    try {
      await act(async () => root.render(<CrsmPalette open onClose={vi.fn()} />));
      await vi.waitFor(() => expect(host.textContent).toContain(launcherStrings.listScopeNotListed(["grok", "agy"])), { timeout: 5000 });
      expect(host.textContent).not.toContain(launcherStrings.listScopeContinueElsewhere(["grok", "agy"]));
      expect(host.textContent).not.toContain(launcherStrings.listScopeCodexAccount);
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
      "すべて", "Claude Code", "Codex", "claude-codex",
    ]);
    await act(async () => radios().find(button => button.textContent?.startsWith("Codex"))!.click());
    expect(radios().find(button => button.getAttribute("aria-checked") === "true")!.textContent).toContain("Codex");
    await act(async () => useSettingsStore.getState().setAgentServiceVisible("codex", false));
    expect(radios()).toHaveLength(4);
    expect(radios().find(button => button.getAttribute("aria-checked") === "true")!.textContent).toContain("Claude Code");
    const filters = [...host.querySelectorAll<HTMLButtonElement>(".cmux-crsm-filter-button")];
    expect(filters).toHaveLength(3);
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
