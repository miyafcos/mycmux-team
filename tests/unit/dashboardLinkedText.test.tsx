import { dashboardName } from "../helpers/dashboardA11y";
// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  metadata: {} as Record<string, { cwd: string }>,
  workspaces: [] as Array<{ id: string; panes: Array<{ id: string; cwd: string; tabs: Array<{ sessionId: string; cwd: string }> }> }>,
  open: vi.fn(),
  preview: vi.fn(),
  reveal: vi.fn(),
  openPath: vi.fn(),
  resolve: vi.fn(),
  checkDirectory: vi.fn(),
  clickedFileExists: vi.fn(),
  resolveVersioned: vi.fn(),
  resolveLocal: vi.fn(),
  openPreviewPane: vi.fn(),
  openInDashboardPreview: vi.fn(),
}));

vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home/test" }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: mocks.open }));
vi.mock("../../src/lib/ipc", () => ({
  previewArtifactUriForSessionV2: mocks.preview,
  resolveLocalPathLinks: mocks.resolveLocal,
  isDirectory: mocks.checkDirectory,
  clickedFileExists: mocks.clickedFileExists,
  revealPathInExplorer: mocks.reveal,
  openPathWithDefaultApp: mocks.openPath,
}));
vi.mock("../../src/stores/workspaceStore", () => ({
  usePaneMetadataStore: (select: (state: typeof mocks) => unknown) => select(mocks),
  useWorkspaceListStore: (select: (state: typeof mocks) => unknown) => select(mocks),
  useWorkspaceLayoutStore: (selector: (state: { openOrReloadHtmlPreviewPane: typeof mocks.openPreviewPane }) => unknown) => selector({ openOrReloadHtmlPreviewPane: mocks.openPreviewPane }),
}));
vi.mock("../../src/components/terminal/terminalCache", () => ({ getTerminalWriteCounter: () => 0 }));
vi.mock("../../src/components/terminal/terminalLinkProvider", () => ({
  HTTP_LINK_REGEX: /https?:\/\/[^\s]+/i,
  isArtifactPreviewUri: (uri: string) => /\.(?:md|html?)$/i.test(uri),
  isDirectoryLikeUri: (uri: string) => /[\\/]$/.test(uri),
  resolveDirectoryOnClick: mocks.checkDirectory,
  resolveVersionedFileOnClick: mocks.resolveVersioned,
  resolveTextLocalPathLinks: mocks.resolve,
}));

import { DashboardLinkedText, DashboardUrlLink } from "../../src/components/dashboard/DashboardLinkedText";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.open.mockReset();
  mocks.preview.mockReset();
  mocks.reveal.mockReset();
  mocks.metadata = {};
  mocks.workspaces = [];
  mocks.openPath.mockReset().mockResolvedValue(undefined);
  mocks.resolve.mockReset();
  mocks.resolveVersioned.mockReset();
  mocks.clickedFileExists.mockReset();
  mocks.checkDirectory.mockReset().mockImplementation(async (path: string) => path);
  mocks.openPreviewPane.mockReset();
  mocks.openInDashboardPreview.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  window.getSelection()?.removeAllRanges();
  container.remove();
});

async function renderText(text: string): Promise<void> {
  await act(async () => {
    root.render(<DashboardLinkedText text={text} />);
    await Promise.resolve();
  });
}

