// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BrowserPane from "../../src/components/workspace/BrowserPane";
import probeSource from "../e2e/macOfficePreview.js?raw";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<object>(),
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
  isTauri: () => false, invoke: vi.fn(), Channel: class {},
}));

// Run exactly the expression that the Mac test webview receives through e2e.eval.
const probe = new Function("return " + probeSource);
let host: HTMLDivElement;
let root: Root;
const fetchPreview = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchPreview.mockReset());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

for (const kind of ["xlsx", "pptx"]) {
  it.each(["tab", "restored", "dashboard"])("checks the converted " + kind + " URL and body in a %s preview", async (view) => {
    const sourcePath = `/Users/example/Desktop/preview-sample.${kind}`;
    const previewPath = `/Users/example/.mycmux-trial/sessions/demo/artifacts/previews/${kind}.office.preview.html`;
    await act(async () => root.render(
      <BrowserPane sourceKind="office" sourcePath={sourcePath} htmlPath={previewPath}
        previewPath={view === "restored" ? undefined : previewPath} reloadKey={0}
        tabId={view === "dashboard" ? undefined : "office-tab"} isDashboardPreview={view === "dashboard"}
        isDirty={false} onDirtyChange={vi.fn()} onSaved={vi.fn()} />,
    ));
    const url = "asset://localhost/%2F" + previewPath.slice(1);
    expect(host.querySelector("iframe")?.getAttribute("src")).toBe(url);
    expect(fetchPreview).not.toHaveBeenCalled();
    const target = { kind, view: view === "dashboard" ? view : "tab" };
    fetchPreview.mockResolvedValueOnce({ status: 403 });
    expect(await probe()).toEqual([{ ...target, status: 403, hasMarker: false }]);
    expect(fetchPreview).toHaveBeenCalledWith(url, { cache: "no-store" });
    fetchPreview.mockResolvedValueOnce({ status: 200, text: async () => "<header>OfficeSample42</header>" });
    expect(await probe()).toEqual([{ ...target, status: 200, hasMarker: false }]);
    fetchPreview.mockResolvedValueOnce({ status: 200, text: async () =>
      '<main class="office-preview"><p>OfficeSample42</p></main>' });
    expect(await probe()).toEqual([{ ...target, status: 200, hasMarker: true }]);
    fetchPreview.mockRejectedValueOnce(new Error("no response"));
    expect(await probe()).toEqual([{ ...target, status: null, hasMarker: false }]);
  });
}

it.each(["xlsx", "pptx"])("reloads the restored %s preview directly from the same folder", async kind => {
  const sourcePath = `/Users/example/Desktop/preview-sample.${kind}`;
  const path = `/Users/example/.mycmux-trial/sessions/demo/artifacts/previews/${kind}.office.preview.html`;
  const show = async (reloadKey: number) => {
    await act(async () => root.render(
      <BrowserPane tabId="restored" sourceKind="office" sourcePath={sourcePath} htmlPath={path}
        reloadKey={reloadKey} isDirty={false} onDirtyChange={vi.fn()} onSaved={vi.fn()} />,
    ));
    return host.querySelector("iframe");
  };
  const first = await show(0);
  const url = "asset://localhost/%2F" + path.slice(1);
  expect(first?.getAttribute("src")).toBe(url);
  const reloaded = await show(1);
  expect(reloaded).not.toBe(first);
  expect(reloaded?.getAttribute("src")).toBe(url);
  expect(fetchPreview).not.toHaveBeenCalled();
});

it("does not request a file outside the preview folder or a remote URL", async () => {
  const frame = document.createElement("iframe");
  frame.title = "/Users/example/Desktop/preview-sample.xlsx";
  document.body.append(frame);
  try {
    for (const src of ["asset://localhost/%2FUsers/example/other.html",
      "https://example.test/sessions/demo/artifacts/previews/x.office.preview.html"]) {
      frame.src = src;
      expect(await probe()).toMatchObject([{ status: null, hasMarker: false }]);
    }
    expect(fetchPreview).not.toHaveBeenCalled();
  } finally {
    frame.remove();
  }
});
