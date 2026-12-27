// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactSourceKind } from "../../src/types";

// A Windows-shaped mock with a real prefix, so the folder-aware form is used.
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `http://asset.localhost/${encodeURIComponent(path)}`,
  isTauri: () => false, invoke: vi.fn(), Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<object>(),
  isLocalDocumentPath: vi.fn(async (path: string) => /^(?:C:|\/Users)/.test(path)),
  openWithDefault: vi.fn(async () => {}),
  readEditableArtifact: vi.fn(async (sourcePath: string) => ({ sourcePath, sourceKind: "office",
    content: '<p id="text">A document to read</p><img src="img/a.png">' })),
}));
import { isLocalDocumentPath, openWithDefault } from "../../src/lib/ipc";
import BrowserPane from "../../src/components/workspace/BrowserPane";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function mount(props: { htmlPath: string; sourcePath?: string; sourceKind: ArtifactSourceKind; previewPath?: string }): Promise<HTMLIFrameElement> {
  await act(async () => root.render(<BrowserPane {...props} reloadKey={0} isDirty={false}
    onDirtyChange={vi.fn()} onSaved={vi.fn()} />));
  const frame = container.querySelector("iframe");
  expect(frame).not.toBeNull();
  return frame!;
}

describe("BrowserPane asset URLs keep the document's folder", () => {
  it("gives the iframe the folder-form URL for an HTML file shown in the frame", async () => {
    const frame = await mount({ htmlPath: "C:\\work\\r\\index.html", previewPath: "C:\\work\\r\\index.html", sourceKind: "html" });
    expect(frame.getAttribute("src")).toBe("http://asset.localhost/C%3A/work/r/index.html");
    expect(decodeURIComponent(new URL("img/a.png", frame.getAttribute("src")!).pathname.slice(1))).toBe("C:/work/r/img/a.png");
  });

  it("keeps the shared HTML frame sandboxed while resolving its relative media", async () => {
    const path = "//server/team/doc.html";
    const frame = await mount({ htmlPath: path, previewPath: path, sourceKind: "html" });
    expect(container.textContent).toContain("中のプログラムは動かしていません");
    const open = container.querySelector<HTMLButtonElement>('button[aria-label="既定のアプリで開く"]')!;
    expect(open.textContent).toBe("既定のアプリで開く");
    await act(async () => open.click());
    expect(openWithDefault).toHaveBeenCalledWith(path);
    expect(frame.hasAttribute("sandbox")).toBe(true);
    expect(frame.getAttribute("sandbox")).not.toContain("allow-scripts");
    const url = frame.getAttribute("src")!;
    expect(decodeURIComponent(new URL("images/report.png", url).pathname.slice(1))).toBe("//server/team/images/report.png");
    expect(decodeURIComponent(new URL("demo.mp4", url).pathname.slice(1))).toBe("//server/team/demo.mp4");
  });

  it("points the <base> of a drawn document at its folder, ending in a slash", async () => {
    const frame = await mount({ htmlPath: "C:\\work\\r\\doc.docx", sourcePath: "C:\\work\\r\\doc.docx", sourceKind: "office" });
    const parsed = new DOMParser().parseFromString(frame.getAttribute("srcdoc") ?? "", "text/html");
    const base = parsed.head.querySelector("base[data-mycmux-editor-base]");
    expect(base).not.toBeNull();
    expect(base!.getAttribute("href")).toBe("http://asset.localhost/C%3A/work/r/");
    expect(decodeURIComponent(new URL("img/a.png", base!.getAttribute("href")!).pathname.slice(1))).toBe("C:/work/r/img/a.png");
  });
});

describe("shared HTML previews", () => {
  const notice = "中のプログラムは動かしていません";

  async function showTab(path: string, reloadKey = 0) {
    await act(async () => root.render(<BrowserPane tabId="preview" sourcePath={path}
      htmlPath={path} previewPath={path} sourceKind="html" reloadKey={reloadKey}
      isDirty={false} onDirtyChange={vi.fn()} onSaved={vi.fn()} />));
    expect(container.querySelector('[data-web-pane-host-tab-id="preview"]')).not.toBeNull();
  }

  it.each(["//server/team/doc.html", "/Volumes/team/doc.htm", "X:/team/doc.HTML"])(
    "shows the script notice and opens %s only on request", async path => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(path.startsWith("/Volumes/") ? "MacIntel" : "Win32");
      await showTab(path);
      expect(container.textContent).toContain(notice);
      expect(openWithDefault).not.toHaveBeenCalled();
      const buttons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="既定のアプリで開く"]');
      expect(buttons).toHaveLength(1);
      expect(buttons[0].textContent).toBe("既定のアプリで開く");
      await act(async () => buttons[0].click());
      expect(openWithDefault).toHaveBeenCalledWith(path);
    },
  );

  it.each(["C:/reports/local.html", "//?/C:/reports/local.html", "/Users/demo/reports/local.html"])(
    "keeps the ordinary toolbar for %s", async path => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(path.startsWith("/Users/") ? "MacIntel" : "Win32");
      await showTab(path);
      expect(container.textContent).not.toContain(notice);
      expect(container.textContent).not.toContain("既定のアプリで開く");
    },
  );

  it("keeps the notice on a saved HTML path without source metadata", async () => {
    await act(async () => root.render(<BrowserPane htmlPath="/Volumes/team/report.htm" reloadKey={0}
      isDirty={false} onDirtyChange={vi.fn()} onSaved={vi.fn()} />));
    expect(container.textContent).toContain(notice);
    const open = container.querySelector<HTMLButtonElement>('button[aria-label="既定のアプリで開く"]')!;
    await act(async () => open.click());
    expect(openWithDefault).toHaveBeenCalledWith("/Volumes/team/report.htm");
  });

  it("uses the current Mac volume for the script notice on open and reload", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const path = "/Volumes/External Disk/chart.html";
    vi.mocked(isLocalDocumentPath).mockResolvedValueOnce(true);
    await showTab(path);
    expect(container.textContent).not.toContain(notice);
    expect(isLocalDocumentPath).toHaveBeenCalledWith(path);

    await showTab(path, 1);
    expect(container.textContent).toContain(notice);

    vi.mocked(isLocalDocumentPath).mockResolvedValueOnce(true);
    await showTab(path, 2);
    expect(container.textContent).not.toContain(notice);

    vi.mocked(isLocalDocumentPath).mockRejectedValueOnce(new Error("unavailable"));
    await showTab(path, 3);
    expect(container.textContent).toContain(notice);
  });

  it("checks the drive mapping again on reload", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const path = "X:/reports/doc.html";
    await showTab(path);
    expect(container.textContent).toContain(notice);
    vi.mocked(isLocalDocumentPath).mockResolvedValueOnce(true);
    await showTab(path, 1);
    expect(container.textContent).not.toContain(notice);
  });

  it("shows the script notice for a folder on this disk that links to a share", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    vi.mocked(isLocalDocumentPath).mockResolvedValueOnce(false);
    await showTab("C:/linked/doc.html");
    expect(isLocalDocumentPath).toHaveBeenLastCalledWith("C:/linked/doc.html");
    expect(container.textContent).toContain(notice);
  });

  it("does not flag an Office preview generated from a shared document", async () => {
    await mount({ htmlPath: "C:/preview.html", sourcePath: "//server/team/doc.xlsx", sourceKind: "office" });
    expect(container.textContent).not.toContain(notice);
    expect(isLocalDocumentPath).not.toHaveBeenCalled();
  });
});
