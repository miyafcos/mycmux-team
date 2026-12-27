// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), dirs: { view: null, load: vi.fn(async () => {}), loading: false, scanning: false, error: null } }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../../src/stores/launcherDirsStore", () => ({ useLauncherDirsStore: (select?: (state: typeof mocks.dirs) => unknown) => select ? select(mocks.dirs) : mocks.dirs }));
import { LAUNCHABLE_AGENTS, AGENT_CATALOG } from "../../src/lib/agentCatalog";
import { agentServiceVisibilityStrings as T } from "../../src/lib/agentServiceVisibilityStrings";
import { DEFAULT_JEV_SETTINGS } from "../../src/stores/jevSettingsStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import { AgentServicesTab } from "../../src/components/settings/tabs/AgentServicesTab";
import { LauncherTab } from "../../src/components/settings/tabs/LauncherTab";
import SettingsDialog from "../../src/components/settings/SettingsDialog";
import LauncherPane from "../../src/components/workspace/LauncherPane";
import AgentSelector from "../../src/components/setup/AgentSelector";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};
let host: HTMLDivElement, root: Root;
const hiddenClaudeSession = { kind: "claude", id: "hidden-claude-session", label: "hidden-record", cwd: "/synthetic", preview: "hidden claude prompt", last_activity: "2026-10-16T00:00:00Z", source: "claude-live", source_path: "", files_modified: [], incomplete_tasks: [] };
const visibleCodexSession = { kind: "codex", id: "kept-session", label: "kept-record", cwd: "/synthetic", preview: "recorded prompt", last_activity: "2026-10-16T01:00:00Z", source: "codex-live", source_path: "", files_modified: [], incomplete_tasks: [] };
const installed = Object.fromEntries(LAUNCHABLE_AGENTS.map(({ target }) => [target, target !== "omp"]));
beforeEach(() => {
  localStorage.clear();
  useSettingsStore.setState({ agentServiceVisibility: {}, launcherHiddenIds: [], crsmShowClaude: true, crsmShowCodex: true, crsmShowClaudeCodex: true });
  useAgentServiceDetectionStore.setState({ detection: { status: "idle" } });
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => command === "detect_agent_services" ? { status: "success", installed } : command === "crsm_list_sessions" ? { sessions: [hiddenClaudeSession, visibleCodexSession], cacheAgeMs: 0, cacheGeneratedAtMs: Date.now(), cacheTtlMs: 60000, refreshing: false } : null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
async function render(node: ReactNode) { await act(async () => root.render(node)); }
const labels = () => [...host.querySelectorAll("label")];
const launch = () => <LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive={false} />;

describe("launcher and setup service choices", () => {
  it("T3 hides new-launch services, resume rows for disabled services, and existing hidden ids while retaining visible Web and resume records", async () => {
    useSettingsStore.setState({ agentServiceVisibility: { claude: false, hermes: false }, launcherHiddenIds: ["codex", "web-grok"] });
    await render(launch());
    expect(host.querySelector('button[title="Claude Code"]')).toBeNull();
    expect(host.querySelector('button[title="Hermes"]')).toBeNull();
    expect(host.querySelector('button[title="Codex"]')).toBeNull();
    for (const item of AGENT_CATALOG.filter(item => item.kind === "web")) {
      expect(!!host.querySelector('button[title="' + item.label + '"]')).toBe(item.target !== "web-grok");
    }
    expect(host.textContent).not.toContain("hidden claude prompt");
    expect(host.textContent).toContain("recorded prompt");
    expect(host.querySelector('button[title="Cursor"]')).not.toBeNull();
  });
  it("T3 closes a launch-spec editor when its service becomes hidden", async () => {
    await render(launch());
    const spec = [...host.querySelectorAll<HTMLButtonElement>("button[aria-label]")].find(button => button.getAttribute("aria-label")?.includes("Hermes"))!;
    await act(async () => spec.click());
    expect(host.querySelector("[data-launcher-spec]")).not.toBeNull();
    await act(async () => useSettingsStore.getState().setAgentServiceVisible("hermes", false));
    expect(host.querySelector("[data-launcher-spec]")).toBeNull();
  });
  it("T5 filters new-launch settings by global service visibility while keeping separate launcher row toggles and Web checks", async () => {
    useSettingsStore.setState({ agentServiceVisibility: { hermes: false } });
    await render(<LauncherTab />);
    const launchGroup = host.querySelector('[role="group"][aria-label="AI"]')!;
    expect(launchGroup).toBeDefined();
    expect([...launchGroup.querySelectorAll("label")].some(label => label.textContent?.includes("Hermes"))).toBe(false);
    expect(labels().some(label => label.textContent?.includes("ChatGPT"))).toBe(true);
    const launchCodex = [...launchGroup.querySelectorAll("label")].find(
      label => label.textContent?.includes("Codex") && !label.textContent?.includes("claude-codex"),
    )!;
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({ hermes: false });
    await act(async () => launchCodex.querySelector<HTMLInputElement>("input")!.click());
    expect(useSettingsStore.getState().launcherHiddenIds).toContain("codex");
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({ hermes: false });
  });
  it("T6 removes hidden setup options but retains the selected hidden service", async () => {
    useSettingsStore.setState({ agentServiceVisibility: { hermes: false, omp: false } });
    await render(<AgentSelector slotIndex={0} value={{ target: "claude" }} onChange={vi.fn()} />);
    expect(host.querySelector('option[value="hermes"]')).toBeNull();
    expect(host.querySelector('option[value="omp"]')).toBeNull();
    await render(<AgentSelector slotIndex={0} value={{ target: "hermes" }} onChange={vi.fn()} />);
    expect(host.querySelector('option[value="hermes"]')).not.toBeNull();
    expect(host.querySelector('option[value="omp"]')).toBeNull();
    expect((host.querySelector("select") as HTMLSelectElement).value).toBe("hermes");
  });
});

describe("services settings tab (T4)", () => {
  it("leaves room on both sides of the 36px service switches even at 70%", async () => {
    await render(<AgentServicesTab />);
    const column = host.querySelector<HTMLElement>("thead th:nth-child(2)")!;
    const cell = host.querySelector<HTMLElement>("tbody td:first-of-type")!;
    expect(column.style.width).toBe("52px");
    expect(parseFloat(column.style.width) - 36).toBeGreaterThanOrEqual(2 * parseFloat(cell.style.paddingRight));
  });

  it("lists every catalog service, toggles the real store, and shows successful probe states", async () => {
    await render(<AgentServicesTab />);
    expect([...host.querySelectorAll("tbody th")].map(node => node.querySelector("div > span:last-child")?.textContent))
      .toEqual(["Claude Code", "Codex", "claude-codex", "Gemini", "Grok"]);
    const more = host.querySelector<HTMLButtonElement>(".cmux-set-opener")!;
    await act(async () => more.click());
    const names = LAUNCHABLE_AGENTS.map(agent => agent.target === "agy" ? "Gemini" : agent.label);
    for (const name of names) expect(host.querySelector(`[aria-label="${name} を使う"]`)).not.toBeNull();
    expect(host.textContent).toContain(T.detected);
    expect(host.textContent).toContain(T.notDetected);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Hermes を使う"]')!.click());
    expect(useSettingsStore.getState().agentServiceVisibility.hermes).toBe(false);
    await act(async () => more.click());
    expect(host.querySelector('[aria-label="Hermes を使う"]')).toBeNull();
  });
  it("keeps visibility independent from the three integrations and guides Codex approval", async () => {
    const providers = [
      { provider: "claude", enabled: true, state: "installed" },
      { provider: "codex", enabled: true, state: "needs-repair", reason: "untrusted" },
      { provider: "grok", enabled: false, state: "disabled" },
    ];
    mocks.invoke.mockImplementation(async (command: string) => command === "detect_agent_services"
      ? { status: "success", installed } : { version: 2, providers });
    await render(<AgentServicesTab />);
    expect([...host.querySelectorAll("thead th")].map(th => th.textContent)).toEqual(["使うサービス", "使う", "タブに状態を出す作業中要回答返答終了"]);
    expect(host.querySelectorAll('td:last-child [role="switch"]')).toHaveLength(3);
    expect(host.textContent).toContain("Claude Code と同じ");
    expect(host.textContent).toContain("いつも出る");
    expect(host.textContent).toContain("/hooks");
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Gemini を使う"]')!.click());
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({ agy: false });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "agent_hooks_set")).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Grok のタブに状態を出す"]')!.click());
    expect(mocks.invoke).toHaveBeenCalledWith("agent_hooks_set", { provider: "grok", enabled: true });
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({ agy: false });
  });
  it("shows detecting and failure states without writing defaults after a failed probe", async () => {
    let reject!: (error: Error) => void;
    mocks.invoke.mockReturnValue(new Promise((_, fail) => { reject = fail; }));
    await render(<AgentServicesTab />);
    expect([...host.querySelectorAll('th [role="status"]')].every(row => row.textContent === T.detecting)).toBe(true);
    await act(async () => { reject(new Error("unavailable")); await useAgentServiceDetectionStore.getState().refresh(); });
    expect([...host.querySelectorAll('th [role="status"]')].every(row => row.textContent === T.detectFailed)).toBe(true);
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({});
  });
  it("shows not-yet-checked readiness without a failure or persisted defaults", async () => {
    mocks.invoke.mockResolvedValue({ status: "waiting-for-path" });
    await render(<AgentServicesTab />);
    expect([...host.querySelectorAll('th [role="status"]')].every(row => row.textContent === T.notChecked)).toBe(true);
    expect(host.textContent).not.toContain(T.detectFailed);
    expect(host.querySelectorAll('td:nth-child(2) [aria-checked="true"]')).toHaveLength(5);
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({});
  });
  it("does not mount the global service controls or start hook checks in launcher settings", async () => {
    await render(<LauncherTab />);
    expect(host.textContent).toContain("起動メニューに出す物");
    expect(host.textContent).not.toContain(T.tabLabel);
    expect(host.querySelector('section[aria-label="エージェント連携"]')).toBeNull();
    expect(mocks.invoke.mock.calls.some(([command]) => command === "agent_hooks_status")).toBe(false);
  });
  it("maps legacy initialTab='agentServices' to the service table in accounts and usage", async () => {
    useSettingsStore.setState({ agentServiceVisibility: { hermes: false } });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "detect_agent_services") return { status: "success", installed };
      if (command === "agent_hooks_status") return { version: 2, providers: [] };
      if (command === "get_jev_settings") return DEFAULT_JEV_SETTINGS;
      if (command === "list_cli_accounts") return {
        profiles: [], active: { claude: null, codex: null, grok: null }, live: [], orphans: [], backup_root: null,
      };
      if (command === "get_cli_launch_tokens" || command === "list_cli_account_homes") return [];
      return null;
    });
    await render(<SettingsDialog initialTab="agentServices" onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);
    const navigation = [...document.querySelectorAll(".cmux-settings-nav-item")];
    const labelsText = navigation.map(node => node.textContent);
    const index = labelsText.indexOf("起動メニューと再開");
    expect(index).toBeGreaterThan(0);
    expect(labelsText[index + 1]).toBe("アカウント・使用量");
    expect(navigation[index + 1].getAttribute("data-active-settings-tab")).toBe("true");
    const body = document.querySelector('[data-settings-tab-body="usage"]')!;
    expect(body.querySelectorAll('section[aria-label="エージェント連携"] table')).toHaveLength(1);
    expect(body.textContent).toContain(T.tabLabel);
    expect(body.querySelector("fieldset > legend")?.textContent).toBe(T.heading);
    await act(async () => body.querySelector<HTMLButtonElement>("fieldset .cmux-set-opener")!.click());
    expect(body.querySelector('[aria-label="Hermes を使う"]')?.getAttribute("aria-checked")).toBe("false");
  });
});

