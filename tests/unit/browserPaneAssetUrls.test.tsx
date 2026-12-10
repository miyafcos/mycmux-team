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
vi.mock("../../src/lib/ipc", async original => ({ ...await original<object>(),
  readEditableArtifact: vi.fn(async (sourcePath: string) => ({ sourcePath, sourceKind: "office",
    content: '<p id="text">A document to read</p><img src="img/a.png">' })),
}));
import BrowserPane from "../../src/components/workspace/BrowserPane";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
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

  it("points the <base> of a drawn document at its folder, ending in a slash", async () => {
    const frame = await mount({ htmlPath: "C:\\work\\r\\doc.docx", sourcePath: "C:\\work\\r\\doc.docx", sourceKind: "office" });
    const parsed = new DOMParser().parseFromString(frame.getAttribute("srcdoc") ?? "", "text/html");
    const base = parsed.head.querySelector("base[data-mycmux-editor-base]");
    expect(base).not.toBeNull();
    expect(base!.getAttribute("href")).toBe("http://asset.localhost/C%3A/work/r/");
    expect(decodeURIComponent(new URL("img/a.png", base!.getAttribute("href")!).pathname.slice(1))).toBe("C:/work/r/img/a.png");
  });
});
