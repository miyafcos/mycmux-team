// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ listen: vi.fn(), stop: vi.fn() }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ listen: tauri.listen }) }));

import { followBrowserTabTitles, updateBrowserTabTitle } from "../../src/lib/browserTabTitles";
import { getTabDisplayLabel } from "../../src/lib/tabDisplayLabel";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

const web = { id: "web", sessionId: "web", type: "web", presetId: "browser", label: "ブラウザ" };
const show = (tab: object) => useWorkspaceListStore.setState({
  activeWorkspaceId: "w", workspaces: [{ id: "w", name: "w", panes: [{ id: "p", tabs: [{ ...web, ...tab }], activeTabId: "web" }] }] as never });
const tab = () => useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0];

afterEach(() => {
  usePaneMetadataStore.getState().removeMetadata(web.sessionId);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

describe("web tab titles", () => {
  it("shows the page's title and keeps the launch label", () => {
    show({});
    updateBrowserTabTitle("web", "操作の手引き");
    expect(getTabDisplayLabel(tab())).toBe("操作の手引き");
    expect(tab().label).toBe("ブラウザ");
    expect(tab().displayName).toBeUndefined();
    updateBrowserTabTitle("web", "次のページ");
    expect(getTabDisplayLabel(tab())).toBe("次のページ");
  });

  it.each([
    ["a name typed by a person", { label: "資料", labelSource: "user" }],
    ["a name given when the tab was opened", { label: "国語の資料" }],
    ["a name set through the control API", { displayName: "資料", displayNameSource: "user" }],
    ["another kind of web tab", { presetId: "gemini" }],
  ])("leaves %s alone", (_, given) => {
    show(given);
    const before = tab();
    const name = getTabDisplayLabel(before);
    updateBrowserTabTitle("web", "操作の手引き");
    expect(tab()).toBe(before);
    expect(getTabDisplayLabel(tab())).toBe(name);
  });

  it("listens in the app only, and stops with the window", async () => {
    followBrowserTabTitles()();
    expect(tauri.listen).not.toHaveBeenCalled();
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    tauri.listen.mockResolvedValue(tauri.stop);
    const stop = followBrowserTabTitles();
    show({});
    tauri.listen.mock.calls[0][1]({ payload: ["web", "操作の手引き"] });
    expect(getTabDisplayLabel(tab())).toBe("操作の手引き");
    await Promise.resolve();
    stop();
    expect(tauri.stop).toHaveBeenCalledOnce();
  });
});