describe("Mac service discovery without a terminal", () => {
  beforeEach(() => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const collab = () => host.querySelector<HTMLElement>('[data-profile-row="collab"]')!;
  const button = (label: string, scope: ParentNode = host) =>
    [...scope.querySelectorAll("button")].find(item => item.textContent === label)!;
  const click = async (element: HTMLButtonElement) => { await act(async () => element.click()); };
  const details = () => click([...host.querySelectorAll<HTMLButtonElement>("button[aria-label]")]
    .find(item => item.getAttribute("aria-label")?.includes("Claude Code"))!);
  const calls = () => mocks.invoke.mock.calls.filter(([name]) => name === "ensure_agent_service_path");
  const retry = () => [...host.querySelectorAll("button")].find(item => item.textContent?.includes("再検出"));

  it("keeps the editor usable and applies a ten-second answer after reopening at eight seconds", async () => {
    vi.useFakeTimers();
    let finish!: (ready: boolean) => void;
    const path = new Promise<boolean>(resolve => { finish = resolve; });
    const fallback = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((name: string) => name === "ensure_agent_service_path" ? path : fallback(name));
    await render(launch());
    expect(calls()).toEqual([]);
    await details();
    expect(calls()).toEqual([["ensure_agent_service_path", { retry: false }]]);
    expect(host.textContent).toContain("探しています");
    expect(host.querySelector('[title*="見つかりません"]')).toBeNull();
    expect(button("codex", collab()).disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(7999); });
    expect(retry()).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(retry()).toBeDefined();
    await click(button("やめる"));
    await details();
    expect(calls()).toHaveLength(1);
    expect(retry()).toBeDefined();
    expect(host.querySelector('[title*="見つかりません"]')).toBeNull();
    const input = host.querySelector<HTMLInputElement>("input[placeholder]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "test");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(input.value).toBe("test");
    await act(async () => { finish(true); });
    expect(input.value).toBe("test");
    expect(host.textContent).not.toContain("探しています");
    expect(retry()).toBeUndefined();
    expect(button("codex", collab()).disabled).toBe(false);
    await click(button("codex", collab()));
    expect(button("codex", collab()).getAttribute("aria-pressed")).toBe("true");
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({});
  });

  it("retries a failed shell immediately and retries again for just one missing collaborator", async () => {
    const fallback = mocks.invoke.getMockImplementation()!;
    let found = false;
    mocks.invoke.mockImplementation(async (name: string, args?: { retry: boolean }) => {
      if (name === "ensure_agent_service_path") return args?.retry;
      if (name === "detect_agent_services") return { status: "success", installed, collab: { codex: true, agy: true, grok: found } };
      return fallback(name);
    });
    await render(launch());
    await details();
    expect(host.textContent).not.toContain("探しています");
    await click(retry()!);
    expect(button("grok", collab()).disabled).toBe(true);
    expect(button("grok", collab()).title).toContain("見つかりません");
    expect(button("agy", collab()).disabled).toBe(false);
    found = true;
    await click(retry()!);
    expect(button("grok", collab()).disabled).toBe(false);
    expect(retry()).toBeUndefined();
    expect(calls().map(([, args]) => args.retry)).toEqual([false, true, true]);
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({});
  });

  it("also checks the Mac PATH on opening the service table without saving defaults", async () => {
    const fallback = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (name: string) => name === "ensure_agent_service_path" ? true : fallback(name));
    await render(<AgentServicesTab />);
    expect(calls()).toEqual([["ensure_agent_service_path", { retry: false }]]);
    expect(host.textContent).toContain(T.detected);
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({});
  });
});
