// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PaneTab, Workspace } from "../../src/types";
import { usePaneDragStore } from "../../src/stores/paneDragStore";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { useSavepointDragStore } from "../../src/stores/savepointDragStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWebPaneTranscriptStore } from "../../src/stores/webPaneTranscriptStore";

const apiMocks = vi.hoisted(() => ({
  createWebPane: vi.fn(),
  destroyWebPane: vi.fn(),
  reloadPreviewWebPane: vi.fn(),
  updateWebPane: vi.fn(),
  WEB_PANE_SIGNIN_EVENT: "mycmux:web-pane-signin",
}));
const eventMocks = vi.hoisted(() => ({
  listen: vi.fn(),
  unlisten: vi.fn(),
}));

vi.mock("../../src/components/workspace/webPaneApi", () => apiMocks);
vi.mock("@tauri-apps/api/event", () => ({ listen: eventMocks.listen }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ listen: eventMocks.listen }) }));

import { openResumePanel } from "../helpers/openResumePanel";
import WebPaneController from "../../src/components/workspace/WebPaneController";
import { PaneTabRenameEditor } from "../../src/components/workspace/PaneTabRenameEditor";

let container: HTMLDivElement;
let root: Root;

function workspaceWithWebTab(): Workspace {
  const terminal: PaneTab = {
    id: "terminal-tab",
    sessionId: "terminal-session",
    agentId: "shell-starter",
    type: "terminal",
  };
  const web: PaneTab = {
    id: "web-tab",
    sessionId: "web-session",
    agentId: "web",
    type: "web",
    presetId: "chatgpt",
  };
  return {
    id: "workspace",
    name: "Workspace",
    gridTemplateId: "1x1",
    status: "running",
    createdAt: 1,
    panes: [{
      id: "pane",
      agentId: web.agentId,
      sessionId: web.sessionId,
      tabs: [terminal, web],
      activeTabId: web.id,
    }],
    splitColumns: [["pane"]],
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.clearAllMocks();
  eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
  apiMocks.createWebPane.mockResolvedValue("web-pane-web-tab");
  apiMocks.destroyWebPane.mockResolvedValue(undefined);
  apiMocks.reloadPreviewWebPane.mockResolvedValue(undefined);
  apiMocks.updateWebPane.mockResolvedValue(undefined);
  usePaneDragStore.setState({ item: null });
  useKeybindingStore.getState().resetAll();
  useSavepointDragStore.setState({ item: null });
  useWebPaneTranscriptStore.setState({ readingTabIds: [] });
  const workspace = workspaceWithWebTab();
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("WebPaneController lifecycle", () => {
  it("hides only the webview overlapped by a live popup and restores it when the popup moves", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16));
    vi.stubGlobal("cancelAnimationFrame", (timer: number) => clearTimeout(timer));
    const workspace = workspaceWithWebTab();
    const second = { ...workspace.panes[0].tabs[1], id: "second-web", sessionId: "second-session" };
    workspace.panes.push({ id: "second-pane", agentId: "web", sessionId: second.sessionId, tabs: [second], activeTabId: second.id });
    useWorkspaceListStore.setState({ workspaces: [workspace] });
    const hosts = ["web-tab", "second-web"].map((tabId, index) => {
      const host = document.createElement("div"); host.dataset.webPaneHostTabId = tabId;
      host.getBoundingClientRect = () => new DOMRect(100 + index * 400, 40, 300, 400);
      document.body.appendChild(host); return host;
    });
    const popup = document.createElement("div");
    popup.dataset.cmuxNativeWebviewOccluder = "overlap";
    let popupLeft = 110;
    popup.getBoundingClientRect = () => new DOMRect(popupLeft, 60, 100, 100);
    try {
      await act(async () => root.render(<WebPaneController />));
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      apiMocks.updateWebPane.mockClear();
      document.body.appendChild(popup);
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(apiMocks.updateWebPane).toHaveBeenCalledWith("web-tab", null, false, expect.any(Array));
      expect(apiMocks.updateWebPane.mock.calls.some(([tabId, , visible]) => tabId === "second-web" && !visible)).toBe(false);
      apiMocks.updateWebPane.mockClear();
      popupLeft = 810; popup.style.left = "810px";
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(apiMocks.updateWebPane).toHaveBeenCalledWith("web-tab", { x: 100, y: 40, width: 300, height: 400 }, true, expect.any(Array));
      expect(apiMocks.updateWebPane.mock.calls.some(([, , visible]) => !visible)).toBe(false);
    } finally {
      await act(async () => root.unmount());
      popup.remove(); hosts.forEach(host => host.remove()); vi.useRealTimers();
    }
  });
  it("keeps the web tab visible outside the resume list and hides it only on overlap", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16));
    vi.stubGlobal("cancelAnimationFrame", (timer: number) => clearTimeout(timer));
    const host = document.body.appendChild(document.createElement("div"));
    host.dataset.webPaneHostTabId = "web-tab";
    host.getBoundingClientRect = () => new DOMRect(50, 40, 300, 400);
    const list = await openResumePanel();
    try {
      let left = 400;
      list.panel.getBoundingClientRect = () => new DOMRect(left, 60, 420, 200);
      await act(async () => root.render(<WebPaneController />));
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      expect(apiMocks.createWebPane.mock.calls[0]?.[0]).toBe("web-tab");
      expect(apiMocks.createWebPane.mock.calls[0]?.[2]).toEqual({ x: 50, y: 40, width: 300, height: 400 });
      left = 300;
      list.panel.style.left = "300px";
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith("web-tab", null, false, expect.any(Array));
      left = 400;
      list.panel.style.left = "400px";
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith("web-tab", { x: 50, y: 40, width: 300, height: 400 }, true, expect.any(Array));
    } finally {
      await act(async () => root.unmount());
      await list.close();
      host.remove();
      vi.useRealTimers();
    }
  });
  it("hides the native webview for the real rename editor and restores it on close", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16));
    vi.stubGlobal("cancelAnimationFrame", (timer: number) => clearTimeout(timer));
    const host = document.createElement("div");
    host.dataset.webPaneHostTabId = "web-tab";
    host.getBoundingClientRect = () => ({ x: 0, y: 0, width: 800, height: 600 }) as DOMRect;
    document.body.appendChild(host);
    try {
      await act(async () => root.render(<WebPaneController />));
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      apiMocks.updateWebPane.mockClear();
      await act(async () => root.render(<><WebPaneController /><PaneTabRenameEditor label="Sample" value="Sample"
        workspaceId="workspace" paneId="pane" onChange={() => {}} onSave={() => {}} onCancel={() => {}} /></>));
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith("web-tab", null, false, expect.any(Array));
      await act(async () => root.render(<WebPaneController />));
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith("web-tab", { x: 0, y: 0, width: 800, height: 600 }, true, expect.any(Array));
    } finally {
      await act(async () => root.unmount());
      host.remove(); vi.useRealTimers();
    }
  });
  it("observes DOM only while at least one web pane exists", async () => {
    const observe = vi.fn(); const disconnect = vi.fn();
    vi.stubGlobal("MutationObserver", class {
      observe = observe;
      disconnect = disconnect;
    });
    useWorkspaceListStore.setState({ workspaces: [] });
    await act(async () => root.render(<WebPaneController />));
    expect(observe).not.toHaveBeenCalled();
    const workspace = workspaceWithWebTab();
    await act(async () => useWorkspaceListStore.setState({ workspaces: [workspace] }));
    expect(observe).toHaveBeenCalledOnce();
    await act(async () => useWorkspaceListStore.setState({ workspaces: [] }));
    expect(disconnect).toHaveBeenCalledOnce();
    await act(async () => useWorkspaceListStore.setState({ workspaces: [workspace] }));
    expect(observe).toHaveBeenCalledTimes(2);
  });
  it("reloads changed HTML in its existing child webview", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {
      convertFileSrc: (path: string) => `http://asset.localhost/${encodeURIComponent(path)}`,
    });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    }));
    const workspace = workspaceWithWebTab();
    const preview = workspace.panes[0].tabs[1];
    preview.type = "browser";
    preview.presetId = undefined;
    preview.sourceKind = "html";
    preview.previewPath = "C:/reports/report.html";
    preview.htmlPath = preview.previewPath;
    preview.reloadCounter = 0;
    useWorkspaceListStore.setState({ workspaces: [workspace] });
    const host = document.createElement("div");
    host.dataset.webPaneHostTabId = preview.id;
    host.getBoundingClientRect = () => ({ x: 0, y: 0, width: 800, height: 600 }) as DOMRect;
    document.body.appendChild(host);
    try {
      await act(async () => root.render(<WebPaneController />));
      await act(async () => {
        frames.shift()?.(0);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);
      useWorkspaceListStore.setState({ workspaces: [{ ...workspace, panes: [{
        ...workspace.panes[0], tabs: [workspace.panes[0].tabs[0], { ...preview, reloadCounter: 1 }],
      }] }] });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(apiMocks.reloadPreviewWebPane).toHaveBeenCalledExactlyOnceWith(preview.id);
      expect(apiMocks.destroyWebPane).not.toHaveBeenCalled();
      expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);
    } finally { host.remove(); }
  });

  it("follows a resized host briefly and stops measuring after it settles", async () => {
    vi.useFakeTimers();
    let resize: ResizeObserverCallback | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resize = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 16));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    const host = document.createElement("div");
    host.dataset.webPaneHostTabId = "web-tab";
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const cursor = document.createElement("textarea");
    terminal.appendChild(cursor);
    let width = 800;
    const bounds = vi.spyOn(host, "getBoundingClientRect").mockImplementation(() => ({
      x: 0, y: 0, width, height: 600,
    }) as DOMRect);
    document.body.appendChild(host);
    try {
      await act(async () => root.render(<WebPaneController />));
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      const settledReads = bounds.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(bounds).toHaveBeenCalledTimes(settledReads);

      document.body.appendChild(terminal);
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      const beforeOutput = bounds.mock.calls.length;
      cursor.style.left = "4px";
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(bounds).toHaveBeenCalledTimes(beforeOutput);

      const overlay = document.createElement("div");
      overlay.className = "cmux-overlay-backdrop";
      document.body.appendChild(overlay);
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(apiMocks.updateWebPane).toHaveBeenCalledWith(
        "web-tab", null, false, expect.any(Array),
      );
      overlay.remove();
      await act(async () => { await vi.advanceTimersByTimeAsync(80); });
      expect(apiMocks.updateWebPane).toHaveBeenCalledWith(
        "web-tab", { x: 0, y: 0, width: 800, height: 600 }, true, expect.any(Array),
      );

      width = 720;
      await act(async () => {
        resize?.([], {} as ResizeObserver);
        await vi.advanceTimersByTimeAsync(80);
      });
      expect(apiMocks.updateWebPane).toHaveBeenCalledWith(
        "web-tab", { x: 0, y: 0, width: 720, height: 600 }, true, expect.any(Array),
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      const resizedReads = bounds.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(bounds).toHaveBeenCalledTimes(resizedReads);
    } finally {
      await act(async () => root.unmount());
      terminal.remove();
      host.remove();
      vi.useRealTimers();
    }
  });

  it("clears a pending link notice on unmount without destroying the native webview", async () => {
    vi.useFakeTimers();
    try {
      const timers = vi.getTimerCount();
      await act(async () => root.render(<WebPaneController />));
      const notify = eventMocks.listen.mock.calls.find(([name]) => name === "web-pane-link-blocked")![1];
      await act(async () => { notify({ payload: null }); });
      expect(document.querySelector('[role="status"]')).not.toBeNull();
      await act(async () => root.render(null));
      expect(document.querySelector('[role="status"]')).toBeNull();
      expect(vi.getTimerCount()).toBe(timers);
      expect(apiMocks.destroyWebPane).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("destroys the native webview when its web tab leaves the workspace state", async () => {
    await act(async () => {
      root.render(<WebPaneController />);
      await Promise.resolve();
    });

    const current = useWorkspaceListStore.getState().workspaces[0];
    const terminal = current.panes[0].tabs[0];
    const next: Workspace = {
      ...current,
      panes: [{
        ...current.panes[0],
        agentId: terminal.agentId,
        sessionId: terminal.sessionId,
        tabs: [terminal],
        activeTabId: terminal.id,
      }],
    };
    await act(async () => {
      useWorkspaceListStore.setState({ workspaces: [next] });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apiMocks.destroyWebPane).toHaveBeenCalledTimes(1);
    expect(apiMocks.destroyWebPane).toHaveBeenCalledWith("web-tab");
  });

  it("stops asking for frames when the workspace holds no web pane", async () => {
    // The placement loop used to run at the display rate in every window, each
    // frame querying the DOM for overlay selectors, whether or not a web pane
    // existed anywhere.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    }));
    const terminalOnly = workspaceWithWebTab();
    const terminal = terminalOnly.panes[0].tabs[0];
    useWorkspaceListStore.setState({
      workspaces: [{
        ...terminalOnly,
        panes: [{
          ...terminalOnly.panes[0],
          agentId: terminal.agentId,
          sessionId: terminal.sessionId,
          tabs: [terminal],
          activeTabId: terminal.id,
        }],
      }],
    });

    await act(async () => {
      root.render(<WebPaneController />);
      await Promise.resolve();
    });

    const runFrame = async () => {
      const next = frames.shift();
      await act(async () => {
        next?.(0);
        await Promise.resolve();
      });
    };

    await runFrame();
    expect(frames).toHaveLength(0);

    // A web tab appearing wakes it again.
    await act(async () => {
      useWorkspaceListStore.setState({ workspaces: [workspaceWithWebTab()] });
      await Promise.resolve();
    });
    expect(frames.length).toBeGreaterThan(0);
  });

  it("holds the pane closed while a sign-in window owns the profile, then reopens it", async () => {
    // Rust closes these webviews itself so the sign-in browser can take the
    // profile folder. If the controller still believed the webview existed the
    // pane would stay blank for good; if it rebuilt one straight away the two
    // browsers would fight over the folder.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    }));
    const host = document.createElement("div");
    host.dataset.webPaneHostTabId = "web-tab";
    host.getBoundingClientRect = () => ({
      x: 0, y: 0, width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600,
      toJSON: () => ({}),
    }) as DOMRect;
    document.body.appendChild(host);

    const runFrame = async () => {
      const next = frames.shift();
      await act(async () => {
        next?.(0);
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await act(async () => {
      root.render(<WebPaneController />);
      await Promise.resolve();
    });
    await runFrame();
    expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);

    const signinListener = eventMocks.listen.mock.calls
      .find(([event]) => event === apiMocks.WEB_PANE_SIGNIN_EVENT)?.[1] as
        (event: { payload: unknown }) => void;
    expect(signinListener).toBeTypeOf("function");

    await act(async () => {
      signinListener({
        payload: { profileDir: "google", tabIds: ["web-tab"], state: "running", error: null },
      });
      await Promise.resolve();
    });
    await runFrame();
    await runFrame();
    expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);

    await act(async () => {
      signinListener({
        payload: { profileDir: "google", tabIds: ["web-tab"], state: "finished", error: null },
      });
      await Promise.resolve();
    });
    await runFrame();
    expect(apiMocks.createWebPane).toHaveBeenCalledTimes(2);

    host.remove();
  });
  it.each([false, true])("creates hostless tabs only with webBackground=%s and reconciles visibility", async (background) => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    }));
    const workspace = workspaceWithWebTab();
    workspace.panes[0].activeTabId = "terminal-tab";
    workspace.panes[0].tabs[1].webBackground = background;
    workspace.panes[0].tabs[1].webInitialUrl = "https://chatgpt.com/c/abc";
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: "another-workspace" });
    const runFrame = async () => {
      await act(async () => {
        frames.shift()?.(0);
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    await act(async () => root.render(<WebPaneController />));
    await runFrame();
    await runFrame();
    if (!background) {
      expect(apiMocks.createWebPane).not.toHaveBeenCalled();
      return;
    }
    expect(apiMocks.createWebPane).toHaveBeenCalledExactlyOnceWith(
      "web-tab", "chatgpt", { x: 0, y: 0, width: 1024, height: 768 }, expect.any(Array),
      { visible: false, url: "https://chatgpt.com/c/abc" },
    );
    expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith("web-tab", null, false, expect.any(Array), { park: true });
    const host = document.createElement("div");
    host.dataset.webPaneHostTabId = "web-tab";
    host.getBoundingClientRect = () => ({ x: 10, y: 20, width: 800, height: 600 }) as DOMRect;
    container.appendChild(host);
    await runFrame();
    expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith(
      "web-tab", { x: 10, y: 20, width: 800, height: 600 }, true, expect.any(Array),
    );
    host.remove();
    await runFrame();
    expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith("web-tab", null, false, expect.any(Array), { park: true });
    expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);
  });

  it.each(["reading", "background"])("reconciles %s changes while the web tab stays covered", async mode => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const runFrame = async () => {
      await act(async () => { frames.shift()?.(performance.now()); });
    };
    const setMode = async (enabled: boolean) => {
      await act(async () => {
        if (mode === "reading") {
          useWebPaneTranscriptStore.setState({ readingTabIds: enabled ? ["web-tab"] : [] });
        } else {
          const workspace = workspaceWithWebTab();
          workspace.panes[0].tabs[1].webBackground = enabled;
          useWorkspaceListStore.setState({ workspaces: [workspace] });
        }
      });
      await runFrame();
    };
    await act(async () => root.render(<WebPaneController />));
    const host = document.createElement("div");
    host.dataset.webPaneHostTabId = "web-tab";
    host.getBoundingClientRect = () => new DOMRect(10, 10, 800, 600);
    container.appendChild(host);
    await runFrame();
    expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);
    host.remove();
    await runFrame();
    expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith("web-tab", null, false, expect.any(Array));
    apiMocks.updateWebPane.mockClear();
    await setMode(true);
    await runFrame();
    expect(apiMocks.updateWebPane).toHaveBeenCalledExactlyOnceWith("web-tab", null, false, expect.any(Array), { park: true });
    apiMocks.updateWebPane.mockClear();
    await setMode(false);
    await runFrame();
    expect(apiMocks.updateWebPane).toHaveBeenCalledExactlyOnceWith("web-tab", null, false, expect.any(Array));
    expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);
  });

  it("parks -- never hides -- a pane the dashboard is reading", async () => {
    // Hiding pauses the page (that is why background tabs are parked), and a
    // paused page stops updating the DOM the dashboard reader walks: the Web
    // column would freeze on whatever it read as the dashboard opened.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    }));
    const runFrame = async () => {
      await act(async () => {
        frames.shift()?.(0);
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    await act(async () => root.render(<WebPaneController />));
    const host = document.createElement("div");
    host.dataset.webPaneHostTabId = "web-tab";
    host.getBoundingClientRect = () => ({ x: 0, y: 0, width: 800, height: 600 }) as DOMRect;
    container.appendChild(host);
    await runFrame();
    expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);

    // The dashboard covers the workspace: the host is gone, but the column is
    // reading this tab.
    await act(async () => {
      useWebPaneTranscriptStore.setState({ readingTabIds: ["web-tab"] });
      await Promise.resolve();
    });
    host.remove();
    await runFrame();
    expect(apiMocks.updateWebPane).toHaveBeenLastCalledWith("web-tab", null, false, expect.any(Array), { park: true });
  });
});

