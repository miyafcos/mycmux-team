// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LauncherPane from "../../src/components/workspace/LauncherPane";
import { launcherStrings as S } from "../../src/components/workspace/launcherStrings";
import { buildLaunchSpecEnv, getCatalogEntry, LAUNCHABLE_AGENTS } from "../../src/lib/agentCatalog";
import { clearLauncherDraft, launcherDraftTabIds } from "../../src/lib/launcherDrafts";
import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { Pane, Workspace } from "../../src/types";

vi.mock("@tauri-apps/api/core", async (original) => ({ ...await original<object>(), invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("../../src/lib/ipc", async (original) => ({
  ...await original<object>(),
  crsmListSessions: async () => [],
  launcherRecordDirMru: async () => {},
  listCliAccounts: async () => ({ profiles: [{ id: "claude-ready", provider: "claude", label: "claude ready" }] }),
  getCliLaunchTokens: async () => [{ profile_id: "claude-ready", expires_at: "2099-01-01T00:00:00Z" }],
  listCliAccountHomes: async () => [],
}));
vi.mock("../../src/stores/launcherDirsStore", () => {
  const dirs = { load: async () => {}, view: { entries_exist: [], doc: {
    sections: [{ id: "recent", label: "Recent" }],
    entries: [{ id: "dir", section: "recent", path: "/test/recent", label: "recent", source: "auto" }],
  } } };
  return { useLauncherDirsStore: (select: (state: typeof dirs) => unknown) => select(dirs) };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

let host: HTMLDivElement;
let root: Root;

const currentPane = () => useWorkspaceListStore.getState().workspaces[0].panes[0];
const menu = (view = "workspace") => (
  <div key={view} data-view={view}>
    <LauncherPane workspaceId="ws" paneId="pane" tabId="menu" sessionId="session-menu" isActive={view === "workspace"} cwd="/tab/own" />
  </div>
);
const render = async (...views: string[]) => { await act(async () => root.render(<>{views.map(menu)}</>)); };
/** What a rearrangement does to a menu that leaves the screen. */
async function remount() {
  act(() => root.unmount());
  root = createRoot(host);
  await render("workspace");
}
const scope = (view = "workspace") => host.querySelector<HTMLElement>(`[data-view="${view}"]`)!;
const search = (view?: string) => scope(view).querySelector<HTMLInputElement>(`input[aria-label="${S.searchPlaceholder}"]`)!;
function button(label: string, within: ParentNode = scope()) {
  const found = [...within.querySelectorAll("button")].find((item) => (
    item.textContent === label || item.title === label || item.getAttribute("aria-label") === label));
  expect(found, label).toBeDefined();
  return found!;
}
const click = async (label: string, within?: ParentNode) => { await act(async () => button(label, within).click()); };
const accountRow = () => scope().querySelector<HTMLElement>("[data-launch-account-row]")!;
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const openClaude = () => click(S.specTooltip(getCatalogEntry("claude")!.label));

beforeEach(() => {
  clearLauncherDraft("menu");
  useAgentServiceDetectionStore.setState({
    detection: { status: "success", installed: Object.fromEntries(LAUNCHABLE_AGENTS.map((entry) => [entry.target, true])) },
    refresh: vi.fn(async () => {}),
  });
  useSettingsStore.setState({ launcherHiddenIds: [], agentServiceVisibility: {}, savedClaudeLaunches: [] });
  const pane: Pane = {
    id: "pane", agentId: "shell-starter", sessionId: "session-menu", activeTabId: "menu",
    tabs: [{ id: "menu", sessionId: "session-menu", agentId: "shell-starter", type: "launcher" }],
  };
  const workspace: Workspace = {
    id: "ws", name: "机", gridTemplateId: "1x1", status: "running", createdAt: 1, panes: [pane], splitColumns: [["pane"]],
  };
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: "ws" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("unsent launch-menu input", () => {
  it("is read back when the menu is mounted again, and launches as chosen", async () => {
    const model = getCatalogEntry("claude")!.models[0];
    await render("workspace");
    await openClaude();
    await click(model.label);
    await click("claude ready", accountRow());
    await type(search(), "ひかりスタ");
    await remount();

    expect(search().value).toBe("ひかりスタ");
    expect(button("claude ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
    expect([...launcherDraftTabIds()]).toEqual(["menu"]);
    await click(S.launchButton);
    const started = currentPane().tabs.find((tab) => tab.id === currentPane().activeTabId)!;
    expect(started.launchEnv).toMatchObject(buildLaunchSpecEnv({ target: "claude", model: model.value, account: "claude-ready" })!);
  });

  it("is one for both views of a menu, and closing one view keeps it", async () => {
    await render("workspace", "column");
    await type(search(), "北斗学院");
    expect(search("column").value).toBe("北斗学院");
    await render("workspace");
    expect([...launcherDraftTabIds()]).toEqual(["menu"]);
    expect(search().value).toBe("北斗学院");
  });

  it("counts typing, a chosen account and a chosen folder, until each is undone", async () => {
    await render("workspace");
    expect(launcherDraftTabIds().size).toBe(0);
    await type(search(), "a");
    expect([...launcherDraftTabIds()]).toEqual(["menu"]);
    await type(search(), "");
    expect(launcherDraftTabIds().size).toBe(0);

    await openClaude();
    expect(launcherDraftTabIds().size).toBe(0);
    await click("claude ready", accountRow());
    expect([...launcherDraftTabIds()]).toEqual(["menu"]);
    await click(S.specDefault, accountRow());
    expect(launcherDraftTabIds().size).toBe(0);

    await click("/test/recent");
    expect([...launcherDraftTabIds()]).toEqual(["menu"]);
    await remount();
    expect(scope().querySelector('span[title="/test/recent"]')).not.toBeNull();
  });

  it("goes with its tab once the tab is closed", async () => {
    await render("workspace");
    await type(search(), "a");
    await act(async () => {
      useWorkspaceListStore.setState({ workspaces: [] });
    });
    act(() => root.unmount());
    root = createRoot(host);
    expect(launcherDraftTabIds().size).toBe(0);
  });
});