describe("DashboardLinkedText", () => {
  it("renders only paths confirmed by the terminal resolver", async () => {
    mocks.resolve.mockResolvedValue([]);

    await renderText("C:\\missing\\not-real.pdf");

    expect(container.querySelectorAll("a")).toHaveLength(0);
  });

  it.each(["notes.md", "docs/notes.md", "../notes.md"])("uses the conversation cwd for %s", async (text) => {
    mocks.metadata = { other: { cwd: "C:/wrong" }, here: { cwd: "X:/team" } };
    const fullPath = "X:/team/" + text;
    const info = { sourcePath: fullPath, previewPath: "preview.html", sourceKind: "markdown" };
    mocks.resolve.mockResolvedValue([{ text, index: 0, endIndex: text.length, activationUri: fullPath }]);
    mocks.preview.mockResolvedValue(info);
    await act(async () => {
      root.render(<DashboardLinkedText text={text} context={{
        workspaceId: "ws", paneId: "p", sessionId: "here", canPreviewInternally: true,
      }} />);
    });
    expect(mocks.resolve).toHaveBeenCalledWith(text, "X:/team");
    expect(mocks.preview).not.toHaveBeenCalled();
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.preview).toHaveBeenCalledWith("here", fullPath);
    expect(mocks.openPreviewPane).toHaveBeenCalledWith("ws", "p", info);
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it("uses the matching tab's launch folder before live metadata arrives", async () => {
    mocks.workspaces = [{ id: "ws", panes: [{ id: "p", cwd: "/pane", tabs: [
      { sessionId: "other", cwd: "/other" }, { sessionId: "here", cwd: "/Volumes/team" },
    ] }] }];
    mocks.resolve.mockResolvedValue([]);
    await act(async () => {
      root.render(<DashboardLinkedText text="a.pdf" context={{
        workspaceId: "ws", paneId: "p", sessionId: "here", canPreviewInternally: true,
      }} />);
    });
    expect(mocks.resolve).toHaveBeenCalledWith("a.pdf", "/Volumes/team");
  });

  it("uses the peer card cwd until the session's live folder arrives", async () => {
    const context = {
      workspaceId: "peer", paneId: "p", sessionId: "there", canPreviewInternally: true, cwd: "/Volumes/team",
    };
    const text = "docs/a.md";
    mocks.resolve.mockImplementation(async (name: string, base: string) => [
      { text: name, index: 0, endIndex: name.length, activationUri: base + "/" + name },
    ]);
    mocks.preview.mockResolvedValue({ sourceKind: "markdown" });
    const render = async () => {
      await act(async () => root.render(<DashboardLinkedText text={text} context={context} />));
    };
    await render();
    expect(mocks.resolve).toHaveBeenLastCalledWith(text, "/Volumes/team");
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.preview).toHaveBeenLastCalledWith("there", "/Volumes/team/docs/a.md");
    mocks.metadata.there = { cwd: "/Users/live" };
    await render();
    expect(mocks.resolve).toHaveBeenLastCalledWith(text, "/Users/live");
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.preview).toHaveBeenLastCalledWith("there", "/Users/live/docs/a.md");
  });

  it("uses the default app for a shared file when its preview fails", async () => {
    const path = "\\\\server\\team\\report.html";
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
    mocks.preview.mockRejectedValue(new Error("preview failed"));
    await act(async () => {
      root.render(<DashboardLinkedText text={path} context={{
        workspaceId: "ws", paneId: "p", sessionId: "s", canPreviewInternally: true,
      }} />);
    });
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.preview).toHaveBeenCalledWith("s", path);
    expect(mocks.openPath).toHaveBeenCalledWith(path);
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("keeps web URLs out of file actions", async () => {
    mocks.resolve.mockResolvedValue([]);
    await renderText("https://example.test/report.html");
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.open).toHaveBeenCalledWith("https://example.test/report.html");
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it.each([
    ["C:/work", "docs/table.csv", "C:/work/docs/table.csv"],
    ["X:\\team", "my report.md", "X:\\team\\my report.md"],
    ["X:\\team\\", "my%20report.md", "X:\\team\\my report.md"],
    ["\\\\server\\share", "my%20report.md", "\\\\server\\share\\my report.md"],
    ["/Volumes/team", "Makefile", "/Volumes/team/Makefile"],
    ["/ignored", "~/my report.md", "/home/test/my report.md"],
  ])("opens the whole named destination under %s for %s", async (cwd, url, path) => {
    mocks.metadata = { here: { cwd } };
    mocks.preview.mockResolvedValue({ sourceKind: "markdown" });
    await act(async () => {
      root.render(<DashboardUrlLink url={url} context={{
        workspaceId: "ws", paneId: "p", sessionId: "here", canPreviewInternally: true,
      }}>資料</DashboardUrlLink>);
    });
    expect(mocks.checkDirectory).not.toHaveBeenCalled();
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.resolve).not.toHaveBeenCalled();
    if (path.endsWith(".md")) {
      expect(mocks.preview).toHaveBeenCalledWith("here", path);
      expect(mocks.openPath).not.toHaveBeenCalled();
    } else {
      expect(mocks.openPath).toHaveBeenCalledWith(path);
    }
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("does not resolve a named file against another session when its cwd is missing", async () => {
    mocks.metadata = { other: { cwd: "C:/wrong" } };
    await act(async () => {
      root.render(<DashboardUrlLink url="report.md" context={{
        workspaceId: "peer", paneId: "p", sessionId: "here", canPreviewInternally: true,
      }}>資料</DashboardUrlLink>);
    });
    await act(async () => container.querySelector("a")!.click());
    expect(container.querySelector("[role=alert]")?.textContent).toContain("ファイルの場所を確認してください。");
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("opens a named web link without resolving a local file", async () => {
    const url = "https://example.test/report.html";
    await act(async () => {
      root.render(<DashboardUrlLink url={url}>Report</DashboardUrlLink>);
    });
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.open).toHaveBeenCalledWith(url);
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it.each([
    "setup.bat", "run.CMD", "download.lnk", "run.ps1", "script.vbs",
    "clean.py", "scripts/clean.py", "tool.PYW", "tool.pyz", "update.command", "Script.scptd", "Tool.app",
  ])(
    "requires an explicit file action before launching %s from conversation text", async name => {
      const path = "X:\\team\\" + name;
      mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
      await renderText(path);
      await act(async () => container.querySelector("a")!.click());
      expect(mocks.openPath).not.toHaveBeenCalled();
      expect(mocks.open).not.toHaveBeenCalled();
      expect(mocks.reveal).not.toHaveBeenCalled();
      expect(mocks.preview).not.toHaveBeenCalled();
      const actions = [...container.querySelectorAll("button")];
      expect(actions.map(button => dashboardName(button))).toEqual(["既定のアプリで開く", "ファイルの場所を表示"]);
      await act(async () => actions[0].click());
      expect(mocks.openPath).toHaveBeenCalledTimes(1);
      expect(mocks.openPath).toHaveBeenCalledWith(path);
    },
  );

  it.each(["\\\\server\\share\\x.exe", "file:///X:/team/x%2Eex%65", "file:///X:/team/clean%2Epy", "/Applications/Tool.app/"])(
    "requires a separate action for a program hidden behind a Markdown label (%s)", async url => {
      mocks.reveal.mockResolvedValue(undefined);
      await act(async () => {
        root.render(<DashboardUrlLink url={url} context={{
          workspaceId: "ws", paneId: "p", sessionId: "here", canPreviewInternally: true,
        }}>資料</DashboardUrlLink>);
      });
      const link = container.querySelector("a")!;
      expect(link.textContent).toBe("資料");
      await act(async () => link.click());
      expect(mocks.openPath).not.toHaveBeenCalled();
      expect(mocks.open).not.toHaveBeenCalled();
      expect(mocks.preview).not.toHaveBeenCalled();
      expect(mocks.checkDirectory).not.toHaveBeenCalled();
      expect(mocks.reveal).not.toHaveBeenCalled();
      const actions = [...container.querySelectorAll("button")];
      expect(actions.map(button => dashboardName(button))).toEqual(["既定のアプリで開く", "ファイルの場所を表示"]);
      await act(async () => actions[1].click());
      expect(mocks.reveal).toHaveBeenCalledWith(url);
      expect(mocks.openPath).not.toHaveBeenCalled();
    },
  );

  it("opens the file after a product version in the conversation's shared folder on click", async () => {
    const provider = await vi.importActual<typeof import("../../src/components/terminal/terminalLinkProvider")>(
      "../../src/components/terminal/terminalLinkProvider",
    );
    mocks.resolve.mockImplementation(provider.resolveTextLocalPathLinks);
    mocks.resolveVersioned.mockImplementation(provider.resolveVersionedFileOnClick);
    mocks.clickedFileExists.mockResolvedValue(false);
    mocks.preview.mockResolvedValue({ sourcePath: "/Volumes/team/CHANGELOG.md", sourceKind: "markdown" });
    mocks.metadata = { here: { cwd: "/Volumes/team" } };
    await act(async () => {
      root.render(<DashboardLinkedText text="mycmux-0.91.5 CHANGELOG.md" context={{
        workspaceId: "ws", paneId: "p", sessionId: "here", canPreviewInternally: true,
      }} />);
    });
    expect(mocks.clickedFileExists).not.toHaveBeenCalled();
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.clickedFileExists).toHaveBeenCalledWith("/Volumes/team/mycmux-0.91.5 CHANGELOG.md");
    expect(mocks.preview).toHaveBeenCalledWith("here", "/Volumes/team/CHANGELOG.md");
  });

  it("opens a bare CSV from the conversation's share without probing it on display", async () => {
    const provider = await vi.importActual<typeof import("../../src/components/terminal/terminalLinkProvider")>(
      "../../src/components/terminal/terminalLinkProvider",
    );
    mocks.resolve.mockImplementation(provider.resolveTextLocalPathLinks);
    mocks.metadata = { other: { cwd: "/Volumes/other" }, here: { cwd: "/Volumes/team" } };
    await act(async () => {
      root.render(<DashboardLinkedText text="report.csv" context={{
        workspaceId: "ws", paneId: "p", sessionId: "here", canPreviewInternally: true,
      }} />);
    });
    const link = container.querySelector("a")!;
    expect(link?.textContent).toBe("report.csv");
    expect(mocks.resolveLocal).not.toHaveBeenCalled();
    expect(mocks.checkDirectory).not.toHaveBeenCalled();
    expect(mocks.openPath).not.toHaveBeenCalled();
    await act(async () => link.click());
    expect(mocks.openPath).toHaveBeenCalledWith("/Volumes/team/report.csv");
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it.each(["report.csv", "figure.png", "archive.zip"])("opens %s with a single click", async name => {
    const path = "X:\\team\\" + name;
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
    await renderText(path);
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.openPath).toHaveBeenCalledWith(path);
    expect(container.querySelector("button")).toBeNull();
  });

  it.each(["main.RS", "photo.JPEG", "原稿.jtd", "report%2Ecsv", "view.tsx"])("opens the known kind %s with a single click", async name => {
    const path = "X:/team/" + name;
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
    await renderText(path);
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.openPath).toHaveBeenCalledWith(path);
    expect(container.querySelector("button")).toBeNull();
  });

  it.each(["Tool.appref-ms", "setup.appinstaller", "keys.ahk", "update.tool", "disk.dmg", "data.unknown", "layout.jsx", "bin/mytool", "docs/README", "x%252Eexe"])(
    "asks before opening %s, whose kind may start a program", async name => {
      const path = "X:/team/" + name;
      mocks.reveal.mockResolvedValue(undefined);
      await act(async () => {
        root.render(<DashboardUrlLink url={path} context={{
          workspaceId: "ws", paneId: "p", sessionId: "here", canPreviewInternally: true,
        }}>資料</DashboardUrlLink>);
      });
      await act(async () => container.querySelector("a")!.click());
      expect(mocks.openPath).not.toHaveBeenCalled();
      expect(mocks.preview).not.toHaveBeenCalled();
      const actions = [...container.querySelectorAll("button")];
      expect(actions.map(button => dashboardName(button))).toEqual(["既定のアプリで開く", "ファイルの場所を表示"]);
      await act(async () => actions[1].click());
      expect(mocks.reveal).toHaveBeenCalledWith(path);
      expect(mocks.openPath).not.toHaveBeenCalled();
    },
  );

  it("puts the choices beside the link that was pressed", async () => {
    const paths = ["X:/team/one.unknown", "X:/team/two.unknown", "X:/team/three.md"], text = paths.join("\n");
    mocks.resolve.mockResolvedValue(paths.map(path => ({ text: path, index: text.indexOf(path), endIndex: text.indexOf(path) + path.length, activationUri: path })));
    await renderText(text);
    const shown = () => [...container.querySelectorAll("a, .cmux-dashboard-path-actions")].map(element => element.matches("a") ? element.textContent : "choices");
    const press = (at: number) => act(async () => container.querySelectorAll("a")[at].click());
    await press(0);
    expect(shown()).toEqual(["one.unknown", "choices", "two.unknown", "three.md"]);
    await press(1);
    expect(shown()).toEqual(["one.unknown", "two.unknown", "choices", "three.md"]);
    mocks.openPath.mockRejectedValue("access denied");
    await act(async () => container.querySelector("button")!.click());
    expect(mocks.openPath).toHaveBeenCalledWith("X:/team/two.unknown");
    expect(container.textContent).toMatch(/two\.unknown.*access denied.*three\.md/s);
  });

  it("checks a shared folder only on click and opens its location", async () => {
    const path = "X:\\team\\docs";
    mocks.resolve.mockResolvedValue([{
      text: path, index: 0, endIndex: path.length, activationUri: path, checkDirectoryOnClick: true,
    }]);
    mocks.checkDirectory.mockResolvedValue(path + "\\");
    mocks.reveal.mockResolvedValue(undefined);
    await renderText(path + " に置いた");
    expect(mocks.checkDirectory).not.toHaveBeenCalled();
    await act(async () => container.querySelector("a")!.click());
    expect(mocks.checkDirectory).toHaveBeenCalledWith(path);
    expect(mocks.reveal).toHaveBeenCalledWith(path + "\\");
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it("opens a resolved directory in Explorer", async () => {
    const path = "C:\\Users\\example\\Dropbox\\成果物\\";
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);

    await renderText(path);
    await act(async () => { (container.querySelector("a") as HTMLAnchorElement).click(); });

    expect(mocks.reveal).toHaveBeenCalledWith(path);
  });

  it("does not activate a path after text is drag-selected", async () => {
    const path = "C:\\Users\\example\\Dropbox\\成果物\\";
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);

    await renderText(path);
    const link = container.querySelector("a") as HTMLAnchorElement;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(link);
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => { link.click(); });

    expect(mocks.reveal).not.toHaveBeenCalled();
  });

  it("opens a resolved file with one click when the pane cannot preview it", async () => {
    const path = "C:\\Users\\example\\Dropbox\\成果物\\report.csv";
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);

    await renderText(path);
    await act(async () => { (container.querySelector("a") as HTMLAnchorElement).click(); });

    expect(mocks.openPath).toHaveBeenCalledWith(path);
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.openInDashboardPreview).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.openPreviewPane).not.toHaveBeenCalled();
  });

  it("opens an artifact preview in the dashboard column when the context asks for it", async () => {
    const path = "C:\\Users\\example\\Dropbox\\成果物\\report.html";
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
    mocks.preview.mockResolvedValue({
      previewPath: path,
      sourcePath: path,
      sourceKind: "html",
    });

    await act(async () => {
      root.render(<DashboardLinkedText
        text={path}
        context={{
          workspaceId: "ws-a",
          paneId: "pane-a",
          sessionId: "session-a",
          canPreviewInternally: true,
          openInDashboardPreview: mocks.openInDashboardPreview,
        }}
      />);
      await Promise.resolve();
    });
    await act(async () => { (container.querySelector("a") as HTMLAnchorElement).click(); });
    await act(async () => { await Promise.resolve(); });

    expect(mocks.preview).toHaveBeenCalledWith("session-a", path);
    expect(mocks.openInDashboardPreview).toHaveBeenCalledWith({
      previewPath: path,
      sourcePath: path,
      sourceKind: "html",
    });
    expect(mocks.openPreviewPane).not.toHaveBeenCalled();
  });

  it("does not open a dashboard preview column for a URI that is not an artifact preview", async () => {
    const path = "C:\\Users\\example\\Dropbox\\成果物\\report.csv";
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);

    await act(async () => {
      root.render(<DashboardLinkedText
        text={path}
        context={{
          workspaceId: "ws-a",
          paneId: "pane-a",
          sessionId: "session-a",
          canPreviewInternally: true,
          openInDashboardPreview: mocks.openInDashboardPreview,
        }}
      />);
      await Promise.resolve();
    });
    await act(async () => { (container.querySelector("a") as HTMLAnchorElement).click(); });

    expect(mocks.openInDashboardPreview).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.openPreviewPane).not.toHaveBeenCalled();
    expect(mocks.openPath).toHaveBeenCalledWith(path);
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("opens a resolved file with the default app through IPC, not plugin-shell", async () => {
    const path = "C:\\Users\\example\\Dropbox\\report.csv";
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
    mocks.openPath.mockResolvedValue(undefined);

    await renderText(path);
    await act(async () => { (container.querySelector("a") as HTMLAnchorElement).click(); });
    expect(mocks.openPath).toHaveBeenCalledTimes(1);

    expect(mocks.openPath).toHaveBeenCalledWith(path);
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("shows a failure label when opening with the default app rejects", async () => {
    const path = "C:\\Users\\example\\Dropbox\\report.csv";
    mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
    mocks.openPath.mockRejectedValue("access denied");

    await renderText(path);
    await act(async () => { (container.querySelector("a") as HTMLAnchorElement).click(); });
    expect([...container.querySelectorAll("button")].map((button) => dashboardName(button))).toEqual([
      "既定のアプリで開く",
      "ファイルの場所を表示",
    ]);

    expect(container.textContent).toContain(dashboardStrings.pathActionFailed("access denied"));
  });
});

it("shows the filename and retains the full path in the title", async () => {
  const path = "C:/samples/fictional/report.md";
  mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
  await renderText(path);
  const link = container.querySelector("a")!;
  expect(link.textContent).toBe("report.md");
  expect(link.title).toBe(path);
});

it("shows the reason when a directory cannot be opened", async () => {
  const path = "C:/samples/fictional/";
  mocks.resolve.mockResolvedValue([{ text: path, index: 0, endIndex: path.length, activationUri: path }]);
  mocks.reveal.mockRejectedValue(new Error("fictional permission failure"));
  await renderText(path);
  await act(async () => container.querySelector("a")!.click());
  expect(container.querySelector("[role=alert]")?.textContent).toContain("fictional permission failure");
});

describe("a check or an open that finishes after another press", () => {
  function held<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
  }
  const press = (at: number) => act(async () => container.querySelectorAll("a")[at].click());
  const shown = () => [...container.querySelectorAll("a, .cmux-dashboard-path-actions")].map(element => element.matches("a") ? element.textContent : "choices");
  const choice = (at: number) => act(async () => container.querySelectorAll("button")[at].click());
  const alert = () => container.querySelector("[role=alert]");

  async function renderPaths(paths: string[], checked: string[] = []) {
    const text = paths.join("\n");
    mocks.resolve.mockResolvedValue(paths.map(path => ({ text: path, index: text.indexOf(path), endIndex: text.indexOf(path) + path.length,
      activationUri: path, checkDirectoryOnClick: checked.includes(path) })));
    await renderText(text);
  }

  it("keeps the choices with the later link while a shared file is still being checked", async () => {
    const paths = ["X:/team/shared", "C:/local/two.unknown", "X:/team/three.md"];
    const check = held<string>();
    mocks.checkDirectory.mockReturnValue(check.promise);
    await renderPaths(paths, [paths[0]]);
    await press(0);
    await press(1);
    await act(async () => check.resolve(paths[0]));
    expect(shown()).toEqual(["shared", "two.unknown", "choices", "three.md"]);
    await choice(0);
    expect(mocks.openPath.mock.calls).toEqual([[paths[1]]]);
  });

  it("still opens the earlier folder, without its failure notice", async () => {
    const paths = ["X:/team/shared", "C:/local/two.unknown"];
    const check = held<string>();
    mocks.checkDirectory.mockReturnValue(check.promise);
    mocks.reveal.mockRejectedValue("gone");
    await renderPaths(paths, [paths[0]]);
    await press(0);
    await press(1);
    await act(async () => check.resolve(paths[0] + "/"));
    expect(mocks.reveal).toHaveBeenCalledWith(paths[0] + "/");
    expect(alert()).toBeNull();
    expect(shown()).toEqual(["shared", "two.unknown", "choices"]);
  });

  it("drops the failure of an earlier open", async () => {
    const paths = ["X:/team/one.csv", "C:/local/two.unknown"];
    const opening = held();
    mocks.openPath.mockReturnValueOnce(opening.promise);
    await renderPaths(paths);
    await press(0);
    await press(1);
    await act(async () => opening.reject("access denied"));
    expect(alert()).toBeNull();
    expect(shown()).toEqual(["one.csv", "two.unknown", "choices"]);
    await choice(0);
    expect(mocks.openPath).toHaveBeenLastCalledWith(paths[1]);
  });

  it.each([["open", 0], ["reveal", 1]] as const)("keeps the newer choices when an earlier %s button finishes", async (action, button) => {
    const paths = ["X:/team/one.unknown", "C:/local/two.unknown"];
    const running = held();
    (action === "open" ? mocks.openPath : mocks.reveal).mockReturnValueOnce(running.promise);
    await renderPaths(paths);
    await press(0);
    await choice(button);
    await press(1);
    await act(async () => running.resolve());
    expect(shown()).toEqual(["one.unknown", "two.unknown", "choices"]);
  });

  it("shows nothing for a press made before the text changed", async () => {
    const check = held<string>();
    mocks.checkDirectory.mockReturnValue(check.promise);
    await renderPaths(["X:/team/shared"], ["X:/team/shared"]);
    await press(0);
    await renderPaths(["X:/team/other"]);
    await act(async () => check.resolve("X:/team/shared"));
    expect(container.querySelector("button")).toBeNull();
  });

  it("ignores the first of two presses on a single link", async () => {
    const opening = held();
    mocks.openPath.mockReturnValueOnce(opening.promise);
    await act(async () => root.render(<DashboardUrlLink url="X:/team/one.csv">資料</DashboardUrlLink>));
    await press(0);
    await press(0);
    await act(async () => opening.reject("access denied"));
    expect(mocks.openPath).toHaveBeenCalledTimes(2);
    expect(alert()).toBeNull();
    expect(container.querySelector("button")).toBeNull();
  });
});