describe("WebPaneController window transfers", () => {
  it.each(["released", "occupied", "unrelated"] as const)(
    "handles a destination host while the source is %s", async (scenario) => {
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
      }));
      let now = 1000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const host = document.createElement("div");
      host.dataset.webPaneHostTabId = "web-tab";
      host.getBoundingClientRect = () => ({ x: 0, y: 30, width: 720, height: 490 }) as DOMRect;
      container.appendChild(host);
      const collision = "web pane web-tab is attached to a different window";
      if (scenario === "released") apiMocks.createWebPane.mockRejectedValueOnce(collision);
      else apiMocks.createWebPane.mockRejectedValue(scenario === "occupied" ? collision : "invalid preset");
      const runFrame = async () => {
        await act(async () => {
          frames.shift()?.(now);
          await Promise.resolve();
          await Promise.resolve();
        });
      };
      try {
        await act(async () => root.render(<WebPaneController />));
        container.appendChild(host);
        await runFrame();
        expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);
        await runFrame();
        expect(apiMocks.createWebPane).toHaveBeenCalledTimes(1);
        expect(apiMocks.destroyWebPane).not.toHaveBeenCalled();
        now += 250;
        await runFrame();
        if (scenario === "released") {
          expect(apiMocks.createWebPane).toHaveBeenCalledTimes(2);
          await runFrame();
          expect(apiMocks.updateWebPane).toHaveBeenCalledWith(
            "web-tab", { x: 0, y: 30, width: 720, height: 490 }, true, expect.any(Array),
          );
          expect(errors).not.toHaveBeenCalled();
        } else {
          for (let attempt = 0; attempt < 25; attempt++) {
            now += 250;
            await runFrame();
          }
          expect(apiMocks.createWebPane).toHaveBeenCalledTimes(scenario === "occupied" ? 21 : 1);
          expect(errors).toHaveBeenCalledTimes(1);
          expect(apiMocks.updateWebPane).not.toHaveBeenCalled();
        }
        expect(apiMocks.destroyWebPane).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
        errors.mockRestore();
      }
    },
  );
});
